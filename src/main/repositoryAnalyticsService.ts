import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { constants as zlibConstants, gunzip, gzip } from "node:zlib";
import type {
  AnalyticsBranch,
  AnalyticsBranches,
  AnalyticsFileType,
  AnalyticsLargeFile,
  RepositoryAnalytics,
  RepositoryAnalyticsProgress
} from "../shared/types";
import {
  AnalyticsHistoryBuilder,
  analyticsGitEnv,
  CHANGE_STRIDE,
  readAnalyticsHistory,
  readLfsPointerSizes,
  type AnalyticsHistory,
  type ReadHistoryOptions,
  type HistoryCommit
} from "./gitAnalyticsHistory";
import { LFS_POINTER_MAX_BYTES, LFS_POINTER_MIN_BYTES } from "./gitLfs";
import type { ProcessRunner } from "./processRunner";
import { getRepoPathKey } from "./repoPath";
import { buildRepositoryAnalytics, type TreeSummary } from "./repositoryAnalytics";
import { startOfLocalDay } from "./analyticsTime";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const nextTurn = promisify(setImmediate);

export const DEFAULT_ANALYTICS_MAX_COMMITS = 50_000;
export const DEFAULT_ANALYTICS_MAX_FILE_CHANGES = 1_500_000;
const CACHE_FORMAT_VERSION = 3;
const CACHE_MAGIC = 0x43414847; // "GHAC" (little-endian)
const CACHE_HEADER_BYTES = 40;
const CACHE_FILE_EXTENSION = ".bin.gz";
const LEGACY_CACHE_FILE_EXTENSION = ".json.gz";
/** Bump when the stored snapshot changes shape or meaning. */
const SNAPSHOT_FORMAT_VERSION = 1;
const SNAPSHOT_FILE_EXTENSION = ".snapshot";
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const MEMORY_CACHE_ENTRIES = 3;
const DISK_CACHE_ENTRIES = 20;
const BRANCH_LIMIT = 200;
const TAG_LIMIT = 200;
const FALLBACK_DRIFT_LIMIT = 50;
/** More new branch tips than this are read together with the branch list; ref names must fit on a Windows command line. */
const DRIFT_UPDATE_LIMIT = 40;
const FILE_TYPE_LIMIT = 9;
const LARGE_FILE_BYTES = 1_000_000;
const LARGE_FILE_LIMIT = 8;

/** Extensions of formats that Git cannot diff or merge meaningfully. */
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".bmp", ".tga", ".tif", ".tiff", ".psd", ".exr", ".hdr", ".dds", ".ico", ".webp", ".heic", ".raw",
  ".fbx", ".obj", ".blend", ".max", ".ma", ".mb", ".3ds", ".dae", ".abc", ".glb", ".usdc", ".uasset", ".umap", ".spp", ".sbsar", ".kra", ".xcf", ".clip",
  ".wav", ".mp3", ".ogg", ".flac", ".aif", ".aiff", ".wem", ".bank", ".mp4", ".mov", ".avi", ".mkv", ".webm",
  ".zip", ".rar", ".7z", ".gz", ".tar", ".exe", ".dll", ".lib", ".pdb", ".so", ".dylib", ".a", ".bin", ".ttf", ".otf", ".woff", ".woff2", ".pdf"
]);

export type AnalyticsProgressReporter = (progress: Omit<RepositoryAnalyticsProgress, "requestId">) => void;

export interface RepositoryAnalyticsServiceOptions {
  /** Folder for persisted history. Persistence is disabled when omitted. */
  cacheDirectory?: string;
  /** Tree summaries saved by another app version are recomputed, because the code that built them may differ. */
  appVersion?: string;
  /** Milliseconds since the epoch. */
  now?: () => number;
  maxCommits?: number;
  maxFileChanges?: number;
  /** Parallel `git log` processes for history reads. Defaults to the core count minus one, up to six. */
  historyConcurrency?: number;
}

export interface RepositoryAnalyticsQuery {
  repoPath: string;
  excludePaths: boolean;
  excludedPathPatterns: string[];
  knownInputKey?: string;
}

interface CachedAnalytics {
  historyKey: string;
  branchesKey: string;
  tagsKey: string;
  data: RepositoryAnalytics;
}

/** Commits ahead of and behind the base for each branch tip. Fixed by the two commit ids, so it never goes stale. */
interface BranchDrift {
  base: string;
  tips: Record<string, [ahead: number, behind: number]>;
}

/**
 * Slow results that do not depend on the date, the filters, or the mailmap.
 * They are saved next to the history so a new session does not reread the tree
 * and the branch drift. Branch drift is stored by commit id, without names.
 */
interface AnalyticsSnapshot {
  /** Identifies the `git replace` refs, which change what a commit id stands for. */
  replacements: string;
  tree: { head: string; appVersion: string; complete: boolean; summary: TreeSummary } | null;
  drift: BranchDrift | null;
}

/**
 * Computes repository analytics from local Git data. Parsed history is cached
 * in memory and on disk by HEAD commit, and later requests only read commits
 * added since the cached HEAD when it is still an ancestor.
 */
export class RepositoryAnalyticsService {
  private readonly histories = new Map<string, AnalyticsHistory>();
  private readonly snapshots = new Map<string, AnalyticsSnapshot>();
  private readonly results = new Map<string, CachedAnalytics>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private writeSequence = 0;
  private readonly now: () => number;
  private readonly maxCommits: number;
  private readonly maxFileChanges: number;
  private readonly appVersion: string;

  constructor(private readonly runner: ProcessRunner, private readonly options: RepositoryAnalyticsServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxCommits = options.maxCommits ?? DEFAULT_ANALYTICS_MAX_COMMITS;
    this.maxFileChanges = options.maxFileChanges ?? DEFAULT_ANALYTICS_MAX_FILE_CHANGES;
    this.appVersion = options.appVersion ?? "";
  }

