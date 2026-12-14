import fs from "node:fs/promises";
import { classifyPerformanceCommand, gitSubcommandIndex } from "./instrumentedProcessRunner";
import type { BinaryProcessResult, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { repositoryOperationKey } from "./repositoryOperationCoordinator";

/**
 * Status reads pass `--no-optional-locks`, so Git refreshes stale index stat
 * data only in memory and every later read hashes the same files again. A
 * stale index comes from checkouts that leave racily clean entries and from
 * tools that touch file times.
 *
 * A plain status writes the refreshed stat data back. It refreshes in memory
 * first, then tries index.lock without waiting, and writes only when the
 * on-disk index still matches what it read (`repo_update_index_if_able`). So
 * the lock is held only for the short final write, a concurrent writer wins,
 * and a held lock skips the write while status still exits 0. Untracked
 * files, submodules, and renames add nothing to the refresh, so they are off.
 * Like any index write, the refresh runs a `post-index-change` hook.
 *
 * Git detects that concurrent write by comparing the index's trailing
 * checksum, which is all zeros when `index.skipHash` is on (implied by
 * `feature.manyFiles`, and set by `scalar register`). A refresh could then
 * write its older view over another writer's index, so it is skipped for
 * those repositories, which keep the slower status reads.
 */
export const GIT_INDEX_REFRESH_ARGS = ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all", "--no-renames"] as const;

/**
 * Reads the settings that turn on index.skipHash, as Git resolves them
 * (includes, `-c`). `index.skipHash` overrides `feature.manyFiles`
 * (repo-settings.c), and the last value of each key wins.
 */
export const GIT_INDEX_SKIP_HASH_CONFIG_ARGS = ["config", "--type=bool", "--get-regexp", "^(index\\.skiphash|feature\\.manyfiles)$"] as const;

/** Whether index.skipHash is on, or null when the config could not be read. */
export function indexSkipHashEnabled(result: Pick<ProcessResult, "exitCode" | "stdout">): boolean | null {
  // Exit code 1 with no output: neither key is set.
  if (result.exitCode === 1 && !result.stdout.trim()) return false;
  if (result.exitCode !== 0) return null;
  let skipHash: boolean | undefined;
  let manyFiles = false;
  for (const line of result.stdout.split(/\r?\n/u)) {
    const [key, value] = line.trim().split(/\s+/u);
    if (key === "index.skiphash") skipHash = value === "true";
    else if (key === "feature.manyfiles") manyFiles = value === "true";
  }
  return skipHash ?? manyFiles;
}

/**
 * True when the index file ends in an all-zero checksum, as written with
 * index.skipHash by any writer, or when it cannot be read. The last 20 bytes
 * are zero for both SHA-1 and SHA-256 trailers.
 */
export async function indexChecksumUnusable(indexPath: string): Promise<boolean> {
  let file: fs.FileHandle | undefined;
  try {
    file = await fs.open(indexPath, "r");
    const { size } = await file.stat();
    if (size < 32) return true;
    const trailer = Buffer.alloc(20);
    await file.read(trailer, 0, trailer.length, size - trailer.length);
    return trailer.every((byte) => byte === 0);
  } catch {
    return true;
  } finally {
    await file?.close().catch(() => undefined);
  }
}

/** A repository-wide status read slower than this suggests a stale index. */
export const SLOW_STATUS_READ_MS = 200;
/** Slow status reads trigger at most one refresh per repository per interval. */
export const INDEX_REFRESH_INTERVAL_MS = 30_000;
/**
 * A slow read triggers a refresh only when it is this many times slower than
 * the fastest read since the last refresh. A repository that is slow for
 * another reason, such as many untracked files or a network drive, is then
 * refreshed again only when its reads get markedly slower.
 */
export const INDEX_REFRESH_BASELINE_FACTOR = 1.5;
/**
 * Git compares file times to the index file's time at one-second resolution
 * unless built with USE_NSEC. An index written in the same second as the
 * files stays racily clean, so status keeps hashing them. Waiting this long
 * after the last trigger puts the refreshed index in a later second.
 */
export const INDEX_REFRESH_SETTLE_MS = 1_100;

export interface GitIndexRefreshObserver {
  /** Starts timing a repository-wide status read. Call the result when the read succeeds. */
  statusReadStarted(repoPath: string): () => void;
  /** Reports a Git command that rewrote working-tree files. */
  workingTreeRewritten(repoPath: string): void;
}

export interface GitIndexRefreshSchedulerOptions {
  refresh: (repoPath: string) => Promise<void>;
  now?: () => number;
  settleMs?: number;
  slowStatusReadMs?: number;
  intervalMs?: number;
  baselineFactor?: number;
}

interface RepoIndexRefreshState {
  repoPath: string;
  /** Settling waits out the racy window before the refresh runs. */
  phase: "idle" | "settling" | "running";
  settleTimer: ReturnType<typeof setTimeout> | null;
  /** A rewrite arrived while a refresh was running. */
  rerun: boolean;
  lastStartedAt: number;
  lastFinishedAt: number;
  /** The next status read that starts after a refresh sets the baseline. */
  baselinePending: boolean;
  /** The fastest read since the last refresh; 0 until one is known. */
  baselineMs: number;
}

/**
 * Decides when to write refreshed stat data back to a repository's index:
 * after Githead rewrites working-tree files, and when a full status read is
 * slow. Each refresh waits out the racy window first. One refresh per
 * repository is pending at a time.
 */
export class GitIndexRefreshScheduler implements GitIndexRefreshObserver {
  private readonly states = new Map<string, RepoIndexRefreshState>();
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly slowStatusReadMs: number;
  private readonly intervalMs: number;
  private readonly baselineFactor: number;
  private stopped = false;

  constructor(private readonly options: GitIndexRefreshSchedulerOptions) {
    this.now = options.now ?? performance.now.bind(performance);
    this.settleMs = options.settleMs ?? INDEX_REFRESH_SETTLE_MS;
    this.slowStatusReadMs = options.slowStatusReadMs ?? SLOW_STATUS_READ_MS;
    this.intervalMs = options.intervalMs ?? INDEX_REFRESH_INTERVAL_MS;
    this.baselineFactor = options.baselineFactor ?? INDEX_REFRESH_BASELINE_FACTOR;
  }

  statusReadStarted(repoPath: string): () => void {
    const startedAt = this.now();
    return () => this.statusRead(repoPath, startedAt, this.now());
  }

  workingTreeRewritten(repoPath: string): void {
    const state = this.state(repoPath);
    if (state.phase === "running") {
      // The running refresh may have read the index before this rewrite.
      state.rerun = true;
      return;
    }
    this.settle(state);
  }

  /**
   * Cancels pending refreshes and starts no new ones. A running refresh is
   * left to finish: it has no deadline from the app, and killing Git while it
   * writes the index could leave index.lock behind.
   */
  stop(): void {
    this.stopped = true;
    for (const state of this.states.values()) {
      if (state.settleTimer) clearTimeout(state.settleTimer);
      state.settleTimer = null;
    }
  }

  private statusRead(repoPath: string, startedAt: number, finishedAt: number): void {
    const state = this.state(repoPath);
    // A read that overlapped a refresh says nothing about the refreshed index.
    if (state.phase !== "idle" || startedAt < state.lastFinishedAt) return;
    const durationMs = finishedAt - startedAt;
    if (state.baselinePending) {
      // What a read costs right after a refresh.
      state.baselinePending = false;
      state.baselineMs = durationMs;
      return;
    }
    const baselineMs = state.baselineMs;
    if (baselineMs === 0 || durationMs < baselineMs) state.baselineMs = durationMs;
    if (durationMs < this.slowStatusReadMs || durationMs < baselineMs * this.baselineFactor) return;
    if (finishedAt - state.lastStartedAt < this.intervalMs) return;
    this.settle(state);
  }

  /** Starts or restarts the settle delay before a refresh. */
  private settle(state: RepoIndexRefreshState): void {
    if (this.stopped) return;
    state.phase = "settling";
    if (state.settleTimer) clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = null;
      void this.run(state);
    }, this.settleMs);
    state.settleTimer.unref?.();
  }

  private async run(state: RepoIndexRefreshState): Promise<void> {
    state.phase = "running";
    state.rerun = false;
    state.lastStartedAt = this.now();
    try {
      await this.options.refresh(state.repoPath);
    } catch {
      // Best effort; the next trigger tries again.
    }
    state.phase = "idle";
    state.lastFinishedAt = this.now();
    state.baselinePending = true;
    if (state.rerun) this.settle(state);
  }

  private state(repoPath: string): RepoIndexRefreshState {
    const key = repositoryOperationKey(repoPath);
    let state = this.states.get(key);
    if (!state) {
      state = {
        repoPath,
        phase: "idle",
        settleTimer: null,
        rerun: false,
        lastStartedAt: Number.NEGATIVE_INFINITY,
        lastFinishedAt: Number.NEGATIVE_INFINITY,
        baselinePending: false,
        baselineMs: 0
      };
      this.states.set(key, state);
    }
    return state;
  }
}

