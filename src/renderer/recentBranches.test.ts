// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vite-plus/test";
import { RECENT_BRANCHES_STORAGE_KEY, readRecentBranches, recordRecentBranch } from "./recentBranches";

afterEach(() => {
  window.localStorage.clear();
});

describe("recentBranches", () => {
  it("records branches most-recent-first per repository and deduplicates", () => {
    expect(recordRecentBranch("D:\\Githead", "main")).toEqual(["main"]);
    expect(recordRecentBranch("D:\\Githead", "feat/camera")).toEqual(["feat/camera", "main"]);
    expect(recordRecentBranch("d:\\githead\\", "main")).toEqual(["main", "feat/camera"]);
    expect(readRecentBranches("D:\\Githead")).toEqual(["main", "feat/camera"]);
    expect(readRecentBranches("D:\\Other")).toEqual([]);
  });

  it("caps stored branches per repository and ignores malformed storage", () => {
    for (let i = 0; i < 16; i += 1) {
      recordRecentBranch("/repo", `feat/branch-${i}`);
    }
    const stored = readRecentBranches("/repo");
    expect(stored).toHaveLength(12);
    expect(stored[0]).toBe("feat/branch-15");

    window.localStorage.setItem(RECENT_BRANCHES_STORAGE_KEY, "{bad-json");
    expect(readRecentBranches("/repo")).toEqual([]);
  });
});
