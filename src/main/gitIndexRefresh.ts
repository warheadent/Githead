import { classifyPerformanceCommand, gitSubcommandIndex } from "./instrumentedProcessRunner";
import type { BinaryProcessResult, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { repositoryOperationKey } from "./repositoryOperationCoordinator";

/**
 * Status reads pass `--no-optional-locks`, so Git refreshes stale index stat
 * data only in memory and every later read hashes the same files again. A
 * stale index comes from checkouts that leave racily clean entries and from
 * tools that touch file times. This refresh writes the stat data back once.
 * `-q` and `--unmerged` keep it going past modified and conflicted entries.
 */
export const GIT_INDEX_REFRESH_ARGS = ["update-index", "-q", "--ignore-submodules", "--unmerged", "--refresh"] as const;

/** A repository-wide status read slower than this suggests a stale index. */
export const SLOW_STATUS_READ_MS = 200;
/** Slow status reads trigger at most one refresh per repository per interval. */
export const MIN_INDEX_REFRESH_INTERVAL_MS = 30_000;
/** The interval doubles up to this while refreshes do not make reads fast. */
export const MAX_INDEX_REFRESH_INTERVAL_MS = 10 * 60_000;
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
  /** Reports a Git command that rewrote working-tree files or the index. */
  workingTreeRewritten(repoPath: string): void;
}

export interface GitIndexRefreshSchedulerOptions {
  /**
   * Runs one refresh. Call `onStart` when the refresh process starts; the
   * promise settles once it has finished or was skipped.
   */
  refresh: (repoPath: string, onStart: () => void) => Promise<void>;
  now?: () => number;
  settleMs?: number;
  slowStatusReadMs?: number;
  minIntervalMs?: number;
  maxIntervalMs?: number;
}

interface RepoIndexRefreshState {
  repoPath: string;
  /** Settling waits out the racy window; queued waits for Githead operations. */
  phase: "idle" | "settling" | "queued" | "running";
  settleTimer: ReturnType<typeof setTimeout> | null;
  /** A rewrite arrived after the refresh left the settling phase. */
  rerun: boolean;
  lastStartedAt: number;
  lastFinishedAt: number;
  intervalMs: number;
  /** The next status read that starts after a refresh shows whether it helped. */
  evaluatePending: boolean;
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
  private readonly minIntervalMs: number;
  private readonly maxIntervalMs: number;

  constructor(private readonly options: GitIndexRefreshSchedulerOptions) {
    this.now = options.now ?? performance.now.bind(performance);
    this.settleMs = options.settleMs ?? INDEX_REFRESH_SETTLE_MS;
    this.slowStatusReadMs = options.slowStatusReadMs ?? SLOW_STATUS_READ_MS;
    this.minIntervalMs = options.minIntervalMs ?? MIN_INDEX_REFRESH_INTERVAL_MS;
    this.maxIntervalMs = options.maxIntervalMs ?? MAX_INDEX_REFRESH_INTERVAL_MS;
  }

  statusReadStarted(repoPath: string): () => void {
    const startedAt = this.now();
    return () => this.statusRead(repoPath, startedAt, this.now());
  }

  workingTreeRewritten(repoPath: string): void {
    const state = this.state(repoPath);
    if (state.phase === "idle" || state.phase === "settling") {
      this.settle(state);
      return;
    }
    // The pending refresh can start right after this rewrite, inside its
    // racy window, so run once more after it.
    state.rerun = true;
  }

  private statusRead(repoPath: string, startedAt: number, finishedAt: number): void {
    const state = this.state(repoPath);
    // A read that overlapped a refresh says nothing about the refreshed index.
    if (state.phase !== "idle" || startedAt < state.lastFinishedAt) return;
    const slow = finishedAt - startedAt >= this.slowStatusReadMs;
    if (state.evaluatePending) {
      state.evaluatePending = false;
      // Back off when a refresh did not help, for example when many untracked
      // files or a slow disk make every read slow.
      state.intervalMs = slow ? Math.min(state.intervalMs * 2, this.maxIntervalMs) : this.minIntervalMs;
    } else if (!slow) {
      state.intervalMs = this.minIntervalMs;
    }
    if (!slow || finishedAt - state.lastStartedAt < state.intervalMs) return;
    this.settle(state);
  }

  /** Starts or restarts the settle delay before a refresh. */
  private settle(state: RepoIndexRefreshState): void {
    state.phase = "settling";
    if (state.settleTimer) clearTimeout(state.settleTimer);
    state.settleTimer = setTimeout(() => {
      state.settleTimer = null;
      this.start(state);
    }, this.settleMs);
    state.settleTimer.unref?.();
  }

  private start(state: RepoIndexRefreshState): void {
    state.phase = "queued";
    state.rerun = false;
    const onStart = () => {
      state.phase = "running";
      state.lastStartedAt = this.now();
    };
    void Promise.resolve()
      .then(() => this.options.refresh(state.repoPath, onStart))
      .catch(() => undefined)
      .then(() => {
        state.phase = "idle";
        state.lastFinishedAt = this.now();
        state.evaluatePending = true;
        if (state.rerun) this.settle(state);
      });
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
        intervalMs: this.minIntervalMs,
        evaluatePending: false
      };
      this.states.set(key, state);
    }
    return state;
  }
}

const REWRITING_SUBCOMMANDS = new Set([
  "am", "checkout", "cherry-pick", "merge", "pull", "rebase", "reset", "restore", "revert", "stash", "switch"
]);
const READ_ONLY_STASH_ACTIONS = new Set(["list", "show", "drop", "clear", "create", "store"]);

/**
 * Names the repository a Git command rewrote working-tree files or index
 * entries in, or null. Only `git -C <repo> ...` commands are recognized.
 */
export function workingTreeRewriteRepoPath(command: string, args: readonly string[], options?: ProcessRunOptions): string | null {
  if (classifyPerformanceCommand(command, args) !== "git") return null;
  // A temporary index (GIT_INDEX_FILE) leaves the repository's index alone.
  if (options?.env?.GIT_INDEX_FILE) return null;
  const repoPath = args[0] === "-C" ? args[1] : undefined;
  if (!repoPath) return null;
  const index = gitSubcommandIndex(args);
  const subcommand = index < 0 ? undefined : args[index];
  if (!subcommand || !REWRITING_SUBCOMMANDS.has(subcommand)) return null;
  const rest = args.slice(index + 1);
  if (subcommand === "reset" && rest.includes("--soft")) return null;
  if (subcommand === "stash" && rest[0] !== undefined && READ_ONLY_STASH_ACTIONS.has(rest[0])) return null;
  return repoPath;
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
