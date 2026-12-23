import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow, RepoSummary } from "../shared/types";
import { REPOSITORY_SNAPSHOT_MAX_ENTRIES, REPOSITORY_SNAPSHOT_MAX_FILES_PER_ENTRY, REPOSITORY_SNAPSHOT_MAX_RETAINED_ITEMS, RepositorySnapshotCache, getRepoPathKey } from "./repositorySnapshotCache";

const summary = (repoPath: string, fileCount = 1): RepoSummary => ({
  repoPath, kind: "git", capabilities: {} as RepoSummary["capabilities"], isValid: true, branch: "main", upstream: null, branches: [], hasHead: true, remotes: [], remoteBranches: [], defaultRemoteBranch: null, commitsAheadOfDefaultBranch: null, githubRepository: null, ahead: null, behind: null, files: Array.from({ length: fileCount }, (_, index) => ({ path: `file-${index}`, indexStatus: ".", worktreeStatus: "M", isStaged: false, isUnstaged: true, isConflicted: false })), operationState: null, safeDirectory: null, actionsConfig: {} as RepoSummary["actionsConfig"], validationErrors: []
});

const snapshot = (repoPath: string, fileCount = 1) => ({ summary: summary(repoPath, fileCount), history: [], historyTipsToken: null, historyHasMore: false, historyHasVersionTags: false, historyScope: "current" as const, historyOrder: "topology" as const, selection: fileCount ? { path: "file-0", side: "unstaged" as const, paths: ["file-0"], anchorPath: "file-0" } : null, activeView: "status" as const });

describe("RepositorySnapshotCache", () => {
  it("normalizes equivalent Repository paths", () => {
    expect(getRepoPathKey("D:\\Repo\\")).toBe(getRepoPathKey("d:\\repo"));
  });

  it("replaces entries and marks requested sections stale", () => {
    const cache = new RepositorySnapshotCache();
    cache.set("D:\\Repo", snapshot("D:\\Repo"));
    cache.set("d:\\repo\\", snapshot("D:\\Repo", 2));
    cache.markStale("D:\\Repo", ["status"]);
    expect(cache.size).toBe(1);
    expect(cache.get("D:\\Repo")?.stale.has("status")).toBe(true);
  });

  it("preserves the history scope and order with cached rows", () => {
    const cache = new RepositorySnapshotCache();
    cache.set("D:\\Repo", { ...snapshot("D:\\Repo"), historyScope: "all", historyOrder: "date" });
    expect(cache.get("D:\\Repo")).toMatchObject({ historyScope: "all", historyOrder: "date" });
  });

  it("retains selected paths in order and removes files absent from status", () => {
    const cache = new RepositorySnapshotCache();
    const entry = snapshot("D:\\Repo", 3);
    entry.selection!.paths = ["file-2", "missing", "file-0", "file-1"];
    cache.set("D:\\Repo", entry);

    expect(cache.get("D:\\Repo")?.selection).toEqual({
      path: "file-0", side: "unstaged", paths: ["file-2", "file-0", "file-1"], anchorPath: "file-0"
    });
    entry.selection!.path = "missing";
    cache.set("D:\\Repo", entry);
    expect(cache.get("D:\\Repo")?.selection).toBeNull();
  });

  it("allows loading rows omitted by the cache budget", () => {
    const cache = new RepositorySnapshotCache();
    const commit: GitCommitGraphRow = {
      hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "Commit", authorName: "Author",
      authorEmail: "author@example.test", authorDate: "2026-09-07", relativeDate: "today", committerDate: "2026-09-07", parents: [], refs: []
    };
    cache.set("repo", { ...snapshot("repo"), history: Array.from({ length: 201 }, () => commit) });
    expect(cache.get("repo")?.history).toHaveLength(200);
    expect(cache.get("repo")?.historyHasMore).toBe(true);
    cache.set("repo", { ...snapshot("repo"), history: [commit] });
    expect(cache.get("repo")?.historyHasMore).toBe(false);
  });

  it("evicts the least recently used entry", () => {
    const cache = new RepositorySnapshotCache();
    for (let index = 0; index < REPOSITORY_SNAPSHOT_MAX_ENTRIES; index += 1) cache.set(`D:\\Repo${index}`, snapshot(`D:\\Repo${index}`));
    cache.get("D:\\Repo0");
    cache.set("D:\\Newest", snapshot("D:\\Newest"));
    expect(cache.get("D:\\Repo1")).toBeNull();
    expect(cache.get("D:\\Repo0")).not.toBeNull();
  });

  it("omits oversized File Status and its selection", () => {
    const cache = new RepositorySnapshotCache();
    cache.set("D:\\Huge", snapshot("D:\\Huge", REPOSITORY_SNAPSHOT_MAX_FILES_PER_ENTRY + 1));
    expect(cache.get("D:\\Huge")?.summary.files).toHaveLength(0);
    expect(cache.get("D:\\Huge")?.selection).toBeNull();
  });

  it("keeps synthetic large snapshots within deterministic budgets", () => {
    const cache = new RepositorySnapshotCache();
    for (let index = 0; index < 8; index += 1) cache.set(`D:\\Large${index}`, snapshot(`D:\\Large${index}`, 10_000));
    expect(cache.size).toBeLessThanOrEqual(REPOSITORY_SNAPSHOT_MAX_ENTRIES);
    expect(cache.retainedItemCount).toBeLessThanOrEqual(REPOSITORY_SNAPSHOT_MAX_RETAINED_ITEMS);
  });
});
