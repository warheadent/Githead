import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow } from "../shared/types";
import {
  CommitHistoryPageCache,
  HISTORY_PREFETCH_MAX_CHUNK_ROWS,
  HISTORY_PREFETCH_MIN_CHUNK_ROWS,
  readHistoryRefStoreFingerprint
} from "./gitHistoryPageCache";

const makeRow = (index: number, subject = `Commit ${index}`): GitCommitGraphRow => ({
  hash: index.toString(16).padStart(40, "0"),
  shortHash: index.toString(16).padStart(7, "0"),
  parents: index > 0 ? [(index - 1).toString(16).padStart(40, "0")] : [],
  refs: [],
  subject,
  authorName: "Taylor",
  authorEmail: "taylor@example.test",
  authorDate: "2026-01-01T00:00:00Z",
  relativeDate: "now"
});

const makeRows = (start: number, count: number) => Array.from({ length: count }, (_, offset) => makeRow(start + offset));

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-cache-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
}

describe("CommitHistoryPageCache", () => {
  it("keeps initial skip=0 reads minimal and grows prefetch chunks geometrically when paging", () => {
    const cache = new CommitHistoryPageCache();
    const firstPlan = cache.planWindowRead("repo", "current", "token-1", "fp-1", 0, 200, false);
    expect(firstPlan).toEqual({ kind: "replace", fetchSkip: 0, fetchCount: 200 });

    cache.storeWindowChunk("repo", "current", "token-1", "fp-1", 0, 200, makeRows(0, 200));

    // Request inside the cached prefix is a direct hit.
    expect(cache.planWindowRead("repo", "current", "token-1", "fp-1", 0, 100, true)).toEqual({
      kind: "hit",
      rows: makeRows(0, 100)
    });

    // Request extending past the cached prefix overlaps cleanly and prefetches at least the minimum chunk.
    const extendPlan = cache.planWindowRead("repo", "current", "token-1", "fp-1", 199, 201, false);
    expect(extendPlan).toEqual({
      kind: "extend",
      prefixRows: makeRows(199, 1),
      fetchSkip: 200,
      fetchCount: HISTORY_PREFETCH_MIN_CHUNK_ROWS
    });

    cache.storeWindowChunk("repo", "current", "token-1", "fp-1", 200, HISTORY_PREFETCH_MIN_CHUNK_ROWS, makeRows(200, HISTORY_PREFETCH_MIN_CHUNK_ROWS));

    // Pages inside [0, 1200) are pure cache hits.
    expect(cache.planWindowRead("repo", "current", "token-1", "fp-1", 400, 200, false)).toEqual({
      kind: "hit",
      rows: makeRows(400, 200)
    });

    // Next extension doubles the existing window size up to the max chunk cap.
    const secondExtend = cache.planWindowRead("repo", "current", "token-1", "fp-1", 1200, 200, false);
    expect(secondExtend).toEqual({
      kind: "extend",
      prefixRows: [],
      fetchSkip: 1200,
      fetchCount: Math.min(HISTORY_PREFETCH_MAX_CHUNK_ROWS, 1200 * 2)
    });

    // A short fetch marks the session exhausted so trailing requests hit without refetching.
    cache.storeWindowChunk("repo", "current", "token-1", "fp-1", 1200, 2400, makeRows(1200, 150));
    expect(cache.planWindowRead("repo", "current", "token-1", "fp-1", 1250, 200, false)).toEqual({
      kind: "hit",
      rows: makeRows(1250, 100)
    });
    cache.clear();
  });

  it("evicts sessions immediately when tipsToken or repoFingerprint changes", () => {
    const cache = new CommitHistoryPageCache();
    cache.storeWindowChunk("repo", "all", "token-1", "fp-1", 0, 200, makeRows(0, 200));
    expect(cache.sessionCount).toBe(1);

    const movedTips = cache.planWindowRead("repo", "all", "token-2", "fp-1", 200, 200, false);
    expect(movedTips).toEqual({ kind: "replace", fetchSkip: 200, fetchCount: HISTORY_PREFETCH_MIN_CHUNK_ROWS });
    expect(cache.sessionCount).toBe(0);

    cache.storeWindowChunk("repo", "all", "token-2", "fp-1", 0, 200, makeRows(0, 200));
    const movedRepoFp = cache.planWindowRead("repo", "all", "token-2", "fp-2", 0, 200, false);
    expect(movedRepoFp).toEqual({ kind: "replace", fetchSkip: 0, fetchCount: 200 });
    expect(cache.sessionCount).toBe(0);
    cache.clear();
  });

  it("trims the oldest prefix rows to stay within the per-session byte budget and enforces global LRU bounds", () => {
    const cache = new CommitHistoryPageCache({
      maxBytes: 24_000,
      maxSessionBytes: 12_000,
      maxSessions: 2
    });
    const bigRows = Array.from({ length: 40 }, (_, index) => makeRow(index, "x".repeat(300)));
    cache.storeWindowChunk("repo-a", "current", "t1", "fp", 0, 40, bigRows);

    expect(cache.bytes).toBeLessThanOrEqual(12_000);
    // The trailing rows remain cached while the trimmed prefix requires a fresh read.
    expect(cache.planWindowRead("repo-a", "current", "t1", "fp", 35, 5, false)).toEqual({
      kind: "hit",
      rows: bigRows.slice(35, 40)
    });
    expect(cache.planWindowRead("repo-a", "current", "t1", "fp", 0, 5, false)).toEqual({
      kind: "replace",
      fetchSkip: 0,
      fetchCount: 5
    });

    cache.storeWindowChunk("repo-b", "current", "t1", "fp", 0, 5, makeRows(0, 5));
    cache.storeWindowChunk("repo-c", "current", "t1", "fp", 0, 5, makeRows(0, 5));
    expect(cache.sessionCount).toBeLessThanOrEqual(2);
    expect(cache.bytes).toBeLessThanOrEqual(24_000);
    // Oldest session (repo-a) was evicted by maxSessions=2.
    expect(cache.planWindowRead("repo-a", "current", "t1", "fp", 35, 5, false)).toMatchObject({ kind: "replace" });
    cache.clear();
  });

  it("expires idle sessions and refresh windows once TTL elapses", () => {
    let clock = 1_000;
    const cache = new CommitHistoryPageCache({ idleTtlMs: 5_000, now: () => clock });
    cache.storeWindowChunk("repo", "current", "t1", "fp", 0, 200, makeRows(0, 200));

    clock = 4_000;
    expect(cache.planWindowRead("repo", "current", "t1", "fp", 0, 100, false)).toMatchObject({ kind: "hit" });

    // Even though lastAccessedAt was refreshed at 4_000, createdAt was 1_000 so a
    // refresh at 7_000 (> 5_000 after createdAt) re-reads to keep relative dates fresh.
    clock = 7_000;
    expect(cache.planWindowRead("repo", "current", "t1", "fp", 0, 100, true)).toEqual({
      kind: "replace",
      fetchSkip: 0,
      fetchCount: 100
    });

    cache.storeWindowChunk("repo", "current", "t1", "fp", 0, 200, makeRows(0, 200));
    clock = 13_000;
    expect(cache.planWindowRead("repo", "current", "t1", "fp", 50, 50, false)).toEqual({
      kind: "replace",
      fetchSkip: 50,
      fetchCount: HISTORY_PREFETCH_MIN_CHUNK_ROWS
    });
    expect(cache.sessionCount).toBe(0);
    cache.clear();
  });
});

