import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow } from "../shared/types";
import {
  CommitHistoryPageCache,
  readHistoryRefStoreFingerprint,
  readHistoryRefStoreFingerprintResult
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
  relativeDate: "now",
  committerDate: "2026-01-01T00:00:00Z"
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
  it("keeps one first page per order and invalidates both with their scope", () => {
    const cache = new CommitHistoryPageCache();
    const byDate = makeRows(5, 3);
    cache.setFirstPage("repo", "current", "token", "fp", 5, makeRows(0, 3));
    cache.setFirstPage("repo", "current", "token", "fp", 5, byDate, "date");
    expect(cache.getFirstPage("repo", "current", "token", "fp", 5)).toEqual(makeRows(0, 3));
    expect(cache.getFirstPage("repo", "current", "token", "fp", 5, "date")).toEqual(byDate);

    cache.invalidateScope("repo", "current");
    expect(cache.getFirstPage("repo", "current", "token", "fp", 5)).toBeNull();
    expect(cache.getFirstPage("repo", "current", "token", "fp", 5, "date")).toBeNull();
    expect(cache.bytes).toBe(0);
  });

  it("caches first-page rows by tipsToken, repoFingerprint, and limit, and invalidates on mismatch", () => {
    const cache = new CommitHistoryPageCache();
    const rows = makeRows(0, 200);
    cache.setFirstPage("repo", "current", "token-1", "fp-1", 200, rows);

    expect(cache.sessionCount).toBe(1);
    expect(cache.getFirstPage("repo", "current", "token-1", "fp-1", 200)).toEqual(rows);

    // Mismatched tipsToken, repoFingerprint, or limit invalidates the cached page.
    expect(cache.getFirstPage("repo", "current", "token-2", "fp-1", 200)).toBeNull();
    expect(cache.sessionCount).toBe(0);

    cache.setFirstPage("repo", "current", "token-2", "fp-1", 200, rows);
    expect(cache.getFirstPage("repo", "current", "token-2", "fp-2", 200)).toBeNull();
    expect(cache.sessionCount).toBe(0);

    cache.setFirstPage("repo", "current", "token-2", "fp-2", 200, rows);
    expect(cache.getFirstPage("repo", "current", "token-2", "fp-2", 500)).toBeNull();
    expect(cache.sessionCount).toBe(0);
    cache.clear();
  });

  it("enforces maxSessions, maxBytes, and TTL expiry for cached first pages", () => {
    let clock = 1_000;
    const cache = new CommitHistoryPageCache({
      maxBytes: 24_000,
      maxSessions: 2,
      idleTtlMs: 5_000,
      now: () => clock
    });

    cache.setFirstPage("repo-a", "current", "t1", "fp", 5, makeRows(0, 5));
    cache.setFirstPage("repo-b", "current", "t1", "fp", 5, makeRows(0, 5));
    cache.setFirstPage("repo-c", "current", "t1", "fp", 5, makeRows(0, 5));

    expect(cache.sessionCount).toBeLessThanOrEqual(2);
    expect(cache.bytes).toBeLessThanOrEqual(24_000);
    expect(cache.getFirstPage("repo-a", "current", "t1", "fp", 5)).toBeNull();
    expect(cache.getFirstPage("repo-c", "current", "t1", "fp", 5)).toEqual(makeRows(0, 5));

    // Expire after TTL so relative dates refresh.
    clock = 7_000;
    expect(cache.getFirstPage("repo-c", "current", "t1", "fp", 5)).toBeNull();
    expect(cache.sessionCount).toBe(0);
    cache.clear();
  });

  it("caches unsupported fingerprint state until TTL elapses", () => {
    let clock = 1_000;
    const cache = new CommitHistoryPageCache({ idleTtlMs: 5_000, now: () => clock });
    expect(cache.isFingerprintUnsupported("big-repo")).toBe(false);

    cache.markFingerprintUnsupported("big-repo");
    expect(cache.isFingerprintUnsupported("big-repo")).toBe(true);

    clock = 5_999;
    expect(cache.isFingerprintUnsupported("big-repo")).toBe(true);

    clock = 6_000;
    expect(cache.isFingerprintUnsupported("big-repo")).toBe(false);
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

      // Adding a nested loose ref and rewriting it with identical mtime & size still changes fingerprint (racy guard).
      await fs.mkdir(path.join(gitDir, "refs", "heads", "feature"), { recursive: true });
      const topicRef = path.join(gitDir, "refs", "heads", "feature", "topic");
      await fs.writeFile(topicRef, `${"b".repeat(40)}\n`);
      const topicStat = await fs.lstat(topicRef);
      const afterNestedRef = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterNestedRef).not.toBe(afterTargetEdit);

      await fs.writeFile(topicRef, `${"d".repeat(40)}\n`);
      await fs.utimes(topicRef, topicStat.atime, topicStat.mtime);
      const afterRacyOverwrite = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterRacyOverwrite).not.toBe(afterNestedRef);

      // Updating packed-refs changes fingerprint.
      await fs.writeFile(path.join(gitDir, "packed-refs"), `# pack-refs\n${"c".repeat(40)} refs/tags/v1\n`);
      const afterPacked = await readHistoryRefStoreFingerprint(dir, paths);
      expect(afterPacked).not.toBe(afterRacyOverwrite);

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

  it("returns transient/unsupported outcomes cleanly for locks, missing files, and oversized loose-ref trees", async () => {
    await withTempDir(async (dir) => {
      const gitDir = path.join(dir, ".git");
      await fs.mkdir(path.join(gitDir, "refs", "heads"), { recursive: true });
      await fs.writeFile(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
      await fs.writeFile(path.join(gitDir, "refs", "heads", "main"), `${"a".repeat(40)}\n`);
      await fs.writeFile(path.join(gitDir, "refs", "heads", "other"), `${"b".repeat(40)}\n`);
      const paths = { topLevel: dir, gitDir, commonDir: gitDir };

      expect(await readHistoryRefStoreFingerprint(dir, paths)).not.toBeNull();

      // Exceeding maxLooseEntries returns explicit "unsupported" so callers can cache the fallback.
      const overCap = await readHistoryRefStoreFingerprintResult(dir, paths, undefined, process.env, 2);
      expect(overCap).toEqual({ kind: "unsupported" });

      // Active lock file forces transient fallback to Git.
      const lockFile = path.join(gitDir, "refs", "heads", "main.lock");
      await fs.writeFile(lockFile, "");
      expect(await readHistoryRefStoreFingerprintResult(dir, paths)).toEqual({ kind: "transient" });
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
