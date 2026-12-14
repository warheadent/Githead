import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ProcessRunner } from "./processRunner";
import { getRepoPathKey } from "./repoPath";

/** History reads at least this slow can schedule a sidecar commit-graph write. */
export const HISTORY_COMMIT_GRAPH_SLOW_READ_MS = 25;
/** A read with the sidecar this many times slower than the fastest since the last write marks the graph stale. */
export const HISTORY_COMMIT_GRAPH_STALE_FACTOR = 3;
/** Minimum time between write attempts for one repository. Doubles after each unsuccessful attempt. */
export const HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS = 10 * 60_000;
export const HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS = 6 * 60 * 60_000;
/** Sidecar graphs retained on disk; the least recently written are removed first. */
export const HISTORY_COMMIT_GRAPH_MAX_REPOS = 16;
export const HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS = 5 * 60_000;
const MAX_TRACKED_REPOS = 256;

export interface HistoryCommitGraphSidecarOptions {
  /** App-owned directory that holds one alternate object directory per repository. */
  rootDir: string;
  runner: ProcessRunner;
  /** Runs the write off the interactive process lane. */
  runInBackground?: <T>(operation: () => Promise<T>) => Promise<T>;
  /** True while a coordinated user operation runs in the repository. */
  isRepoBusy?: (repoPath: string) => boolean;
  now?: () => number;
  slowReadMs?: number;
  rewriteCooldownMs?: number;
  maxRepos?: number;
}

interface RepoGraphState {
  /** When the last write attempt started; undefined before the first one. */
  lastAttemptAt?: number;
  /** Consecutive attempts that did not produce a graph. */
  failedWrites: number;
  /** True once this session wrote the sidecar, so an older graph on disk was refreshed. */
  written: boolean;
  /** Fastest read with the sidecar per listing variant since the last write. */
  baselines: Map<string, number>;
}

/**
 * Keeps a commit-graph for repositories without one, outside the repository.
 *
 * `git log --topo-order` must walk the whole history before it prints the
 * first commit unless Git has generation numbers from a commit-graph. Git
 * reads commit-graphs from alternate object directories too, so the graph is
 * written into an app-owned directory and passed to history reads through
 * `GIT_ALTERNATE_OBJECT_DIRECTORIES`. Nothing under the repository's `.git`
 * changes, so watchers, locks, and user maintenance are unaffected.
 *
 * Commit-graph entries are keyed by object id, so a stale graph is still
 * correct: Git parses commits it does not cover. Git ignores commit-graphs in
 * shallow repositories and with replace refs or grafts, and prefers the
 * repository's own graph when one exists.
 */
export class HistoryCommitGraphSidecar {
  private readonly states = new Map<string, RepoGraphState>();
  private writing: Promise<void> | null = null;
  private readonly now: () => number;
  private readonly slowReadMs: number;
  private readonly rewriteCooldownMs: number;
  private readonly maxRepos: number;

  constructor(private readonly options: HistoryCommitGraphSidecarOptions) {
    this.now = options.now ?? Date.now;
    this.slowReadMs = options.slowReadMs ?? HISTORY_COMMIT_GRAPH_SLOW_READ_MS;
    this.rewriteCooldownMs = options.rewriteCooldownMs ?? HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS;
    this.maxRepos = options.maxRepos ?? HISTORY_COMMIT_GRAPH_MAX_REPOS;
  }

  /** The sidecar object directory for a repository's common Git directory. */
  objectDir(commonDir: string): string {
    const key = createHash("sha256").update(getRepoPathKey(path.resolve(commonDir))).digest("hex").slice(0, 32);
    return path.join(this.options.rootDir, key);
  }

  /** Returns the environment for a history read, with the sidecar graph when one exists. */
  async readEnv(commonDir: string, env: NodeJS.ProcessEnv | undefined): Promise<{ env: NodeJS.ProcessEnv | undefined; usesGraph: boolean }> {
    const objectDir = this.objectDir(commonDir);
    if (!await fileExists(path.join(objectDir, "info", "commit-graph"))) return { env, usesGraph: false };
    return { env: withAlternateObjectDir(env ?? process.env, objectDir), usesGraph: true };
  }

