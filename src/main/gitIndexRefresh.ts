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
 */
export const GIT_INDEX_REFRESH_ARGS = ["status", "--porcelain", "--untracked-files=no", "--ignore-submodules=all", "--no-renames"] as const;

/** A repository-wide status read slower than this suggests a stale index. */
export const SLOW_STATUS_READ_MS = 200;
/** Slow status reads trigger at most one refresh per repository per interval. */
export const INDEX_REFRESH_INTERVAL_MS = 30_000;
/**
 * After this many refreshes in a row that did not make reads fast, the
 * repository is slow for another reason, such as many untracked files or a
 * network drive. Slow reads stop triggering refreshes until a rewrite.
 */
export const MAX_UNHELPFUL_INDEX_REFRESHES = 3;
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

/** "busy" means a Githead operation holds the worktree; the refresh is retried later. */
export type GitIndexRefreshOutcome = "refreshed" | "busy";

export interface GitIndexRefreshSchedulerOptions {
  refresh: (repoPath: string) => Promise<GitIndexRefreshOutcome>;
  now?: () => number;
  settleMs?: number;
  slowStatusReadMs?: number;
  intervalMs?: number;
  maxUnhelpfulRefreshes?: number;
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
  /** The next status read that starts after a refresh shows whether it helped. */
  evaluatePending: boolean;
  unhelpfulRefreshes: number;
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
  private readonly maxUnhelpfulRefreshes: number;
  private stopped = false;

  constructor(private readonly options: GitIndexRefreshSchedulerOptions) {
    this.now = options.now ?? performance.now.bind(performance);
    this.settleMs = options.settleMs ?? INDEX_REFRESH_SETTLE_MS;
    this.slowStatusReadMs = options.slowStatusReadMs ?? SLOW_STATUS_READ_MS;
    this.intervalMs = options.intervalMs ?? INDEX_REFRESH_INTERVAL_MS;
    this.maxUnhelpfulRefreshes = options.maxUnhelpfulRefreshes ?? MAX_UNHELPFUL_INDEX_REFRESHES;
  }

  statusReadStarted(repoPath: string): () => void {
    const startedAt = this.now();
    return () => this.statusRead(repoPath, startedAt, this.now());
  }

  workingTreeRewritten(repoPath: string): void {
    const state = this.state(repoPath);
    state.unhelpfulRefreshes = 0;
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
    const slow = finishedAt - startedAt >= this.slowStatusReadMs;
    if (state.evaluatePending) {
      state.evaluatePending = false;
      state.unhelpfulRefreshes = slow ? state.unhelpfulRefreshes + 1 : 0;
    } else if (!slow) {
      state.unhelpfulRefreshes = 0;
    }
    if (!slow || state.unhelpfulRefreshes >= this.maxUnhelpfulRefreshes) return;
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
    const startedAt = this.now();
    let outcome: GitIndexRefreshOutcome | "failed";
    try {
      outcome = await this.options.refresh(state.repoPath);
    } catch {
      outcome = "failed";
    }
    state.phase = "idle";
    if (outcome === "busy") {
      // Retry once the operation is done; its own rewrites restart the delay.
      this.settle(state);
      return;
    }
    state.lastStartedAt = startedAt;
    state.lastFinishedAt = this.now();
    state.evaluatePending = true;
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
        evaluatePending: false,
        unhelpfulRefreshes: 0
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
