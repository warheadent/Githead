import { createHash } from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { CommitHistoryScope, GitCommitGraphRow } from "../shared/types";
import { mapWithConcurrency } from "./asyncMap";
import { estimateRetainedBytes, type RepoReadPaths } from "./immutableReadCache";

/**
 * Total retained heap budget for cached commit history page windows across all
 * repositories and scopes.
 */
export const HISTORY_PAGE_CACHE_MAX_BYTES = 16 * 1024 * 1024;
/**
 * Maximum retained bytes for one `(repo, scope)` sliding window. Holds roughly
 * 10 000 typical commit rows while capping per-session memory.
 */
export const HISTORY_PAGE_CACHE_MAX_SESSION_BYTES = 8 * 1024 * 1024;
/** Maximum number of `(repo, scope)` windows retained simultaneously. */
export const HISTORY_PAGE_CACHE_MAX_SESSIONS = 8;
/** Idle lifetime before cached windows are dropped and relative dates refresh. */
export const HISTORY_PAGE_CACHE_IDLE_TTL_MS = 60_000;
/** Maximum repositories retained in the ref-store-keyed tips cache. */
export const HISTORY_TIPS_CACHE_MAX_REPOS = 32;
/** Minimum rows prefetched when paging past the first page (`skip > 0`). */
export const HISTORY_PREFETCH_MIN_CHUNK_ROWS = 1_000;
/** Maximum rows prefetched in a single speculative chunk. */
export const HISTORY_PREFETCH_MAX_CHUNK_ROWS = 4_000;
/** Loose-ref walk cap before falling back to Git's `for-each-ref`. */
export const HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES = 4_000;
/** Files up to this size (`packed-refs`, `HEAD`, `shallow`, `tables.list`) are hashed by content. */
export const HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES = 1 * 1024 * 1024;

const LOOSE_REF_STAT_CONCURRENCY = 64;

export interface HistoryTipsSnapshot {
  token: string | null;
  hasHead: boolean;
  hasHistoryRefs: boolean;
}

export interface CachedHistoryTips {
  refStoreFingerprint: string;
  shallowPath: string;
  tips: HistoryTipsSnapshot & { token: string };
}

export type HistoryWindowReadPlan =
  | { kind: "hit"; rows: GitCommitGraphRow[] }
  | { kind: "extend"; prefixRows: GitCommitGraphRow[]; fetchSkip: number; fetchCount: number }
  | { kind: "replace"; fetchSkip: number; fetchCount: number };

interface HistoryWindowSession {
  key: string;
  repoKey: string;
  scope: CommitHistoryScope;
  tipsToken: string;
  repoFingerprint: string;
  windowStart: number;
  rows: GitCommitGraphRow[];
  rowBytes: number[];
  exhausted: boolean;
  bytes: number;
  createdAt: number;
  lastAccessedAt: number;
}

export interface CommitHistoryPageCacheOptions {
  maxBytes?: number;
  maxSessionBytes?: number;
  maxSessions?: number;
  idleTtlMs?: number;
  maxTipsRepos?: number;
  now?: () => number;
}

/**
 * Bounded cache for commit history pagination:
 * - Maps a cheap filesystem ref-store fingerprint to the last verified
 *   `HistoryTipsSnapshot` so unchanged pages skip spawning `rev-parse` and
 *   streaming `for-each-ref`.
 * - Keeps a byte- and TTL-bounded sliding window of parsed `git log` rows per
 *   `(repo, scope)` keyed by `(tipsToken, repoFingerprint)` so sequential
 *   scrolling grows geometrically in O(N) total commits walked instead of
 *   re-walking O(K^2) commits with repeated `--skip`.
 */
export class CommitHistoryPageCache {
  private readonly maxBytes: number;
  private readonly maxSessionBytes: number;
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly maxTipsRepos: number;
  private readonly now: () => number;
  private readonly tipsByRepo = new Map<string, CachedHistoryTips>();
  private readonly sessions = new Map<string, HistoryWindowSession>();
  private totalBytes = 0;
  private cleanupTimer: NodeJS.Timeout | undefined;

