import type { GitHubCommitAssociation } from "../shared/types";

/**
 * Commits whose badges rarely change again: every pull request is merged or closed, or the commit is
 * older than {@link HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS} without one, and checks are not pending
 * or failing. Githead mutations invalidate the repository.
 */
export const HISTORY_INSIGHTS_SETTLED_TTL_MS = 10 * 60_000;
/** Open pull requests, pending or failing checks (which may be rerun), recent commits, and HEAD. */
export const HISTORY_INSIGHTS_VOLATILE_TTL_MS = 60_000;
/** Commits GitHub does not have yet, such as unpushed commits; a successful push from Githead also drops them. */
export const HISTORY_INSIGHTS_UNKNOWN_TTL_MS = 15_000;
/**
 * A commit without a pull request settles once its committer date is this old. A commit committed
 * long ago but first pushed now can show checks that have not registered yet for one settled TTL,
 * unless it is HEAD, which always uses the volatile TTL.
 */
export const HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS = 7 * 24 * 60 * 60_000;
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
 * Per-commit cache for GitHub History insights, keyed by repository and full SHA, with
 * least-recently-used eviction past {@link HISTORY_INSIGHTS_CACHE_MAX_ENTRIES}. GraphQL reads are
 * POST requests, so the client's conditional (ETag) cache cannot serve them.
 *
 * Entries belong to the client's cache generation, which changes on sign-in, sign-out, account
 * switch, and token rejection. Every access checks the current generation: a change drops every
 * entry, and writes from a read that started under an older generation, or before its repository
 * was invalidated, are discarded.
 */
export class GitHubHistoryInsightsCache {
  private generation: number | null = null;
  private readonly entries = new Map<string, Entry>();
  /** Bumped by every repository invalidation so in-flight reads cannot restore older data. */
  private readonly repositoryEpochs = new Map<string, number>();
  /** Entries recording commits GitHub did not know, so a push can skip invalidation when there are none. */
  private unknownEntries = 0;

  constructor(
    private readonly currentGeneration: () => number,
    private readonly now: () => number = Date.now,
    private readonly maxEntries = HISTORY_INSIGHTS_CACHE_MAX_ENTRIES
  ) {}

  begin(repository: string): HistoryInsightsReadScope {
    return { generation: this.syncGeneration(), repository, epoch: this.repositoryEpochs.get(repository) ?? 0 };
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

  /** `committedAt` is the commit's committer timestamp in milliseconds, when GitHub returned one. */
  set(scope: HistoryInsightsReadScope, sha: string, association: GitHubCommitAssociation | null, committedAt: number | null = null): void {
    if (!this.isCurrent(scope) || this.maxEntries <= 0) return;
    const key = cacheKey(scope.repository, sha);
    const storedAt = this.now();
    this.remove(key);
    this.entries.set(key, { repository: scope.repository, association, storedAt, ttlMs: historyInsightTtlMs(association, committedAt, storedAt) });
    if (association === null) this.unknownEntries += 1;
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.remove(oldest);
    }
  }

  invalidateRepository(repository: string): void {
    this.invalidate(repository, () => true);
  }

  /** Drops commits GitHub did not know, after a push or fetch may have published them. */
  invalidateUnknownCommits(repository: string): void {
    this.invalidate(repository, (entry) => entry.association === null);
  }

  get size(): number {
    return this.entries.size;
  }

  /** True when any repository has a cached (possibly expired) "GitHub does not know this commit" entry. */
  hasUnknownCommits(): boolean {
    return this.unknownEntries > 0;
  }

  private invalidate(repository: string, matches: (entry: Entry) => boolean): void {
    this.repositoryEpochs.set(repository, (this.repositoryEpochs.get(repository) ?? 0) + 1);
    for (const [key, entry] of this.entries) {
      if (entry.repository === repository && matches(entry)) this.remove(key);
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    this.entries.delete(key);
    if (entry.association === null) this.unknownEntries -= 1;
  }

  private syncGeneration(): number {
    const generation = this.currentGeneration();
    if (this.generation !== generation) {
      this.generation = generation;
      this.entries.clear();
      this.unknownEntries = 0;
    }
    return generation;
  }

  private isCurrent(scope: HistoryInsightsReadScope): boolean {
    return scope.generation === this.syncGeneration() && scope.epoch === (this.repositoryEpochs.get(scope.repository) ?? 0);
  }
}

export function historyInsightTtlMs(association: GitHubCommitAssociation | null, committedAt: number | null, now: number): number {
  if (!association) return HISTORY_INSIGHTS_UNKNOWN_TTL_MS;
  // Pending checks finish, and failing checks are often rerun.
  if (association.checkState === "pending" || association.checkState === "failure") return HISTORY_INSIGHTS_VOLATILE_TTL_MS;
  if (association.pullRequests.length > 0) {
    return association.pullRequests.every((pullRequest) => pullRequest.state === "merged" || pullRequest.state === "closed")
      ? HISTORY_INSIGHTS_SETTLED_TTL_MS : HISTORY_INSIGHTS_VOLATILE_TTL_MS;
  }
  // A recent commit without a pull request may soon get one.
  return committedAt !== null && now - committedAt >= HISTORY_INSIGHTS_SETTLED_COMMIT_AGE_MS
    ? HISTORY_INSIGHTS_SETTLED_TTL_MS : HISTORY_INSIGHTS_VOLATILE_TTL_MS;
}

function cacheKey(repository: string, sha: string): string {
  return `${repository}\0${sha}`;
}
