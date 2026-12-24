import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";

export interface AsyncRecursiveWatchOptions {
  persistent?: boolean;
  /** Called with a root-relative path. An ignored directory is neither walked nor reported. */
  ignore?: (relativePath: string) => boolean;
}

export type AsyncRecursiveWatchListener = (eventType: string, filename: string | null) => void;

// Directory listings run on the libuv thread pool; a few in flight keep it busy
// without starving other file system work.
const SCAN_CONCURRENCY = 8;
// Bounded so that a delete storm returns to the event loop between checks.
const RECONCILE_CONCURRENCY = 8;

/**
 * Recursive directory watcher for platforms where the OS has no recursive watch
 * (Linux inotify). Node's own recursive `fs.watch` walks the whole tree
 * synchronously while it is created and keeps a path for every file, which
 * blocks the main process for hundreds of milliseconds in large repositories.
 *
 * This watcher keeps one non-recursive `fs.watch` per directory, as Node does
 * on Linux, but walks the tree with asynchronous directory listings and tracks
 * only directories. Each directory is watched before it is listed, so an entry
 * created while the walk runs is reported by the directory's watcher. Like
 * Node's walk, the initial walk reports nothing; a directory that appears later
 * is walked and each entry found in it is reported as a "rename".
 */
export class AsyncRecursiveWatcher extends EventEmitter {
  /** Resolves once the initial walk has finished (or the watcher closed). */
  readonly ready: Promise<void>;
  private readonly watchers = new Map<string, FSWatcher>();
  /** Watched directories by parent, so a subtree is found without scanning every watch. */
  private readonly children = new Map<string, Set<string>>();
  private readonly pending: Array<{ relativePath: string; watcher: FSWatcher; initial: boolean }> = [];
  private active = 0;
  /** Renamed entries waiting for a check, newest last. */
  private readonly unreconciled = new Set<string>();
  private readonly reconcileStack: string[] = [];
  private reconciling = 0;
  private closed = false;
  private resolveReady: (() => void) | null = null;