  /**
   * Records how long a history read took and schedules a background write when
   * the repository needs a graph or the sidecar has gone stale. `variant` names
   * the listing (such as its scope) so reads are compared only with their own
   * kind: old tags make an all-refs listing slower even with a fresh graph.
   * Never throws.
   */
  noteRead(repoPath: string, commonDir: string, variant: string, elapsedMs: number, usedGraph: boolean): void {
    const key = getRepoPathKey(path.resolve(commonDir));
    const state = this.states.get(key) ?? { failedWrites: 0, written: false, baselines: new Map<string, number>() };
    this.track(key, state);
    const baseline = state.baselines.get(variant);
    if (usedGraph && state.written && (baseline === undefined || elapsedMs < baseline)) {
      state.baselines.set(variant, elapsedMs);
    }
    if (elapsedMs < this.slowReadMs) return;
    // A graph written this session is stale only once reads with it slow down
    // markedly, for example after a large fetch. One from an earlier session
    // is refreshed once.
    if (usedGraph && state.written && (baseline === undefined || elapsedMs < baseline * HISTORY_COMMIT_GRAPH_STALE_FACTOR)) return;

    const cooldown = Math.min(this.rewriteCooldownMs * 2 ** state.failedWrites, HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS);
    if (state.lastAttemptAt !== undefined && this.now() - state.lastAttemptAt < cooldown) return;
    if (this.writing) return;
    if (this.options.isRepoBusy?.(repoPath)) return;

    state.lastAttemptAt = this.now();
    const write = async () => {
      let written = false;
      try {
        written = await this.write(repoPath, commonDir);
      } catch {
        // Best effort: without a graph, history reads stay as fast as Git alone.
      }
      if (written) {
        state.written = true;
        state.failedWrites = 0;
        state.baselines.clear();
      } else {
        state.failedWrites = Math.min(state.failedWrites + 1, 16);
      }
    };
    const run = this.options.runInBackground ?? ((operation) => operation());
    this.writing = run(write).finally(() => {
      this.writing = null;
    });
  }

  /** Resolves when the current background write, if any, has finished. */
  async whenIdle(): Promise<void> {
    await this.writing;
  }

  private async write(repoPath: string, commonDir: string): Promise<boolean> {
    const objectsDir = path.join(commonDir, "objects", "info");
    const [ownGraph, ownChain] = await Promise.all([
      fileExists(path.join(objectsDir, "commit-graph")),
      fileExists(path.join(objectsDir, "commit-graphs", "commit-graph-chain"))
    ]);
    // Git reads the repository's own graph first, so a sidecar would never be used.
    if (ownGraph || ownChain) return false;
    if (this.options.isRepoBusy?.(repoPath)) return false;

    const objectDir = this.objectDir(commonDir);
    const infoDir = path.join(objectDir, "info");
    await fs.mkdir(infoDir, { recursive: true });
    await removeStaleLock(path.join(infoDir, "commit-graph.lock"));
    const result = await this.options.runner.run("git", [
      "-C",
      repoPath,
      "-c",
      "core.commitGraph=true",
      "commit-graph",
      "write",
      "--reachable",
      "--no-progress",
      "--object-dir",
      objectDir
    ], {
      env: {
        ...withAlternateObjectDir(process.env, objectDir),
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0"
      },
      timeoutMs: HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS,
      maxOutputBytes: 64 * 1024,
      outputMode: "truncate"
    });
    if (result.exitCode !== 0 || (result.terminationReason ?? "exited") !== "exited") return false;
    // Git exits cleanly without writing in shallow repositories, where reads ignore graphs anyway.
    if (!await fileExists(path.join(infoDir, "commit-graph"))) return false;
    await this.prune(objectDir).catch(() => undefined);
    return true;
  }

  /** Removes the least recently written sidecars beyond the retention limit. */
  private async prune(keep: string): Promise<void> {
    const entries = await fs.readdir(this.options.rootDir, { withFileTypes: true });
    if (entries.length <= this.maxRepos) return;
    const dirs = await Promise.all(entries.filter((entry) => entry.isDirectory()).map(async (entry) => {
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

  private track(key: string, state: RepoGraphState): void {
    this.states.delete(key);
    this.states.set(key, state);
    while (this.states.size > MAX_TRACKED_REPOS) {
      const oldest = this.states.keys().next().value;
      if (oldest === undefined) break;
      this.states.delete(oldest);
    }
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

async function fileExists(filePath: string): Promise<boolean> {
  try {
    return (await fs.stat(filePath)).isFile();
  } catch {
    return false;
  }
}

// A lock left by an interrupted write would block every later write.
async function removeStaleLock(lockPath: string): Promise<void> {
  const stat = await fs.stat(lockPath).catch(() => null);
  if (stat && Date.now() - stat.mtimeMs > HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS) {
    await fs.rm(lockPath, { force: true });
  }
}