  getAnalytics(query: RepositoryAnalyticsQuery & { knownInputKey?: undefined }, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics>;
  getAnalytics(query: RepositoryAnalyticsQuery, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics | null>;
  async getAnalytics(query: RepositoryAnalyticsQuery, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics | null> {
    const { repoPath } = query;
    const { shallow } = await this.assertRepository(repoPath);
    const [head, branch] = await Promise.all([this.readHead(repoPath), this.readCurrentBranch(repoPath)]);
    const loaded = head ? await this.loadHistory(repoPath, head, onProgress) : null;
    const history = loaded?.history ?? null;
    let pendingWrite = loaded?.pendingWrite ?? null;
    try {
      const [packedBytes, refs, base, identities] = await Promise.all([
        this.readPackedBytes(repoPath),
        this.readRefs(repoPath),
        this.resolveDriftBase(repoPath, branch),
        this.mapIdentities(repoPath, history?.identities ?? [])
      ]);
      const now = Math.floor(this.now() / 1000);
      const historyKey = inputKey([head, identities, query.excludePaths, query.excludedPathPatterns, startOfLocalDay(now)]);
      const branchesKey = inputKey([branch, base, refs.branches]);
      const tagsKey = inputKey(refs.tags);
      const repoKey = getRepoPathKey(repoPath);
      const key = inputKey([repoKey, historyKey, branchesKey, tagsKey, packedBytes]);
      if (query.knownInputKey === key) return null;

      const cached = this.results.get(repoKey);
      if (cached?.data.inputKey === key) return cached.data;
      const report = (phase: "assets" | "branches") => onProgress?.({ phase, processedCommits: history?.commits.length ?? 0, totalCommits: history?.commits.length ?? 0 });
      const rebuildHistory = cached?.historyKey !== historyKey;
      if (rebuildHistory) report("assets");
      const saved = await this.loadSnapshot(repoKey, refs.replacements);
      const savedTree = saved.tree?.head === head ? saved.tree : null;
      const readTree = rebuildHistory && head && !savedTree ? await this.readTree(repoPath, head) : null;
      const tree = rebuildHistory ? (readTree?.summary ?? savedTree?.summary ?? emptyTree()) : null;
      if (cached?.branchesKey !== branchesKey) report("branches");
      // Deepening a shallow clone changes the drift between the same two commits.
      const savedDrift = shallow ? null : saved.drift;
      const baseHash = head && base && cached?.branchesKey !== branchesKey ? await this.resolveCommit(repoPath, base) : null;
      const [tags, { branches, drift }, built] = await Promise.all([
        cached?.tagsKey === tagsKey ? cached.data.tags : this.readTags(repoPath),
        cached?.branchesKey === branchesKey ? { branches: cached.data.branches, drift: savedDrift }
          : head ? this.readBranches(repoPath, branch, base, baseHash, savedDrift) : { branches: { base: null, branches: [], truncated: false }, drift: null },
        // Aggregation blocks this thread, so let Git start on the refs first and work meanwhile.
        tree && nextTurn().then(() => buildRepositoryAnalytics({
          inputKey: key,
          repoPath,
          headHash: head,
          branch,
          now,
          history: history ? { ...history, identities } : null,
          excludePaths: query.excludePaths,
          excludedPathPatterns: query.excludedPathPatterns,
          tree,
          packedBytes
        }))
      ]);
      const snapshot: AnalyticsSnapshot = {
        replacements: refs.replacements,
        tree: readTree && head ? { head, appVersion: this.appVersion, ...readTree } : saved.tree,
        drift: shallow ? null : drift
      };
      this.rememberSnapshot(repoKey, snapshot);
      if (head && (readTree || snapshot.drift !== saved.drift)) {
        // Objects missing from a partial clone can arrive later without a new HEAD.
        const stored = snapshot.tree?.complete ? snapshot : { ...snapshot, tree: null };
        pendingWrite = this.scheduleCacheWrite(repoKey, () => this.writeSnapshot(repoKey, stored)) ?? pendingWrite;
      }
      const data: RepositoryAnalytics = built ? { ...built, tags, branches } : {
        ...cached!.data,
        inputKey: key,
        branch,
        tags,
        branches,
        assets: { ...cached!.data.assets, packedBytes }
      };
      this.results.delete(repoKey);
      this.results.set(repoKey, { historyKey, branchesKey, tagsKey, data });
      while (this.results.size > MEMORY_CACHE_ENTRIES) this.results.delete(this.results.keys().next().value!);
      return data;
    } finally {
      if (pendingWrite) await pendingWrite;
    }
  }

  private async readRefs(repoPath: string): Promise<{ branches: string[]; tags: string[]; replacements: string }> {
    const result = await this.git(repoPath, ["for-each-ref", "--sort=refname", "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads", "refs/remotes", "refs/tags", "refs/replace"]);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read analytics refs.");
    const rows = result.stdout.split("\n").filter(Boolean);
    return {
      branches: rows.filter((row) => row.startsWith("refs/heads/") || row.startsWith("refs/remotes/")),
      tags: rows.filter((row) => row.startsWith("refs/tags/")),
      replacements: inputKey(rows.filter((row) => row.startsWith("refs/replace/")))
    };
  }

  private async mapIdentities(repoPath: string, identities: AnalyticsHistory["identities"]): Promise<AnalyticsHistory["identities"]> {
    if (!identities.length) return [];
    const result = await this.runner.run("git", ["-C", repoPath, "check-mailmap", "--stdin"], {
      env: analyticsGitEnv(),
      timeoutMs: 60_000,
      stdin: identities.map(({ name, email }) => `${name.replace(/[\r\n]/g, " ")} <${email.replace(/[\r\n]/g, " ")}>\n`).join("")
    });
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read author mappings.");
    const rows = result.stdout.trimEnd().split("\n");
    if (rows.length !== identities.length) throw new Error("Incomplete author mappings.");
    return rows.map((row) => {
      const match = /^(?:(.*) )?<([^<>]*)>$/.exec(row);
      if (!match) throw new Error("Invalid author mapping.");
      return { name: match[1] ?? "", email: match[2]! };
    });
  }

  private async loadHistory(
    repoPath: string,
    head: string,
    onProgress?: AnalyticsProgressReporter
  ): Promise<{ history: AnalyticsHistory; pendingWrite: Promise<void> | null }> {
    const key = getRepoPathKey(repoPath);
    const cached = this.histories.get(key) ?? await this.readDiskCache(key);
    if (cached?.head === head) {
      this.remember(key, cached);
      return { history: cached, pendingWrite: null };
    }
    let history: AnalyticsHistory | null = null;
    if (cached) {
      history = await this.isAncestor(repoPath, cached.head, head)
        ? await this.readIncrementalHistory(repoPath, head, cached, onProgress)
        // A branch switch, rebase, amend, or reset: most commits are still cached.
        : await this.readReusedHistory(repoPath, head, cached, onProgress);
    }
    history ??= await this.readFullHistory(repoPath, head, onProgress);
    this.remember(key, history);
    // Start disk persistence immediately so compression and I/O overlap with
    // tree/ref/analytics work instead of blocking the next phase.
    const pendingWrite = this.scheduleCacheWrite(key, () => this.writeDiskCache(key, history));
    return { history, pendingWrite };
  }

  private async readFullHistory(repoPath: string, head: string, onProgress?: AnalyticsProgressReporter): Promise<AnalyticsHistory> {
    const builder = new AnalyticsHistoryBuilder();
    const result = await readAnalyticsHistory(this.runner, repoPath, builder, this.historyOptions([head], this.maxFileChanges, onProgress));
    builder.applyLfsSizes(await readLfsPointerSizes(this.runner, repoPath, builder.lfsCandidates.keys()));
    return { head, commits: result.commits, paths: builder.paths, identities: builder.identities, truncated: result.truncated };
  }

  /** Reads only commits added since `cached.head`. Returns null when a full read is required. */
  private async readIncrementalHistory(
    repoPath: string,
    head: string,
    cached: AnalyticsHistory,
    onProgress?: AnalyticsProgressReporter
  ): Promise<AnalyticsHistory | null> {
    const existingChanges = cached.commits.reduce((count, commit) => count + commit.changes.length / CHANGE_STRIDE, 0);
    const builder = new AnalyticsHistoryBuilder(cached);
    const result = await readAnalyticsHistory(this.runner, repoPath, builder, this.historyOptions([head, `^${cached.head}`], this.maxFileChanges, onProgress));
    if (result.truncated) return null;
    builder.applyLfsSizes(await readLfsPointerSizes(this.runner, repoPath, builder.lfsCandidates.keys()));
    const commits = [...result.commits, ...cached.commits];
    let truncated = cached.truncated;
    let changes = existingChanges + result.changeCount;
    while (commits.length > this.maxCommits || (changes > this.maxFileChanges && commits.length > 0)) {
      changes -= commits.pop()!.changes.length / CHANGE_STRIDE;
      truncated = true;
    }
    return { head, commits, paths: builder.paths, identities: builder.identities, truncated };
  }

  /**
   * Reads the history of `head`, reusing the statistics of every commit that
   * `cached` already holds; a commit's statistics never change. The commits
   * keep the order of a full read. Returns null when a full read is required.
   */
  private async readReusedHistory(
    repoPath: string,
    head: string,
    cached: AnalyticsHistory,
    onProgress?: AnalyticsProgressReporter
  ): Promise<AnalyticsHistory | null> {
    const known = new Map(cached.commits.map((commit) => [commit.hash, commit]));
    const builder = new AnalyticsHistoryBuilder(cached);
    const result = await readAnalyticsHistory(this.runner, repoPath, builder, {
      ...this.historyOptions([head], this.maxFileChanges, onProgress),
      skip: known
    });
    // A read stopped by the change limit needs the full read's truncation rules.
    if (result.commits.length !== result.hashes.filter((hash) => !known.has(hash)).length) return null;
    builder.applyLfsSizes(await readLfsPointerSizes(this.runner, repoPath, builder.lfsCandidates.keys()));
    const read = new Map(result.commits.map((commit) => [commit.hash, commit]));
    const commits: HistoryCommit[] = [];
    let changes = 0;
    let truncated = result.listTruncated;
    for (const hash of result.hashes) {
      const commit = read.get(hash) ?? known.get(hash);
      if (!commit) return null;
      const commitChanges = commit.changes.length / CHANGE_STRIDE;
      if (changes + commitChanges > this.maxFileChanges) {
        truncated = true;
        break;
      }
      changes += commitChanges;
      commits.push(commit);
    }
    return { head, commits, paths: builder.paths, identities: builder.identities, truncated };
  }

  private async loadSnapshot(key: string, replacements: string): Promise<AnalyticsSnapshot> {
    const snapshot = this.snapshots.get(key) ?? await this.readSnapshot(key);
    return snapshot?.replacements === replacements ? snapshot : { replacements, tree: null, drift: null };
  }

  private rememberSnapshot(key: string, snapshot: AnalyticsSnapshot): void {
    this.snapshots.delete(key);
    this.snapshots.set(key, snapshot);
    while (this.snapshots.size > MEMORY_CACHE_ENTRIES) this.snapshots.delete(this.snapshots.keys().next().value!);
  }

  /** Summarizes the tree at `head`, resolving LFS pointers to the size of the files they stand for. */
  private async readTree(repoPath: string, head: string): Promise<{ summary: TreeSummary; complete: boolean }> {
    const types = new Map<string, AnalyticsFileType & { example: string; exampleBytes: number }>();
    const small: Array<{ path: string; oid: string; size: number }> = [];
    const large: AnalyticsLargeFile[] = [];
    let largeCount = 0;
    let files = 0;
    let lfsFiles = 0;
    let lfsBytes = 0;
    let gitBytes = 0;
    let complete = true;
    const record = (filePath: string, gitSize: number, lfsSize: number | null) => {
      files += 1;
      const extension = fileExtension(filePath);
      let type = types.get(extension);
      if (!type) {
        type = { extension, files: 0, lfsFiles: 0, lfsBytes: 0, gitBytes: 0, example: filePath, exampleBytes: 0 };
        types.set(extension, type);
      }
      type.files += 1;
      if (lfsSize !== null) {
        type.lfsFiles += 1;
        type.lfsBytes += lfsSize;
        lfsFiles += 1;
        lfsBytes += lfsSize;
        return;
      }
      type.gitBytes += gitSize;
      gitBytes += gitSize;
      if (gitSize > type.exampleBytes) {
        type.example = filePath;
        type.exampleBytes = gitSize;
      }
      if (gitSize > LARGE_FILE_BYTES) {
        largeCount += 1;
        large.push({ path: filePath, bytes: gitSize });
        if (large.length > LARGE_FILE_LIMIT * 4) {
          large.sort((a, b) => b.bytes - a.bytes);
          large.length = LARGE_FILE_LIMIT;
        }
      }
    };
    let buffer = "";
    const consume = (entry: string) => {
      const tab = entry.indexOf("\t");
      if (tab === -1) return;
      const space1 = entry.indexOf(" ");
      if (space1 === -1 || space1 >= tab) return;
      const space2 = entry.indexOf(" ", space1 + 1);
      if (space2 !== space1 + 5 || !entry.startsWith("blob", space1 + 1)) return;
      const sizeStart = entry.lastIndexOf(" ", tab - 1);
      if (sizeStart <= space2) return;
      const size = Number(entry.slice(sizeStart + 1, tab));
      // Git prints "BAD" for an object that is not available locally.
      if (Number.isNaN(size)) complete = false;
      const bytes = size || 0;
      const filePath = entry.slice(tab + 1);
      if (bytes >= LFS_POINTER_MIN_BYTES && bytes <= LFS_POINTER_MAX_BYTES) {
        const oidEnd = entry.indexOf(" ", space2 + 1);
        const oid = entry.slice(space2 + 1, oidEnd === -1 || oidEnd > sizeStart ? sizeStart : oidEnd);
        small.push({ path: filePath, oid, size: bytes });
      } else {
        record(filePath, bytes, null);
      }
    };
    const result = await this.runner.run("git", ["-C", repoPath, "-c", "core.quotePath=false", "ls-tree", "-r", "-l", "-z", "--full-tree", head], {
      env: analyticsGitEnv(),
      streamStdout: true,
      timeoutMs: 5 * 60_000,
      onOutput: ({ stream, text }) => {
        if (stream !== "stdout") return;
        buffer += text;
        const entries = buffer.split("\0");
        buffer = entries.pop() ?? "";
        for (const entry of entries) consume(entry);
      }
    });
    if (result.exitCode !== 0) throw new Error(result.error || result.stderr.trim() || "Unable to read the repository tree.");
    if (buffer) consume(buffer);
    if (small.length > 0) {
      const pointers = await readLfsPointerSizes(this.runner, repoPath, small.map((entry) => entry.oid), { knownSmall: true });
      for (const entry of small) record(entry.path, entry.size, pointers.get(entry.oid) ?? null);
    }

    const sortedTypes = [...types.values()].sort((a, b) => (b.gitBytes + b.lfsBytes) - (a.gitBytes + a.lfsBytes) || b.files - a.files);
    const rest = sortedTypes.slice(FILE_TYPE_LIMIT);
    const strip = ({ example: _example, exampleBytes: _exampleBytes, ...type }: AnalyticsFileType & { example: string; exampleBytes: number }) => type;
    const summary: TreeSummary = {
      files,
      lfsFiles,
      lfsBytes,
      gitBytes,
      types: sortedTypes.slice(0, FILE_TYPE_LIMIT).map(strip),
      otherTypes: rest.length
        ? rest.reduce<AnalyticsFileType>((total, type) => ({
          extension: "",
          files: total.files + type.files,
          lfsFiles: total.lfsFiles + type.lfsFiles,
          lfsBytes: total.lfsBytes + type.lfsBytes,
          gitBytes: total.gitBytes + type.gitBytes
        }), { extension: "", files: 0, lfsFiles: 0, lfsBytes: 0, gitBytes: 0 })
        : null,
      binaryTypesOutsideLfs: [...types.values()]
        .filter((type) => BINARY_EXTENSIONS.has(type.extension) && type.gitBytes > 0)
        .sort((a, b) => b.gitBytes - a.gitBytes)
        .slice(0, 8)
        .map(({ exampleBytes: _exampleBytes, ...type }) => ({ ...type, files: type.files - type.lfsFiles })),
      largeFilesOutsideLfs: large.sort((a, b) => b.bytes - a.bytes).slice(0, LARGE_FILE_LIMIT),
      largeFilesOutsideLfsCount: largeCount
    };
    return { summary, complete };
  }

  private async readBranches(
    repoPath: string,
    currentBranch: string | null,
    base: string | null,
    baseHash: string | null,
    saved: BranchDrift | null
  ): Promise<{ branches: AnalyticsBranches; drift: BranchDrift | null }> {
    const fields = ["%(refname)", "%(refname:short)", "%(committerdate:unix)", "%(symref)", "%(objectname)"];
    const run = (driftBase: string | null) => this.git(repoPath, [
      "for-each-ref",
      "--sort=-committerdate",
      `--count=${BRANCH_LIMIT + 1}`,
      `--format=${[...fields, ...(driftBase ? [`%(ahead-behind:${driftBase})`] : [])].join("%00")}`,
      "refs/heads",
      "refs/remotes"
    ]);
    const parse = (stdout: string) => stdout.split("\n").filter(Boolean).map((line) => line.split("\0"));
    const driftBase = baseHash ?? base;
    let tips: BranchDrift["tips"] | null = null;
    let rows: string[][] = [];
    if (saved && saved.base === baseHash) {
      const list = await run(null);
      if (list.exitCode === 0) {
        rows = parse(list.stdout);
        tips = await this.updateDrift(repoPath, saved, rows);
      }
    }
    let driftInline = Boolean(base);
    if (!tips) {
      let result = await run(driftBase);
      if (result.exitCode !== 0 && base) {
        // %(ahead-behind) needs Git 2.41 or later.
        result = await run(null);
        driftInline = false;
      }
      if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read branches.");
      rows = parse(result.stdout);
      if (driftInline) tips = parseDrift(rows.map(([, , , , hash = "", drift = ""]) => [hash, drift]));
    }
    const branches: AnalyticsBranch[] = [];
    for (const [ref = "", name = "", time = "", symref = "", hash = ""] of rows.slice(0, BRANCH_LIMIT)) {
      if (symref || name === base) continue;
      const [ahead, behind] = tips?.[hash] ?? [null, null];
      branches.push({
        name,
        remote: ref.startsWith("refs/remotes/"),
        current: ref === `refs/heads/${currentBranch}`,
        lastCommitAt: Number(time) || 0,
        ahead,
        behind
      });
    }
    if (base && !driftInline) {
      for (const branch of branches.slice(0, FALLBACK_DRIFT_LIMIT)) {
        const counts = await this.git(repoPath, ["rev-list", "--left-right", "--count", `${branch.name}...${base}`, "--"]);
        const [ahead, behind] = counts.stdout.trim().split(/\s+/).map(Number);
        if (counts.exitCode === 0 && Number.isFinite(ahead) && Number.isFinite(behind)) {
          branch.ahead = ahead!;
          branch.behind = behind!;
        }
      }
    }
    return {
      branches: { base, branches, truncated: rows.length > BRANCH_LIMIT },
      drift: !baseHash || !tips ? null : saved?.tips === tips ? saved : { base: baseHash, tips }
    };
  }

  /**
   * Drift of every listed tip, reading only tips that `saved` lacks. Returns
   * `saved.tips` itself when nothing changed, or null when a full read is needed.
   */
  private async updateDrift(repoPath: string, saved: BranchDrift, rows: string[][]): Promise<BranchDrift["tips"] | null> {
    const hashes = [...new Set(rows.map((row) => row[4] ?? ""))];
    const missing = new Map(rows.filter((row) => !Object.hasOwn(saved.tips, row[4] ?? "")).map((row) => [row[4] ?? "", row[0] ?? ""]));
    if (missing.size > DRIFT_UPDATE_LIMIT) return null;
    let known = saved.tips;
    if (missing.size) {
      const read = await this.git(repoPath, ["for-each-ref", `--format=%(objectname)%00%(ahead-behind:${saved.base})`, ...missing.values()]);
      if (read.exitCode !== 0) return null;
      known = { ...known, ...parseDrift(read.stdout.split("\n").filter(Boolean).map((line) => line.split("\0"))) };
      // A ref can move between the two reads.
      if (hashes.some((hash) => !Object.hasOwn(known, hash))) return null;
    } else if (hashes.length === Object.keys(known).length) return known;
    return Object.fromEntries(hashes.map((hash) => [hash, known[hash]!]));
  }

  /** The remote default branch, else the current upstream, else the current branch. */
  private async resolveDriftBase(repoPath: string, currentBranch: string | null): Promise<string | null> {
    const remoteHead = await this.git(repoPath, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
    if (remoteHead.exitCode === 0 && remoteHead.stdout.trim()) return remoteHead.stdout.trim();
    const upstream = await this.git(repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
    if (upstream.exitCode === 0 && upstream.stdout.trim()) return upstream.stdout.trim();
    return currentBranch;
  }

  private async readTags(repoPath: string): Promise<Array<{ name: string; time: number }>> {
    const result = await this.git(repoPath, ["for-each-ref", "--sort=-creatordate", `--count=${TAG_LIMIT}`, "--format=%(refname:short)%00%(creatordate:unix)", "refs/tags"]);
    if (result.exitCode !== 0) return [];
    return result.stdout.split("\n").filter(Boolean).flatMap((line) => {
      const [name = "", time = ""] = line.split("\0");
      return name && Number(time) > 0 ? [{ name, time: Number(time) }] : [];
    });
  }

  private async readPackedBytes(repoPath: string): Promise<number | null> {
    const result = await this.git(repoPath, ["count-objects", "-v"]);
    if (result.exitCode !== 0) return null;
    const value = (key: string) => Number(new RegExp(`^${key}: (\\d+)$`, "m").exec(result.stdout)?.[1] ?? 0);
    return (value("size-pack") + value("size")) * 1024;
  }

  private async assertRepository(repoPath: string): Promise<{ shallow: boolean }> {
    const result = await this.git(repoPath, ["rev-parse", "--is-inside-work-tree", "--is-shallow-repository"]);
    const [inside, shallow] = result.stdout.trim().split(/\r?\n/);
    if (result.exitCode !== 0 || inside !== "true") {
      throw new Error(result.stderr.trim() || "Selected folder is not a Git repository.");
    }
    return { shallow: shallow !== "false" };
  }

  private readHead(repoPath: string): Promise<string | null> {
    return this.resolveCommit(repoPath, "HEAD");
  }

  private async resolveCommit(repoPath: string, revision: string): Promise<string | null> {
    const result = await this.git(repoPath, ["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
    return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  }

  private async readCurrentBranch(repoPath: string): Promise<string | null> {
    const result = await this.git(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null;
  }

  private async isAncestor(repoPath: string, ancestor: string, descendant: string): Promise<boolean> {
    return (await this.git(repoPath, ["merge-base", "--is-ancestor", ancestor, descendant])).exitCode === 0;
  }

  private historyOptions(revisions: string[], maxFileChanges: number, onProgress?: AnalyticsProgressReporter): ReadHistoryOptions {
    let total: number | null = null;
    return {
      revisions,
      maxCommits: this.maxCommits,
      maxFileChanges,
      ...(this.options.historyConcurrency ? { concurrency: this.options.historyConcurrency } : {}),
      onTotal: (count) => {
        total = count;
        onProgress?.({ phase: "history", processedCommits: 0, totalCommits: count });
      },
      onCommits: (count) => onProgress?.({ phase: "history", processedCommits: count, totalCommits: total })
    };
  }

  private git(repoPath: string, args: string[]) {
    return this.runner.run("git", ["-C", repoPath, ...args], { env: analyticsGitEnv(), timeoutMs: 60_000 });
  }

  private remember(key: string, history: AnalyticsHistory): void {
    this.histories.delete(key);
    this.histories.set(key, history);
    while (this.histories.size > MEMORY_CACHE_ENTRIES) this.histories.delete(this.histories.keys().next().value!);
  }

  private cacheFile(key: string, extension = CACHE_FILE_EXTENSION): string | null {
    if (!this.options.cacheDirectory) return null;
    return path.join(this.options.cacheDirectory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}${extension}`);
  }

  /** Runs writes for one repository in order, so its history is always on disk before its snapshot. */
  private scheduleCacheWrite(key: string, run: () => Promise<void>): Promise<void> | null {
    if (!this.options.cacheDirectory) return null;
    const previous = this.pendingWrites.get(key) ?? Promise.resolve();
    const write = previous.then(run);
    const tracked = write.finally(() => {
      if (this.pendingWrites.get(key) === tracked) this.pendingWrites.delete(key);
    });
    this.pendingWrites.set(key, tracked);
    return tracked;
  }

  private async readDiskCache(key: string): Promise<AnalyticsHistory | null> {
    const file = this.cacheFile(key);
    if (!file) return null;
    try {
      return decodeStoredHistory(await gunzipAsync(await fs.readFile(file)), key);
    } catch {
      return null;
    }
  }

  /** Persists history so the next session can update it incrementally. Failures only cost a full read later. */
  private writeDiskCache(key: string, history: AnalyticsHistory): Promise<void> {
    return this.writeCacheFile(this.cacheFile(key), () => gzipAsync(encodeStoredHistory(key, history), { level: zlibConstants.Z_BEST_SPEED }));
  }

  private async readSnapshot(key: string): Promise<AnalyticsSnapshot | null> {
    const file = this.cacheFile(key, SNAPSHOT_FILE_EXTENSION);
    if (!file) return null;
    try {
      const text = await fs.readFile(file, "utf8");
      const newline = text.indexOf("\n");
      const body = text.slice(newline + 1);
      // The checksum catches any truncated or damaged file.
      if (text.slice(0, newline) !== inputKey(body)) return null;
      const [version, storedKey, snapshot] = JSON.parse(body) as [number, string, AnalyticsSnapshot];
      if (version !== SNAPSHOT_FORMAT_VERSION || storedKey !== key) return null;
      return snapshot.tree?.appVersion === this.appVersion ? snapshot : { ...snapshot, tree: null };
    } catch {
      return null;
    }
  }

  private writeSnapshot(key: string, snapshot: AnalyticsSnapshot): Promise<void> {
    return this.writeCacheFile(this.cacheFile(key, SNAPSHOT_FILE_EXTENSION), async () => {
      const body = JSON.stringify([SNAPSHOT_FORMAT_VERSION, key, snapshot]);
      return `${inputKey(body)}\n${body}`;
    });
  }

  private async writeCacheFile(file: string | null, encode: () => Promise<Uint8Array | string>): Promise<void> {
    if (!file || !this.options.cacheDirectory) return;
    const temporary = `${file}.${process.pid}.${this.writeSequence += 1}.tmp`;
    try {
      await fs.mkdir(this.options.cacheDirectory, { recursive: true });
      await fs.writeFile(temporary, await encode());
      await fs.rename(temporary, file);
      await this.pruneDiskCache();
    } catch {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      // Persistence is an optimization.
    }
  }

  private async pruneDiskCache(): Promise<void> {
    const directory = this.options.cacheDirectory!;
    const names = await fs.readdir(directory);
    const legacy = names.filter((name) => name.endsWith(LEGACY_CACHE_FILE_EXTENSION));
    const current = names.filter((name) => name.endsWith(CACHE_FILE_EXTENSION));
    const entries = (await Promise.all(current.map(async (name) => {
      const file = path.join(directory, name);
      try {
        return { file, modified: (await fs.stat(file)).mtimeMs };
      } catch {
        return null;
      }
    }))).filter((entry): entry is { file: string; modified: number } => entry !== null);
    entries.sort((a, b) => b.modified - a.modified);
    // A snapshot is only kept together with its history.
    const kept = new Set(entries.slice(0, DISK_CACHE_ENTRIES).map((entry) => path.basename(entry.file, CACHE_FILE_EXTENSION)));
    const orphans = names.filter((name) => name.endsWith(SNAPSHOT_FILE_EXTENSION) && !kept.has(path.basename(name, SNAPSHOT_FILE_EXTENSION)));
    await Promise.all([
      ...orphans.map((name) => fs.rm(path.join(directory, name), { force: true })),
      ...legacy.map((name) => fs.rm(path.join(directory, name), { force: true })),
      ...entries.slice(DISK_CACHE_ENTRIES).map((entry) => fs.rm(entry.file, { force: true }))
    ]);
  }
}

const COMMIT_FLAG_MERGE = 1;
const COMMIT_FLAG_LFS = 2;

/**
 * Encodes an analytics history into a compact little-endian binary payload so
 * typed arrays (`Int32Array`, `Float64Array`) are copied directly without
 * boxing millions of numbers through JSON.
 */
export function encodeStoredHistory(key: string, history: AnalyticsHistory): Buffer {
  const commits = history.commits;
  const commitCount = commits.length;
  let totalChangeInts = 0;
  let totalLfsFloats = 0;
  const hashes: string[] = [];
  for (let i = 0; i < commitCount; i += 1) {
    const commit = commits[i]!;
    hashes.push(commit.hash);
    totalChangeInts += commit.changes.length;
    if (commit.lfsSizes && commit.lfsSizes.length > 0) totalLfsFloats += commit.lfsSizes.length;
  }

  const metaJson = JSON.stringify([
    key,
    history.head,
    history.paths,
    history.identities.map(({ name, email }) => [name, email])
  ]);
  const metaBytes = Buffer.from(metaJson, "utf8");
  const hashesBytes = commitCount > 0 ? Buffer.from(hashes.join("\n"), "utf8") : Buffer.alloc(0);

  const timesOffset = CACHE_HEADER_BYTES;
  const lfsOffset = timesOffset + commitCount * 8;
  const tzOffset = lfsOffset + totalLfsFloats * 8;
  const identityOffset = tzOffset + commitCount * 4;
  const changeCountOffset = identityOffset + commitCount * 4;
  const changesOffset = changeCountOffset + commitCount * 4;
  const flagsOffset = changesOffset + totalChangeInts * 4;
  const hashesOffset = flagsOffset + commitCount;
  const metaOffset = hashesOffset + hashesBytes.byteLength;
  const totalBytes = metaOffset + metaBytes.byteLength;

  const out = Buffer.allocUnsafe(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, CACHE_MAGIC, true);
  view.setUint32(4, CACHE_FORMAT_VERSION, true);
  view.setUint32(8, history.truncated ? 1 : 0, true);
  view.setUint32(12, commitCount, true);
  view.setUint32(16, totalChangeInts, true);
  view.setUint32(20, totalLfsFloats, true);
  view.setUint32(24, metaBytes.byteLength, true);
  view.setUint32(28, hashesBytes.byteLength, true);
  view.setUint32(32, 0, true);
  view.setUint32(36, 0, true);

  let changeCursor = changesOffset;
  let lfsCursor = lfsOffset;
  for (let i = 0; i < commitCount; i += 1) {
    const commit = commits[i]!;
    view.setFloat64(timesOffset + i * 8, commit.time, true);
    view.setInt32(tzOffset + i * 4, commit.tzOffsetMinutes, true);
    view.setInt32(identityOffset + i * 4, commit.identity, true);
    view.setUint32(changeCountOffset + i * 4, commit.changes.length, true);
    const hasLfsSizes = Boolean(commit.lfsSizes && commit.lfsSizes.length > 0);
    out[flagsOffset + i] = (commit.merge ? COMMIT_FLAG_MERGE : 0) | (hasLfsSizes ? COMMIT_FLAG_LFS : 0);

    const changeBytes = commit.changes.byteLength;
    if (changeBytes > 0) {
      if (IS_LITTLE_ENDIAN) {
        out.set(new Uint8Array(commit.changes.buffer, commit.changes.byteOffset, changeBytes), changeCursor);
      } else {
        for (let j = 0; j < commit.changes.length; j += 1) {
          view.setInt32(changeCursor + j * 4, commit.changes[j]!, true);
        }
      }
      changeCursor += changeBytes;
    }

    if (hasLfsSizes && commit.lfsSizes) {
      if (commit.lfsSizes.length !== commit.changes.length / CHANGE_STRIDE) {
        throw new Error("Analytics commit LFS sizes must match change count.");
      }
      const lfsBytes = commit.lfsSizes.byteLength;
      if (IS_LITTLE_ENDIAN) {
        out.set(new Uint8Array(commit.lfsSizes.buffer, commit.lfsSizes.byteOffset, lfsBytes), lfsCursor);
      } else {
        for (let j = 0; j < commit.lfsSizes.length; j += 1) {
          view.setFloat64(lfsCursor + j * 8, commit.lfsSizes[j]!, true);
        }
      }
      lfsCursor += lfsBytes;
    }
  }

  if (hashesBytes.byteLength > 0) out.set(hashesBytes, hashesOffset);
  out.set(metaBytes, metaOffset);
  return out;
}

/** Decodes a binary analytics history payload, returning null on format, key, or bounds mismatch. */
export function decodeStoredHistory(buffer: Uint8Array, expectedKey: string): AnalyticsHistory | null {
  if (buffer.byteLength < CACHE_HEADER_BYTES) return null;
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  if (view.getUint32(0, true) !== CACHE_MAGIC || view.getUint32(4, true) !== CACHE_FORMAT_VERSION) return null;

  const flags = view.getUint32(8, true);
  const commitCount = view.getUint32(12, true);
  const totalChangeInts = view.getUint32(16, true);
  const totalLfsFloats = view.getUint32(20, true);
  const metaByteLength = view.getUint32(24, true);
  const hashesByteLength = view.getUint32(28, true);

  const timesOffset = CACHE_HEADER_BYTES;
  const lfsOffset = timesOffset + commitCount * 8;
  const tzOffset = lfsOffset + totalLfsFloats * 8;
  const identityOffset = tzOffset + commitCount * 4;
  const changeCountOffset = identityOffset + commitCount * 4;
  const changesOffset = changeCountOffset + commitCount * 4;
  const flagsOffset = changesOffset + totalChangeInts * 4;
  const hashesOffset = flagsOffset + commitCount;
  const metaOffset = hashesOffset + hashesByteLength;
  const expectedBytes = metaOffset + metaByteLength;
  if (expectedBytes !== buffer.byteLength) return null;

  const metaRaw = Buffer.from(buffer.buffer, buffer.byteOffset + metaOffset, metaByteLength).toString("utf8");
  let meta: unknown;
  try {
    meta = JSON.parse(metaRaw);
  } catch {
    return null;
  }
  if (!Array.isArray(meta) || meta.length !== 4 || meta[0] !== expectedKey || typeof meta[1] !== "string" || !Array.isArray(meta[2]) || !Array.isArray(meta[3])) {
    return null;
  }
  const head = meta[1];
  const paths = meta[2] as string[];
  const rawIdentities = meta[3] as Array<[string, string]>;
  const identities = rawIdentities.map(([name, email]) => ({ name, email }));

  const hashes = commitCount > 0
    ? Buffer.from(buffer.buffer, buffer.byteOffset + hashesOffset, hashesByteLength).toString("utf8").split("\n")
    : [];
  if (hashes.length !== commitCount) return null;

  // Copy bulk typed-array payloads into dedicated tightly-sized backing buffers
  // so per-commit views are zero-copy subarrays and the decompressed buffer can be GC'd.
  const allChanges = new Int32Array(totalChangeInts);
  if (totalChangeInts > 0) {
    if (IS_LITTLE_ENDIAN) {
      new Uint8Array(allChanges.buffer).set(buffer.subarray(changesOffset, changesOffset + totalChangeInts * 4));
    } else {
      for (let i = 0; i < totalChangeInts; i += 1) {
        allChanges[i] = view.getInt32(changesOffset + i * 4, true);
      }
    }
  }

  const allLfsSizes = totalLfsFloats > 0 ? new Float64Array(totalLfsFloats) : null;
  if (allLfsSizes) {
    if (IS_LITTLE_ENDIAN) {
      new Uint8Array(allLfsSizes.buffer).set(buffer.subarray(lfsOffset, lfsOffset + totalLfsFloats * 8));
    } else {
      for (let i = 0; i < totalLfsFloats; i += 1) {
        allLfsSizes[i] = view.getFloat64(lfsOffset + i * 8, true);
      }
    }
  }

  const commits: HistoryCommit[] = [];
  let changeCursor = 0;
  let lfsCursor = 0;
  for (let i = 0; i < commitCount; i += 1) {
    const changeLength = view.getUint32(changeCountOffset + i * 4, true);
    if (changeLength % CHANGE_STRIDE !== 0 || changeCursor + changeLength > totalChangeInts) return null;
    const changes = allChanges.subarray(changeCursor, changeCursor + changeLength);
    changeCursor += changeLength;

    const commitFlag = buffer[flagsOffset + i]!;
    const commit: HistoryCommit = {
      hash: hashes[i]!,
      time: view.getFloat64(timesOffset + i * 8, true),
      tzOffsetMinutes: view.getInt32(tzOffset + i * 4, true),
      identity: view.getInt32(identityOffset + i * 4, true),
      merge: (commitFlag & COMMIT_FLAG_MERGE) !== 0,
      changes
    };
    if (commitFlag & COMMIT_FLAG_LFS) {
      const lfsLength = changeLength / CHANGE_STRIDE;
      if (!allLfsSizes || lfsCursor + lfsLength > totalLfsFloats) return null;
      commit.lfsSizes = allLfsSizes.subarray(lfsCursor, lfsCursor + lfsLength);
      lfsCursor += lfsLength;
    }
    commits.push(commit);
  }

  if (changeCursor !== totalChangeInts || lfsCursor !== totalLfsFloats) return null;

  return {
    head,
    truncated: (flags & 1) !== 0,
    paths,
    identities,
    commits
  };
}

/** Lowercase extension with its dot, the whole name for dotfiles, or an empty string. */
export function fileExtension(filePath: string): string {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot === 0) return name.toLowerCase();
  return dot === -1 ? "" : name.slice(dot).toLowerCase();
}

function emptyTree(): TreeSummary {
  return { files: 0, lfsFiles: 0, lfsBytes: 0, gitBytes: 0, types: [], otherTypes: null, binaryTypesOutsideLfs: [], largeFilesOutsideLfs: [], largeFilesOutsideLfsCount: 0 };
}

/** Parses `[commit id, "ahead behind"]` rows, leaving out rows without numbers. */
function parseDrift(rows: string[][]): BranchDrift["tips"] {
  return Object.fromEntries(rows.flatMap(([hash = "", drift = ""]) => {
    const match = /^(\d+) (\d+)$/.exec(drift);
    return hash && match ? [[hash, [Number(match[1]), Number(match[2])] as [number, number]]] : [];
  }));
}

function inputKey(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
