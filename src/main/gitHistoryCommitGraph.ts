import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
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
const BACKOFF_FILE = "githead-backoff.json";
const STATE_VERSION = 1;
const HASH_READ_CHUNK_BYTES = 1024 * 1024;
const DISCARDED_SUFFIX = ".discarded-";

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

export type EnsureOutcome = "fresh" | "written" | "notNeeded" | "small" | "failed" | "aborted";
type GraphCheck = "ok" | "corrupt" | "changed";

/**
 * Git's report of a commit-graph it could not use, as in "error: commit-graph
 * signature ... does not match" or "error: improper chunk offset(s) ...".
 * Matched in English only: the history read keeps the user's locale because
 * relative dates are localized, so translated messages go undetected here
 * (the sidecar's checksum check still catches damaged files).
 */
const MALFORMED_COMMIT_GRAPH_WARNING = /^(?:error|warning|fatal): (?:.*commit-graph|improper chunk offset)/m;

interface GraphVerification {
  /** Identity of the file that was checked: inode, size, and mtime. */
  stamp: string;
  result: Promise<GraphCheck>;
}

interface RepoGraphState {
  /** History tips token last found to need nothing more. */
  settledToken?: string | undefined;
  /** True when the settled state relies on a sidecar graph existing. */
  settledWithGraph?: boolean | undefined;
  /** Why the last check found the sidecar not needed. */
  notNeededReason?: string | undefined;
  /** No check before this time, after a failure or a small count. */
  retryAt?: number | undefined;
  failures: number;
  /** True once the backoff saved by an earlier session was read. */
  backoffLoaded: boolean;
  /** True once a read recorded the sidecar's use this session. */
  touched: boolean;
  /** Set when a sidecar broke a read and could not be removed; unused until rewritten. */
  quarantined: boolean;
  verification?: GraphVerification | undefined;
  lastCheck?: SidecarCheckReport | undefined;
}

export interface SidecarCheckFailure {
  /** The Git command or step that failed. */
  step: string;
  exitCode: number | null;
  stderr: string;
}

export interface SidecarCheckReport {
  outcome: EnsureOutcome;
  failure?: SidecarCheckFailure;
  /** Which check made the sidecar unnecessary, for "notNeeded". */
  reason?: string;
}

interface PersistedState {
  version: number;
  /** Commits whose ancestry the graph covers. */
  tips: string[];
}

interface PersistedBackoff {
  version: number;
  failures: number;
  retryAt: number;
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
 * not cover. A damaged graph is not: Git does not verify the trailing
 * checksum on read and can list wrong parents, so every graph file is
 * checksummed here before its first use.
 */
export class HistoryCommitGraphSidecar {
  private readonly states = new Map<string, RepoGraphState>();
  private readonly canonicalPaths = new Map<string, string>();
  /** The failing step of the check in progress; checks run one at a time. */
  private checkFailure: SidecarCheckFailure | undefined;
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

  /**
   * The sidecar object directory for a repository's common Git directory.
   * Keyed by the canonical path, so every spelling of one repository shares
   * a sidecar: Git for Windows reports long paths (it resolves the working
   * directory with GetFinalPathNameByHandleW) while the same folder can also
   * be reached through an 8.3 short name, a junction, or different case.
   */
  async objectDir(commonDir: string): Promise<string> {
    return path.join(this.options.rootDir, repoKeyHash(await this.canonicalPath(commonDir)));
  }

  /** The last background check's outcome and the Git step that failed, if any. For diagnostics and tests. */
  lastCheck(commonDir: string): SidecarCheckReport | undefined {
    return this.states.get(stateKey(commonDir))?.lastCheck;
  }

