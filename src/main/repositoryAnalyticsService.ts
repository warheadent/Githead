import { createHash, randomUUID } from "node:crypto";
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

export const DEFAULT_ANALYTICS_MAX_COMMITS = 50_000;
export const DEFAULT_ANALYTICS_MAX_FILE_CHANGES = 1_500_000;
const CACHE_FORMAT_VERSION = 3;
const CACHE_MAGIC = 0x43414847; // "GHAC" (little-endian)
const CACHE_HEADER_BYTES = 40;
const CACHE_FILE_EXTENSION = ".bin.gz";
const LEGACY_CACHE_FILE_EXTENSION = ".json.gz";
/** Bump when a saved tree summary or branch drift changes shape or meaning. */
const SAVED_FORMAT_VERSION = 1;
const TREE_FILE_EXTENSION = ".tree";
const DRIFT_FILE_EXTENSION = ".drift";
const IS_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
const MEMORY_CACHE_ENTRIES = 3;
const DISK_CACHE_ENTRIES = 20;
const BRANCH_LIMIT = 200;
const TAG_LIMIT = 200;
const FALLBACK_DRIFT_LIMIT = 50;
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
  /** Tree summaries and branch drift are saved only with a version and never reused by another one. */
  appVersion?: string;
  /** Milliseconds since the epoch. */
  now?: () => number;
  maxCommits?: number;
  maxFileChanges?: number;
  /** Parallel `git log` processes for history reads. Defaults to the core count minus one, up to six. */
  historyConcurrency?: number;
}

/** Commits ahead of and behind the base, by branch tip commit. */
type DriftByTip = Record<string, [ahead: number, behind: number]>;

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

/**
 * Computes repository analytics from local Git data. Parsed history is cached
 * in memory and on disk by HEAD commit, and later requests only read commits
 * added since the cached HEAD when it is still an ancestor.
 */
export class RepositoryAnalyticsService {
  private readonly histories = new Map<string, AnalyticsHistory>();
  private readonly trees = new Map<string, { head: string; summary: TreeSummary }>();
  private readonly results = new Map<string, CachedAnalytics>();
  private readonly pendingWrites = new Map<string, Promise<void>>();
  private readonly now: () => number;
  private readonly maxCommits: number;
  private readonly maxFileChanges: number;

  constructor(private readonly runner: ProcessRunner, private readonly options: RepositoryAnalyticsServiceOptions = {}) {
    this.now = options.now ?? Date.now;
    this.maxCommits = options.maxCommits ?? DEFAULT_ANALYTICS_MAX_COMMITS;
    this.maxFileChanges = options.maxFileChanges ?? DEFAULT_ANALYTICS_MAX_FILE_CHANGES;
  }

