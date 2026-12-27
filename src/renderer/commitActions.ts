import type { RepoSummary } from "../shared/types";

export type PrimaryCommitAction = "commit" | "quick-commit" | "push";

export interface AheadBehindCounts {
  ahead: number;
  behind: number;
}

export function hasStagedChanges(summary: RepoSummary | null): boolean {
  return Boolean(summary?.files.some((file) => file.isStaged));
}

export function getAheadBehindCounts(summary: RepoSummary | null): AheadBehindCounts | null {
  if (!summary?.isValid || !summary.upstream) {
    return null;
  }

  if (summary.ahead === null || summary.behind === null) {
    return null;
  }

  return {
    ahead: summary.ahead,
    behind: summary.behind
  };
}

export function hasUnpushedCommits(summary: RepoSummary | null): boolean {
  return (getAheadBehindCounts(summary)?.ahead ?? 0) > 0;
}

export function getPushableCommitCount(summary: RepoSummary | null): number {
  return getAheadBehindCounts(summary)?.ahead ?? 0;
}

export function getPullableCommitCount(summary: RepoSummary | null): number {
  return getAheadBehindCounts(summary)?.behind ?? 0;
}

/** Staged files always win. An empty message asks AI to write it, when a Quick Commit can run. */
export function getPrimaryCommitAction(
  summary: RepoSummary | null,
  { hasMessage, canQuickCommit }: { hasMessage: boolean; canQuickCommit: boolean }
): PrimaryCommitAction | null {
  if (summary?.statusUnread) return null;
  if (!hasMessage && canQuickCommit) return "quick-commit";
  if (hasStagedChanges(summary)) return "commit";
  // A message next to changed files is for the next commit, so typing it must not turn the button into Push.
  if (hasMessage && summary && summary.files.length > 0) return null;
  return hasUnpushedCommits(summary) ? "push" : null;
}