  /** Returns the environment for a history read, with the sidecar graph when it exists and its checksum holds. */
  async readEnv(commonDir: string, env: NodeJS.ProcessEnv | undefined): Promise<{ env: NodeJS.ProcessEnv | undefined; usesGraph: boolean }> {
    const without = { env, usesGraph: false };
    const objectDir = await this.objectDir(commonDir);
    const graphPath = path.join(objectDir, "info", "commit-graph");
    const stat = await fileStat(graphPath);
    if (!stat) {
      const state = this.states.get(stateKey(commonDir));
      if (state?.settledWithGraph) {
        // Evicted by another repository's write, or removed from outside:
        // let the next history read check this repository again.
        state.settledToken = undefined;
        state.settledWithGraph = false;
      }
      return without;
    }
    const state = this.state(commonDir);
    if (state.quarantined) return without;
    // Checked once per file identity. Hashing reads asynchronously in 1 MB
    // chunks (about 4 ms for 6 MB, 80 ms for 128 MB), far below the no-graph
    // walk it saves, so even the largest graphs are worth waiting for.
    const check = await this.verify(state, graphPath, stat).result;
    if (check === "corrupt") {
      // Damaged on disk, not rejected by Git: drop it without backing off so
      // the next background check writes a new one right away.
      state.settledToken = undefined;
      state.verification = undefined;
      state.quarantined = !await removeSidecarGraph(objectDir);
      return without;
    }
    if (check !== "ok") return without;
    if (!state.touched) {
      // Eviction keeps the most recently used sidecars; record this use once per session.
      state.touched = true;
      const time = new Date(this.now());
      await fs.utimes(path.join(objectDir, STATE_FILE), time, time).catch(() => undefined);
    }
    return { env: withAlternateObjectDir(env ?? process.env, objectDir), usesGraph: true };
  }

  /**
   * Runs a Git read with the sidecar graph when a sound one exists. Reads again
   * without it when Git fails because of it. Never writes a graph.
   */
  async read(
    commonDir: string,
    env: NodeJS.ProcessEnv | undefined,
    run: (env: NodeJS.ProcessEnv | undefined) => Promise<ProcessResult>
  ): Promise<ProcessResult> {
    const graph = await this.readEnv(commonDir, env);
    const result = await run(graph.env);
    if (!graph.usesGraph) return result;
    const exitedWithError = result.exitCode !== 0 && !result.exceededLimit
      && (result.terminationReason ?? "exited") === "exited";
    if (exitedWithError) {
      // The sidecar passed its checksum, but Git still failed while using
      // it. Retry once without it and drop it if that succeeds. Timeouts,
      // cancellation, and output limits say nothing about the graph.
      const retry = await run(env);
      if (!isFailedRead(retry)) {
        await this.discard(commonDir);
        return retry;
      }
    } else if (!isFailedRead(result) && MALFORMED_COMMIT_GRAPH_WARNING.test(result.stderr)) {
      // Git reported a malformed graph and read without it; the output is fine.
      await this.discard(commonDir);
    }
    return result;
  }

  /**
   * Removes a sidecar that passed its checksum but that Git rejected, and
   * backs off before writing a new one: rewriting would likely produce the
   * same file. If the graph cannot be removed, for example while another
   * process maps it on Windows, the sidecar stays unused this session.
   * Never throws.
   */
  async discard(commonDir: string): Promise<void> {
    const state = this.state(commonDir);
    state.settledToken = undefined;
    state.verification = undefined;
    const objectDir = await this.objectDir(commonDir);
    // Continue an earlier session's failure count instead of restarting it.
    await this.loadBackoff(state, objectDir);
    state.quarantined = !await removeSidecarGraph(objectDir);
    await this.recordFailure(state, objectDir);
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
      this.checkFailure = undefined;
      const objectDir = await this.objectDir(commonDir);
      // An earlier session's attempts kept failing; keep waiting.
      await this.loadBackoff(state, objectDir);
      if (state.retryAt !== undefined && this.now() < state.retryAt) return;
      let outcome: EnsureOutcome;
      state.notNeededReason = undefined;
      try {
        outcome = await this.ensure(repoPath, commonDir, state);
      } catch (error) {
        outcome = error instanceof AbortedError ? "aborted" : "failed";
        if (outcome === "failed") this.checkFailure ??= { step: "check", exitCode: null, stderr: error instanceof Error ? error.message : String(error) };
      }
      state.lastCheck = {
        outcome,
        ...(this.checkFailure && outcome !== "notNeeded" ? { failure: this.checkFailure } : {}),
        ...(outcome === "notNeeded" && state.notNeededReason ? { reason: state.notNeededReason } : {})
      };
      switch (outcome) {
        case "aborted":
          // Interrupted, not refused: the next read checks again.
          return;
        case "failed":
          await this.recordFailure(state, objectDir);
          return;
        case "small":
          await this.clearFailures(state, objectDir);
          state.settledToken = tipsToken;
          state.settledWithGraph = false;
          state.retryAt = this.now() + HISTORY_COMMIT_GRAPH_SMALL_RECHECK_MS;
          return;
        default:
          await this.clearFailures(state, objectDir);
          state.settledToken = tipsToken;
          state.settledWithGraph = outcome === "fresh" || outcome === "written";
          state.retryAt = undefined;
      }
    };
    const run = this.options.runInBackground ?? ((operation) => operation());
    this.running = run(check).catch(() => undefined).finally(() => {
      this.running = null;
    });
  }

