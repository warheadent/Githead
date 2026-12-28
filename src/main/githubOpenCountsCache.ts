export type GitHubOpenKind = "issues" | "pullRequests";

/** Counts seen in a list are used instead of a separate search for this long. */
export const OPEN_COUNT_MAX_AGE_MS = 30_000;

/** Identifies the cache state a list read started from; counts from an outdated read are dropped. */
export interface OpenCountReadScope {
  generation: number;
  key: string;
  epoch: number;
}

/**
 * Short-lived cache of the open issue and pull request counts that complete lists reveal. As in
 * GitHubHistoryInsightsCache, a read that started with other credentials, or before the count was
 * invalidated, cannot store its result.
 */
export class GitHubOpenCountsCache {
  private generation: number | null = null;
  private readonly counts = new Map<string, { value: number; observedAt: number }>();
  /** Bumped by every invalidation so in-flight reads cannot restore an older count. */
  private readonly epochs = new Map<string, number>();

  constructor(
    private readonly currentGeneration: () => number,
    private readonly now: () => number = Date.now
  ) {}

  begin(repository: string, kind: GitHubOpenKind): OpenCountReadScope {
    const key = cacheKey(repository, kind);
    return { generation: this.syncGeneration(), key, epoch: this.epochs.get(key) ?? 0 };
  }

  get(repository: string, kind: GitHubOpenKind): number | undefined {
    this.syncGeneration();
    const observed = this.counts.get(cacheKey(repository, kind));
    return observed && this.now() - observed.observedAt <= OPEN_COUNT_MAX_AGE_MS ? observed.value : undefined;
  }

  set(scope: OpenCountReadScope, value: number): void {
    if (scope.generation !== this.syncGeneration() || scope.epoch !== (this.epochs.get(scope.key) ?? 0)) return;
    this.counts.set(scope.key, { value, observedAt: this.now() });
  }

  invalidate(repository: string, kind: GitHubOpenKind): void {
    const key = cacheKey(repository, kind);
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
    this.counts.delete(key);
  }

  private syncGeneration(): number {
    const generation = this.currentGeneration();
    if (this.generation !== generation) {
      this.generation = generation;
      this.counts.clear();
    }
    return generation;
  }
}

function cacheKey(repository: string, kind: GitHubOpenKind): string {
  return `${repository}\0${kind}`;
}
