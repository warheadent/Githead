import { parseGitHubRemoteUrl } from "../shared/githubRemote";
import type { GitHubPullRequestAssociation, RepoSummary } from "../shared/types";
import type { BranchItem } from "./branchOptions";
import { getRemoteDefaultBranch } from "./remoteActions";

export type PullRequestVisualState = "open" | "draft" | "merged" | "closed";

/** GitHub keeps the draft flag on merged and closed pull requests, so those states come first. */
export function getPullRequestVisualState({ state, draft }: Pick<GitHubPullRequestAssociation, "state" | "draft">): PullRequestVisualState {
  const normalized = state.toLowerCase();
  if (normalized === "merged" || normalized === "closed") return normalized;
  return draft ? "draft" : "open";
}

/** The branch on GitHub that a pull request would name as its head. */
export interface BranchPullRequestHead {
  branch: string;
  repositoryFullName: string;
  /** True when the branch is on origin, the repository whose pull requests Githead reads. */
  onOrigin: boolean;
}

/**
 * Finds the GitHub branch behind a branch row. A local branch uses its upstream. Without one, or when it was created
 * from the default branch and still tracks it, it uses the branch with its own name on origin.
 */
export function getBranchPullRequestHead(item: BranchItem, summary: RepoSummary): BranchPullRequestHead | null {
  const origin = summary.githubRepository?.fullName;
  if (!origin) return null;
  if (item.kind === "remote") return createHead(item.remoteBranch.remote, item.remoteBranch.branch, summary);

  const { name, upstream } = item.branch;
  const own = { branch: name, repositoryFullName: origin, onOrigin: true };
  if (!upstream) return own;
  // The upstream can be gone after its pull request merged, so match configured remotes instead of remote branches.
  const remote = summary.remotes
    .map((candidate) => candidate.name)
    .filter((candidate) => upstream.startsWith(`${candidate}/`))
    .sort((left, right) => right.length - left.length)[0];
  if (!remote) return own;
  const branch = upstream.slice(remote.length + 1);
  if (branch !== name && upstream === getRemoteDefaultBranch(summary)?.name) return own;
  return createHead(remote, branch, summary);
}

function createHead(remoteName: string, branch: string, summary: RepoSummary): BranchPullRequestHead | null {
  if (remoteName === "origin") {
    return summary.githubRepository ? { branch, repositoryFullName: summary.githubRepository.fullName, onOrigin: true } : null;
  }
  const remote = summary.remotes.find((candidate) => candidate.name === remoteName && candidate.direction === "fetch")
    ?? summary.remotes.find((candidate) => candidate.name === remoteName);
  const repository = remote ? parseGitHubRemoteUrl(remote.url) : null;
  return repository ? { branch, repositoryFullName: repository.fullName, onOrigin: false } : null;
}

/** Keeps the head repository's own pull requests: open and draft ones first, otherwise in the given order. */
export function selectBranchPullRequests(
  pullRequests: readonly GitHubPullRequestAssociation[],
  head: BranchPullRequestHead
): GitHubPullRequestAssociation[] {
  const repository = head.repositoryFullName.toLowerCase();
  const own = pullRequests.filter((pullRequest) => {
    const headRepository = pullRequest.headRepositoryFullName?.toLowerCase();
    // GitHub reports the current name of a renamed repository, which the origin URL may not have yet.
    return headRepository === repository
      || (head.onOrigin && headRepository === pullRequest.baseRepositoryFullName.toLowerCase());
  });
  const isOpen = (pullRequest: GitHubPullRequestAssociation): boolean => pullRequest.state.toLowerCase() === "open";
  return [...own.filter(isOpen), ...own.filter((pullRequest) => !isOpen(pullRequest))];
}
