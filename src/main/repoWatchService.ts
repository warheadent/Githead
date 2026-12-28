import { existsSync, statSync, watch, type WatchOptions } from "node:fs";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { IPC_CHANNELS } from "../shared/ipc";
import { isRepositoryMetadataPath } from "../shared/repositoryMetadataPaths";
import type { RepoChangedEvent, RepoChangedReason } from "../shared/types";
import { AsyncRecursiveWatcher } from "./asyncRecursiveWatcher";

export interface RepoWatcherLike {
  close(): void;
  on(eventName: "error", listener: (error: Error) => void): this;
  /** Resolves when a watcher that walks the tree in the background has finished its first walk. */
  readonly ready?: Promise<void>;
  /**
   * Stops watching `relativePath` and any watched subdirectories beneath it.
   * Implemented by watchers that maintain per-directory OS watches (Linux).
   */
  prune?(relativePath: string): void;
}

export type RepoWatchFactory = (
  repoPath: string,
  options: WatchOptions,
  listener: (eventType: string, filename: string | Buffer | null) => void
) => RepoWatcherLike;

export interface RepoWatchTarget {
  path: string;
  recursive: boolean;
  kind: "content" | "metadata";
  /** The watched worktree's own git dir: its `index` is the one status reads. */
  ownGitDir?: boolean;
}

export interface RepoWatchOptions {
  /**
   * Lists directories, relative to the content target, that match an ignore
   * rule and contain no tracked files. The content watcher neither walks nor
   * reports them. It is called before the content watcher starts and again
   * when ignore rules change (or when a new directory appears if
   * `resolveIgnoredDirectoryCandidates` is not provided).
   */
  resolveIgnoredDirectories?: () => Promise<readonly string[]>;
  /**
   * Checks specific newly created candidate directories, relative to the
   * content target, and returns the subset that match an ignore rule and
   * contain no tracked files. Avoids a full working-tree ignore scan when
   * ignore rules did not change.
   */
  resolveIgnoredDirectoryCandidates?: (candidates: readonly string[]) => Promise<readonly string[]>;
}

export interface RepoWatchServiceOptions {
  getWindows: () => BrowserWindow[];
  watchFactory?: RepoWatchFactory;
  isDirectory?: (absolutePath: string) => Promise<boolean>;
  pathExists?: (absolutePath: string) => boolean;
  /**
   * Whether this app is writing to a repository or just finished. The app
   * refreshes after its own writes, so index events wait until it is done and
   * are reported only if no status read has shown that index. Metadata events
   * keep the full debounce.
   */
  isAppWriting?: () => boolean;
  /** Identifies the current version of an index file; Git replaces the file on every write. */
  readIndexSignature?: (indexPath: string) => string;
  debounceMs?: number;
  /** Debounce for the start of a burst of changes; see scheduleChange. */
  quickDebounceMs?: number;
  maxWaitMs?: number;
  clock?: () => Date;
  /** Monotonic milliseconds used to tell bursts apart. */
  now?: () => number;
}

const REPO_CHANGE_DEBOUNCE_MS = 750;
// A save produces a few events within milliseconds. Report it this soon after
// the last event, instead of after the full debounce.
const REPO_CHANGE_QUICK_DEBOUNCE_MS = 100;
// A burst still active after this long is treated as a storm (a checkout, a
// build, an install) and gets the full debounce.
const REPO_CHANGE_QUICK_BURST_MS = 300;
const REPO_CHANGE_MAX_WAIT_MS = 5_000;
// New-directory checks are a cheap stat each; cap them so a bulk write
// (for example a package install) costs a bounded amount per burst.
const MAX_DIRECTORY_CANDIDATES_PER_BURST = 32;
const MAX_REMEMBERED_DIRECTORIES = 4_096;
// Check soon after a new directory appears, before a bulk write into a newly
// created ignored directory makes the Linux watcher walk much of it.
const IGNORE_CHECK_DELAY_MS = 100;
// Present while another Git command is still working, or a rebase is stopped.
const GIT_BUSY_PATHS = ["index.lock", "rebase-merge", "rebase-apply"];
const IGNORE_KEYS_ARE_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