describe("readHistoryRefStoreFingerprint", () => {
  it("detects HEAD, target loose ref, nested loose ref, packed-refs, shallow, and reftable changes", async () => {
    await withTempDir(async (dir) => {
      const gitDir = path.join(dir, ".git");
      await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
      await fs.mkdir(path.join(gitDir, "refs", "tags"), { recursive: true });
      await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      await fs.writeFile(path.join(gitDir, "refs", "heads", "main"), `${"a".repeat(40)}\n`);

      const paths = { topLevel: dir, gitDir, commonDir: gitDir };
      const initial = await readHistoryRefStoreFingerprint(dir, paths);
      expect(initial).toMatch(/^[0-9a-f]{64}$/);
      expect(await readHistoryRefStoreFingerprint(dir, paths)).toBe(initial);

      // Same-size overwrite of HEAD target ref changes fingerprint via content hash.
      await fs.writeFile(path.join(gitDir, "refs", "heads", "main"), `${"b".repeat(40)}\n`);
      const afterTargetEdit = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterTargetEdit).not.toBe(initial);

      // Adding a nested loose ref changes fingerprint.
      await fs.mkdir(path.join(gitDir, "refs", "heads", "feature"), { recursive: true });
      await fs.writeFile(path.join(gitDir, "refs", "heads", "feature", "topic"), `${"b".repeat(40)}\n`);
      const afterNestedRef = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterNestedRef).not.toBe(afterTargetEdit);

      // Updating packed-refs changes fingerprint.
      await fs.writeFile(path.join(gitDir, "packed-refs"), `# pack-refs\n${"c".repeat(40)} refs/tags/v1\n`);
      const afterPacked = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterPacked).not.toBe(afterNestedRef);

      // Adding shallow file changes fingerprint.
      await fs.writeFile(path.join(gitDir, "shallow"), `${"a".repeat(40)}\n`);
      const afterShallow = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterShallow).not.toBe(afterPacked);

      // Updating reftable/tables.list changes fingerprint.
      await fs.mkdir(path.join(gitDir, "reftable"), { recursive: true });
      await fs.writeFile(path.join(gitDir, "reftable", "tables.list"), "0x0001-0x0002.ref\n");
      const afterReftable = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterReftable).not.toBe(afterShallow);
    });
  });

  it("returns null when HEAD is missing, a lock file is active, or the repo folder is deleted", async () => {
    await withTempDir(async (dir) => {
      const gitDir = path.join(dir, ".git");
      await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
      await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      const paths = { topLevel: dir, gitDir, commonDir: gitDir };

      expect(await readHistoryRefStoreFingerprint(dir, paths)).not.toBeNull();

      // Active lock file forces fallback to Git.
      const lockFile = path.join(gitDir, "refs", "heads", "main.lock");
      await fs.writeFile(lockFile, "");
      expect(await readHistoryRefStoreFingerprint(dir, paths)).toBeNull();
      await fs.unlink(lockFile);
      expect(await readHistoryRefStoreFingerprint(dir, paths)).not.toBeNull();

      // Missing HEAD forces fallback to Git.
      await fs.unlink(path.join(gitDir, "HEAD"));
      expect(await readHistoryRefStoreFingerprint(dir, paths)).toBeNull();

      // Missing repo path returns null.
      expect(await readHistoryRefStoreFingerprint(path.join(dir, "missing"), paths)).toBeNull();
    });
  });
});
