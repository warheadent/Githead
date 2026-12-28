import { describe, expect, it } from "vite-plus/test";
import {
  NO_SELECTED_DIFF, finishDiffLoad, getShownDiff, isShownDiffOutdated, markDiffOutdated, reconcileSelectedDiff, startDiffLoad
} from "./selectedDiff";
import type { GitFileDiff } from "../shared/types";

const a = { path: "a.txt", side: "unstaged" } as const;
const diff = (text: string): GitFileDiff => ({ ...a, kind: "text", text });

describe("selected diff", () => {
  it("drops a diff and its pending read when the selection moves to another file or side", () => {
    const loading = startDiffLoad(NO_SELECTED_DIFF, a, 1);
    expect(reconcileSelectedDiff(loading, { path: "b.txt", side: "unstaged" })).toBe(NO_SELECTED_DIFF);
    expect(reconcileSelectedDiff(loading, { path: "a.txt", side: "staged" })).toBe(NO_SELECTED_DIFF);
    expect(reconcileSelectedDiff(loading, null)).toBe(NO_SELECTED_DIFF);
    expect(reconcileSelectedDiff(loading, a)).toBe(loading);
    expect(finishDiffLoad(NO_SELECTED_DIFF, 1, diff("late"))).toBe(NO_SELECTED_DIFF);
  });

  it("shows the old diff during a reload and ignores an older result", () => {
    const loaded = finishDiffLoad(startDiffLoad(NO_SELECTED_DIFF, a, 1), 1, diff("one"));
    const reloading = startDiffLoad(markDiffOutdated(loaded, getShownDiff(loaded)!), a, 2);
    expect(getShownDiff(reloading)?.text).toBe("one");
    expect(isShownDiffOutdated(reloading)).toBe(true);
    expect(finishDiffLoad(reloading, 1, diff("stale"))).toBe(reloading);
    const reloaded = finishDiffLoad(reloading, 2, diff("two"));
    expect(getShownDiff(reloaded)?.text).toBe("two");
    expect(isShownDiffOutdated(reloaded)).toBe(false);
    // A freshness check of the replaced diff says nothing about the new one.
    expect(markDiffOutdated(reloaded, diff("one"))).toBe(reloaded);
  });
});
