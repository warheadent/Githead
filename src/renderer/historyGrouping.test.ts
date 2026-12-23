import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow } from "../shared/types";
import { buildCommitGraphLayout } from "./commitGraph";
import {
  buildHistoryDays,
  buildHistoryGraphRows,
  buildHistoryListRows,
  formatHistoryDay,
  formatHistoryGroupCount,
  formatHistoryGroupSummary
} from "./historyGrouping";

/** Local noon, so the tests hold in every time zone. */
const at = (day: number, hour = 12) => new Date(2026, 11, day, hour).toISOString();

function commit(hash: string, day: number, parents: string[] = [], overrides: Partial<GitCommitGraphRow> = {}): GitCommitGraphRow {
  return {
    hash, shortHash: hash, parents, refs: [], subject: `feat: ${hash}`, authorName: "Jo", authorEmail: "jo@example.test",
    authorDate: at(day), relativeDate: "", committerDate: at(day), ...overrides
  };
}

const graphHashes = (rows: (GitCommitGraphRow | null)[]) => rows.map((row) => row && [row.hash, ...row.parents]);

describe("history days", () => {
  it("groups by the local day a commit landed, not the day it was written", () => {
    const days = buildHistoryDays([
      commit("a", 23, ["b"]),
      commit("b", 23, ["c"], { authorDate: at(2), subject: "fix: b" }),
      commit("c", 22, [], { subject: "chore: c" })
    ]);
    expect(days.map((day) => [day.key, day.commits.map((row) => row.hash), day.features, day.fixes])).toEqual([
      ["day:2026-12-23", ["a", "b"], 1, 1],
      ["day:2026-12-22", ["c"], 0, 0]
    ]);
  });

  it("puts both sides of local midnight on their own day", () => {
    const days = buildHistoryDays([
      commit("early", 23, [], { committerDate: new Date(2026, 11, 23, 0, 0, 1).toISOString() }),
      commit("late", 22, [], { committerDate: new Date(2026, 11, 22, 23, 59, 59).toISOString() })
    ]);
    expect(days.map((day) => day.date)).toEqual(["2026-12-23", "2026-12-22"]);
  });

  it("gives a day that clock skew repeats its own key", () => {
    const days = buildHistoryDays([commit("a", 20), commit("b", 23), commit("c", 20)]);
    expect(days.map((day) => day.key)).toEqual(["day:2026-12-20", "day:2026-12-23", "day:2026-12-20#2"]);
  });

  it("names days and counts", () => {
    expect(formatHistoryDay("2026-12-23", "2026-12-23")).toBe("Today");
    expect(formatHistoryDay("2025-12-31", "2026-01-01")).toBe("Yesterday");
    expect(formatHistoryDay("2026-12-16", "2026-12-23")).not.toMatch(/2026/);
    expect(formatHistoryDay("2025-12-16", "2026-12-23")).toMatch(/2025/);
    expect(formatHistoryDay("", "2026-12-23")).toBe("Unknown date");
    const [day] = buildHistoryDays([commit("a", 23)]);
    expect(formatHistoryGroupCount(day!, false)).toBe("1 commit");
    expect(formatHistoryGroupCount(day!, true)).toBe("1+ commits");
    expect(formatHistoryGroupSummary({ ...day!, features: 2, fixes: 1 }, "2026-12-23")).toBe("2 features, 1 fix");
    expect(formatHistoryGroupSummary({ ...day!, features: 0, fixes: 0 }, "2026-12-23")).toBe("");
  });
});

describe("history graph rows", () => {
  const main = [{ name: "main", kind: "branch" as const }];
  // merge(23) joins topic-2(22) and topic-1(21) into main-1(22) and base(20).
  const history = [
    commit("merge", 23, ["main-1", "topic-2"], { refs: main }),
    commit("topic-2", 22, ["topic-1"]),
    commit("main-1", 22, ["base"]),
    commit("topic-1", 21, ["base"]),
    commit("base", 20, ["older"])
  ];
  const days = buildHistoryDays(history);
  const rowsWithClosed = (...closed: string[]) => buildHistoryListRows(history, days, new Set(closed.map((day) => `day:2026-12-${day}`)));

  it("passes commits through without grouping", () => {
    const rows = buildHistoryListRows(history, null, new Set());
    expect(rows.map((row) => row.key)).toEqual(history.map((row) => row.hash));
    expect(buildHistoryGraphRows(rows)).toEqual(history);
  });

  it("leaves a gap for an open heading", () => {
    expect(graphHashes(buildHistoryGraphRows(rowsWithClosed()))).toEqual([
      null, ["merge", "main-1", "topic-2"],
      null, ["topic-2", "topic-1"], ["main-1", "base"],
      null, ["topic-1", "base"],
      null, ["base", "older"]
    ]);
  });

  it("folds a closed day into one node and keeps the main branch in the first lane", () => {
    const rows = buildHistoryGraphRows(rowsWithClosed("22"));
    expect(graphHashes(rows)).toEqual([
      null, ["merge", "day:2026-12-22"],
      ["day:2026-12-22", "base", "topic-1"],
      null, ["topic-1", "base"],
      null, ["base", "older"]
    ]);
    const layout = buildCommitGraphLayout(rows);
    expect(layout.nodes.map((node) => [node.hash, node.lane])).toEqual([
      ["merge", 0], ["day:2026-12-22", 0], ["topic-1", 1], ["base", 0]
    ]);
  });

  it("links closed days to each other", () => {
    const rows = buildHistoryGraphRows(rowsWithClosed("23", "22", "21", "20"));
    expect(graphHashes(rows)).toEqual([
      ["day:2026-12-23", "day:2026-12-22"],
      ["day:2026-12-22", "day:2026-12-20", "day:2026-12-21"],
      ["day:2026-12-21", "day:2026-12-20"],
      ["day:2026-12-20", "older"]
    ]);
    expect(rows[0]?.refs).toEqual(main);
    expect(buildCommitGraphLayout(rows).nodes.filter((node) => node.lane === 0)).toHaveLength(3);
  });

  it("keeps every graph edge pointing down for any set of closed days", () => {
    const keys = days.map((day) => day.key);
    for (let mask = 0; mask < 1 << keys.length; mask += 1) {
      const closed = new Set(keys.filter((_, index) => mask & (1 << index)));
      const rows = buildHistoryListRows(history, days, closed);
      const layout = buildCommitGraphLayout(buildHistoryGraphRows(rows));
      expect(layout.rowWidths).toHaveLength(rows.length);
      expect(new Set(layout.edges.map((edge) => edge.id)).size).toBe(layout.edges.length);
      for (const edge of layout.edges) expect(edge.toRow).toBeGreaterThan(edge.fromRow);
      for (const node of layout.nodes) expect(rows[node.row]!.key).toBe(node.hash);
    }
  });
});