export class RepoWatchService {
  private readonly getWindows: () => BrowserWindow[];
  private readonly watchFactory: RepoWatchFactory;
  private readonly isDirectory: (absolutePath: string) => Promise<boolean>;
  private readonly pathExists: (absolutePath: string) => boolean;
  private readonly isAppWriting: () => boolean;
  private readonly readIndexSignature: (indexPath: string) => string;
  private readonly debounceMs: number;
  private readonly quickDebounceMs: number;
  private readonly maxWaitMs: number;
  private readonly clock: () => Date;
  private readonly now: () => number;
  private lastEventAt = Number.NEGATIVE_INFINITY;
  private burstStartedAt = Number.NEGATIVE_INFINITY;
  private burstFlushed = false;
  private metadataWatchers: RepoWatcherLike[] = [];
  private contentWatcher: RepoWatcherLike | null = null;
  private contentIgnoredState: { current: ReadonlySet<string> } | null = null;
  private contentTarget: RepoWatchTarget | null = null;
  private contentStartPending = false;
  private resolveIgnoredDirectories: (() => Promise<readonly string[]>) | null = null;
  private resolveIgnoredDirectoryCandidates: ((candidates: readonly string[]) => Promise<readonly string[]>) | null = null;
  private ignoredDirectories: ReadonlySet<string> = new Set();
  private ignoreRulesChanged = false;
  private directoryCandidatesOverflowed = false;
  private ignoreUpdateRunning = false;
  private fullIgnoreRefreshQueued = false;
  private readonly pendingIgnoredCandidates = new Set<string>();
  private ignoreCheckTimer: NodeJS.Timeout | null = null;
  private readonly directoryCandidates = new Set<string>();
  private readonly checkedDirectories = new Set<string>();
  private watchedRepoPath: string | null = null;
  private debounceTimer: NodeJS.Timeout | null = null;
  private maxWaitTimer: NodeJS.Timeout | null = null;
  private pendingReason: RepoChangedReason | null = null;
  private pendingGitUpdate = false;
  private ownGitDir: string | null = null;
  /** Set while an index event that arrived during an app write waits to be reported or found covered. */
  private indexCheckTimer: NodeJS.Timeout | null = null;
  /** The index as it was when the last successful status read started. */
  private shownIndexSignature: string | null = null;
  private statusReadsRunning = 0;
  private watcherGeneration = 0;

  constructor(options: RepoWatchServiceOptions) {
    this.getWindows = options.getWindows;
    this.watchFactory = options.watchFactory ?? defaultWatchFactory;
    this.isDirectory = options.isDirectory ?? defaultIsDirectory;
    this.pathExists = options.pathExists ?? existsSync;
    this.isAppWriting = options.isAppWriting ?? (() => false);
    this.readIndexSignature = options.readIndexSignature ?? defaultReadIndexSignature;
    this.debounceMs = options.debounceMs ?? REPO_CHANGE_DEBOUNCE_MS;
    this.quickDebounceMs = options.quickDebounceMs ?? REPO_CHANGE_QUICK_DEBOUNCE_MS;
    this.maxWaitMs = options.maxWaitMs ?? REPO_CHANGE_MAX_WAIT_MS;
    this.clock = options.clock ?? (() => new Date());
    this.now = options.now ?? Date.now;
  }

  /**
   * Metadata watchers start synchronously. The content watcher starts after
   * the ignore list resolves (or the next event-loop turn), because on Linux
   * Node walks and watches the whole tree synchronously while creating it.
   */
  watchRepo(repoPath: string, targets?: RepoWatchTarget[], options: RepoWatchOptions = {}): void {
    const nextRepoPath = normalizeRepoPath(repoPath);
    if (!nextRepoPath) {
      this.stopWatching();
      return;
    }

    if (
      this.watchedRepoPath &&
      isSameRepoPath(this.watchedRepoPath, nextRepoPath) &&
      (this.metadataWatchers.length || this.contentWatcher || this.contentStartPending)
    ) {
      return;
    }

    this.stopWatching();
    const generation = ++this.watcherGeneration;
    this.watchedRepoPath = nextRepoPath;
    this.resolveIgnoredDirectories = options.resolveIgnoredDirectories ?? null;
    this.resolveIgnoredDirectoryCandidates = options.resolveIgnoredDirectoryCandidates ?? null;

    const watchTargets = targets?.length ? targets : [{ path: nextRepoPath, recursive: true, kind: "content" as const }];
    const uniqueTargets = dedupeWatchTargets(watchTargets);
    const metadataPaths = new Set(uniqueTargets.filter((target) => target.kind === "metadata").map((target) => target.path));
    for (const target of uniqueTargets) {
      if (target.kind === "content") {
        this.contentTarget ??= target;
      } else {
        this.startMetadataWatcher(target, metadataPaths, generation);
      }
    }

    if (this.contentTarget) {
      this.contentStartPending = true;
      void this.startContentWatcher(generation);
    }
  }

