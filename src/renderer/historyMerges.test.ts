import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow } from "../shared/types";
import { buildCommitGraphLayout } from "./commitGraph";
import { buildHistoryDays, buildHistoryGraphRows, buildHistoryListRows } from "./historyGrouping";
import { buildHistoryMerges, formatHistoryMergeAuthors, formatHistoryMergeCount } from "./historyMerges";

const main = [{ name: "main", kind: "branch" as const }];

function commit(hash: string, parents: string[] = [], overrides: Partial<GitCommitGraphRow> = {}): GitCommitGraphRow {
  return {
    hash, shortHash: hash, parents, refs: [], subject: hash, authorName: "Jo", authorEmail: "jo@example.test",
    authorDate: "2026-12-20T12:00:00", relativeDate: "", committerDate: "2026-12-20T12:00:00", ...overrides
  };
}

const describeMerges = (history: GitCommitGraphRow[], mainBranchRefs?: string[]) => {
  const merges = buildHistoryMerges(history, mainBranchRefs);
  return {
    order: merges.history.map((row) => row.hash),
    merges: Object.fromEntries([...merges.byHash].map(([hash, merge]) => [hash, merge.commits.map((row) => row.hash)]))
  };
};

describe("history merges", () => {
  it("puts each merge's own commits directly under it", () => {
    // Date order: the two branches alternate.
    const history = [
      commit("m1", ["m2", "a1"], { refs: main }),
      commit("m2", ["base", "b1"]),
      commit("a1", ["a2"]),
      commit("b1", ["b2"]),
      commit("a2", ["base"]),
      commit("b2", ["base"]),
      commit("base")
    ];
    expect(describeMerges(history)).toEqual({
      order: ["m1", "a1", "a2", "m2", "b1", "b2", "base"],
      merges: { m1: ["a1", "a2"], m2: ["b1", "b2"] }
    });
  });

  it("gives a branch merged twice to each merge in turn", () => {
    const history = [
      commit("m1", ["m2", "a1"], { refs: main }),
      commit("a1", ["a2"]),
      commit("m2", ["base", "a2"]),
      commit("a2", ["base"]),
      commit("base")
    ];
    const merges = buildHistoryMerges(history);
    expect(describeMerges(history).merges).toEqual({ m1: ["a1"], m2: ["a2"] });
    // a2 is already on main when m1 is made, so folding m1 needs no extra link.
    expect(merges.byHash.get("m1")?.links).toEqual([]);
  });

  it("does not fold main into a branch that merged it", () => {
    const history = [
      commit("sync", ["f1", "main-1"]),
      commit("main-1", ["main-2"], { refs: [{ name: "origin/main", kind: "remote" }] }),
      commit("f1", ["main-2"]),
      commit("main-2")
    ];
    expect(describeMerges(history).merges).toEqual({});
  });

  it("folds to one lane on a remote main that is ahead of the local one", () => {
    const history = [
      commit("merge", ["local", "a1"], { refs: [{ name: "origin/main", kind: "remote" }] }),
      commit("a1", ["old"]),
      commit("local", ["old"], { refs: main }),
      commit("old")
    ];
    const merges = buildHistoryMerges(history);
    expect(describeMerges(history).merges).toEqual({ merge: ["a1"] });
    expect(merges.byHash.get("merge")?.links).toEqual([]);
  });

  it("keeps the merges inside a merged branch in the outer merge, and all legs of an octopus", () => {
    const history = [
      commit("top", ["base", "inner", "leg"], { refs: main }),
      commit("inner", ["a1", "b1"]),
      commit("a1", ["base"]),
      commit("b1", ["base"]),
      commit("leg", ["base"]),
      commit("base")
    ];
    expect(describeMerges(history).merges).toEqual({ top: ["inner", "a1", "b1", "leg"] });
  });

  it("folds merges on a branch that is not merged yet", () => {
    const history = [
      commit("tip", ["f-merge"]),
      commit("f-merge", ["f1", "sub"]),
      commit("sub", ["f1"]),
      commit("f1", ["main-1"]),
      commit("main-1", [], { refs: main })
    ];
    expect(describeMerges(history).merges).toEqual({ "f-merge": ["sub"] });
  });

  it("leaves a commit visible while an unmerged branch below the merge builds on it", () => {
    const history = [
      commit("merge", ["base", "a1"], { refs: main }),
      commit("a1", ["a2"]),
      commit("tip", ["a2"]),
      commit("a2", ["a3"]),
      commit("a3", ["base"]),
      commit("base")
    ];
    const merges = buildHistoryMerges(history);
    expect(describeMerges(history)).toEqual({ order: ["merge", "a1", "tip", "a2", "a3", "base"], merges: { merge: ["a1"] } });
    expect(merges.byHash.get("merge")?.links).toEqual(["a2"]);
  });

  it("marks a merge whose branch continues past the loaded rows", () => {
    const merges = buildHistoryMerges([
      commit("m1", ["m2", "a1"], { refs: main }),
      commit("a1", ["not-loaded"], { authorName: "Mara" }),
      commit("m2", ["m3", "also-not-loaded"])
    ]);
    expect(merges.byHash.has("m2")).toBe(false);
    const merge = merges.byHash.get("m1")!;
    expect(formatHistoryMergeCount(merge, true)).toBe("1+ commits");
    expect(formatHistoryMergeCount(merge, false)).toBe("1 commit");
    expect(formatHistoryMergeAuthors(merge)).toBe("Mara");
    expect(formatHistoryMergeAuthors({ ...merge, authors: ["A", "B", "C", "D"] })).toBe("A, B +2");
  });

  it("folds to a single straight lane, and counts a branch towards the day it was merged", () => {
    const history = [
      commit("m1", ["m2", "a1"], { refs: main, committerDate: "2026-12-23T12:00:00" }),
      commit("m2", ["base"], { committerDate: "2026-12-22T12:00:00" }),
      commit("a1", ["base"], { committerDate: "2026-12-21T12:00:00", subject: "feat: a1" }),
      commit("base")
    ];
    const merges = buildHistoryMerges(history);
    const days = buildHistoryDays(merges.history, merges.mergeOf);
    expect(days.map((day) => [day.date, day.commits.map((row) => row.hash), day.features])).toEqual([
      ["2026-12-23", ["m1", "a1"], 1], ["2026-12-22", ["m2"], 0], ["2026-12-20", ["base"], 0]
    ]);
    const folded = buildHistoryListRows(merges.history, null, new Set(), merges, new Set());
    expect(folded.map((row) => row.key)).toEqual(["m1", "m2", "base"]);
    expect(buildCommitGraphLayout(buildHistoryGraphRows(folded)).nodes.map((node) => node.lane)).toEqual([0, 0, 0]);
    const open = buildHistoryListRows(merges.history, null, new Set(), merges, new Set(["m1"]));
    expect(open.map((row) => row.kind === "commit" && [row.key, row.nested])).toEqual([["m1", false], ["a1", true], ["m2", false], ["base", false]]);
  });

  it("matches the ancestry definition and stays drawable on varied histories", () => {
    let seed = 7;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    let mergeCount = 0;
    for (let round = 0; round < 60; round += 1) {
      const size = 40;
      const history = Array.from({ length: size }, (_, row) => {
        const parent = () => String(row + 1 + random(random(4) === 0 ? 12 : 3));
        const parents = random(3) === 0 ? [parent(), parent()] : [parent()];
        const day = 28 - Math.floor(row / 5);
        // Row numbers past the end are parents that are not loaded.
        return commit(String(row), row === size - 1 ? [] : [...new Set(parents)], {
          refs: row === round % 3 ? main : [], committerDate: `2026-12-${String(day).padStart(2, "0")}T12:00:00`
        });
      });
      const byHash = new Map(history.map((row) => [row.hash, row]));
      const ancestors = (roots: string[]) => {
        const found = new Set<string>();
        for (const pending = [...roots]; pending.length > 0;) {
          const hash = pending.pop()!;
          if (found.has(hash) || !byHash.has(hash)) continue;
          found.add(hash);
          pending.push(...byHash.get(hash)!.parents);
        }
        return found;
      };
      const merges = buildHistoryMerges(history);
      expect(merges.history.map((row) => row.hash).sort()).toEqual(history.map((row) => row.hash).sort());
      const position = new Map(merges.history.map((row, index) => [row.hash, index]));
      for (const row of merges.history) for (const parent of row.parents) {
        if (position.has(parent)) expect(position.get(parent)).toBeGreaterThan(position.get(row.hash)!);
      }
      for (const [hash, merge] of merges.byHash) {
        mergeCount += 1;
        const [first, ...others] = byHash.get(hash)!.parents;
        const alreadyThere = ancestors([first!]);
        const reachable = ancestors(others);
        const start = position.get(hash)! + 1;
        expect(merges.history.slice(start, start + merge.commits.length)).toEqual(merge.commits);
        for (const member of merge.commits) {
          expect(reachable.has(member.hash)).toBe(true);
          expect(alreadyThere.has(member.hash)).toBe(false);
        }
      }

      const days = buildHistoryDays(merges.history, merges.mergeOf);
      for (const grouping of [null, days]) {
        for (let pick = 0; pick < 4; pick += 1) {
          const closedDays = new Set(days.filter(() => random(2) === 0).map((day) => day.key));
          const openMerges = new Set([...merges.byHash.keys()].filter(() => pick > 0 && random(2) === 0));
          const rows = buildHistoryListRows(merges.history, grouping, closedDays, merges, openMerges);
          const graphRows = buildHistoryGraphRows(rows);
          const layout = buildCommitGraphLayout(graphRows);
          for (const edge of layout.edges) expect(edge.toRow).toBeGreaterThan(edge.fromRow);
          for (const node of layout.nodes) expect(rows[node.row]!.key).toBe(node.hash);
          // Every parent is on screen or past the loaded rows, never a hidden commit.
          const shown = new Set(rows.map((row) => row.key));
          for (const row of graphRows) for (const parent of row?.parents ?? []) expect(shown.has(parent) || !byHash.has(parent)).toBe(true);
        }
      }
    }
    expect(mergeCount).toBeGreaterThan(100);
  });
});
