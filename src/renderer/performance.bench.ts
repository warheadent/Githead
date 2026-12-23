import { readFileSync } from "node:fs";
import path from "node:path";
import { test, describe, type BaselineData, type Bench } from "vite-plus/test";
import type { GitCommitGraphRow, GitStatusFile } from "../shared/types";
import { appendActivityLogEvent, createActivityLogState, getActivityLogRawText } from "./activityLog";
import { buildCommitGraphLayout } from "./commitGraph";
import { buildHistoryDays, buildHistoryGraphRows, buildHistoryListRows, buildHistoryReleaseGroups } from "./historyGrouping";
import { buildHistoryMerges } from "./historyMerges";
import { readHistoryReleases } from "./historyReleases";
import { processDiff } from "./diffProcessing";
import { processDiffPlain } from "./diffProcessingPlain";
import { planDiffRender } from "./diffRenderPlan";
import { buildStatusFileTree, flattenStatusFileTree } from "./statusFileTree";

// Run separately from tests/builds to avoid CPU contention. Compare the same
// fixtures across revisions; these timings are not CI pass/fail thresholds.
const options = { time: 1_000, iterations: 10, warmupTime: 500 };
const output = process.env.GITHEAD_BENCH_OUTPUT;
const baselinePath = process.env.GITHEAD_BENCH_BASELINE;
const baseline: { results: Record<string, BaselineData> } | undefined = baselinePath
  ? JSON.parse(readFileSync(baselinePath, "utf8"))
  : undefined;

async function measure(bench: Bench, name: string, fn: () => void) {
  const previous = baseline?.results[name];
  if (baseline && !previous) {
    throw new Error(`Missing baseline for "${name}". Run vp run bench:perf:baseline.`);
  }
  const current = bench(name, output ? { writeResult: path.join(output, `${encodeURIComponent(name)}.json`) } : {}, fn);
  if (previous) {
    await bench.compare(current, bench.from("saved baseline", () => previous), options);
  } else {
    await current.run(options);
  }
}
const context = Array.from({ length: 1_000 }, (_, index) => ` const value${index} = ${index};`);
const addition = {
  filePath: "example.ts",
  text: ["@@ -1,1000 +1,1001 @@", ...context, "+const added = true;"].join("\n"),
  truncated: false
};
const replacement = {
  ...addition,
  text: ["@@ -1,1001 +1,1001 @@", ...context, "-const removed = false;", "+const added = true;"].join("\n")
};
const files: GitStatusFile[] = Array.from({ length: 10_000 }, (_, index) => ({
  path: `src/package${index % 100}/file${index}.ts`,
  indexStatus: " ", worktreeStatus: "M", isStaged: false, isUnstaged: true, isConflicted: false
}));
const commits: GitCommitGraphRow[] = Array.from({ length: 10_000 }, (_, index) => ({
  hash: String(index), shortHash: String(index), parents: [String(index + 1)], refs: [],
  subject: "Example commit", authorName: "Example", authorEmail: "example@example.com",
  authorDate: "2026-01-01T00:00:00Z", relativeDate: "1 day ago", committerDate: "2026-01-01T00:00:00Z"
}));
// 20 commits a day, one every 72 minutes.
const datedCommits = commits.map((commit, index) => ({
  ...commit, subject: "fix(ui): example commit", committerDate: new Date(1_767_225_600_000 - index * 4_320_000).toISOString()
}));
// Every fifth commit merges a branch of three commits.
const branchedCommits = commits.map((commit, index) => ({
  ...commit,
  parents: index % 5 === 0 ? [String(index + 4), String(index + 1)] : index % 5 === 3 ? [String(index + 2)] : [String(index + 1)]
}));
const releasedCommits = branchedCommits.map((commit, index) => index % 50 === 0
  ? { ...commit, refs: [{ name: `v1.${10_000 - index}.0`, kind: "tag" as const }] }
  : commit);
const chunk = "Build output line\n".repeat(64);
// About the 250 KB diff limit: 10,000 rows in 40 hunks.
const largeDiffGroups = processDiffPlain({
  filePath: "large.css",
  truncated: false,
  text: Array.from({ length: 40 }, (_, hunk) => [
    `@@ -${hunk * 300 + 1},250 +${hunk * 300 + 1},250 @@`,
    ...Array.from({ length: 250 }, (_, line) => `${line % 3 === 0 ? "+" : line % 3 === 1 ? "-" : " "}\t.selector-${hunk}-${line} { color: var(--color-${line}); }`)
  ].join("\n")).join("\n")
}).groups;