  constructor(options: CommitHistoryPageCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? HISTORY_PAGE_CACHE_MAX_BYTES;
    this.maxSessionBytes = Math.min(options.maxSessionBytes ?? HISTORY_PAGE_CACHE_MAX_SESSION_BYTES, this.maxBytes);
    this.maxSessions = options.maxSessions ?? HISTORY_PAGE_CACHE_MAX_SESSIONS;
    this.idleTtlMs = options.idleTtlMs ?? HISTORY_PAGE_CACHE_IDLE_TTL_MS;
    this.maxTipsRepos = options.maxTipsRepos ?? HISTORY_TIPS_CACHE_MAX_REPOS;
    this.now = options.now ?? (() => Date.now());
  }

  get sessionCount(): number {
    return this.sessions.size;
  }

  get bytes(): number {
    return this.totalBytes;
  }

  get tipsCount(): number {
    return this.tipsByRepo.size;
  }

  getTips(repoKey: string): CachedHistoryTips | undefined {
    const entry = this.tipsByRepo.get(repoKey);
    if (!entry) return undefined;
    this.tipsByRepo.delete(repoKey);
    this.tipsByRepo.set(repoKey, entry);
    return entry;
  }

  setTips(repoKey: string, entry: CachedHistoryTips): void {
    this.tipsByRepo.delete(repoKey);
    this.tipsByRepo.set(repoKey, entry);
    while (this.tipsByRepo.size > this.maxTipsRepos) {
      const oldestKey = this.tipsByRepo.keys().next().value;
      if (oldestKey === undefined) break;
      this.tipsByRepo.delete(oldestKey);
    }
  }

  planWindowRead(
    repoKey: string,
    scope: CommitHistoryScope,
    tipsToken: string,
    repoFingerprint: string,
    skip: number,
    limit: number,
    isRefresh: boolean
  ): HistoryWindowReadPlan {
    const now = this.now();
    this.pruneExpired(now);
    const key = sessionKey(repoKey, scope);
    const session = this.sessions.get(key);
    if (session) {
      const stale = session.tipsToken !== tipsToken
        || session.repoFingerprint !== repoFingerprint
        || (isRefresh && now - session.createdAt > this.idleTtlMs);
      if (stale) {
        this.deleteSession(key);
      } else {
        session.lastAccessedAt = now;
        this.sessions.delete(key);
        this.sessions.set(key, session);
        return planAgainstSession(session, skip, limit);
      }
    }
    return planWithoutSession(skip, limit);
  }

  storeWindowChunk(
    repoKey: string,
    scope: CommitHistoryScope,
    tipsToken: string,
    repoFingerprint: string,
    fetchSkip: number,
    fetchCount: number,
    fetchedRows: readonly GitCommitGraphRow[]
  ): void {
    const now = this.now();
    this.pruneExpired(now);
    const key = sessionKey(repoKey, scope);
    const exhausted = fetchedRows.length < fetchCount;
    const fetchedEnd = fetchSkip + fetchedRows.length;
    const existing = this.sessions.get(key);

    let windowStart = fetchSkip;
    let rows: GitCommitGraphRow[];
    let rowBytes: number[];
    let bytes: number;
    let createdAt = now;

    if (existing && existing.tipsToken === tipsToken && existing.repoFingerprint === repoFingerprint) {
      const existingEnd = existing.windowStart + existing.rows.length;
      if (existing.windowStart <= fetchSkip && (existingEnd >= fetchedEnd || (existing.exhausted && existingEnd >= fetchSkip))) {
        existing.lastAccessedAt = now;
        this.sessions.delete(key);
        this.sessions.set(key, existing);
        this.scheduleCleanup();
        return;
      }
      if (fetchSkip >= existing.windowStart && fetchSkip <= existingEnd) {
        const overlap = existingEnd - fetchSkip;
        const tail = overlap > 0 ? fetchedRows.slice(overlap) : fetchedRows;
        const tailBytes = tail.map(estimateRowBytes);
        windowStart = existing.windowStart;
        rows = [...existing.rows, ...tail];
        rowBytes = [...existing.rowBytes, ...tailBytes];
        bytes = existing.bytes + sumNumbers(tailBytes);
        createdAt = existing.createdAt;
      } else {
        rowBytes = fetchedRows.map(estimateRowBytes);
        rows = [...fetchedRows];
        bytes = sumNumbers(rowBytes);
      }
    } else {
      rowBytes = fetchedRows.map(estimateRowBytes);
      rows = [...fetchedRows];
      bytes = sumNumbers(rowBytes);
    }

    // Trim from the front to stay strictly inside the per-session byte budget,
    // retaining the trailing window where sequential scrolling continues.
    if (bytes > this.maxSessionBytes && rows.length > 0) {
      let dropCount = 0;
      let droppedBytes = 0;
      while (dropCount < rows.length && bytes - droppedBytes > this.maxSessionBytes) {
        droppedBytes += rowBytes[dropCount] ?? 0;
        dropCount += 1;
      }
      if (dropCount >= rows.length) {
        this.deleteSession(key);
        return;
      }
      windowStart += dropCount;
      rows = rows.slice(dropCount);
      rowBytes = rowBytes.slice(dropCount);
      bytes -= droppedBytes;
    }

    this.deleteSession(key);
    const session: HistoryWindowSession = {
      key,
      repoKey,
      scope,
      tipsToken,
      repoFingerprint,
      windowStart,
      rows,
      rowBytes,
      exhausted,
      bytes,
      createdAt,
      lastAccessedAt: now
    };
    this.sessions.set(key, session);
    this.totalBytes += bytes;

    for (const [oldestKey] of this.sessions) {
      if (this.sessions.size <= this.maxSessions && this.totalBytes <= this.maxBytes) break;
      if (oldestKey === key) break;
      this.deleteSession(oldestKey);
    }
    this.scheduleCleanup();
  }