  stopWatching(repoPath?: string): void {
    const normalizedRepoPath = repoPath ? normalizeRepoPath(repoPath) : null;
    if (
      normalizedRepoPath &&
      this.watchedRepoPath &&
      !isSameRepoPath(this.watchedRepoPath, normalizedRepoPath)
    ) {
      return;
    }

    this.watcherGeneration += 1;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.maxWaitTimer) {
      clearTimeout(this.maxWaitTimer);
      this.maxWaitTimer = null;
    }
    if (this.ignoreCheckTimer) {
      clearTimeout(this.ignoreCheckTimer);
      this.ignoreCheckTimer = null;
    }
    this.cancelIndexCheck();
    this.shownIndexSignature = null;
    this.statusReadsRunning = 0;
    this.pendingReason = null;
    this.pendingGitUpdate = false;
    this.ownGitDir = null;
    this.lastEventAt = Number.NEGATIVE_INFINITY;
    this.burstStartedAt = Number.NEGATIVE_INFINITY;
    this.burstFlushed = false;

    const watchers = this.contentWatcher ? [...this.metadataWatchers, this.contentWatcher] : this.metadataWatchers;
    this.metadataWatchers = [];
    this.contentWatcher = null;
    this.contentIgnoredState = null;
    this.contentTarget = null;
    this.contentStartPending = false;
    this.resolveIgnoredDirectories = null;
    this.resolveIgnoredDirectoryCandidates = null;
    this.ignoredDirectories = new Set();
    this.ignoreRulesChanged = false;
    this.directoryCandidatesOverflowed = false;
    this.ignoreUpdateRunning = false;
    this.fullIgnoreRefreshQueued = false;
    this.pendingIgnoredCandidates.clear();
    this.directoryCandidates.clear();
    this.checkedDirectories.clear();
    this.watchedRepoPath = null;

