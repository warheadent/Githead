import { describe, expect, it } from "vite-plus/test";
import type { GitHubCheckState, GitHubCommitAssociation } from "../shared/types";
import {
  GitHubHistoryInsightsCache,
  HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS,
  HISTORY_INSIGHTS_SETTLED_TTL_MS,
  HISTORY_INSIGHTS_UNKNOWN_TTL_MS,
  HISTORY_INSIGHTS_VOLATILE_TTL_MS,
  historyInsightTtlMs
} from "./githubHistoryInsightsCache";

const REPO = "openai/githead";
const sha = (index: number) => index.toString(16).padStart(40, "0");
const association = (prStates: string[], checkState: GitHubCheckState = "success"): GitHubCommitAssociation => ({
  commitSha: sha(1),
  checkState,
  checkCounts: null,
  pullRequests: prStates.map((state, index) => ({
    number: index + 1, title: "PR", state, draft: false, url: "u", baseRepositoryFullName: REPO,
    headRepositoryFullName: REPO, headBranch: "main", headSha: sha(1)
  }))
});

function createCache(maxEntries?: number) {
  const clock = { now: 1_000_000, generation: 0 };
  const cache = new GitHubHistoryInsightsCache(() => clock.generation, () => clock.now, maxEntries);
  return { cache, clock };
}

describe("historyInsightTtlMs", () => {
  const now = 10 * HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS;
  const old = now - HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS;

  it.each([
    { name: "unknown commit", value: null, committedAt: old, expected: HISTORY_INSIGHTS_UNKNOWN_TTL_MS },
    { name: "merged PR with passing checks", value: association(["merged"]), committedAt: null, expected: HISTORY_INSIGHTS_SETTLED_TTL_MS },
    { name: "closed PR without a check rollup", value: association(["closed"], "unknown"), committedAt: null, expected: HISTORY_INSIGHTS_SETTLED_TTL_MS },
    { name: "merged PR with failing checks", value: association(["merged"], "failure"), committedAt: old, expected: HISTORY_INSIGHTS_VOLATILE_TTL_MS },
    { name: "merged PR with pending checks", value: association(["merged"], "pending"), committedAt: old, expected: HISTORY_INSIGHTS_VOLATILE_TTL_MS },
    { name: "open PR", value: association(["merged", "open"]), committedAt: old, expected: HISTORY_INSIGHTS_VOLATILE_TTL_MS },
    { name: "old commit without a PR or CI", value: association([], "unknown"), committedAt: old, expected: HISTORY_INSIGHTS_SETTLED_TTL_MS },
    { name: "recent commit without a PR", value: association([], "success"), committedAt: old + 1, expected: HISTORY_INSIGHTS_VOLATILE_TTL_MS },
    { name: "commit without a PR or date", value: association([], "success"), committedAt: null, expected: HISTORY_INSIGHTS_VOLATILE_TTL_MS }
  ])("$name", ({ value, committedAt, expected }) => {
    expect(historyInsightTtlMs(value, committedAt, now)).toBe(expected);
  });
});

describe("GitHubHistoryInsightsCache", () => {
  it("evicts the least recently used entry past the size bound", () => {
    const { cache } = createCache(2);
    const scope = cache.begin(REPO);
    cache.set(scope, sha(1), association(["merged"]));
    cache.set(scope, sha(2), association(["merged"]));
    expect(cache.get(scope, sha(1))).toBeDefined();
    cache.set(scope, sha(3), association(["merged"]));
    expect(cache.size).toBe(2);
    expect(cache.get(scope, sha(2))).toBeUndefined();
    expect(cache.get(scope, sha(1))).toBeDefined();
    expect(cache.get(scope, sha(3))).toBeDefined();
  });

  it("caps a settled commit at the caller's max age once it becomes HEAD", () => {
    const { cache, clock } = createCache();
    const scope = cache.begin(REPO);
    cache.set(scope, sha(1), association(["merged"]));
    clock.now += HISTORY_INSIGHTS_VOLATILE_TTL_MS + 1;
    expect(cache.get(scope, sha(1))).toBeDefined();
    expect(cache.get(scope, sha(1), HISTORY_INSIGHTS_VOLATILE_TTL_MS)).toBeUndefined();
    clock.now += HISTORY_INSIGHTS_SETTLED_TTL_MS;
    expect(cache.get(scope, sha(1))).toBeUndefined();
  });

  it("drops entries and late writes when the credentials change", () => {
    const { cache, clock } = createCache();
    const scope = cache.begin(REPO);
    cache.set(scope, sha(1), association(["merged"]));
    clock.generation += 1;
    cache.set(scope, sha(2), association(["merged"]));
    const next = cache.begin(REPO);
    expect(cache.size).toBe(0);
    expect(cache.get(next, sha(1))).toBeUndefined();
    expect(cache.get(next, sha(2))).toBeUndefined();
  });

  it("drops only unknown commits after a publish and ignores writes from reads that started before it", () => {
    const { cache } = createCache();
    const scope = cache.begin(REPO);
    const other = cache.begin("other/repo");
    cache.set(scope, sha(1), association(["merged"]));
    cache.set(scope, sha(2), null);
    cache.set(other, sha(2), null);
    cache.invalidateUnknownCommits(REPO);
    cache.set(scope, sha(3), null);
    const next = cache.begin(REPO);
    expect(cache.get(next, sha(1))).toBeDefined();
    expect(cache.get(next, sha(2))).toBeUndefined();
    expect(cache.get(next, sha(3))).toBeUndefined();
    expect(cache.get(other, sha(2))).toEqual({ association: null });
  });

  it("counts unknown commits so a push can skip invalidation", () => {
    const { cache, clock } = createCache(2);
    const scope = cache.begin(REPO);
    expect(cache.hasUnknownCommits()).toBe(false);
    cache.set(scope, sha(1), null);
    expect(cache.hasUnknownCommits()).toBe(true);
    cache.set(scope, sha(1), association(["merged"]));
    expect(cache.hasUnknownCommits()).toBe(false);

    cache.set(scope, sha(2), null);
    cache.set(scope, sha(3), association(["merged"]));
    cache.set(scope, sha(4), association(["merged"]));
    expect(cache.hasUnknownCommits()).toBe(false);

    const next = cache.begin(REPO);
    cache.set(next, sha(5), null);
    cache.invalidateUnknownCommits(REPO);
    expect(cache.hasUnknownCommits()).toBe(false);

    const afterPush = cache.begin(REPO);
    cache.set(afterPush, sha(6), null);
    clock.generation += 1;
    cache.begin(REPO);
    expect(cache.hasUnknownCommits()).toBe(false);
  });
});
