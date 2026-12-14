import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ProcessResult, ProcessRunner } from "./processRunner";
import { getRepoPathKey } from "./repoPath";

/** Repositories with fewer reachable commits list history quickly without a graph. */
export const HISTORY_COMMIT_GRAPH_MIN_COMMITS = 5_000;
/** Commits outside the sidecar's coverage before it is rewritten. Uncovered commits are parsed at about 3µs each. */
export const HISTORY_COMMIT_GRAPH_STALE_COMMITS = 2_000;
/** How long a repository found too small waits before it is counted again. */
export const HISTORY_COMMIT_GRAPH_SMALL_RECHECK_MS = 60 * 60_000;
/** Wait after an unsuccessful attempt. Doubles with each consecutive failure. */
export const HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS = 10 * 60_000;
export const HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS = 6 * 60 * 60_000;
/** Sidecar graphs retained on disk; the least recently used are removed first. */
export const HISTORY_COMMIT_GRAPH_MAX_REPOS = 16;
export const HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS = 5 * 60_000;
const CHECK_TIMEOUT_MS = 60_000;
const MAX_TRACKED_REPOS = 256;
const STATE_FILE = "githead-commit-graph.json";
const STATE_VERSION = 1;

export interface HistoryCommitGraphSidecarOptions {
  /** App-owned directory that holds one alternate object directory per repository. */
  rootDir: string;
  /**
   * Runs Git for checks and writes. It must not inherit the cancellation of
   * the history read that scheduled the work.
   */
  runner: ProcessRunner;
  /** Runs checks and writes off the interactive process lane. */
  runInBackground?: <T>(operation: () => Promise<T>) => Promise<T>;
  now?: () => number;
  minCommits?: number;
  staleCommits?: number;
  maxRepos?: number;
}

type EnsureOutcome = "fresh" | "written" | "notNeeded" | "small" | "failed" | "aborted";

interface RepoGraphState {
  /** History tips token last found to need nothing more. */
  settledToken?: string | undefined;
  /** No check before this time, after a failure or a small count. */
  retryAt?: number | undefined;
  failures: number;
  /** True once a read bumped the sidecar's use time this session. */
  touched: boolean;
}

interface PersistedState {
  version: number;
  /** Commits whose ancestry the graph covers. */
  tips: string[];
}

class AbortedError extends Error {}

/**
 * Keeps a commit-graph for large repositories without one, outside the repository.
 *
 * `git log --topo-order` must walk the whole history before it prints the
 * first commit unless Git has generation numbers from a commit-graph. Git
 * reads commit-graphs from alternate object directories too, so the graph is
 * written into an app-owned directory and passed to history reads through
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES`. Nothing under the repository's `.git`
 * changes, so watchers, locks, and user maintenance are unaffected.
 *
 * The graph covers the ancestry of the tips recorded next to it. When the
 * history tips change, the commits outside that ancestry are counted and the
 * graph is rewritten only once there are many. Commit-graph entries are keyed
 * by object id, so a stale graph is still correct: Git parses commits it does
 * not cover.
 */
export class HistoryCommitGraphSidecar {
  private readonly states = new Map<string, RepoGraphState>();
  private running: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly minCommits: number;
  private readonly staleCommits: number;
  private readonly maxRepos: number;

  constructor(private readonly options: HistoryCommitGraphSidecarOptions) {
    this.now = options.now ?? Date.now;
    this.minCommits = options.minCommits ?? HISTORY_COMMIT_GRAPH_MIN_COMMITS;
    this.staleCommits = options.staleCommits ?? HISTORY_COMMIT_GRAPH_STALE_COMMITS;
    this.maxRepos = options.maxRepos ?? HISTORY_COMMIT_GRAPH_MAX_REPOS;
  }

  /** The sidecar object directory for a repository's common Git directory. */
  objectDir(commonDir: string): string {
    return path.join(this.options.rootDir, repoKeyHash(commonDir));
  }

  /** Returns the environment for a history read, with the sidecar graph when one exists. */
  async readEnv(commonDir: string, env: NodeJS.ProcessEnv | undefined): Promise<{ env: NodeJS.ProcessEnv | undefined; usesGraph: boolean }> {
    const objectDir = this.objectDir(commonDir);
    const graphPath = path.join(objectDir, "info", "commit-graph");
    if (!await fileExists(graphPath)) return { env, usesGraph: false };
    const state = this.state(commonDir);
    if (!state.touched) {
      // Eviction keeps the most recently used sidecars; record this use once per session.
      state.touched = true;
      const time = new Date(this.now());
      await fs.utimes(graphPath, time, time).catch(() => undefined);
    }
    return { env: withAlternateObjectDir(env ?? process.env, objectDir), usesGraph: true };
  }