  /** Resolves when the current background check or write, if any, has finished. */
  async whenIdle(): Promise<void> {
    await this.running;
  }

  private async ensure(repoPath: string, commonDir: string, state: RepoGraphState): Promise<EnsureOutcome> {
    const unusable = await this.sidecarUnusableReason(repoPath, commonDir);
    if (unusable !== null) {
      state.notNeededReason = unusable;
      // Git would never read it, so stop checksumming it every session.
      if (state.verification || state.quarantined || await fileExists(path.join(await this.objectDir(commonDir), "info", "commit-graph"))) {
        state.verification = undefined;
        state.quarantined = !await removeSidecarGraph(await this.objectDir(commonDir));
      }
      return "notNeeded";
    }

    const objectDir = await this.objectDir(commonDir);
    const graphPath = path.join(objectDir, "info", "commit-graph");
    const [persisted, stat] = await Promise.all([readPersistedState(objectDir), fileStat(graphPath)]);
    let graphCheck: GraphCheck | null = null;
    if (stat && !state.quarantined) {
      graphCheck = await this.verify(state, graphPath, stat).result;
      if (graphCheck === "changed") return "aborted";
    }
    if (persisted && graphCheck === "ok") {
      // Counting through the graph keeps this fast when refs point at old commits.
      const uncovered = await this.countCommits(repoPath, this.staleCommits, persisted.tips, objectDir);
      if (uncovered === null) return "failed";
      if (uncovered < this.staleCommits) return "fresh";
    } else if (graphCheck !== "corrupt") {
      const total = await this.countCommits(repoPath, this.minCommits, [], null);
      if (total === null) return "failed";
      if (total < this.minCommits) return "small";
    }
    // Git reads the existing graph while writing the next one (`--object-dir`
    // must name an alternate), so anything not verified is removed first.
    const keepOldGraph = graphCheck === "ok";
    return await this.write(repoPath, commonDir, state, keepOldGraph) ? "written" : "failed";
  }

  /**
   * Why Git would not use a sidecar graph for this repository, or null when
   * it would. Git reads the repository's own graph first (Git 2.56 and later
   * write one during automatic maintenance after commits and merges), and
   * ignores commit-graphs in shallow repositories and with grafts or replace
   * refs.
   */
  private async sidecarUnusableReason(repoPath: string, commonDir: string): Promise<string | null> {
    const checks: Array<[string, string]> = [
      ["repository has its own commit-graph", path.join(commonDir, "objects", "info", "commit-graph")],
      ["repository has its own commit-graph chain", path.join(commonDir, "objects", "info", "commit-graphs", "commit-graph-chain")],
      ["repository has grafts", path.join(commonDir, "info", "grafts")],
      ["repository is shallow", path.join(commonDir, "shallow")]
    ];
    const present = await Promise.all(checks.map(([, filePath]) => fileExists(filePath)));
    const index = present.indexOf(true);
    if (index !== -1) return `${checks[index]![0]}: ${checks[index]![1]}`;
    const replaceRefs = await this.git(repoPath, ["for-each-ref", "--count=1", "--format=%(refname)", "refs/replace/"], CHECK_TIMEOUT_MS);
    if (replaceRefs.exitCode !== 0) throw new Error("Unable to list replace refs.");
    const replaceRef = replaceRefs.stdout.trim();
    return replaceRef ? `repository has replace refs: ${replaceRef}` : null;
  }