    for (const watcher of watchers) closeWatcher(watcher);
  }

  /** Runs a status read for the renderer and remembers which version of the index it shows. */
  async trackStatusRead<T>(repoPath: string, read: () => Promise<T>): Promise<T> {
    const generation = this.watcherGeneration;
    if (!this.ownGitDir || !this.watchedRepoPath || !isSameRepoPath(this.watchedRepoPath, repoPath)) return read();
    // Taken before the read: a later write may or may not be in the result.
    const signature = this.readOwnIndexSignature(this.ownGitDir);
    this.statusReadsRunning += 1;
    try {
      const result = await read();
      if (generation === this.watcherGeneration) this.shownIndexSignature = signature;
      return result;
    } finally {
      if (generation === this.watcherGeneration) this.statusReadsRunning -= 1;
    }
  }

  private startMetadataWatcher(target: RepoWatchTarget, metadataPaths: ReadonlySet<string>, generation: number): void {
    if (target.ownGitDir) this.ownGitDir = target.path;
    const isRefsDirectory = path.basename(target.path) === "refs";
    let watcher: RepoWatcherLike | undefined;
    try {
      watcher = this.watchFactory(target.path, { recursive: target.recursive }, (eventType, filename) => {
        if (generation !== this.watcherGeneration) return;
        if (target.ownGitDir && filename?.toString() === "index") {
          // `git add` and `git reset` can change nothing but the index. Status
          // reads never write it, so this cannot loop.
          if (this.isAppWriting()) this.scheduleIndexCheck(generation);
          else this.scheduleChange("filesystem", generation, true);
          return;
        }
        if (isNoisyGitMetadataEvent(filename)) return;
        // Windows also reports a folder as changed when Git only reads it, for
        // example `refs` during a status read. A folder with its own watcher
        // reports its real changes there.
        if (eventType === "change" && filename && metadataPaths.has(path.join(target.path, filename.toString()))) return;
        this.scheduleChange("filesystem-metadata", generation, isFinishedRefUpdate(filename, isRefsDirectory));
      });
    } catch {
      this.emitChange("watcher-error");
      return;
    }
    const created = watcher;
    this.metadataWatchers.push(created);
    created.on("error", () => {
      if (generation !== this.watcherGeneration) return;
      this.emitChange("watcher-error");
      closeWatcher(created);
      this.metadataWatchers = this.metadataWatchers.filter((candidate) => candidate !== created);
    });
  }

  private async startContentWatcher(generation: number): Promise<void> {
    const resolver = this.resolveIgnoredDirectories;
    let directories: readonly string[] = [];
    try {
      if (resolver) {
        directories = await resolver();
      } else {
        // Let the IPC reply and queued work run before the synchronous walk.
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } catch {
      // Without an ignore list, still watch everything outside VCS internals.
      directories = [];
    }
    if (generation !== this.watcherGeneration) return;

    this.contentStartPending = false;
    this.ignoredDirectories = createIgnoredDirectorySet(directories);
    const created = this.createContentWatcher(generation);
    if (!created) this.emitChange("watcher-error");
    // Nothing was watched while the ignore list was read, or is until a background walk ends.
    else if (resolver || created.ready) this.reportWritesDuringStart(created, generation);
  }

  /** A write that landed before the new watcher covered the whole tree has no event, so report one change. */
  private reportWritesDuringStart(created: RepoWatcherLike, generation: number): void {
    if (created.ready) {
      void created.ready.then(() => {
        if (this.contentWatcher === created) this.scheduleChange("filesystem", generation);
      });
    } else {
      this.scheduleChange("filesystem", generation);
    }
  }

  private createContentWatcher(generation: number): RepoWatcherLike | null {
    const target = this.contentTarget;
    if (!target) return null;

    const ignoredState = { current: this.ignoredDirectories };
    const isIgnored = (filename: string): boolean => isIgnoredContentPath(normalizeWatchPath(filename), ignoredState.current);
    let watcher: RepoWatcherLike | undefined;
    try {
      watcher = this.watchFactory(target.path, { recursive: target.recursive, ignore: isIgnored }, (eventType, filename) => {
        if (generation !== this.watcherGeneration || !watcher || this.contentWatcher !== watcher) return;
        this.handleContentEvent(eventType, filename, ignoredState.current, generation);
      });
    } catch {
      return null;
    }

    const created = watcher;
    this.contentWatcher = created;
    this.contentIgnoredState = ignoredState;
    created.on("error", () => {
      if (generation !== this.watcherGeneration || this.contentWatcher !== created) return;
      // Do not recreate it: an inotify limit (ENOSPC) would fail again.
      this.contentWatcher = null;
      this.contentIgnoredState = null;
      this.emitChange("watcher-error");
      closeWatcher(created);
    });
    return created;
  }

  private handleContentEvent(
    eventType: string,
    filename: string | Buffer | null,
    ignoredDirectories: ReadonlySet<string>,
    generation: number
  ): void {
    const relativePath = filename ? normalizeWatchPath(filename.toString()) : null;
    if (relativePath !== null) {
      // Native watchers apply `ignore` to events too; this keeps behavior
      // identical on every platform and for already-queued events.
      if (isIgnoredContentPath(relativePath, ignoredDirectories)) return;
      if (this.resolveIgnoredDirectories || this.resolveIgnoredDirectoryCandidates) {
        if (isIgnoreRulesPath(relativePath)) {
          if (this.resolveIgnoredDirectories) {
            this.ignoreRulesChanged = true;
            this.scheduleIgnoreCheck(generation);
          }
        } else if (eventType === "rename" && this.noteDirectoryCandidate(relativePath)) {
          this.scheduleIgnoreCheck(generation);
        }
      }
    }
    this.scheduleChange(classifyWatchReason(relativePath), generation);
  }

  private noteDirectoryCandidate(relativePath: string): boolean {
    if (this.checkedDirectories.has(toIgnoreKey(relativePath))) return false;
    if (this.directoryCandidates.size >= MAX_DIRECTORY_CANDIDATES_PER_BURST) {
      if (!this.directoryCandidatesOverflowed) {
        this.directoryCandidatesOverflowed = true;
        return true;
      }
      return false;
    }
    this.directoryCandidates.add(relativePath);
    return true;
  }

  private scheduleIgnoreCheck(generation: number): void {
    this.ignoreCheckTimer ??= setTimeout(() => {
      this.ignoreCheckTimer = null;
      if (generation === this.watcherGeneration) this.processIgnoreTriggers(generation);
    }, IGNORE_CHECK_DELAY_MS);
  }

  private processIgnoreTriggers(generation: number): void {
    if (!this.resolveIgnoredDirectories && !this.resolveIgnoredDirectoryCandidates) return;
    const rulesChanged = this.ignoreRulesChanged;
    const candidatesOverflowed = this.directoryCandidatesOverflowed;
    const candidates = [...this.directoryCandidates];
    this.ignoreRulesChanged = false;
    this.directoryCandidatesOverflowed = false;
    this.directoryCandidates.clear();

    if ((rulesChanged || candidatesOverflowed) && this.resolveIgnoredDirectories) {
      if (rulesChanged) this.checkedDirectories.clear();
      this.requestFullIgnoreRefresh(generation);
    } else if (candidates.length) {
      void this.inspectDirectoryCandidates(candidates, generation);
    }
  }

  private async inspectDirectoryCandidates(candidates: string[], generation: number): Promise<void> {
    const root = this.contentTarget?.path;
    if (!root) return;
    const results = await Promise.all(candidates.map((candidate) => this.isDirectory(path.join(root, candidate)).catch(() => false)));
    if (generation !== this.watcherGeneration) return;

    const directories = candidates.filter((_candidate, index) => results[index]);
    if (!directories.length) return;
    if (this.checkedDirectories.size + directories.length > MAX_REMEMBERED_DIRECTORIES) this.checkedDirectories.clear();
    for (const directory of directories) this.checkedDirectories.add(toIgnoreKey(directory));

    if (this.resolveIgnoredDirectoryCandidates) {
      this.requestCandidateIgnoreCheck(directories, generation);
    } else if (this.resolveIgnoredDirectories) {
      this.requestFullIgnoreRefresh(generation);
    }
  }

  private requestFullIgnoreRefresh(generation: number): void {
    this.fullIgnoreRefreshQueued = true;
    this.pendingIgnoredCandidates.clear();
    this.pumpIgnoreUpdates(generation);
  }

  private requestCandidateIgnoreCheck(directories: readonly string[], generation: number): void {
    if (this.fullIgnoreRefreshQueued) return;
    for (const directory of directories) {
      if (!isIgnoredContentPath(directory, this.ignoredDirectories)) {
        this.pendingIgnoredCandidates.add(directory);
      }
    }
    if (!this.pendingIgnoredCandidates.size) return;
    this.pumpIgnoreUpdates(generation);
  }

  private pumpIgnoreUpdates(generation: number): void {
    if (this.ignoreUpdateRunning) return;
    this.ignoreUpdateRunning = true;
    void this.runIgnoreUpdates(generation);
  }

  private async runIgnoreUpdates(generation: number): Promise<void> {
    try {
      while (generation === this.watcherGeneration) {
        if (this.fullIgnoreRefreshQueued) {
          this.fullIgnoreRefreshQueued = false;
          this.pendingIgnoredCandidates.clear();
          await this.runFullIgnoreRefresh(generation);
          continue;
        }
        if (this.pendingIgnoredCandidates.size) {
          const candidates = [...this.pendingIgnoredCandidates];
          this.pendingIgnoredCandidates.clear();
          await this.runCandidateIgnoreCheck(candidates, generation);
          continue;
        }
        break;
      }
    } finally {
      if (generation === this.watcherGeneration) this.ignoreUpdateRunning = false;
    }
  }

  private async runFullIgnoreRefresh(generation: number): Promise<void> {
    const resolver = this.resolveIgnoredDirectories;
    if (!resolver) return;
    let entries: ReadonlyMap<string, string>;
    try {
      entries = createIgnoredDirectoryEntries(await resolver());
    } catch {
      return; // Keep the current ignore set.
    }
    if (generation !== this.watcherGeneration) return;
    const next = new Set(entries.keys());
    this.applyIgnoredDirectories(next, entries, generation);
  }

  private async runCandidateIgnoreCheck(candidates: string[], generation: number): Promise<void> {
    const resolver = this.resolveIgnoredDirectoryCandidates;
    if (!resolver) return;
    const unchecked = candidates.filter((candidate) => !isIgnoredContentPath(candidate, this.ignoredDirectories));
    if (!unchecked.length) return;
    let entries: ReadonlyMap<string, string>;
    try {
      entries = createIgnoredDirectoryEntries(await resolver(unchecked));
    } catch {
      // A single invalid candidate (such as a path inside a submodule or beyond a symlink)
      // fails `git check-ignore --stdin` for the whole batch; fall back to a full ignore refresh.
      if (generation === this.watcherGeneration && this.resolveIgnoredDirectories) {
        this.fullIgnoreRefreshQueued = true;
        this.pendingIgnoredCandidates.clear();
      }
      return;
    }
    if (generation !== this.watcherGeneration || this.fullIgnoreRefreshQueued) return;
    if (!entries.size) return;

    const added = new Map<string, string>();
    for (const [key, normalized] of entries) {
      if (!isKeyIgnoredBySet(key, this.ignoredDirectories)) added.set(key, normalized);
    }
    if (!added.size) return;

    const next = new Set(this.ignoredDirectories);
    for (const key of added.keys()) next.add(key);
    for (const key of next) {
      if (hasIgnoredAncestor(key, next)) next.delete(key);
    }
    this.applyIgnoredDirectories(next, added, generation);
  }

  private applyIgnoredDirectories(
    next: ReadonlySet<string>,
    pathsByKey: ReadonlyMap<string, string>,
    generation: number
  ): void {
    const previous = this.ignoredDirectories;
    if (areSetsEqual(next, previous)) return;

    if (isEveryKeyCovered(previous, next)) {
      // Monotonic growth: update the live ignore predicate first so concurrent
      // watcher events/scans immediately ignore the new directories, then prune
      // any per-directory OS watches without restarting the watcher.
      this.ignoredDirectories = next;
      if (this.contentIgnoredState) this.contentIgnoredState.current = next;
      const watcher = this.contentWatcher;
      if (watcher?.prune) {
        for (const [key, normalized] of pathsByKey) {
          if (!isKeyIgnoredBySet(key, previous) && !hasIgnoredAncestor(key, next)) {
            watcher.prune(normalized);
          }
        }
      }
      return;
    }

    this.ignoredDirectories = next;
    this.restartContentWatcher(generation);
  }

  private restartContentWatcher(generation: number): void {
    const previous = this.contentWatcher;
    // A content watcher that failed stays closed so watch limits cannot loop.
    if (!previous) return;
    // Close first so the old and new watchers never hold watches together.
    this.contentWatcher = null;
    this.contentIgnoredState = null;
    closeWatcher(previous);
    const created = this.createContentWatcher(generation);
    if (!created) {
      this.emitChange("watcher-error");
      return;
    }
    this.reportWritesDuringStart(created, generation);
  }

  private scheduleIndexCheck(generation: number): void {
    this.indexCheckTimer ??= setTimeout(() => {
      this.indexCheckTimer = null;
      if (generation !== this.watcherGeneration || !this.ownGitDir) return;
      // A status read that is still running may be the refresh that shows this index.
      if (this.isAppWriting() || this.statusReadsRunning > 0) {
        this.scheduleIndexCheck(generation);
        return;
      }
      if (this.readOwnIndexSignature(this.ownGitDir) !== this.shownIndexSignature) {
        this.scheduleChange("filesystem", generation, true);
      }
    }, this.debounceMs);
  }

  private cancelIndexCheck(): void {
    if (this.indexCheckTimer) clearTimeout(this.indexCheckTimer);
    this.indexCheckTimer = null;
  }

  private readOwnIndexSignature(ownGitDir: string): string {
    return this.readIndexSignature(path.join(ownGitDir, "index"));
  }

  /** `gitUpdate` marks the last step of a Git command: a moved ref or HEAD, or a new index. */
  private scheduleChange(reason: RepoChangedReason, generation: number, gitUpdate = false): void {
    if (!this.watchedRepoPath || generation !== this.watcherGeneration) return;
    // A content event must not discard an earlier request to refresh metadata.
    if (this.pendingReason === null || this.pendingReason === "filesystem" || reason === "filesystem-unknown") {
      this.pendingReason = reason;
    }
    this.pendingGitUpdate ||= gitUpdate;
    const now = this.now();
    if (now - this.lastEventAt >= this.debounceMs) {
      this.burstStartedAt = now;
      this.burstFlushed = false;
    }
    this.lastEventAt = now;
    // The first report of a short burst (a save, or a Git command that has
    // finished) is quick. Other metadata changes, long bursts, and later
    // reports in the same burst use the full debounce, so a storm costs at
    // most one extra refresh.
    const quick =
      (this.pendingReason === "filesystem" || this.pendingGitUpdate) &&
      !this.burstFlushed &&
      now - this.burstStartedAt < REPO_CHANGE_QUICK_BURST_MS;
    const quickMs = Math.min(this.quickDebounceMs, this.debounceMs);
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      if (quick && this.pendingGitUpdate && this.isGitBusy()) {
        // More changes are likely: wait out the rest of the full debounce.
        this.debounceTimer = setTimeout(() => this.flushChange(generation), this.debounceMs - quickMs);
        return;
      }
      this.flushChange(generation);
    }, quick ? quickMs : this.debounceMs);
    this.maxWaitTimer ??= setTimeout(() => {
      this.flushChange(generation);
    }, this.maxWaitMs);
  }

  private isGitBusy(): boolean {
    const gitDir = this.ownGitDir;
    return this.isAppWriting() || (gitDir !== null && GIT_BUSY_PATHS.some((name) => this.pathExists(path.join(gitDir, name))));
  }

  private flushChange(generation: number): void {
    if (generation !== this.watcherGeneration) return;
    if (this.debounceTimer) clearTimeout(this.debounceTimer);
    if (this.maxWaitTimer) clearTimeout(this.maxWaitTimer);
    this.debounceTimer = null;
    this.maxWaitTimer = null;
    const reason = this.pendingReason;
    this.pendingReason = null;
    this.pendingGitUpdate = false;
    this.burstFlushed = true;
    if (reason) {
      // The refresh that follows this report shows the index too.
      this.cancelIndexCheck();
      this.emitChange(reason);
    }
  }

  private emitChange(reason: RepoChangedReason): void {
    if (!this.watchedRepoPath) {
      return;
    }

    const event: RepoChangedEvent = {
      repoPath: this.watchedRepoPath,
      changedAt: this.clock().toISOString(),
      reason
    };

    for (const window of this.getWindows()) {
      window.webContents.send(IPC_CHANNELS.repoChanged, event);
    }
  }
}

