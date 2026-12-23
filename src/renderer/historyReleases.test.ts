import { describe, expect, it } from "vite-plus/test";
import type { GitCommitGraphRow } from "../shared/types";
import { buildCommitGraphLayout } from "./commitGraph";
import {
  buildHistoryGraphRows,
  buildHistoryListRows,
  buildHistoryReleaseGroups,
  formatHistoryGroupCount,
  formatHistoryGroupLabel,
  formatHistoryGroupSummary
} from "./historyGrouping";
import { buildHistoryMerges } from "./historyMerges";
import { readHistoryReleases } from "./historyReleases";

const at = (day: number) => new Date(2026, 11, day, 12).toISOString();

function commit(hash: string, day: number, parents: string[] = [], tags: string[] = [], overrides: Partial<GitCommitGraphRow> = {}): GitCommitGraphRow {
  return {
    hash, shortHash: hash, parents, refs: tags.map((name) => ({ name, kind: "tag" as const })), subject: hash, authorName: "Jo",
    authorEmail: "jo@example.test", authorDate: at(day), relativeDate: "", committerDate: at(day), ...overrides
  };
}

const groupsOf = (history: GitCommitGraphRow[]) => {
  const releases = readHistoryReleases(history);
  return buildHistoryReleaseGroups(releases.history, releases.releaseOf);
};
const describeGroups = (history: GitCommitGraphRow[]) => groupsOf(history).map((group) => [group.name, ...group.commits.map((row) => row.hash)]);