const ALWAYS_REWRITING_SUBCOMMANDS = new Set(["am", "cherry-pick", "merge", "pull", "rebase", "revert"]);
const READ_ONLY_STASH_ACTIONS = new Set(["list", "show", "drop", "clear", "create", "store"]);
const RESET_MODES_REWRITING_FILES = new Set(["--hard", "--merge", "--keep"]);
/** Options that create a branch and take its name as their value. */
const BRANCH_CREATE_OPTIONS = new Set(["-c", "-C", "-b", "-B", "--create", "--force-create", "--orphan"]);

/**
 * Names the repository a Git command rewrote working-tree files in, or null.
 * Only `git -C <repo> ...` commands are recognized. Commands that change only
 * refs or index entries, such as `reset --soft`, `restore --staged`, or
 * `switch -c <new>` without a start point, leave file stat data intact.
 */
export function workingTreeRewriteRepoPath(command: string, args: readonly string[], options?: ProcessRunOptions): string | null {
  if (classifyPerformanceCommand(command, args) !== "git") return null;
  // A temporary index (GIT_INDEX_FILE) leaves the repository's index alone.
  if (options?.env?.GIT_INDEX_FILE) return null;
  const repoPath = args[0] === "-C" ? args[1] : undefined;
  if (!repoPath) return null;
  const index = gitSubcommandIndex(args);
  const subcommand = index < 0 ? undefined : args[index];
  if (!subcommand) return null;
  const rest = args.slice(index + 1);
  return rewritesWorkingTree(subcommand, rest) ? repoPath : null;
}

