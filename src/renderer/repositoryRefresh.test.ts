import { describe, expect, it } from "vite-plus/test";
import type { RepoSyncStatus, RepositoryGroup } from "../shared/types";
import {
  RefreshSequence,
  applyRepositoryGroupScan,
  claimRepoSyncStatuses,
  createRepoSyncStatusMap,
  isRefreshDue,
  mergeRepoSyncStatuses,
  replaceRepositoryGroup
} from "./repositoryRefresh";

const status = (repoPath: string, ahead = 0): RepoSyncStatus => ({ repoPath, kind: "git", isValid: true, ahead, behind: 0, error: "" });
const group = (id: string, overrides: Partial<RepositoryGroup> = {}): RepositoryGroup => ({
  id, kind: "git", anchorPath: id, lastUsedPath: id, recentPaths: [id], commonDir: `${id}\\.git`, worktrees: [], error: "", ...overrides
});

describe("isRefreshDue", () => {
  it("is due when never run or once the interval has passed", () => {
    expect(isRefreshDue(null, 5, 10)).toBe(true);
    expect(isRefreshDue(0, 9, 10)).toBe(false);
    expect(isRefreshDue(0, 10, 10)).toBe(true);
  });
});

describe("RefreshSequence", () => {
  it("lets a refresh that started earlier apply only keys no later refresh has updated", () => {
    const sequence = new RefreshSequence();
    const full = sequence.next();
    const scoped = sequence.next();

    expect([...sequence.claim(["a"], scoped)]).toEqual(["a"]);
    expect([...sequence.claim(["a", "b"], full)]).toEqual(["b"]);
    // A refresh that started later still wins.
    expect([...sequence.claim(["a", "b"], sequence.next())]).toEqual(["a", "b"]);
  });

  it("filters sync statuses with normalized path keys", () => {
    const sequence = new RefreshSequence();
    const full = sequence.next();
    sequence.claim(["d:\\repo"], sequence.next());

    expect(claimRepoSyncStatuses(sequence, [status("D:\\Repo\\", 1), status("D:\\Other", 2)], full)).toEqual([status("D:\\Other", 2)]);
  });
});

describe("sync status maps", () => {
  it("merges a scoped refresh without dropping other repositories", () => {
    const previous = createRepoSyncStatusMap(["D:\\A", "D:\\B"], [status("D:\\A"), status("D:\\B")]);

    const merged = mergeRepoSyncStatuses(["D:\\A"], [status("D:\\A", 4)], previous);

    expect(merged).toEqual({ "d:\\a": status("D:\\A", 4), "d:\\b": status("D:\\B") });
  });

  it("does not re-add removed paths when merging a late scoped refresh", () => {
    const previous = createRepoSyncStatusMap(["D:\\B"], [status("D:\\B")]);

    const merged = mergeRepoSyncStatuses(["D:\\A"], [status("D:\\A", 4)], previous, ["D:\\B"]);

    expect(merged).toBe(previous);
    expect(merged).toEqual({ "d:\\b": status("D:\\B") });
  });

  it("keeps the previous status when a full scan's result was superseded", () => {
    const previous = createRepoSyncStatusMap(["D:\\A"], [status("D:\\A", 4)]);

    expect(createRepoSyncStatusMap(["D:\\A", "D:\\B"], [status("D:\\B", 1)], previous)).toEqual({
      "d:\\a": status("D:\\A", 4),
      "d:\\b": status("D:\\B", 1)
    });
  });
});

describe("repository groups", () => {
  it("keeps the current version of groups a later scoped refresh replaced", () => {
    const current = [group("A", { error: "newer scoped result" }), group("B")];
    const scanned = [group("A"), group("B", { error: "fresh" })];

    expect(applyRepositoryGroupScan(scanned, current, new Set(["A"]))).toEqual([current[0], scanned[1]]);
    expect(applyRepositoryGroupScan(scanned, current, new Set())).toBe(scanned);
  });

  it("replaces one group in place and ignores a group that is no longer listed", () => {
    const groups = [group("A"), group("B"), group("C")];
    const next = group("B", { error: "updated" });

    expect(replaceRepositoryGroup(groups, "B", next)).toEqual([groups[0], next, groups[2]]);
    expect(replaceRepositoryGroup(groups, "Z", next)).toBe(groups);
  });
});