  invalidateScope(repoKey: string, scope: CommitHistoryScope): void {
    this.deleteSession(sessionKey(repoKey, scope));
  }

  invalidateRepo(repoKey: string): void {
    this.tipsByRepo.delete(repoKey);
    for (const [key, session] of this.sessions) {
      if (session.repoKey === repoKey) this.deleteSession(key);
    }
  }

  clear(): void {
    this.tipsByRepo.clear();
    this.sessions.clear();
    this.totalBytes = 0;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, session] of this.sessions) {
      if (now - session.lastAccessedAt > this.idleTtlMs) {
        this.deleteSession(key);
      }
    }
  }

  private deleteSession(key: string): void {
    const existing = this.sessions.get(key);
    if (!existing) return;
    this.sessions.delete(key);
    this.totalBytes -= existing.bytes;
    if (this.sessions.size === 0 && this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private scheduleCleanup(): void {
    if (this.sessions.size === 0 || !Number.isFinite(this.idleTtlMs) || this.idleTtlMs <= 0) return;
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      this.pruneExpired(this.now());
      if (this.sessions.size > 0) this.scheduleCleanup();
    }, this.idleTtlMs);
    this.cleanupTimer.unref();
  }
}

function sessionKey(repoKey: string, scope: CommitHistoryScope): string {
  return `${repoKey}\0${scope}`;
}

function planAgainstSession(session: HistoryWindowSession, skip: number, limit: number): HistoryWindowReadPlan {
  const windowEnd = session.windowStart + session.rows.length;
  const requestedEnd = skip + limit;
  if (skip >= session.windowStart && (session.exhausted || requestedEnd <= windowEnd)) {
    const offset = skip - session.windowStart;
    return { kind: "hit", rows: session.rows.slice(offset, offset + limit) };
  }
  if (skip >= session.windowStart && skip <= windowEnd) {
    const needed = requestedEnd - windowEnd;
    const geometricTarget = Math.min(
      HISTORY_PREFETCH_MAX_CHUNK_ROWS,
      Math.max(HISTORY_PREFETCH_MIN_CHUNK_ROWS, session.rows.length * 2)
    );
    return {
      kind: "extend",
      prefixRows: session.rows.slice(skip - session.windowStart),
      fetchSkip: windowEnd,
      fetchCount: Math.max(needed, geometricTarget)
    };
  }
  return planWithoutSession(skip, limit);
}

function planWithoutSession(skip: number, limit: number): HistoryWindowReadPlan {
  // Keep initial first-page loads minimal so opening a repository does no
  // speculative work; start prefetching once the caller actually pages forward.
  const fetchCount = skip === 0 ? limit : Math.max(limit, HISTORY_PREFETCH_MIN_CHUNK_ROWS);
  return { kind: "replace", fetchSkip: skip, fetchCount };
}

function estimateRowBytes(row: GitCommitGraphRow): number {
  return estimateRetainedBytes(row);
}

function sumNumbers(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}