function dedupeWatchTargets(targets: RepoWatchTarget[]): RepoWatchTarget[] {
  const byKey = new Map<string, RepoWatchTarget>();
  for (const target of targets) {
    const resolved = path.resolve(target.path);
    const key = `${process.platform === "win32" ? resolved.toLocaleLowerCase() : resolved}:${target.recursive}:${target.kind}`;
    if (!byKey.has(key)) byKey.set(key, { ...target, path: resolved });
  }
  return [...byKey.values()];
}

function isNoisyGitMetadataEvent(filename: string | Buffer | null): boolean {
  if (!filename) return false;
  const normalized = filename.toString().replaceAll("\\", "/").toLocaleLowerCase();
  return normalized === "index" || normalized === "index.lock" || normalized.endsWith("/index") || normalized.endsWith("/index.lock") || normalized === "objects" || normalized.startsWith("objects/") || normalized.includes("/objects/") || normalized === "logs" || normalized.startsWith("logs/") || normalized.includes("/logs/");
}

/** A moved HEAD or ref, which Git writes last; not FETCH_HEAD, COMMIT_EDITMSG, or a lock file. */
function isFinishedRefUpdate(filename: string | Buffer | null, isRefsDirectory: boolean): boolean {
  if (!filename) return false;
  const name = filename.toString();
  return isRefsDirectory ? !name.endsWith(".lock") : name === "HEAD";
}