  getAnalytics(query: RepositoryAnalyticsQuery & { knownInputKey?: undefined }, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics>;
  getAnalytics(query: RepositoryAnalyticsQuery, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics | null>;
  async getAnalytics(query: RepositoryAnalyticsQuery, onProgress?: AnalyticsProgressReporter): Promise<RepositoryAnalytics | null> {
    const { repoPath } = query;
    await this.assertRepository(repoPath);
    const [head, branch] = await Promise.all([this.readHead(repoPath), this.readCurrentBranch(repoPath)]);
    const loaded = head ? await this.loadHistory(repoPath, head, onProgress) : null;
    const history = loaded?.history ?? null;
    const pendingWrite = loaded?.pendingWrite ?? null;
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
      const tree = rebuildHistory ? (head ? await this.loadTree(repoPath, head) : emptyTree()) : null;
      if (cached?.branchesKey !== branchesKey) report("branches");
      const [tags, branches] = await Promise.all([
        cached?.tagsKey === tagsKey ? cached.data.tags : this.readTags(repoPath),
        cached?.branchesKey === branchesKey ? cached.data.branches
          : head ? this.loadBranches(repoPath, branch, base, branchesKey) : { base: null, branches: [], truncated: false }
      ]);
      const data = tree ? buildRepositoryAnalytics({
        inputKey: key,
        repoPath,
        headHash: head,
        branch,
        now,
        history: history ? { ...history, identities } : null,
        excludePaths: query.excludePaths,
        excludedPathPatterns: query.excludedPathPatterns,
        tree,
        packedBytes,
        branches,
        tags
      }) : {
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

  private async readRefs(repoPath: string): Promise<{ branches: string[]; tags: string[] }> {
    const result = await this.git(repoPath, ["for-each-ref", "--sort=refname", "--format=%(refname)%00%(objectname)%00%(symref)", "refs/heads", "refs/remotes", "refs/tags"]);
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read analytics refs.");
    const rows = result.stdout.split("\n").filter(Boolean);
    return { branches: rows.filter((row) => !row.startsWith("refs/tags/")), tags: rows.filter((row) => row.startsWith("refs/tags/")) };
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
    const pendingWrite = this.scheduleDiskCacheWrite(key, history);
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

  private async loadTree(repoPath: string, head: string): Promise<TreeSummary> {
    const key = getRepoPathKey(repoPath);
    const cached = this.trees.get(key);
    if (cached?.head === head) return cached.summary;
    const summary = await this.withSaved<TreeSummary, TreeSummary>(repoPath, TREE_FILE_EXTENSION, head, async (saved) => {
      if (saved) return { result: saved, save: null };
      const read = await this.readTree(repoPath, head);
      return { result: read.summary, save: read.complete ? read.summary : null };
    });
    this.trees.delete(key);
    this.trees.set(key, { head, summary });
    while (this.trees.size > MEMORY_CACHE_ENTRIES) this.trees.delete(this.trees.keys().next().value!);
    return summary;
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
      // Git prints "BAD" for an object missing from a partial clone. It can arrive later without a new HEAD.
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

  /** Reuses saved drift only while the base commit and every branch are the same. Names and dates always come from Git. */
  private async loadBranches(repoPath: string, currentBranch: string | null, base: string | null, branchesKey: string): Promise<AnalyticsBranches> {
    const baseCommit = base ? (await this.git(repoPath, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`])).stdout.trim() : "";
    if (!baseCommit) return (await this.readBranches(repoPath, currentBranch, base, null)).result;
    return this.withSaved<DriftByTip, AnalyticsBranches>(repoPath, DRIFT_FILE_EXTENSION, [branchesKey, baseCommit],
      (saved) => this.readBranches(repoPath, currentBranch, base, saved));
  }

  private async readBranches(
    repoPath: string,
    currentBranch: string | null,
    base: string | null,
    saved: DriftByTip | null
  ): Promise<{ result: AnalyticsBranches; save: DriftByTip | null }> {
    const fields = ["%(refname)", "%(refname:short)", "%(committerdate:unix)", "%(symref)", "%(objectname)"];
    const run = (withDrift: boolean) => this.git(repoPath, [
      "for-each-ref",
      "--sort=-committerdate",
      `--count=${BRANCH_LIMIT + 1}`,
      `--format=${[...fields, ...(withDrift && base ? [`%(ahead-behind:${base})`] : [])].join("%00")}`,
      "refs/heads",
      "refs/remotes"
    ]);
    let result = await run(!saved);
    let driftInline = Boolean(base);
    if (result.exitCode !== 0 && base) {
      // %(ahead-behind) needs Git 2.41 or later.
      result = await run(false);
      driftInline = false;
    }
    if (result.exitCode !== 0) throw new Error(result.stderr.trim() || "Unable to read branches.");
    const rows = result.stdout.split("\n").filter(Boolean).map((line) => line.split("\0"));
    // A branch moved since the saved drift was matched.
    if (saved && rows.some(([, , , , tip = ""]) => !saved[tip])) return this.readBranches(repoPath, currentBranch, base, null);
    const tips: DriftByTip = {};
    const branches: AnalyticsBranch[] = [];
    for (const [index, [ref = "", name = "", time = "", symref = "", tip = "", drift = ""]] of rows.entries()) {
      const [ahead, behind] = saved?.[tip] ?? drift.split(" ").map((value) => (value === "" ? NaN : Number(value)));
      if (Number.isFinite(ahead) && Number.isFinite(behind)) tips[tip] = [ahead!, behind!];
      if (symref || name === base || index >= BRANCH_LIMIT) continue;
      branches.push({
        name,
        remote: ref.startsWith("refs/remotes/"),
        current: ref === `refs/heads/${currentBranch}`,
        lastCommitAt: Number(time) || 0,
        ahead: Number.isFinite(ahead) ? ahead! : null,
        behind: Number.isFinite(behind) ? behind! : null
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
      result: { base, branches, truncated: rows.length > BRANCH_LIMIT },
      save: !saved && base && driftInline ? tips : null
    };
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

  private async assertRepository(repoPath: string): Promise<void> {
    const result = await this.git(repoPath, ["rev-parse", "--is-inside-work-tree"]);
    if (result.exitCode !== 0 || result.stdout.trim() !== "true") {
      throw new Error(result.stderr.trim() || "Selected folder is not a Git repository.");
    }
  }

  private async readHead(repoPath: string): Promise<string | null> {
    const result = await this.git(repoPath, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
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

  /**
   * Runs `read` with the value an earlier session saved for exactly this input
   * and app version, or null, and saves the value it returns. Any doubt means a
   * normal read.
   */
  private async withSaved<Saved, Result>(
    repoPath: string,
    extension: string,
    input: unknown,
    read: (saved: Saved | null) => Promise<{ result: Result; save: Saved | null }>
  ): Promise<Result> {
    const key = getRepoPathKey(repoPath);
    const file = this.options.appVersion ? this.cacheFile(key, extension) : null;
    if (!file || !await this.hasPlainHistory(repoPath)) return (await read(null)).result;
    const identity = inputKey([SAVED_FORMAT_VERSION, this.options.appVersion, key, input]);
    const { result, save } = await read(await readSavedValue<Saved>(file, identity));
    if (save && await this.hasPlainHistory(repoPath)) {
      const body = JSON.stringify([identity, save]);
      await this.writeCacheFile(file, async () => `${inputKey(body)}\n${body}`);
    }
    return result;
  }

  /** Whether commit ids alone decide the results. Shallow clones, grafts, and `git replace` can change them under the same ids. */
  private async hasPlainHistory(repoPath: string): Promise<boolean> {
    const [state, replacements] = await Promise.all([
      this.git(repoPath, ["rev-parse", "--is-shallow-repository", "--git-path", "info/grafts"]),
      this.git(repoPath, ["for-each-ref", "--count=1", "refs/replace"])
    ]);
    const [shallow, grafts] = state.stdout.trim().split(/\r?\n/);
    if (state.exitCode !== 0 || replacements.exitCode !== 0 || shallow !== "false" || !grafts || replacements.stdout) return false;
    return fs.access(path.resolve(repoPath, grafts)).then(() => false, () => true);
  }

  private cacheFile(key: string, extension = CACHE_FILE_EXTENSION): string | null {
    if (!this.options.cacheDirectory) return null;
    return path.join(this.options.cacheDirectory, `${createHash("sha256").update(key).digest("hex").slice(0, 32)}${extension}`);
  }

  private scheduleDiskCacheWrite(key: string, history: AnalyticsHistory): Promise<void> | null {
    if (!this.options.cacheDirectory) return null;
    const previous = this.pendingWrites.get(key) ?? Promise.resolve();
    const write = previous.then(() => this.writeDiskCache(key, history));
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

  private async writeCacheFile(file: string | null, encode: () => Promise<Uint8Array | string>): Promise<void> {
    if (!file || !this.options.cacheDirectory) return;
    const temporary = `${file}.${randomUUID()}.tmp`;
    try {
      await fs.mkdir(this.options.cacheDirectory, { recursive: true });
      await fs.writeFile(temporary, await encode());
      await fs.rename(temporary, file);
      for (const extension of [CACHE_FILE_EXTENSION, TREE_FILE_EXTENSION, DRIFT_FILE_EXTENSION]) await this.pruneDiskCache(extension);
    } catch {
      await fs.rm(temporary, { force: true }).catch(() => undefined);
      // Persistence is an optimization.
    }
  }

  private async pruneDiskCache(extension: string): Promise<void> {
    const directory = this.options.cacheDirectory!;
    const names = await fs.readdir(directory);
    const legacy = names.filter((name) => name.endsWith(LEGACY_CACHE_FILE_EXTENSION));
    const current = names.filter((name) => name.endsWith(extension));
    const entries = (await Promise.all(current.map(async (name) => {
      const file = path.join(directory, name);
      try {
        return { file, modified: (await fs.stat(file)).mtimeMs };
      } catch {
        return null;
      }
    }))).filter((entry): entry is { file: string; modified: number } => entry !== null);
    entries.sort((a, b) => b.modified - a.modified);
    await Promise.all([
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

/** Reads a saved value. The checksum rejects a damaged file, and the identity one saved for other input. */
async function readSavedValue<T>(file: string, identity: string): Promise<T | null> {
  try {
    const [checksum, body = ""] = (await fs.readFile(file, "utf8")).split("\n");
    if (checksum !== inputKey(body)) return null;
    const [storedIdentity, value] = JSON.parse(body) as [string, T];
    return storedIdentity === identity ? value : null;
  } catch {
    return null;
  }
}

function inputKey(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