describe("history releases", () => {
  it("puts commits in the version that shipped them, under unreleased work", () => {
    const history = [
      commit("e", 23, ["d"]),
      commit("d", 21, ["c"], ["v1.1.0"]),
      commit("c", 20, ["b"]),
      commit("b", 18, ["a"], ["v1.0.0", "nightly"]),
      commit("a", 17)
    ];
    expect(describeGroups(history)).toEqual([["", "e"], ["v1.1.0", "d", "c"], ["v1.0.0", "b", "a"]]);
  });

  it("starts with the newest version when nothing is unreleased", () => {
    expect(describeGroups([commit("b", 2, ["a"], ["v1.0.0"]), commit("a", 1)])).toEqual([["v1.0.0", "b", "a"]]);
  });

  it("names a commit with several version tags after the highest one", () => {
    expect(describeGroups([commit("a", 1, [], ["v1.0.0-rc.1", "v1.0.0", "v0.9.0"])])).toEqual([["v1.0.0", "a"]]);
  });

  it("puts a branch in the release it was merged for, not the one it was written before", () => {
    const history = [
      commit("merge", 22, ["main-2", "topic"]),
      commit("topic", 10, ["main-1"]),
      commit("main-2", 20, ["main-1"], ["v1.0.0"]),
      commit("main-1", 5)
    ];
    expect(describeGroups(history)).toEqual([["", "merge", "topic"], ["v1.0.0", "main-2", "main-1"]]);
  });

  it("gives commits on two release lines to the version that came out first", () => {
    const history = [
      commit("two", 20, ["two-work"], ["v2.0.0"]),
      commit("two-work", 12, ["shared"]),
      commit("hotfix", 15, ["shared"], ["v1.0.1"]),
      commit("shared", 10)
    ];
    expect(describeGroups(history)).toEqual([["v2.0.0", "two", "two-work"], ["v1.0.1", "hotfix", "shared"]]);
  });

  it("keeps a release under the one built on it when a wrong clock dates it later", () => {
    const history = [commit("b", 5, ["a"], ["v1.1.0"]), commit("a", 20, ["base"], ["v1.0.0"]), commit("base", 1)];
    expect(describeGroups(history)).toEqual([["v1.1.0", "b"], ["v1.0.0", "a", "base"]]);
  });

  it("does not fold a hotfix that was released before it was merged back", () => {
    const history = [
      commit("merge", 22, ["main-2", "hotfix-2"], [], { refs: [{ name: "main", kind: "branch" }] }),
      commit("hotfix-2", 21, ["hotfix-1"]),
      commit("hotfix-1", 20, ["main-1"], ["v1.0.1"]),
      commit("main-2", 19, ["main-1"]),
      commit("main-1", 18, [], ["v1.0.0"])
    ];
    const releases = readHistoryReleases(history);
    const merges = buildHistoryMerges(releases.history, undefined, releases.releaseOf);
    expect(merges.byHash.get("merge")?.commits.map((row) => row.hash)).toEqual(["hotfix-2"]);
    expect(merges.byHash.get("merge")?.links).toEqual(["hotfix-1"]);
    const groups = buildHistoryReleaseGroups(merges.history, releases.releaseOf);
    expect(groups.map((group) => [group.name, ...group.commits.map((row) => row.hash)])).toEqual([
      ["", "merge", "hotfix-2", "main-2"], ["v1.0.1", "hotfix-1"], ["v1.0.0", "main-1"]
    ]);
  });

  it("names, dates and counts a release", () => {
    const [unreleased, release] = groupsOf([
      commit("b", 23, ["a"], [], { subject: "feat: b" }),
      commit("a", 22, ["not-loaded"], ["v1.0.0"], { subject: "fix: a" })
    ]);
    expect(formatHistoryGroupLabel(unreleased!, "2026-12-23")).toBe("Not released yet");
    expect(formatHistoryGroupSummary(unreleased!, "2026-12-23")).toBe("1 feature");
    expect(formatHistoryGroupCount(unreleased!, true)).toBe("1 commit");
    expect(formatHistoryGroupLabel(release!, "2026-12-23")).toBe("v1.0.0");
    expect(formatHistoryGroupSummary(release!, "2026-12-23")).toBe("Yesterday · 1 fix");
    expect(formatHistoryGroupCount(release!, true)).toBe("1+ commits");
    expect(formatHistoryGroupCount(release!, false)).toBe("1 commit");
  });

  it("holds together on varied histories, with and without folded merges, and as more history loads", () => {
    let seed = 11;
    const random = (limit: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((seed / 2_147_483_648) * limit);
    };
    let releaseCount = 0;
    for (let round = 0; round < 60; round += 1) {
      const size = 40;
      const history = Array.from({ length: size }, (_, row) => {
        const parent = () => String(row + 1 + random(random(4) === 0 ? 12 : 3));
        const parents = row === size - 1 ? [] : random(3) === 0 ? [parent(), parent()] : [parent()];
        // Some dates are wrong on purpose.
        const day = random(8) === 0 ? 1 + random(28) : 28 - Math.floor(row / 2);
        return commit(String(row), day, [...new Set(parents)], random(6) === 0 ? [`v1.${size - row}.0`] : []);
      });
      const byHash = new Map(history.map((row) => [row.hash, row]));
      const contains = (root: string, target: string): boolean => {
        const seen = new Set<string>();
        for (const pending = [root]; pending.length > 0;) {
          const hash = pending.pop()!;
          if (hash === target) return true;
          if (seen.has(hash) || !byHash.has(hash)) continue;
          seen.add(hash);
          pending.push(...byHash.get(hash)!.parents);
        }
        return false;
      };
      const tagged = history.filter((row) => row.refs.length > 0);
      const releases = readHistoryReleases(history);
      expect(releases.history.map((row) => row.hash).sort()).toEqual(history.map((row) => row.hash).sort());
      for (const row of history) {
        const { name } = releases.releaseOf.get(row.hash)!;
        const shippedIn = tagged.filter((release) => contains(release.hash, row.hash));
        if (name === "") {
          expect(shippedIn).toEqual([]);
          continue;
        }
        const own = tagged.find((release) => release.refs[0]!.name === name)!;
        expect(shippedIn).toContain(own);
        // No release that `own` is built on already had the commit.
        expect(shippedIn.some((release) => release !== own && contains(own.hash, release.hash))).toBe(false);
      }

      // The first rows stay in the same release once the rest has loaded.
      const firstPage = readHistoryReleases(history.slice(0, 20));
      for (const row of history.slice(0, 20)) expect(firstPage.releaseOf.get(row.hash)!.name).toBe(releases.releaseOf.get(row.hash)!.name);

      for (const merges of [null, buildHistoryMerges(releases.history, undefined, releases.releaseOf)]) {
        const ordered = merges?.history ?? releases.history;
        const groups = buildHistoryReleaseGroups(ordered, releases.releaseOf);
        releaseCount += groups.length;
        expect(new Set(groups.map((group) => group.key)).size).toBe(groups.length);
        expect(groups.flatMap((group) => group.commits)).toEqual(ordered);
        for (let pick = 0; pick < 4; pick += 1) {
          const closed = new Set(groups.filter(() => random(2) === 0).map((group) => group.key));
          const open = new Set([...(merges?.byHash.keys() ?? [])].filter(() => random(2) === 0));
          const rows = buildHistoryListRows(ordered, groups, closed, merges, open);
          const graphRows = buildHistoryGraphRows(rows);
          const layout = buildCommitGraphLayout(graphRows);
          for (const edge of layout.edges) expect(edge.toRow).toBeGreaterThan(edge.fromRow);
          const shown = new Set(rows.map((row) => row.key));
          for (const row of graphRows) for (const parent of row?.parents ?? []) expect(shown.has(parent) || !byHash.has(parent)).toBe(true);
        }
      }
    }
    expect(releaseCount).toBeGreaterThan(300);
  });
});