function defaultWatchFactory(
  repoPath: string,
  options: WatchOptions,
  listener: (eventType: string, filename: string | Buffer | null) => void
): RepoWatcherLike {
  if (options.recursive && process.platform === "linux") {
    // Node walks the tree synchronously on Linux; this walks it in the background.
    const ignore = typeof options.ignore === "function" ? options.ignore : undefined;
    return new AsyncRecursiveWatcher(repoPath, {
      ...(options.persistent === undefined ? {} : { persistent: options.persistent }),
      ...(ignore ? { ignore } : {})
    }, listener);
  }
  return watch(repoPath, options, listener);
}

function defaultReadIndexSignature(indexPath: string): string {
  try {
    const { ino, size, mtimeMs, ctimeMs } = statSync(indexPath);
    return `${ino}:${size}:${mtimeMs}:${ctimeMs}`;
  } catch {
    return "missing";
  }
}

async function defaultIsDirectory(absolutePath: string): Promise<boolean> {
  return (await lstat(absolutePath)).isDirectory();
}

function closeWatcher(watcher: RepoWatcherLike): void {
  try {
    watcher.close();
  } catch {
    // A watcher can already be closed after an OS-level error.
  }
}

function normalizeRepoPath(repoPath: string): string | null {
  const trimmedRepoPath = repoPath.trim();
  return trimmedRepoPath ? path.resolve(trimmedRepoPath) : null;
}

