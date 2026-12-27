import fs from "node:fs";
import path from "node:path";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

/**
 * Splits test files into shards with similar run times, and starts the slowest
 * files first. Vitest splits by path hash, which put most real-Git test files in
 * one shard, and the slowest shard decides how long CI takes.
 */
const REAL_GIT_WEIGHT = 6;

/**
 * Seconds that the slowest files take on the Windows runners, where process
 * starts dominate and file size says little. Update a number from the CI log
 * when a file changes a lot. Files not listed here are estimated by size.
 */
const WINDOWS_SECONDS: Record<string, number> = {
  "gitAmendService.integration.test.ts": 53,
  "gitCommitHistory.integration.test.ts": 53,
  "gitStage.integration.test.ts": 57,
  "gitIntegrationService.integration.test.ts": 48,
  "gitUnstage.integration.test.ts": 43,
  "quickCommitService.integration.test.ts": 45,
  "gitCommitAndPush.integration.test.ts": 42,
  "repositoryAnalyticsCache.integration.test.ts": 50,
  "earlyRemoteCheck.integration.test.ts": 34,
  "quickCommitPush.integration.test.ts": 27,
  "gitCommitAndPushReuse.integration.test.ts": 27,
  "gitDiscardListing.integration.test.ts": 25,
  "gitService.test.ts": 23,
  "gitOperationRecovery.integration.test.ts": 21,
  "gitLargeNewFileDiff.integration.test.ts": 20,
  "repositoryAnalyticsService.test.ts": 18,
  "lineStaging.integration.test.ts": 15,
  "gitTagCheckout.test.ts": 14,
  "gitSyncConfig.integration.test.ts": 14,
  "gitSubmodules.integration.test.ts": 12
};
/** Bytes of real-Git test code that take about one second on Windows. */
const WINDOWS_BYTES_PER_SECOND = 1_000;

export default class BalancedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;
    if (!shard) return files;

    const totals = Array.from({ length: shard.count }, () => 0);
    return slowestFirst(files).flatMap(({ file, weight }) => {
      const lightest = totals.indexOf(Math.min(...totals));
      totals[lightest]! += weight;
      return lightest === shard.index - 1 ? [file] : [];
    });
  }

  override async sort(files: TestSpecification[]): Promise<TestSpecification[]> {
    return slowestFirst(files).map(({ file }) => file);
  }
}

function slowestFirst(files: TestSpecification[]): Array<{ file: TestSpecification; weight: number }> {
  return files
    .map((file) => ({ file, weight: estimateWeight(file.moduleId) }))
    .sort((a, b) => b.weight - a.weight || (a.file.moduleId < b.file.moduleId ? -1 : 1));
}

function estimateWeight(filePath: string): number {
  const { size } = fs.statSync(filePath);
  const realGit = filePath.includes(".integration.test.");
  if (process.platform !== "win32") return realGit ? size * REAL_GIT_WEIGHT : size;
  return WINDOWS_SECONDS[path.basename(filePath)] ?? size / WINDOWS_BYTES_PER_SECOND / (realGit ? 1 : REAL_GIT_WEIGHT * 2);
}