  /** Counts commits reachable from all refs and HEAD, excluding the ancestry of `exclude`, up to `limit`. */
  private async countCommits(repoPath: string, limit: number, exclude: readonly string[], objectDir: string | null): Promise<number | null> {
    const result = await this.git(repoPath, [
      "rev-list",
      "--count",
      `--max-count=${limit}`,
      "--all",
      ...(exclude.length > 0 ? ["--ignore-missing", "--stdin"] : [])
    ], CHECK_TIMEOUT_MS, exclude.length > 0 ? exclude.map((tip) => `^${tip}\n`).join("") : undefined, objectDir);
    const count = Number.parseInt(result.stdout.trim(), 10);
    return result.exitCode === 0 && Number.isFinite(count) ? count : null;
  }

  private async write(repoPath: string, commonDir: string, state: RepoGraphState, keepOldGraph: boolean): Promise<boolean> {
    // The graph covers exactly the ancestry of the tips recorded with it.
    const tipsResult = await this.git(repoPath, ["rev-list", "--no-walk", "--all"], CHECK_TIMEOUT_MS);
    if (tipsResult.exitCode !== 0) return false;
    const tips = tipsResult.stdout.split(/\r?\n/).filter((line) => /^[0-9a-f]{40,64}$/.test(line));
    if (tips.length === 0) return false;

    const objectDir = await this.objectDir(commonDir);
    const infoDir = path.join(objectDir, "info");
    const graphPath = path.join(infoDir, "commit-graph");
    if (!keepOldGraph) {
      state.verification = undefined;
      await fs.rm(path.join(objectDir, STATE_FILE), { force: true });
      await fs.rm(graphPath, { force: true, maxRetries: 3, retryDelay: 100 });
    }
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
    const stat = await fileStat(graphPath);
    if (!stat) {
      this.checkFailure = { step: "commit-graph write: no graph written", exitCode: 0, stderr: result.stderr };
      return false;
    }
    // Check the new file now, in the background, so the next read need not.
    if (await this.verify(state, graphPath, stat).result !== "ok") {
      this.checkFailure = { step: "commit-graph write: checksum mismatch", exitCode: 0, stderr: result.stderr };
      return false;
    }
    await writeJsonAtomic(path.join(objectDir, STATE_FILE), { version: STATE_VERSION, tips } satisfies PersistedState);
    state.quarantined = false;
    await removeDiscardedGraphs(infoDir);
    await this.prune(objectDir).catch(() => undefined);
    return true;
  }

  private async git(repoPath: string, args: string[], timeoutMs: number, stdin?: string, objectDir?: string | null): Promise<ProcessResult> {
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
    if (!complete || result.exitCode !== 0) {
      this.checkFailure = {
        step: args.filter((arg) => !arg.startsWith("-") && arg !== "core.commitGraph=true").slice(0, 2).join(" "),
        exitCode: result.exitCode,
        stderr: (result.stderr || result.error || result.terminationReason || "").trim().slice(0, 2000)
      };
    }
    return complete ? result : { ...result, exitCode: result.exitCode || 1 };
  }

