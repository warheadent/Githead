import fs from "node:fs";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

/**
 * Splits test files into shards with similar run times. Vitest splits by path
 * hash, which put most real-Git test files in one shard, and the slowest shard
 * decides how long CI takes. File size is a good enough estimate of run time
 * once tests that start real Git processes count for more.
 */
const REAL_GIT_WEIGHT = 6;

export default class BalancedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]): Promise<TestSpecification[]> {
    const { shard } = this.ctx.config;
    if (!shard) return files;

    const weighted = files
      .map((file) => ({ file, id: file.moduleId, weight: estimateWeight(file.moduleId) }))
      .sort((a, b) => b.weight - a.weight || (a.id < b.id ? -1 : 1));
    const totals = Array.from({ length: shard.count }, () => 0);
    return weighted.flatMap(({ file, weight }) => {
      const lightest = totals.indexOf(Math.min(...totals));
      totals[lightest]! += weight;
      return lightest === shard.index - 1 ? [file] : [];
    });
  }
}

function estimateWeight(filePath: string): number {
  const { size } = fs.statSync(filePath);
  return filePath.includes(".integration.test.") ? size * REAL_GIT_WEIGHT : size;
}