function rewritesWorkingTree(subcommand: string, rest: readonly string[]): boolean {
  if (ALWAYS_REWRITING_SUBCOMMANDS.has(subcommand)) return true;
  switch (subcommand) {
    case "reset":
      return rest.some((argument) => RESET_MODES_REWRITING_FILES.has(argument));
    case "restore":
      // Without --worktree, --staged restores only index entries.
      return !rest.includes("--staged") || rest.includes("--worktree") || rest.includes("-W");
    case "stash":
      return rest[0] === undefined || !READ_ONLY_STASH_ACTIONS.has(rest[0]);
    case "switch":
    case "checkout":
      return !createsBranchAtHead(rest);
    default:
      return false;
  }
}

/** True for `switch -c <new>` or `checkout -b <new>` with no start point. */
function createsBranchAtHead(rest: readonly string[]): boolean {
  let creates = false;
  let positionals = 0;
  for (let index = 0; index < rest.length; index++) {
    const argument = rest[index]!;
    if (argument === "--") {
      positionals += rest.length - index - 1;
      break;
    }
    if (BRANCH_CREATE_OPTIONS.has(argument)) {
      creates = true;
      index++;
      continue;
    }
    if (argument.startsWith("-")) {
      if ([...BRANCH_CREATE_OPTIONS].some((option) => option.startsWith("--") && argument.startsWith(`${option}=`))) creates = true;
      continue;
    }
    positionals++;
  }
  return creates && positionals === 0;
}

/** Reports every completed Git command that rewrote a repository's working tree. */
export function observeWorkingTreeRewrites(runner: ProcessRunner, onRewrite: (repoPath: string) => void): ProcessRunner {
  const note = <T extends ProcessResult | BinaryProcessResult>(command: string, args: readonly string[], options: ProcessRunOptions | undefined, result: T): T => {
    if (result.terminationReason !== "spawnFailed") {
      const repoPath = workingTreeRewriteRepoPath(command, args, options);
      if (repoPath) onRewrite(repoPath);
    }
    return result;
  };
  const runBinary = async (command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }): Promise<BinaryProcessResult> => {
    if (!runner.runBinary) throw new Error("Binary process output is unavailable.");
    return note(command, args, options, await runner.runBinary(command, args, options));
  };
  return {
    run: async (command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> =>
      note(command, args, options, await runner.run(command, args, options)),
    // Resolve on access so capability checks follow the wrapped runner.
    get runBinary() {
      return runner.runBinary ? runBinary : undefined;
    }
  } as ProcessRunner;
}
