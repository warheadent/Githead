import { describe, expect, it } from "vite-plus/test";
import {
  EMPTY_HISTORY_LIST, abandonHistoryLoad, consumeHistoryPreload, failHistoryLoad, finishHistoryLoad, getHistoryRows,
  invalidateHistoryList, isHistoryCurrent, isHistoryPreloaded, readyHistory, startHistoryLoad, type CommitHistoryListing
} from "./commitHistoryList";
import type { GitCommitGraphRow } from "../shared/types";

const listing = (...hashes: string[]): CommitHistoryListing => ({
  rows: hashes.map((hash) => ({ hash }) as GitCommitGraphRow), tipsToken: hashes.join(), hasMore: false, hasVersionTags: false, order: "topology"
});

describe("commit history list", () => {
  it("keeps the rows on screen while it reads them again, and after a failure", () => {
    const loading = startHistoryLoad(readyHistory(listing("a")), 2, false);
    expect(getHistoryRows(loading)).toHaveLength(1);
    const failed = failHistoryLoad(loading, 2, "offline");
    expect(failed).toMatchObject({ status: "failed", error: "offline" });
    expect(getHistoryRows(failed)).toHaveLength(1);
    expect(failHistoryLoad(startHistoryLoad(EMPTY_HISTORY_LIST, 1, false), 1, "offline")).toEqual({ status: "failed", error: "offline", listing: null });
  });

  it("ignores the result of a read that a newer one replaced", () => {
    const newer = startHistoryLoad(startHistoryLoad(EMPTY_HISTORY_LIST, 1, false), 2, false);
    expect(finishHistoryLoad(newer, 1, listing("old"), false)).toBe(newer);
    expect(failHistoryLoad(newer, 1, "old")).toBe(newer);
    expect(abandonHistoryLoad(newer, 1)).toBe(newer);
  });

  it("does not treat a read as current when the repository changed during it", () => {
    const loading = invalidateHistoryList(startHistoryLoad(readyHistory(listing("a")), 3, false));
    const finished = finishHistoryLoad(loading, 3, listing("a", "b"), true);
    expect(getHistoryRows(finished)).toHaveLength(2);
    expect(isHistoryCurrent(finished)).toBe(false);
    expect(isHistoryPreloaded(finished)).toBe(false);
  });

  it("keeps rows outdated when reading them again fails", () => {
    const outdated = invalidateHistoryList(readyHistory(listing("a")));
    expect(isHistoryCurrent(failHistoryLoad(startHistoryLoad(outdated, 2, false), 2, "offline"))).toBe(false);
    const changedDuringRead = invalidateHistoryList(startHistoryLoad(readyHistory(listing("a")), 2, false));
    expect(isHistoryCurrent(failHistoryLoad(changedDuringRead, 2, "offline"))).toBe(false);
    expect(isHistoryCurrent(failHistoryLoad(startHistoryLoad(readyHistory(listing("a")), 2, false), 2, "offline"))).toBe(true);
  });

  it("never offers more rows after an empty listing", () => {
    const empty = { ...listing(), hasMore: true };
    expect(readyHistory(empty)).toMatchObject({ listing: { hasMore: false } });
    expect(finishHistoryLoad(startHistoryLoad(EMPTY_HISTORY_LIST, 1, false), 1, empty, false)).toMatchObject({ listing: { hasMore: false } });
  });

  it("uses a preload once", () => {
    const preloaded = finishHistoryLoad(startHistoryLoad(EMPTY_HISTORY_LIST, 1, false), 1, listing("a"), true);
    expect(isHistoryPreloaded(preloaded)).toBe(true);
    expect(isHistoryPreloaded(consumeHistoryPreload(preloaded))).toBe(false);
    expect(isHistoryPreloaded(invalidateHistoryList(preloaded))).toBe(false);
  });
});