  /** Removes a sidecar that broke a history read. A new one is written only after the failure backoff. */
  async discard(commonDir: string): Promise<void> {
    const state = this.state(commonDir);
    state.settledToken = undefined;
    this.recordFailure(state);
    await fs.rm(this.objectDir(commonDir), { recursive: true, force: true }).catch(() => undefined);
  }

  /**
   * Records the history tips a consistent history read saw. When they differ
   * from the last settled tips, checks in the background whether the
   * repository needs a sidecar or a rewrite. Never throws.
   */
  noteHistory(repoPath: string, commonDir: string, tipsToken: string): void {
    const state = this.state(commonDir);
    if (state.settledToken === tipsToken) return;
    if (state.retryAt !== undefined && this.now() < state.retryAt) return;
    if (this.running) return;

    const check = async () => {
      let outcome: EnsureOutcome;
      try {
        outcome = await this.ensure(repoPath, commonDir);
      } catch (error) {
        outcome = error instanceof AbortedError ? "aborted" : "failed";
      }
      switch (outcome) {
        case "aborted":
          // Interrupted, not refused: the next read checks again.
          return;
        case "failed":
          this.recordFailure(state);
          return;
        case "small":
          state.failures = 0;
          state.settledToken = tipsToken;
          state.retryAt = this.now() + HISTORY_COMMIT_GRAPH_SMALL_RECHECK_MS;
          return;
        default:
          state.failures = 0;
          state.settledToken = tipsToken;
          state.retryAt = undefined;
      }
    };
    const run = this.options.runInBackground ?? ((operation) => operation());
    this.running = run(check).finally(() => {
      this.running = null;
    });
  }

  /** Resolves when the current background check or write, if any, has finished. */
  async whenIdle(): Promise<void> {
    await this.running;
  }

  private async ensure(repoPath: string, commonDir: string): Promise<EnsureOutcome> {
    if (!await this.graphUsable(repoPath, commonDir)) return "notNeeded";

    const objectDir = this.objectDir(commonDir);
    const persisted = await readPersistedState(objectDir);
    if (persisted && await fileExists(path.join(objectDir, "info", "commit-graph"))) {
      const uncovered = await this.countCommits(repoPath, this.staleCommits, persisted.tips);
      if (uncovered === null) return "failed";
      if (uncovered < this.staleCommits) return "fresh";
    } else {
      const total = await this.countCommits(repoPath, this.minCommits, []);
      if (total === null) return "failed";
      if (total < this.minCommits) return "small";
    }
    return await this.write(repoPath, objectDir) ? "written" : "failed";
  }