describe("repository-sized workloads", () => {
  test("highlight addition with 1,000 context lines", async ({ bench }) => {
    await measure(bench, "highlight addition with 1,000 context lines", () => { processDiff(addition); });
  });
  test("highlight replacement with 1,000 context lines", async ({ bench }) => {
    await measure(bench, "highlight replacement with 1,000 context lines", () => { processDiff(replacement); });
  });
  test("parse 1,000-line diff without highlighting", async ({ bench }) => {
    await measure(bench, "parse 1,000-line diff without highlighting", () => { processDiffPlain(addition); });
  });
  test("plan render chunks for a 10,000-row diff", async ({ bench }) => {
    await measure(bench, "plan render chunks for a 10,000-row diff", () => { planDiffRender(largeDiffGroups); });
  });
  test("build and flatten 10,000 status files", async ({ bench }) => {
    await measure(bench, "build and flatten 10,000 status files", () => { flattenStatusFileTree(buildStatusFileTree(files), new Set()); });
  });
  test("layout 10,000 linear commits", async ({ bench }) => {
    await measure(bench, "layout 10,000 linear commits", () => { buildCommitGraphLayout(commits); });
  });
  test("group and layout 10,000 commits by day", async ({ bench }) => {
    await measure(bench, "group and layout 10,000 commits by day", () => {
      const days = buildHistoryDays(datedCommits);
      const closed = new Set(days.filter((_, index) => index % 2 === 0).map((day) => day.key));
      buildCommitGraphLayout(buildHistoryGraphRows(buildHistoryListRows(datedCommits, days, closed)));
    });
  });
  test("group and layout 10,000 commits by release", async ({ bench }) => {
    await measure(bench, "group and layout 10,000 commits by release", () => {
      const releases = readHistoryReleases(releasedCommits);
      const groups = buildHistoryReleaseGroups(releases.history, releases.releaseOf);
      buildCommitGraphLayout(buildHistoryGraphRows(buildHistoryListRows(releases.history, groups, new Set())));
    });
  });
  test("fold and layout 10,000 commits with 2,000 merges", async ({ bench }) => {
    await measure(bench, "fold and layout 10,000 commits with 2,000 merges", () => {
      const merges = buildHistoryMerges(branchedCommits);
      buildCommitGraphLayout(buildHistoryGraphRows(buildHistoryListRows(merges.history, null, new Set(), merges)));
    });
  });
  test("append 1,000 log chunks in one stream", async ({ bench }) => {
    await measure(bench, "append 1,000 log chunks in one stream", () => {
      let state = createActivityLogState();
      for (let index = 0; index < 1_000; index += 1) {
        state = appendActivityLogEvent(state, {
          runId: "benchmark", action: "build", stream: "stdout", text: chunk, timestamp: "2026-01-01T00:00:00Z"
        });
      }
      // Materialize retained output once, as when opening or copying a log after
      // a command. This does not measure DOM updates while the log is visible.
      if (!getActivityLogRawText(state).endsWith(chunk) || !state.blocks.map((block) => block.html).join("").endsWith(chunk)) {
        throw new Error("Benchmark log output is incomplete.");
      }
    });
  });
  test("append 200 log chunks after reaching the retention limit", async ({ bench }) => {
    await measure(bench, "append 200 log chunks after reaching the retention limit", () => {
      let state = appendActivityLogEvent(createActivityLogState(), {
        runId: "benchmark", action: "build", stream: "stdout", text: "x".repeat(2_000_000), timestamp: "2026-01-01T00:00:00Z"
      });
      for (let index = 0; index < 200; index++) state = appendActivityLogEvent(state, {
        runId: "benchmark", action: "build", stream: "stdout", text: chunk, timestamp: "2026-01-01T00:00:00Z"
      });
      if (!getActivityLogRawText(state).endsWith(chunk)) throw new Error("Latest output was lost.");
    });
  });
  test("append 200 chunks containing terminal hyperlinks", async ({ bench }) => {
    await measure(bench, "append 200 chunks containing terminal hyperlinks", () => {
      let state = createActivityLogState();
      const text = "\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007\n" + chunk;
      for (let index = 0; index < 200; index++) state = appendActivityLogEvent(state, {
        runId: "benchmark", action: "build", stream: "stdout", text, timestamp: "2026-01-01T00:00:00Z"
      });
      if (!getActivityLogRawText(state).endsWith(chunk)) throw new Error("Latest output was lost.");
    });
  });
  test("append 2,000 interleaved chunks from four runs", async ({ bench }) => {
    await measure(bench, "append 2,000 interleaved chunks from four runs", () => {
      let state = createActivityLogState();
      for (let index = 0; index < 2_000; index++) state = appendActivityLogEvent(state, {
        runId: `run-${index % 4}`, action: "build", stream: index % 2 ? "stderr" : "stdout", text: "progress\n", timestamp: "2026-01-01T00:00:00Z"
      });
      if (!getActivityLogRawText(state).endsWith("progress\n")) throw new Error("Latest output was lost.");
    });
  });

});