/**
 * Computes a cheap filesystem fingerprint of everything that determines
 * `readHistoryTips` (`HEAD`, its symbolic target loose ref, `shallow`,
 * `packed-refs`, `reftable/tables.list`, and loose refs under `refs/`).
 *
 * Returns `null` whenever the repository directory or `HEAD` is missing, a ref
 * lock file is present, a loose ref symlink is encountered, or the loose-ref
 * count exceeds the walk cap, signalling callers to run Git directly.
 */
export async function readHistoryRefStoreFingerprint(
  repoPath: string,
  paths: RepoReadPaths,
  shallowPath = path.join(paths.commonDir, "shallow"),
  env: NodeJS.ProcessEnv = process.env
): Promise<string | null> {
  const separateWorktree = paths.gitDir !== paths.commonDir;
  const headPath = path.join(paths.gitDir, "HEAD");
  const packedRefsPath = path.join(paths.commonDir, "packed-refs");
  const commonReftablePath = path.join(paths.commonDir, "reftable", "tables.list");
  const worktreeReftablePath = path.join(paths.gitDir, "reftable", "tables.list");
  const lockPaths = [
    path.join(paths.gitDir, "HEAD.lock"),
    path.join(paths.commonDir, "packed-refs.lock"),
    path.join(paths.commonDir, "reftable", "tables.list.lock"),
    ...(separateWorktree ? [path.join(paths.gitDir, "reftable", "tables.list.lock")] : [])
  ];

  const [
    repoExists,
    headBytes,
    shallowIdentity,
    packedRefsIdentity,
    commonReftableIdentity,
    worktreeReftableIdentity,
    anyLockPresent,
    commonLooseDigest,
    worktreeLooseDigest
  ] = await Promise.all([
    pathExists(repoPath),
    readRequiredSmallFile(headPath, 64 * 1024),
    readOptionalFileIdentity(shallowPath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true),
    readOptionalFileIdentity(packedRefsPath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, false),
    readOptionalFileIdentity(commonReftablePath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true),
    separateWorktree
      ? readOptionalFileIdentity(worktreeReftablePath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true)
      : Promise.resolve("same"),
    hasAnyFile(lockPaths),
    fingerprintLooseRefsTree(path.join(paths.commonDir, "refs"), HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES),
    separateWorktree
      ? fingerprintLooseRefsTree(path.join(paths.gitDir, "refs"), HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES)
      : Promise.resolve("same")
  ]);

  if (
    !repoExists
    || headBytes === null
    || shallowIdentity === null
    || packedRefsIdentity === null
    || commonReftableIdentity === null
    || worktreeReftableIdentity === null
    || anyLockPresent
    || commonLooseDigest === null
    || worktreeLooseDigest === null
  ) {
    return null;
  }

  // Also hash the content of HEAD's symbolic target loose ref when present so
  // commits on the checked-out branch never depend on timestamp resolution.
  const headTargetIdentity = await readSymbolicHeadTargetIdentity(headBytes, paths);
  if (headTargetIdentity === null) return null;

  return createHash("sha256")
    .update(`shallowPath:${shallowPath}\0`)
    .update(`shallowEnv:${env.GIT_SHALLOW_FILE ?? ""}\0`)
    .update(`head:`)
    .update(headBytes)
    .update(`\0headTarget:${headTargetIdentity}\0`)
    .update(`shallow:${shallowIdentity}\0`)
    .update(`packed:${packedRefsIdentity}\0`)
    .update(`reftableCommon:${commonReftableIdentity}\0`)
    .update(`reftableWorktree:${worktreeReftableIdentity}\0`)
    .update(`looseCommon:${commonLooseDigest}\0`)
    .update(`looseWorktree:${worktreeLooseDigest}`)
    .digest("hex");
}