  constructor(
    private readonly root: string,
    private readonly options: AsyncRecursiveWatchOptions,
    private readonly listener: AsyncRecursiveWatchListener
  ) {
    super();
    this.ready = new Promise((resolve) => {
      this.resolveReady = resolve;
    });
    // Fails synchronously when the root cannot be watched, like fs.watch.
    this.watchDirectory("");
    this.enqueue("", true);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const watcher of this.watchers.values()) closeQuietly(watcher);
    this.watchers.clear();
    this.children.clear();
    this.pending.length = 0;
    this.unreconciled.clear();
    this.reconcileStack.length = 0;
    this.settleReady();
    this.emit("close");
  }

  /** Number of directories currently holding an OS watch. */
  get watchedDirectoryCount(): number {
    return this.watchers.size;
  }

  /**
   * Stops watching `relativePath` and any watched subdirectories beneath it,
   * and drops any queued scans under that path.
   */
  prune(relativePath: string): void {
    if (this.closed) return;
    const normalized = normalizeRelativeWatchPath(relativePath);
    if (!normalized) return;
    this.forget(normalized);
  }

  private watchDirectory(relativePath: string): void {
    const absolutePath = relativePath ? path.join(this.root, relativePath) : this.root;
    const watcher = watch(absolutePath, { persistent: this.options.persistent ?? true }, (eventType, filename) => {
      this.onDirectoryEvent(relativePath, eventType, filename);
    });
    watcher.on("error", (error: NodeJS.ErrnoException) => {
      if (this.closed || this.watchers.get(relativePath) !== watcher) return;
      if (relativePath && isMissingPathError(error)) {
        this.forget(relativePath);
        return;
      }
      this.emit("error", error);
    });
    this.watchers.set(relativePath, watcher);
    if (!relativePath) return;
    const parent = parentOf(relativePath);
    const siblings = this.children.get(parent);
    if (siblings) siblings.add(relativePath);
    else this.children.set(parent, new Set([relativePath]));
  }

  /** Returns false when the directory vanished before it could be watched. */
  private tryWatchDirectory(relativePath: string): boolean {
    try {
      this.watchDirectory(relativePath);
      return true;
    } catch (error) {
      if (isMissingPathError(error as NodeJS.ErrnoException)) return false;
      // For example ENOSPC when the inotify watch limit is reached.
      this.emit("error", error);
      return false;
    }
  }

  private onDirectoryEvent(directory: string, eventType: string, filename: string | Buffer | null): void {
    if (this.closed || !this.watchers.has(directory)) return;
    if (filename == null) {
      // Only the directory is known to have changed: report it and look for new subdirectories.
      this.listener(eventType, directory || null);
      this.enqueue(directory, false);
      return;
    }
    const relativePath = joinRelative(directory, filename.toString());
    if (this.options.ignore?.(relativePath)) return;
    this.listener(eventType, relativePath);
    if (eventType === "rename") this.enqueueReconcile(relativePath);
  }

  private enqueueReconcile(relativePath: string): void {
    // A check that has not started yet will see the latest state.
    if (this.unreconciled.has(relativePath)) return;
    this.unreconciled.add(relativePath);
    this.reconcileStack.push(relativePath);
    this.pumpReconcile();
  }

  private pumpReconcile(): void {
    while (this.reconciling < RECONCILE_CONCURRENCY && this.reconcileStack.length) {
      // Newest first: a recursive delete reports a directory after its entries,
      // so handling the directory first makes the checks below it unnecessary.
      const relativePath = this.reconcileStack.pop()!;
      this.unreconciled.delete(relativePath);
      // A forgotten parent needs no check; if it is watched again, it is also scanned again.
      if (!this.watchers.has(parentOf(relativePath))) continue;
      this.reconciling += 1;
      void this.reconcile(relativePath).finally(() => {
        this.reconciling -= 1;
        this.pumpReconcile();
      });
    }
  }

  /** A rename means an entry appeared, vanished, or changed type. */
  private async reconcile(relativePath: string): Promise<void> {
    const parent = parentOf(relativePath);
    const watcher = this.watchers.get(relativePath);
    const parentWatcher = this.watchers.get(parent);
    let isDirectory: boolean | null;
    try {
      isDirectory = (await lstat(path.join(this.root, relativePath))).isDirectory();
    } catch {
      isDirectory = null;
    }
    if (this.closed) return;
    if (this.options.ignore?.(relativePath)) {
      this.forget(relativePath);
      return;
    }
    if (!isDirectory) {
      // Unless it was replaced and watched again during the check.
      if (watcher && this.watchers.get(relativePath) === watcher) this.forget(relativePath);
      // A watched directory reports its own removal or move as a rename of an
      // entry with its own name. Its watch no longer follows this path, even
      // when a new directory is already there.
      if (parent && path.basename(relativePath) === path.basename(parent) && this.watchers.get(parent) === parentWatcher) {
        this.forget(parent);
        this.enqueueReconcile(parent);
      }
      return;
    }
    if (this.watchers.has(relativePath) || !this.tryWatchDirectory(relativePath)) return;
    this.enqueue(relativePath, false);
  }

  private enqueue(relativePath: string, initial: boolean): void {
    const watcher = this.watchers.get(relativePath);
    if (!watcher) return;
    this.pending.push({ relativePath, watcher, initial });
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.active < SCAN_CONCURRENCY && this.pending.length) {
      const job = this.pending.pop()!;
      this.active += 1;
      void this.scan(job.relativePath, job.watcher, job.initial).finally(() => {
        this.active -= 1;
        this.pump();
        if (!this.active && !this.pending.length) this.settleReady();
      });
    }
  }

  private async scan(directory: string, watcher: FSWatcher, initial: boolean): Promise<void> {
    // Forgotten since it was queued, and perhaps watched again with its own scan.
    if (this.closed || this.watchers.get(directory) !== watcher) return;
    if (directory && this.options.ignore?.(directory)) {
      this.forget(directory);
      return;
    }
    let entries;
    try {
      entries = await readdir(directory ? path.join(this.root, directory) : this.root, { withFileTypes: true });
    } catch (error) {
      if (this.closed || this.watchers.get(directory) !== watcher) return;
      if (isMissingPathError(error as NodeJS.ErrnoException)) {
        if (directory) this.forget(directory);
        else this.emit("error", error);
      } else {
        this.emit("error", error);
      }
      return;
    }
    // The directory may have been removed or the watcher closed meanwhile.
    if (this.closed || this.watchers.get(directory) !== watcher) return;
    const ignore = this.options.ignore;
    for (const entry of entries) {
      if (this.closed) return;
      const relativePath = joinRelative(directory, entry.name);
      // Symbolic links are reported by their parent directory but not followed.
      const isDirectory = entry.isDirectory();
      if (!initial || isDirectory) {
        if (ignore?.(relativePath)) continue;
      }
      if (!initial) this.listener("rename", relativePath);
      if (!isDirectory || this.watchers.has(relativePath)) continue;
      if (this.tryWatchDirectory(relativePath)) this.enqueue(relativePath, initial);
    }
  }

  /**
   * Costs only the size of the subtree. Queued scans stay queued: `scan` skips
   * them once their watcher is no longer the current one.
   */
  private forget(relativePath: string): void {
    const parent = parentOf(relativePath);
    const siblings = this.children.get(parent);
    if (siblings?.delete(relativePath) && !siblings.size) this.children.delete(parent);
    const stack = [relativePath];
    while (stack.length) {
      const directory = stack.pop()!;
      const nested = this.children.get(directory);
      if (nested) {
        for (const child of nested) stack.push(child);
        this.children.delete(directory);
      }
      const watcher = this.watchers.get(directory);
      if (!watcher) continue;
      this.watchers.delete(directory);
      closeQuietly(watcher);
    }
  }

  private settleReady(): void {
    const resolve = this.resolveReady;
    this.resolveReady = null;
    resolve?.();
  }
}

function joinRelative(directory: string, name: string): string {
  return directory ? directory + path.sep + name : name;
}

function parentOf(relativePath: string): string {
  const separator = relativePath.lastIndexOf(path.sep);
  return separator === -1 ? "" : relativePath.slice(0, separator);
}

function normalizeRelativeWatchPath(relativePath: string): string {
  const normalized = relativePath.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!normalized || normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
    return "";
  }
  return path.sep === "/" ? normalized : normalized.replaceAll("/", path.sep);
}

function isMissingPathError(error: NodeJS.ErrnoException | undefined): boolean {
  return error?.code === "ENOENT" || error?.code === "ENOTDIR";
}

function closeQuietly(watcher: FSWatcher): void {
  try {
    watcher.close();
  } catch {
    // Already closed after an OS-level error.
  }
}