  /** False when Git would not use a sidecar graph for this repository. */
  private async graphUsable(repoPath: string, commonDir: string): Promise<boolean> {
    const [ownGraph, ownChain, grafts, shallow] = await Promise.all([
      fileExists(path.join(commonDir, "objects", "info", "commit-graph")),
      fileExists(path.join(commonDir, "objects", "info", "commit-graphs", "commit-graph-chain")),
      fileExists(path.join(commonDir, "info", "grafts")),
      fileExists(path.join(commonDir, "shallow"))
    ]);
    // Git reads the repository's own graph first, and ignores commit-graphs in
    // shallow repositories and with grafts or replace refs.
    if (ownGraph || ownChain || grafts || shallow) return false;
    const replaceRefs = await this.git(repoPath, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"], CHECK_TIMEOUT_MS);
    if (replaceRefs.exitCode !== 0) throw new Error("Unable to list replace refs.");
    return replaceRefs.stdout.trim() === "";
  }

  /** Counts commits reachable from all refs and HEAD, excluding the ancestry of `exclude`, up to `limit`. */
  private async countCommits(repoPath: string, limit: number, exclude: readonly string[]): Promise<number | null> {
    const result = await this.git(repoPath, [
      "rev-list",
      "--count",
      `--max-count=${limit}`,
      "--all",
      ...(exclude.length > 0 ? ["--ignore-missing", "--stdin"] : [])
    ], CHECK_TIMEOUT_MS, exclude.length > 0 ? exclude.map((tip) => `^${tip}\n`).join("") : undefined);
    const count = Number.parseInt(result.stdout.trim(), 10);
    return result.exitCode === 0 && Number.isFinite(count) ? count : null;
  }

  private async write(repoPath: string, objectDir: string): Promise<boolean> {
    // The graph covers exactly the ancestry of the tips recorded with it.
    const tipsResult = await this.git(repoPath, ["rev-list", "--no-walk", "--all"], CHECK_TIMEOUT_MS);
    if (tipsResult.exitCode !== 0) return false;
    const tips = tipsResult.stdout.split(/\r?\n/).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
    if (tips.length === 0) return false;

    const infoDir = path.join(objectDir, "info");
    await fs.mkdir(infoDir, { recursive: true });
    await removeStaleLock(path.join(infoDir, "commit-graph.lock"), this.now());
    const result = await this.git(repoPath, [
      "-c",
      "core.commitGraph=true",
      "commit-graph",
      "write",
      "--stdin-commits",
      "--no-progress",
      "--object-dir",
      objectDir
    ], HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS, `${tips.join("\n")}\n`, objectDir);
    if (result.exitCode !== 0) return false;
    // Git exits cleanly without writing when graphs are unsupported for the repository.
    if (!await fileExists(path.join(infoDir, "commit-graph"))) return false;
    const statePath = path.join(objectDir, STATE_FILE);
    const temporary = `${statePath}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify({ version: STATE_VERSION, tips } satisfies PersistedState));
    await fs.rename(temporary, statePath);
    await this.prune(objectDir).catch(() => undefined);
    return true;
  }

  private async git(repoPath: string, args: string[], timeoutMs: number, stdin?: string, objectDir?: string): Promise<ProcessResult> {
    const result = await this.options.runner.run("git", ["-C", repoPath, ...args], {
      env: {
        ...(objectDir ? withAlternateObjectDir(process.env, objectDir) : process.env),
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0"
      },
      timeoutMs,
      maxOutputBytes: 16 * 1024 * 1024,
      ...(stdin === undefined ? {} : { stdin })
    });
    if (result.terminationReason === "aborted") throw new AbortedError();
    const complete = (result.terminationReason ?? "exited") === "exited" && !result.exceededLimit;
    return complete ? result : { ...result, exitCode: result.exitCode || 1 };
  }

  /** Removes the least recently used sidecars beyond the retention limit. */
  private async prune(keep: string): Promise<void> {
    const entries = (await fs.readdir(this.options.rootDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    if (entries.length <= this.maxRepos) return;
    const dirs = await Promise.all(entries.map(async (entry) => {
      const dir = path.join(this.options.rootDir, entry.name);
      const stat = await fs.stat(path.join(dir, "info", "commit-graph")).catch(() => null);
      return { dir, mtimeMs: stat?.mtimeMs ?? 0 };
    }));
    dirs.sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const { dir } of dirs.slice(this.maxRepos)) {
      if (dir === keep) continue;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private recordFailure(state: RepoGraphState): void {
    state.failures = Math.min(state.failures + 1, 16);
    state.retryAt = this.now() + Math.min(HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS * 2 ** (state.failures - 1), HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS);
  }

  private state(commonDir: string): RepoGraphState {
    const key = stateKey(commonDir);
    const state = this.states.get(key) ?? { failures: 0, touched: false };
    this.states.delete(key);
    this.states.set(key, state);
    while (this.states.size > MAX_TRACKED_REPOS) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
    return state;
  }
}

/** Adds an alternate object directory, keeping any the environment already names. */
export function withAlternateObjectDir(env: NodeJS.ProcessEnv, objectDir: string): NodeJS.ProcessEnv {
  const quoted = quoteAlternatePath(objectDir);
  const existing = env.GIT_ALTERNATE_OBJECT_DIRECTORIES;
  return {
    ...env,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: existing ? `${existing}${path.delimiter}${quoted}` : quoted
  };
}

// Git splits the variable on the path delimiter unless an entry is C-quoted.
function quoteAlternatePath(value: string): string {
  if (!value.includes(path.delimiter) && !value.startsWith("\"")) return value;
  return `"${value.replace(/[\\"]/g, (match) => `\\${match}`)}"`;
}

function stateKey(commonDir: string): string {
  return getRepoPathKey(path.resolve(commonDir));
}

function repoKeyHash(commonDir: string): string {
  return createHash("sha256").update(stateKey(commonDir)).digest("hex").slice(0, 32);
}

async function readPersistedState(objectDir: string): Promise<PersistedState | null> {
  try {
    const value = JSON.parse(await fs.readFile(path.join(objectDir, STATE_FILE), "utf8")) as Partial<PersistedState>;
    if (value.version !== STATE_VERSION || !Array.isArray(value.tips) || value.tips.length === 0) return null;
    return value.tips.every((tip) => typeof tip === "string" && /^[0-9a-f]{40,64}$/.test(tip))
      ? { version: STATE_VERSION, tips: value.tips }
      : null;
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

// A lock left by an interrupted write would block every later write.
async function removeStaleLock(lockPath: string, now: number): Promise<void> {
  const stat = await fs.stat(lockPath).catch(() => null);
  if (stat && now - stat.mtimeMs > HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS) {
    await fs.rm(lockPath, { force: true });
  }
}
