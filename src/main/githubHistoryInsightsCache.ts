import type { GitHubCommitAssociation } from "../shared/types";

/**
 * A commit whose pull requests are all merged or closed and whose checks have finished rarely
 * changes again, so it stays cached for longer. Reruns from Githead invalidate the repository.
 */
export const HISTORY_INSIGHTS_SETTLED_TTL_MS = 30 * 60_000;
/** Open pull requests, running checks, commits without pull requests, and commits GitHub does not have yet. */
export const HISTORY_INSIGHTS_VOLATILE_TTL_MS = 60_000;
/** A few thousand loaded History rows across several repositories, at well under a kilobyte each. */
export const HISTORY_INSIGHTS_CACHE_MAX_ENTRIES = 10_000;

interface Entry {
  repository: string;
  /** `null` records a commit that GitHub does not know, such as an unpushed commit. */
  association: GitHubCommitAssociation | null;
  storedAt: number;
  ttlMs: number;
}

export type CachedHistoryInsight = { association: GitHubCommitAssociation | null };

/** Identifies the cache state a read started from; writes from an outdated read are dropped. */
export interface HistoryInsightsReadScope {
  generation: number;
  repository: string;
  epoch: number;
}

/**
 * Per-commit cache for GitHub History insights, keyed by repository and full SHA. GraphQL reads are
 * POST requests, so the client's conditional (ETag) cache cannot serve them.
 *
 * Entries belong to one client cache generation, which changes on sign-in, sign-out, account switch,
 * and token rejection. Reads under a new generation drop every entry, and writes from a request
 * that started under an older generation, or before its repository was invalidated, are ignored.
 */
export class GitHubHistoryInsightsCache {
  private generation: number | null = null;
  private readonly entries = new Map<string, Entry>();
  /** Bumped by every repository invalidation so in-flight reads cannot restore older data. */
  private readonly repositoryEpochs = new Map<string, number>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxEntries = HISTORY_INSIGHTS_CACHE_MAX_ENTRIES
  ) {}

  /**
   * Starts a read under the client's current generation, dropping entries cached under any other
   * generation.
   */
  begin(generation: number, repository: string): HistoryInsightsReadScope {
    if (this.generation !== generation) {
      this.generation = generation;
      this.entries.clear();
    }
    return { generation, repository, epoch: this.repositoryEpochs.get(repository) ?? 0 };
  }

  /** Returns a fresh entry, or `undefined` when the commit is missing or expired. */
  get(scope: HistoryInsightsReadScope, sha: string, maxAgeMs = Number.POSITIVE_INFINITY): CachedHistoryInsight | undefined {
    if (!this.isCurrent(scope)) return undefined;
    const key = cacheKey(scope.repository, sha);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const age = this.now() - entry.storedAt;
    if (age < 0 || age > Math.min(entry.ttlMs, maxAgeMs)) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { association: entry.association };
  }

  set(scope: HistoryInsightsReadScope, sha: string, association: GitHubCommitAssociation | null): void {
    if (!this.isCurrent(scope) || this.maxEntries <= 0) return;
    const key = cacheKey(scope.repository, sha);
    this.entries.delete(key);
    this.entries.set(key, { repository: scope.repository, association, storedAt: this.now(), ttlMs: historyInsightTtlMs(association) });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  invalidateRepository(repository: string): void {
    this.repositoryEpochs.set(repository, (this.repositoryEpochs.get(repository) ?? 0) + 1);
    for (const [key, entry] of this.entries) {
      if (entry.repository === repository) this.entries.delete(key);
    }
  }

  private isCurrent(scope: HistoryInsightsReadScope): boolean {
    return scope.generation === this.generation && scope.epoch === (this.repositoryEpochs.get(scope.repository) ?? 0);
  }
}

export function historyInsightTtlMs(association: GitHubCommitAssociation | null): number {
  if (!association || association.pullRequests.length === 0) return HISTORY_INSIGHTS_VOLATILE_TTL_MS;
  const checksFinished = association.checkState === "success" || association.checkState === "failure" || association.checkState === "neutral";
  const pullRequestsFinished = association.pullRequests.every((pullRequest) => pullRequest.state === "merged" || pullRequest.state === "closed");
  return checksFinished && pullRequestsFinished ? HISTORY_INSIGHTS_SETTLED_TTL_MS : HISTORY_INSIGHTS_VOLATILE_TTL_MS;
}

function cacheKey(repository: string, sha: string): string {
  return `${repository}\0${sha}`;
}