function isSameRepoPath(left: string, right: string): boolean {
  return normalizeRepoPath(left)?.toLocaleLowerCase() === normalizeRepoPath(right)?.toLocaleLowerCase();
}

function normalizeWatchPath(filename: string): string {
  return filename.replaceAll("\\", "/");
}

function toIgnoreKey(relativePath: string): string {
  return IGNORE_KEYS_ARE_CASE_INSENSITIVE ? relativePath.toLocaleLowerCase() : relativePath;
}

function hasPathSegment(normalizedLowerPath: string, segment: string): boolean {
  return (
    normalizedLowerPath === segment ||
    normalizedLowerPath.startsWith(`${segment}/`) ||
    normalizedLowerPath.endsWith(`/${segment}`) ||
    normalizedLowerPath.includes(`/${segment}/`)
  );
}

/**
 * The content watcher never walks or reports VCS internals. The metadata
 * watchers (git dir, common dir, refs, worktrees) are authoritative for
 * `.git`; object, index, and log writes from staging must not refresh
 * repository metadata. Lore persists dirty/staged flags into `.lore` on every
 * `lore status --scan`, so its writes would cause a scan -> refresh loop.
 */
function isInternalVcsPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLocaleLowerCase();
  return hasPathSegment(lower, ".git") || hasPathSegment(lower, ".lore");
}

