import type { GitHubPullRequestAssociation } from "../shared/types";

/** Reopening the branch list within this time does not ask GitHub again. Githead mutations invalidate the repository. */
export const BRANCH_PULL_REQUESTS_TTL_MS = 60_000;

interface Entry {
  pullRequests: GitHubPullRequestAssociation[];
  storedAt: number;
}

export interface BranchPullRequestsReadScope {
  get(branch: string): GitHubPullRequestAssociation[] | undefined;
  set(branch: string, pullRequests: GitHubPullRequestAssociation[]): void;
}

/**
 * Short-lived cache of the pull requests for each branch name. A read keeps the repository's entries it started with.
 * Invalidating a repository, or changing the GitHub account, detaches those entries, so a read that is still running
 * cannot store outdated results.
 */
export class GitHubBranchPullRequestsCache {
  private generation: number | null = null;
  private readonly repositories = new Map<string, Map<string, Entry>>();

  constructor(
    private readonly currentGeneration: () => number,
    private readonly now: () => number = Date.now
  ) {}

  begin(repository: string): BranchPullRequestsReadScope {
    const generation = this.currentGeneration();
    if (this.generation !== generation) {
      this.generation = generation;
      this.repositories.clear();
    }
    this.removeExpired();
    const entries = this.repositories.get(repository) ?? new Map<string, Entry>();
    this.repositories.set(repository, entries);
    return {
      get: (branch) => entries.get(branch)?.pullRequests,
      set: (branch, pullRequests) => { entries.set(branch, { pullRequests, storedAt: this.now() }); }
    };
  }

  invalidateRepository(repository: string): void {
    this.repositories.delete(repository);
  }

  private removeExpired(): void {
    const now = this.now();
    for (const entries of this.repositories.values()) {
      for (const [branch, entry] of entries) {
        const age = now - entry.storedAt;
        if (age < 0 || age > BRANCH_PULL_REQUESTS_TTL_MS) entries.delete(branch);
      }
    }
  }
}
