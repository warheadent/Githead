import type { RepoSyncStatus, RepositoryGroup } from "../shared/types";
import { isWorktreeMissing } from "../shared/worktree";
import { getRepoPathKey } from "./repositorySnapshotCache";

/**
 * Refresh cadence for repository groups and sync status.
 *
 * Every repository probe spawns Git, and on Windows a process start can block
 * for seconds, so events on the active repository refresh only its group. A
 * scan of every recent repository runs when a list of them opens and the last
 * scan is older than a short interval, or on a long focus cadence while such a
 * list is on screen.
 */
export const ACTIVE_GROUP_FOCUS_REFRESH_INTERVAL_MS = 30_000;
export const ALL_REPOSITORIES_FOCUS_REFRESH_INTERVAL_MS = 5 * 60_000;
export const ALL_REPOSITORIES_SWITCHER_REFRESH_INTERVAL_MS = 30_000;
export const ALL_REPOSITORIES_FAILURE_RETRY_INTERVAL_MS = 30_000;

/** True when a refresh last run at `lastRefreshAt` (null for never) is due. */
export function isRefreshDue(lastRefreshAt: number | null, now: number, intervalMs: number): boolean {
  return lastRefreshAt === null || now - lastRefreshAt >= intervalMs;
}

/** Lists the workspace paths whose sync status is shown: each group's usable worktrees, or its anchor. */
export function getRepositoryWorkspacePaths(groups: RepositoryGroup[], fallback: string[]): string[] {
  if (!groups.length) return fallback;
  const paths = groups.flatMap((group) => group.worktrees.length
    ? group.worktrees.filter((worktree) => !worktree.isBare && !isWorktreeMissing(worktree)).map((worktree) => worktree.path)
    : [group.anchorPath]);
  return [...new Map(paths.map((repoPath) => [getRepoPathKey(repoPath), repoPath])).values()];
}

/** Keeps statuses for `repoPaths` only, preferring `statuses` over `previous`. */
export function createRepoSyncStatusMap(
  repoPaths: string[],
  statuses: RepoSyncStatus[],
  previous: Record<string, RepoSyncStatus> = {}
): Record<string, RepoSyncStatus> {
  const statusesByKey = new Map(statuses.map((status) => [
    getRepoPathKey(status.repoPath),
    status
  ]));
  const next: Record<string, RepoSyncStatus> = {};

  for (const repoPath of repoPaths) {
    const key = getRepoPathKey(repoPath);
    const status = statusesByKey.get(key) ?? previous[key];
    if (status) {
      next[key] = status;
    }
  }

  return next;
}

export function pruneRepoSyncStatusMap(
  repoPaths: string[],
  statuses: Record<string, RepoSyncStatus>
): Record<string, RepoSyncStatus> {
  const next: Record<string, RepoSyncStatus> = {};

  for (const repoPath of repoPaths) {
    const key = getRepoPathKey(repoPath);
    const status = statuses[key];
    if (status) {
      next[key] = status;
    }
  }

  return next;
}

/**
 * Orders overlapping refreshes. Each refresh takes a sequence number when it
 * starts; a result is applied to an entry only when no refresh that started
 * later has already updated it. A full scan that started before a scoped
 * refresh therefore cannot overwrite the scoped refresh's newer result.
 */
export class RefreshSequence {
  private last = 0;
  private readonly applied = new Map<string, number>();

  next(): number {
    return ++this.last;
  }

  /** Records `seq` for each key not updated by a later refresh, and returns those keys. */
  claim(keys: Iterable<string>, seq: number): Set<string> {
    const claimed = new Set<string>();
    for (const key of keys) {
      if ((this.applied.get(key) ?? 0) > seq) continue;
      this.applied.set(key, seq);
      claimed.add(key);
    }
    return claimed;
  }
}

/** Returns the statuses a refresh that started at `seq` may apply. */
export function claimRepoSyncStatuses(sequence: RefreshSequence, statuses: RepoSyncStatus[], seq: number): RepoSyncStatus[] {
  const claimed = sequence.claim(statuses.map((status) => getRepoPathKey(status.repoPath)), seq);
  return statuses.filter((status) => claimed.has(getRepoPathKey(status.repoPath)));
}

/**
 * Merges a scoped status refresh into `previous` without dropping other
 * repositories. When `allowedPaths` is provided, paths no longer listed are
 * skipped so a late refresh cannot re-add a removed workspace.
 */
export function mergeRepoSyncStatuses(
  repoPaths: string[],
  statuses: RepoSyncStatus[],
  previous: Record<string, RepoSyncStatus>,
  allowedPaths?: readonly string[]
): Record<string, RepoSyncStatus> {
  const allowedKeys = allowedPaths ? new Set(allowedPaths.map(getRepoPathKey)) : null;
  const targetPaths = allowedKeys
    ? repoPaths.filter((repoPath) => allowedKeys.has(getRepoPathKey(repoPath)))
    : repoPaths;
  if (!targetPaths.length) return previous;
  return { ...previous, ...createRepoSyncStatusMap(targetPaths, statuses) };
}

/**
 * Applies a full group scan, keeping the current version of each group that a
 * later scoped refresh already replaced (`newerGroupIds`).
 */
export function applyRepositoryGroupScan(
  scanned: RepositoryGroup[],
  current: RepositoryGroup[],
  newerGroupIds: ReadonlySet<string>
): RepositoryGroup[] {
  if (!newerGroupIds.size) return scanned;
  const currentById = new Map(current.map((group) => [group.id, group]));
  return scanned.map((group) => newerGroupIds.has(group.id) ? currentById.get(group.id) ?? group : group);
}

/** Replaces the group with `id`, or returns `groups` unchanged when it is no longer listed. */
export function replaceRepositoryGroup(groups: RepositoryGroup[], id: string, next: RepositoryGroup): RepositoryGroup[] {
  const index = groups.findIndex((group) => group.id === id);
  if (index < 0) return groups;
  const replaced = groups.slice();
  replaced[index] = next;
  return replaced;
}