  private async canonicalPath(commonDir: string): Promise<string> {
    const key = stateKey(commonDir);
    const cached = this.canonicalPaths.get(key);
    if (cached !== undefined) return cached;
    try {
      const resolved = path.resolve(await fs.realpath(commonDir));
      this.canonicalPaths.set(key, resolved);
      while (this.canonicalPaths.size > MAX_TRACKED_REPOS) {
        const oldest = this.canonicalPaths.keys().next().value;
        if (oldest === undefined) break;
        this.canonicalPaths.delete(oldest);
      }
      return resolved;
    } catch {
      // Unresolvable for now (for example, removed); do not remember it.
      return path.resolve(commonDir);
    }
  }

  /** Checksums a graph file once per file identity. */
  private verify(state: RepoGraphState, graphPath: string, stat: Stats): GraphVerification {
    const stamp = fileStamp(stat);
    if (state.verification?.stamp === stamp) return state.verification;
    const verification: GraphVerification = {
      stamp,
      result: verifyCommitGraphFile(graphPath, stamp).then((check) => {
        // A file replaced while it was read is checked again next time.
        if (check === "changed" && state.verification === verification) state.verification = undefined;
        return check;
      })
    };
    state.verification = verification;
    return verification;
  }

  /** Removes the least recently used sidecars beyond the retention limit. */
  private async prune(keep: string): Promise<void> {
    const entries = (await fs.readdir(this.options.rootDir, { withFileTypes: true })).filter((entry) => entry.isDirectory());
    if (entries.length <= this.maxRepos) return;
    const dirs = await Promise.all(entries.map(async (entry) => {
      const dir = path.join(this.options.rootDir, entry.name);
      // Reads bump the state file's time; it is written after the graph.
      const stat = await fileStat(path.join(dir, STATE_FILE)) ?? await fileStat(path.join(dir, "info", "commit-graph"));
      return { dir, mtimeMs: stat?.mtimeMs ?? 0 };
    }));
    dirs.sort((left, right) => right.mtimeMs - left.mtimeMs);
    for (const { dir } of dirs.slice(this.maxRepos)) {
      if (dir === keep) continue;
      await fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => undefined);
    }
  }

  /** Applies the backoff an earlier session saved, once per session. */
  private async loadBackoff(state: RepoGraphState, objectDir: string): Promise<void> {
    if (state.backoffLoaded) return;
    state.backoffLoaded = true;
    const backoff = await readPersistedBackoff(objectDir);
    if (!backoff || backoff.retryAt <= this.now()) return;
    state.failures = Math.max(state.failures, backoff.failures);
    // A clock change or a damaged file must not disable the sidecar indefinitely.
    state.retryAt = Math.min(backoff.retryAt, this.now() + HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS);
  }

  /** Backs off and saves the wait so a restart does not retry a failing repository at once. */
  private async recordFailure(state: RepoGraphState, objectDir: string): Promise<void> {
    state.failures = Math.min(state.failures + 1, 16);
    state.retryAt = this.now() + Math.min(HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS * 2 ** (state.failures - 1), HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS);
    state.backoffLoaded = true;
    try {
      await fs.mkdir(objectDir, { recursive: true });
      await writeJsonAtomic(path.join(objectDir, BACKOFF_FILE), { version: STATE_VERSION, failures: state.failures, retryAt: state.retryAt } satisfies PersistedBackoff);
    } catch {
      // The in-memory backoff still applies this session.
    }
  }

  private async clearFailures(state: RepoGraphState, objectDir: string): Promise<void> {
    state.failures = 0;
    await fs.rm(path.join(objectDir, BACKOFF_FILE), { force: true }).catch(() => undefined);
  }

  private state(commonDir: string): RepoGraphState {
    const key = stateKey(commonDir);
    const state = this.states.get(key) ?? { failures: 0, backoffLoaded: false, touched: false, quarantined: false };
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

export function isFailedRead(output: ProcessResult): boolean {
  return output.exitCode !== 0 || output.exceededLimit === true
    || (output.terminationReason !== undefined && output.terminationReason !== "exited");
}

/**
 * Checks a commit-graph file's trailing checksum: the SHA-1 or SHA-256 (as
 * the header names) of everything before it. Reads through one handle, so a
 * file replaced meanwhile reports "changed" instead of a false mismatch.
 */
export async function verifyCommitGraphFile(graphPath: string, expectedStamp?: string): Promise<GraphCheck> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(graphPath, "r");
  } catch {
    return "changed";
  }
  try {
    const stat = await handle.stat();
    if (expectedStamp !== undefined && fileStamp(stat) !== expectedStamp) return "changed";
    const header = Buffer.alloc(8);
    await handle.read(header, 0, 8, 0);
    const algorithm = header[5] === 1 ? "sha1" : header[5] === 2 ? "sha256" : null;
    const hashLength = algorithm === "sha1" ? 20 : 32;
    // Header, the chunk table's terminating entry, and the trailer at least.
    if (header.toString("latin1", 0, 4) !== "CGPH" || header[4] !== 1 || algorithm === null || stat.size < 8 + 12 + hashLength) {
      return "corrupt";
    }
    const hash = createHash(algorithm);
    const bodyLength = stat.size - hashLength;
    const buffer = Buffer.alloc(Math.min(HASH_READ_CHUNK_BYTES, bodyLength));
    for (let position = 0; position < bodyLength;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bodyLength - position), position);
      if (bytesRead === 0) return "corrupt";
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
    }
    const trailer = Buffer.alloc(hashLength);
    const { bytesRead } = await handle.read(trailer, 0, hashLength, bodyLength);
    return bytesRead === hashLength && hash.digest().equals(trailer) ? "ok" : "corrupt";
  } catch {
    return "corrupt";
  } finally {
    await handle.close().catch(() => undefined);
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

function fileStamp(stat: Stats): string {
  return `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
}

/** Removes a sidecar's graph and recorded tips. True when no graph remains in use. */
async function removeSidecarGraph(objectDir: string): Promise<boolean> {
  const graphPath = path.join(objectDir, "info", "commit-graph");
  await fs.rm(path.join(objectDir, STATE_FILE), { force: true }).catch(() => undefined);
  try {
    await fs.rm(graphPath, { force: true, maxRetries: 3, retryDelay: 100 });
    return true;
  } catch {
    // A mapped file can often still be renamed aside on Windows; the next
    // successful write removes it.
    return fs.rename(graphPath, `${graphPath}${DISCARDED_SUFFIX}${process.pid}-${Date.now()}`).then(() => true, () => false);
  }
}

/** Removes graphs renamed aside earlier; ones still mapped stay until a later write. */
async function removeDiscardedGraphs(infoDir: string): Promise<void> {
  const names = await fs.readdir(infoDir).catch(() => [] as string[]);
  await Promise.all(names
    .filter((name) => name.startsWith(`commit-graph${DISCARDED_SUFFIX}`))
    .map((name) => fs.rm(path.join(infoDir, name), { force: true }).catch(() => undefined)));
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const temporary = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(value));
  await fs.rename(temporary, filePath);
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

async function readPersistedBackoff(objectDir: string): Promise<PersistedBackoff | null> {
  try {
    const value = JSON.parse(await fs.readFile(path.join(objectDir, BACKOFF_FILE), "utf8")) as Partial<PersistedBackoff>;
    if (value.version !== STATE_VERSION || typeof value.failures !== "number" || typeof value.retryAt !== "number") return null;
    return { version: STATE_VERSION, failures: Math.max(0, Math.min(16, Math.floor(value.failures))), retryAt: value.retryAt };
  } catch {
    return null;
  }
}

async function fileStat(filePath: string): Promise<Stats | null> {
  try {
    const stat = await fs.stat(filePath);
    return stat.isFile() ? stat : null;
  } catch {
    return null;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  return await fileStat(filePath) !== null;
}

// A lock left by an interrupted write would block every later write.
async function removeStaleLock(lockPath: string, now: number): Promise<void> {
  const stat = await fs.stat(lockPath).catch(() => null);
  if (stat && now - stat.mtimeMs > HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS) {
    await fs.rm(lockPath, { force: true });
  }
}