function isIgnoredContentPath(normalizedPath: string, ignoredDirectories: ReadonlySet<string>): boolean {
  if (isInternalVcsPath(normalizedPath)) return true;
  if (!ignoredDirectories.size) return false;
  return isKeyIgnoredBySet(toIgnoreKey(normalizedPath), ignoredDirectories);
}

function isKeyIgnoredBySet(key: string, ignoredDirectories: ReadonlySet<string>): boolean {
  for (let index = key.indexOf("/"); index !== -1; index = key.indexOf("/", index + 1)) {
    if (ignoredDirectories.has(key.slice(0, index))) return true;
  }
  return ignoredDirectories.has(key);
}

function hasIgnoredAncestor(key: string, ignoredDirectories: ReadonlySet<string>): boolean {
  for (let index = key.indexOf("/"); index !== -1; index = key.indexOf("/", index + 1)) {
    if (ignoredDirectories.has(key.slice(0, index))) return true;
  }
  return false;
}

function isEveryKeyCovered(previous: ReadonlySet<string>, next: ReadonlySet<string>): boolean {
  for (const key of previous) {
    if (!isKeyIgnoredBySet(key, next)) return false;
  }
  return true;
}

function isIgnoreRulesPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLocaleLowerCase();
  return lower === ".gitignore" || lower.endsWith("/.gitignore");
}

function createIgnoredDirectoryEntries(directories: readonly string[]): Map<string, string> {
  const entries = new Map<string, string>();
  for (const directory of directories) {
    const normalized = normalizeWatchPath(directory).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (!normalized || normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) continue;
    // Repository actions are read from `.githead` even when it is ignored.
    if (normalized.toLocaleLowerCase().split("/").at(-1) === ".githead") continue;
    const key = toIgnoreKey(normalized);
    if (!entries.has(key)) entries.set(key, normalized);
  }
  return entries;
}

function createIgnoredDirectorySet(directories: readonly string[]): ReadonlySet<string> {
  return new Set(createIgnoredDirectoryEntries(directories).keys());
}

function areSetsEqual(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) if (!right.has(value)) return false;
  return true;
}

function classifyWatchReason(normalizedPath: string | null): RepoChangedReason {
  if (normalizedPath === null) return "filesystem-unknown";
  // Repository actions are displayed from the metadata snapshot, but are
  // resolved again when they run. Force a full snapshot refresh so the
  // command the user sees is always the command the main process resolves.
  return isRepositoryMetadataPath(normalizedPath) ? "filesystem-metadata" : "filesystem";
}
