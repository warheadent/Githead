import { createHash } from "node:crypto";
import type { BigIntStats, Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { CommitHistoryOrder, CommitHistoryScope, GitCommitGraphRow } from "../shared/types";
import { mapWithConcurrency } from "./asyncMap";
import { estimateRetainedBytes, type RepoReadPaths } from "./immutableReadCache";
import { getRepoPathKey } from "./repoPath";

/**
 * Total retained heap budget for cached first-page commit history snapshots
 * across all repositories and scopes.
 */
export const HISTORY_PAGE_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Maximum number of `(repo, scope, order)` first-page snapshots retained simultaneously. */
export const HISTORY_PAGE_CACHE_MAX_SESSIONS = 8;
/** Lifetime before cached first-page snapshots expire so relative dates stay fresh. */
export const HISTORY_PAGE_CACHE_IDLE_TTL_MS = 60_000;
/** Maximum repositories retained in the ref-store-keyed tips cache. */
export const HISTORY_TIPS_CACHE_MAX_REPOS = 32;
/** Loose-ref walk cap before falling back to Git's `for-each-ref`. */
export const HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES = 4_000;
/** Files up to this size (`packed-refs`, `HEAD`, `shallow`, `tables.list`) are hashed by content. */
export const HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES = 1 * 1024 * 1024;

const LOOSE_REF_STAT_CONCURRENCY = 64;
/** Loose refs modified within this window are content-hashed to avoid same-tick mtime aliasing on coarse filesystems. */
export const RACY_LOOSE_REF_WINDOW_MS = 2_500;
const RACY_LOOSE_REF_MAX_BYTES = 256;

export interface HistoryTipsSnapshot {
  token: string | null;
  hasHead: boolean;
  hasHistoryRefs: boolean;
  hasVersionTags: boolean;
}

export interface CachedHistoryTips {
  refStoreFingerprint: string;
  shallowPath: string;
  tips: HistoryTipsSnapshot & { token: string };
}

export type HistoryRefStoreFingerprintResult =
  /** `settled` is false while a loose ref is so new that a rewrite could reuse its timestamp. */
  | { kind: "ok"; fingerprint: string; settled: boolean }
  | { kind: "repoChanged" }
  | { kind: "transient" }
  | { kind: "unsupported" };

interface CachedFirstPage {
  key: string;
  repoKey: string;
  tipsToken: string;
  repoFingerprint: string;
  limit: number;
  rows: GitCommitGraphRow[];
  bytes: number;
  createdAt: number;
}

export interface CommitHistoryPageCacheOptions {
  maxBytes?: number;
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
 * - Caches the first page (`skip === 0`) per `(repo, scope, order)` keyed by
 *   `(tipsToken, repoFingerprint, limit)` with a bounded byte budget and TTL
 *   so unchanged refreshes serve in 0 Git spawns while leaving multi-page
 *   sizing owned solely by the renderer's `historyPaging`.
 * - Remembers repositories whose loose-ref count exceeds the fingerprint walk
 *   cap so subsequent pages skip aborted directory walks.
 */
export class CommitHistoryPageCache {
  private readonly maxBytes: number;
  private readonly maxSessions: number;
  private readonly idleTtlMs: number;
  private readonly maxTipsRepos: number;
  private readonly now: () => number;
  private readonly tipsByRepo = new Map<string, CachedHistoryTips>();
  private readonly unsupportedUntilByRepo = new Map<string, number>();
  private readonly firstPages = new Map<string, CachedFirstPage>();
  private totalBytes = 0;
  private cleanupTimer: NodeJS.Timeout | undefined;

  constructor(options: CommitHistoryPageCacheOptions = {}) {
    this.maxBytes = options.maxBytes ?? HISTORY_PAGE_CACHE_MAX_BYTES;
    this.maxSessions = options.maxSessions ?? HISTORY_PAGE_CACHE_MAX_SESSIONS;
    this.idleTtlMs = options.idleTtlMs ?? HISTORY_PAGE_CACHE_IDLE_TTL_MS;
    this.maxTipsRepos = options.maxTipsRepos ?? HISTORY_TIPS_CACHE_MAX_REPOS;
    this.now = options.now ?? (() => Date.now());
  }

  get sessionCount(): number {
    return this.firstPages.size;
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
    this.unsupportedUntilByRepo.delete(repoKey);
    this.tipsByRepo.delete(repoKey);
    this.tipsByRepo.set(repoKey, entry);
    while (this.tipsByRepo.size > this.maxTipsRepos) {
      const oldestKey = this.tipsByRepo.keys().next().value;
      if (oldestKey === undefined) break;
      this.tipsByRepo.delete(oldestKey);
    }
  }

  isFingerprintUnsupported(repoKey: string): boolean {
    const until = this.unsupportedUntilByRepo.get(repoKey);
    if (until === undefined) return false;
    if (this.now() >= until) {
      this.unsupportedUntilByRepo.delete(repoKey);
      return false;
    }
    return true;
  }

  markFingerprintUnsupported(repoKey: string): void {
    this.tipsByRepo.delete(repoKey);
    this.unsupportedUntilByRepo.delete(repoKey);
    this.unsupportedUntilByRepo.set(repoKey, this.now() + this.idleTtlMs);
    while (this.unsupportedUntilByRepo.size > this.maxTipsRepos) {
      const oldestKey = this.unsupportedUntilByRepo.keys().next().value;
      if (oldestKey === undefined) break;
      this.unsupportedUntilByRepo.delete(oldestKey);
    }
  }

  getFirstPage(
    repoKey: string,
    scope: CommitHistoryScope,
    tipsToken: string,
    repoFingerprint: string,
    limit: number,
    order: CommitHistoryOrder = "topology"
  ): GitCommitGraphRow[] | null {
    const now = this.now();
    this.pruneExpired(now);
    const key = sessionKey(repoKey, scope, order);
    const entry = this.firstPages.get(key);
    if (!entry) return null;
    if (
      entry.tipsToken !== tipsToken
      || entry.repoFingerprint !== repoFingerprint
      || entry.limit !== limit
      || now - entry.createdAt > this.idleTtlMs
    ) {
      this.deleteFirstPage(key);
      return null;
    }
    this.firstPages.delete(key);
    this.firstPages.set(key, entry);
    return entry.rows.slice();
  }

  setFirstPage(
    repoKey: string,
    scope: CommitHistoryScope,
    tipsToken: string,
    repoFingerprint: string,
    limit: number,
    rows: readonly GitCommitGraphRow[],
    order: CommitHistoryOrder = "topology"
  ): void {
    const now = this.now();
    this.pruneExpired(now);
    const key = sessionKey(repoKey, scope, order);
    const bytes = estimateRetainedBytes(rows);
    this.deleteFirstPage(key);
    if (bytes > this.maxBytes) return;

    this.firstPages.set(key, {
      key,
      repoKey,
      tipsToken,
      repoFingerprint,
      limit,
      rows: rows.slice(),
      bytes,
      createdAt: now
    });
    this.totalBytes += bytes;

    for (const [oldestKey] of this.firstPages) {
      if (this.firstPages.size <= this.maxSessions && this.totalBytes <= this.maxBytes) break;
      if (oldestKey === key) break;
      this.deleteFirstPage(oldestKey);
    }
    this.scheduleCleanup();
  }

  invalidateScope(repoKey: string, scope: CommitHistoryScope): void {
    this.deleteFirstPage(sessionKey(repoKey, scope, "topology"));
    this.deleteFirstPage(sessionKey(repoKey, scope, "date"));
  }

  invalidateRepo(repoKey: string): void {
    this.tipsByRepo.delete(repoKey);
    this.unsupportedUntilByRepo.delete(repoKey);
    for (const [key, entry] of this.firstPages) {
      if (entry.repoKey === repoKey) this.deleteFirstPage(key);
    }
  }

  clear(): void {
    this.tipsByRepo.clear();
    this.unsupportedUntilByRepo.clear();
    this.firstPages.clear();
    this.totalBytes = 0;
    if (this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private pruneExpired(now: number): void {
    for (const [key, entry] of this.firstPages) {
      if (now - entry.createdAt > this.idleTtlMs) {
        this.deleteFirstPage(key);
      }
    }
  }

  private deleteFirstPage(key: string): void {
    const existing = this.firstPages.get(key);
    if (!existing) return;
    this.firstPages.delete(key);
    this.totalBytes -= existing.bytes;
    if (this.firstPages.size === 0 && this.cleanupTimer) {
      clearTimeout(this.cleanupTimer);
      this.cleanupTimer = undefined;
    }
  }

  private scheduleCleanup(): void {
    if (this.firstPages.size === 0 || !Number.isFinite(this.idleTtlMs) || this.idleTtlMs <= 0) return;
    if (this.cleanupTimer) clearTimeout(this.cleanupTimer);
    this.cleanupTimer = setTimeout(() => {
      this.cleanupTimer = undefined;
      this.pruneExpired(this.now());
      if (this.firstPages.size > 0) this.scheduleCleanup();
    }, this.idleTtlMs);
    this.cleanupTimer.unref();
  }
}

function sessionKey(repoKey: string, scope: CommitHistoryScope, order: CommitHistoryOrder): string {
  return `${repoKey}\0${scope}\0${order}`;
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
  env: NodeJS.ProcessEnv = process.env,
  maxLooseEntries = HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES
): Promise<string | null> {
  const result = await readHistoryRefStoreFingerprintResult(repoPath, paths, shallowPath, env, maxLooseEntries);
  return result.kind === "ok" ? result.fingerprint : null;
}

export async function readHistoryRefStoreFingerprintResult(
  repoPath: string,
  paths: RepoReadPaths,
  shallowPath = path.join(paths.commonDir, "shallow"),
  env: NodeJS.ProcessEnv = process.env,
  maxLooseEntries = HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES
): Promise<HistoryRefStoreFingerprintResult> {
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
    repoIdentityMatches,
    headBytes,
    shallowIdentity,
    packedRefsIdentity,
    commonReftableIdentity,
    worktreeReftableIdentity,
    anyLockPresent,
    commonLooseResult,
    worktreeLooseResult
  ] = await Promise.all([
    repoMatchesCachedTopLevel(repoPath, paths.topLevel),
    readRequiredSmallFile(headPath, 64 * 1024),
    readOptionalFileIdentity(shallowPath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true),
    readOptionalFileIdentity(packedRefsPath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, false),
    readOptionalFileIdentity(commonReftablePath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true),
    separateWorktree
      ? readOptionalFileIdentity(worktreeReftablePath, HISTORY_REF_FINGERPRINT_CONTENT_LIMIT_BYTES, true)
      : Promise.resolve("same"),
    hasAnyFile(lockPaths),
    fingerprintLooseRefsTree(path.join(paths.commonDir, "refs"), maxLooseEntries),
    separateWorktree
      ? fingerprintLooseRefsTree(path.join(paths.gitDir, "refs"), maxLooseEntries)
      : Promise.resolve({ kind: "ok" as const, digest: "same", settled: true })
  ]);

  if (!repoIdentityMatches) {
    return { kind: "repoChanged" };
  }

  if (commonLooseResult.kind === "unsupported" || worktreeLooseResult.kind === "unsupported") {
    return { kind: "unsupported" };
  }

  if (
    headBytes === null
    || shallowIdentity === null
    || packedRefsIdentity === null
    || commonReftableIdentity === null
    || worktreeReftableIdentity === null
    || anyLockPresent
    || commonLooseResult.kind !== "ok"
    || worktreeLooseResult.kind !== "ok"
  ) {
    return { kind: "transient" };
  }

  // Also hash the content of HEAD's symbolic target loose ref when present so
  // commits on the checked-out branch never depend on timestamp resolution.
  const headTargetIdentity = await readSymbolicHeadTargetIdentity(headBytes, paths);
  if (headTargetIdentity === null) return { kind: "transient" };

  const fingerprint = createHash("sha256")
    .update(`shallowPath:${shallowPath}\0`)
    .update(`shallowEnv:${env.GIT_SHALLOW_FILE ?? ""}\0`)
    .update("head:")
    .update(headBytes)
    .update(`\0headTarget:${headTargetIdentity}\0`)
    .update(`shallow:${shallowIdentity}\0`)
    .update(`packed:${packedRefsIdentity}\0`)
    .update(`reftableCommon:${commonReftableIdentity}\0`)
    .update(`reftableWorktree:${worktreeReftableIdentity}\0`)
    .update(`looseCommon:${commonLooseResult.digest}\0`)
    .update(`looseWorktree:${worktreeLooseResult.digest}`)
    .digest("hex");

  return { kind: "ok", fingerprint, settled: commonLooseResult.settled && worktreeLooseResult.settled };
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

async function repoMatchesCachedTopLevel(repoPath: string, topLevel: string): Promise<boolean> {
  try {
    const [realRepo, realTop] = await Promise.all([
      fs.realpath(repoPath),
      fs.realpath(topLevel)
    ]);
    const rel = path.relative(getRepoPathKey(realTop), getRepoPathKey(realRepo));
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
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

type LooseRefsTreeResult =
  | { kind: "ok"; digest: string; settled: boolean }
  | { kind: "transient" }
  | { kind: "unsupported" };

async function fingerprintLooseRefsTree(rootDir: string, maxEntries: number): Promise<LooseRefsTreeResult> {
  let rootEntries: Dirent[];
  try {
    rootEntries = await fs.readdir(rootDir, { withFileTypes: true });
  } catch (error) {
    return isMissingError(error) ? { kind: "ok", digest: "missing", settled: true } : { kind: "transient" };
  }

  const fileEntries: { relativePath: string; fullPath: string }[] = [];
  const dirMarkers: string[] = [];
  let seenCount = 0;

  const visit = async (dirPath: string, relativePrefix: string, entries: Dirent[]): Promise<"ok" | "transient" | "unsupported"> => {
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    const subdirs: { fullPath: string; relativePath: string }[] = [];
    for (const entry of entries) {
      if (entry.name.endsWith(".lock")) return "transient";
      if (entry.isSymbolicLink()) return "transient";
      seenCount += 1;
      if (seenCount > maxEntries) return "unsupported";
      const fullPath = path.join(dirPath, entry.name);
      const relativePath = relativePrefix ? `${relativePrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        dirMarkers.push(relativePath);
        subdirs.push({ fullPath, relativePath });
      } else if (entry.isFile()) {
        fileEntries.push({ relativePath, fullPath });
      } else {
        return "transient";
      }
    }
    for (const subdir of subdirs) {
      let children: Dirent[];
      try {
        children = await fs.readdir(subdir.fullPath, { withFileTypes: true });
      } catch {
        return "transient";
      }
      const childOutcome = await visit(subdir.fullPath, subdir.relativePath, children);
      if (childOutcome !== "ok") return childOutcome;
    }
    return "ok";
  };

  const walkOutcome = await visit(rootDir, "", rootEntries);
  if (walkOutcome !== "ok") return { kind: walkOutcome };

  const nowMs = Date.now();
  let statFailed = false;
  let settled = true;
  const fileIdentities = await mapWithConcurrency(fileEntries, LOOSE_REF_STAT_CONCURRENCY, async (entry) => {
    try {
      const stats = await fs.lstat(entry.fullPath, { bigint: true });
      if (!stats.isFile()) {
        statFailed = true;
        return "";
      }
      // On coarse-mtime filesystems (FAT/SMB/NFS), a loose ref rewritten twice
      // inside one timestamp tick could alias if we only hashed stat metadata.
      // Content-hash any recently modified loose ref directly (typically 41 bytes).
      const mtimeMs = Number(stats.mtimeNs / 1_000_000n);
      const ctimeMs = Number(stats.ctimeNs / 1_000_000n);
      if (nowMs - Math.max(mtimeMs, ctimeMs) <= RACY_LOOSE_REF_WINDOW_MS) settled = false;
      if (Math.abs(nowMs - mtimeMs) <= RACY_LOOSE_REF_WINDOW_MS) {
        if (stats.size > BigInt(RACY_LOOSE_REF_MAX_BYTES)) {
          statFailed = true;
          return "";
        }
        const content = await readFileUpTo(entry.fullPath, Number(stats.size));
        if (!content) {
          statFailed = true;
          return "";
        }
        return `${entry.relativePath}\0racy:${content.toString("hex")}`;
      }
      return `${entry.relativePath}\0${formatBigIntStat(stats)}`;
    } catch {
      statFailed = true;
      return "";
    }
  });
  if (statFailed) return { kind: "transient" };

  const hash = createHash("sha256");
  for (const dir of dirMarkers) {
    hash.update(`d:${dir}\0`);
  }
  for (const identity of fileIdentities) {
    hash.update(`f:${identity}\0`);
  }
  return { kind: "ok", digest: hash.digest("hex"), settled };
}

function formatBigIntStat(stats: BigIntStats): string {
  return `${stats.mode}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}:${stats.ino}:${stats.dev}`;
}

async function readFileUpTo(filePath: string, expectedSize: number): Promise<Buffer | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(filePath, "r");
    const buffer = Buffer.alloc(expectedSize + 1);
    const { bytesRead } = await handle.read(buffer, 0, expectedSize + 1, 0);
    if (bytesRead !== expectedSize) return null;
    return buffer.subarray(0, bytesRead);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

export function isMissingError(error: unknown): boolean {
  const code = error instanceof Error && "code" in error ? String((error as NodeJS.ErrnoException).code) : "";
  return code === "ENOENT" || code === "ENOTDIR";
}