async function readSymbolicHeadTargetIdentity(headBytes: Buffer, paths: RepoReadPaths): Promise<string | null> {
  const text = headBytes.toString("utf8").trim();
  if (!text.startsWith("ref:")) return "detached";
  const refName = text.slice("ref:".length).trim();
  if (!refName.startsWith("refs/")) return "other";
  const isWorktreeRef = refName.startsWith("refs/bisect/")
    || refName.startsWith("refs/rewritten/")
    || refName.startsWith("refs/worktree/");
  const baseDir = isWorktreeRef ? paths.gitDir : paths.commonDir;
  const resolved = path.resolve(baseDir, refName);
  const relative = path.relative(baseDir, resolved);
  if (relative.startsWith("..") || path.isAbsolute(relative)) return null;
  return readOptionalFileIdentity(resolved, 4 * 1024, true);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function hasAnyFile(filePaths: readonly string[]): Promise<boolean> {
  const results = await Promise.all(filePaths.map(async (filePath) => {
    try {
      await fs.lstat(filePath);
      return true;
    } catch (error) {
      return !isMissingError(error);
    }
  }));
  return results.some(Boolean);
}

async function readRequiredSmallFile(filePath: string, maxBytes: number): Promise<Buffer | null> {
  let stats: BigIntStats;
  try {
    stats = await fs.lstat(filePath, { bigint: true });
  } catch {
    return null;
  }
  if (!stats.isFile() || stats.size > BigInt(maxBytes)) return null;
  return readFileUpTo(filePath, Number(stats.size));
}

async function readOptionalFileIdentity(
  filePath: string,
  contentLimitBytes: number,
  requireContent: boolean
): Promise<string | null> {
  let stats: BigIntStats;
  try {
    stats = await fs.lstat(filePath, { bigint: true });
  } catch (error) {
    return isMissingError(error) ? "missing" : null;
  }
  if (!stats.isFile()) return null;
  const statIdentity = formatBigIntStat(stats);
  if (stats.size > BigInt(contentLimitBytes)) {
    return requireContent ? null : `stat:${statIdentity}`;
  }
  const content = await readFileUpTo(filePath, Number(stats.size));
  if (!content) return requireContent ? null : `stat:${statIdentity}`;
  return `content:${content.byteLength}:${createHash("sha256").update(content).digest("hex")}`;
}

async function fingerprintLooseRefsTree(rootDir: string, maxEntries: number): Promise<string | null> {
  let rootEntries: Dirent[];
  try {
    rootEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    return isMissingError(error) ? "missing" : null;
  }

  const fileEntries: { relativePath: string; fullPath: string }[] = [];
  const dirMarkers: string[] = [];
  let seenCount = 0;

  const visit = async (dirPath: string, relativePrefix: string, entries: Dirent[]): Promise<boolean> => {
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const subdirs: { fullPath: string; relativePath: string }[] = [];
    for (const entry of entries) {
      if (entry.name.endsWith(".lock")) return false;
      if (entry.isSymbolicLink()) return false;
      seenCount += 1;
      if (seenCount > maxEntries) return false;
      const fullPath = path.join(dirPath, entry.name);
      const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirMarkers.push(relativePath);
        subdirs.push({ fullPath, relativePath });
      } else if (entry.isFile()) {
        fileEntries.push({ relativePath, fullPath });
      } else {
        return false;
      }
    }
    for (const subdir of subdirs) {
      let children: Dirent[];
      try {
        children = await fs.readdir(subdir.fullPath, { withFileTypes: true });
      } catch {
        return false;
      }
      if (!(await visit(subdir.fullPath, subdir.relativePath, children))) return false;
    }
    return true;
  };

  if (!(await visit(rootDir, "", rootEntries))) return null;

  let statFailed = false;
  const fileIdentities = await mapWithConcurrency(fileEntries, LOOSE_REF_STAT_CONCURRENCY, async (entry) => {
    try {
      const stats = await fs.lstat(entry.fullPath, { bigint: true });
      if (!stats.isFile()) {
        statFailed = true;
        return "";
      }
      return `${entry.relativePath}\0${formatBigIntStat(stats)}`;
    } catch {
      statFailed = true;
      return "";
    }
  });
  if (statFailed) return null;

  const hash = createHash("sha256");
  for (const dir of dirMarkers) {
    hash.update(`d:${dir}\0`);
  }
  for (const identity of fileIdentities) {
    hash.update(`f:${identity}\0`);
  }
  return hash.digest("hex");
}

function formatBigIntStat(stats: BigIntStats): string {
  return `${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.dev}`;
}

async function readFileUpTo(filePath: string, expectedSize: number): Promise<Buffer | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.allocUnsafe(expectedSize + 1);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return length > expectedSize ? null : buffer.subarray(0, length);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function isMissingError(error: unknown): boolean {
  const code = error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : "";
  return code === "ENOENT" || code === "ENOTDIR";
}
