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
  private readonly pending: Array<{ relativePath: string; watcher: FSWatcher | undefined; initial: boolean; replaced: boolean }> = [];
  private active = 0;
  private unreconciled: string[] = [];
  private reconciling = false;
  /** Directories whose watch may follow a directory that is no longer at this path. */
  private readonly suspects = new Set<string>();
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
    this.unreconciled = [];
    this.suspects.clear();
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
    const previous = this.watchers.get(relativePath);
    try {
      this.watchDirectory(relativePath);
      // Closed last: both share one OS watch if the directory is the same, so no event is lost.
      if (previous) closeQuietly(previous);
      return true;
    } catch (error) {
      this.forget(relativePath);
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
    if (eventType !== "rename") return;
    // Already watched, so it was removed or moved, and another directory may be there now.
    if (this.watchers.has(relativePath)) this.suspects.add(relativePath);
    else this.unreconciled.push(relativePath);
    void this.pumpReconcile();
  }

  /**
   * Checks entries one at a time, in the order reported. A large delete reports
   * tens of thousands at once, which would otherwise block the main process.
   * Suspects go first: once a removed directory is forgotten, the entries
   * reported below it need no check.
   */
  private async pumpReconcile(): Promise<void> {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      for (let next = 0; next < this.unreconciled.length || this.suspects.size; ) {
        const [suspect] = this.suspects;
        if (suspect !== undefined) this.suspects.delete(suspect);
        const relativePath = suspect ?? this.unreconciled[next++]!;
        // Without a watched parent the entry is gone, or is found when its parent is scanned.
        if (this.watchers.has(parentOf(relativePath))) await this.reconcile(relativePath, suspect !== undefined);
      }
    } finally {
      this.unreconciled = [];
      this.reconciling = false;
    }
  }

  /** A rename means an entry appeared, vanished, or changed type. */
  private async reconcile(relativePath: string, suspect: boolean): Promise<void> {
    let isDirectory: boolean | null;
    try {
      isDirectory = (await lstat(path.join(this.root, relativePath))).isDirectory();
    } catch {
      isDirectory = null;
    }
    if (this.closed || !this.watchers.has(parentOf(relativePath))) return;
    if (this.options.ignore?.(relativePath)) {
      if (this.watchers.has(relativePath)) this.forget(relativePath);
      return;
    }
    const watched = this.watchers.has(relativePath);
    if (!isDirectory) {
      if (watched) this.forget(relativePath);
      return;
    }
    if ((watched && !suspect) || !this.tryWatchDirectory(relativePath)) return;
    this.enqueue(relativePath, false, suspect);
  }

  private enqueue(relativePath: string, initial: boolean, replaced = false): void {
    this.pending.push({ relativePath, watcher: this.watchers.get(relativePath), initial, replaced });
    this.pump();
  }

  private pump(): void {
    while (!this.closed && this.active < SCAN_CONCURRENCY && this.pending.length) {
      const job = this.pending.pop()!;
      // Forgotten since it was queued; if it is watched again, that queued its own scan.
      if (this.watchers.get(job.relativePath) !== job.watcher) continue;
      this.active += 1;
      void this.scan(job.relativePath, job.initial, job.replaced).finally(() => {
        this.active -= 1;
        this.pump();
        if (!this.active && !this.pending.length) this.settleReady();
      });
    }
  }

  private async scan(directory: string, initial: boolean, replaced: boolean): Promise<void> {
    if (this.closed || !this.watchers.has(directory)) return;
    if (directory && this.options.ignore?.(directory)) {
      this.forget(directory);
      return;
    }
    let entries;
    try {
      entries = await readdir(directory ? path.join(this.root, directory) : this.root, { withFileTypes: true });
    } catch (error) {
      if (this.closed || !this.watchers.has(directory)) return;
      if (isMissingPathError(error as NodeJS.ErrnoException)) {
        if (directory) this.recheck(directory);
        else this.emit("error", error);
      } else {
        this.emit("error", error);
      }
      return;
    }
    // The directory may have been removed or the watcher closed meanwhile.
    if (this.closed || !this.watchers.has(directory)) return;
    const ignore = this.options.ignore;
    if (replaced) {
      const found = new Set(entries.filter((entry) => entry.isDirectory()).map((entry) => joinRelative(directory, entry.name)));
      for (const child of this.children.get(directory) ?? []) if (!found.has(child)) this.recheck(child);
    }
    for (const entry of entries) {
      if (this.closed) return;
      const relativePath = joinRelative(directory, entry.name);
      // Symbolic links are reported by their parent directory but not followed.
      const isDirectory = entry.isDirectory();
      if (!initial || isDirectory) {
        if (ignore?.(relativePath)) continue;
      }
      if (!initial) this.listener("rename", relativePath);
      if (!isDirectory || (this.watchers.has(relativePath) && !replaced)) continue;
      if (this.tryWatchDirectory(relativePath)) this.enqueue(relativePath, initial, replaced);
    }
  }

  /** A listing can be outdated by the time it arrives, so look again instead of forgetting. */
  private recheck(directory: string): void {
    this.suspects.add(directory);
    void this.pumpReconcile();
  }

  private forget(relativePath: string): void {
    this.children.get(parentOf(relativePath))?.delete(relativePath);
    const subtree = [relativePath];
    for (const directory of subtree) {
      for (const child of this.children.get(directory) ?? []) subtree.push(child);
      this.children.delete(directory);
      const watcher = this.watchers.get(directory);
      if (watcher) closeQuietly(watcher);
      this.watchers.delete(directory);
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
  return relativePath.slice(0, Math.max(0, relativePath.lastIndexOf(path.sep)));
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
