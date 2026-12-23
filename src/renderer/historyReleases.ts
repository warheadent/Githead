import type { GitCommitGraphRow } from "../shared/types";
import { compareVersionTags, isVersionTag } from "../shared/versionTag";

export interface HistoryRelease {
  /** The version tag, or "" for commits that no loaded version contains. */
  name: string;
  /** The tagged commit's committer date, or "" for unreleased commits. */
  committerDate: string;
}

export interface HistoryReleases {
  /** The same commits with each release together: unreleased first, then from the newest release to the oldest. */
  history: GitCommitGraphRow[];
  releaseOf: ReadonlyMap<string, HistoryRelease>;
}

const UNRELEASED: HistoryRelease = { name: "", committerDate: "" };

function getReleaseName(commit: GitCommitGraphRow): string | undefined {
  return commit.refs.filter((ref) => ref.kind === "tag" && isVersionTag(ref.name)).map((ref) => ref.name).sort(compareVersionTags).at(-1);
}

/**
 * Puts each commit in the first release that contains it, going by the dates
 * of the tagged commits. A release never claims the commits of a release it is
 * built on, even when a wrong clock dates that one later.
 *
 * Rows must list children before parents, and the result keeps that: a parent
 * is in the same release as its child or in one that was read earlier, which
 * is listed further down. A loaded commit's releases are always loaded too,
 * because they come before it, so loading more history never moves a commit
 * to another release.
 */
export function readHistoryReleases(history: readonly GitCommitGraphRow[]): HistoryReleases {
  const rowByHash = new Map(history.map((commit, row) => [commit.hash, row]));
  const releases = history.flatMap((commit, row) => {
    const name = getReleaseName(commit);
    return name === undefined ? [] : [{ row, time: Date.parse(commit.committerDate) || 0, release: { name, committerDate: commit.committerDate } }];
  });
  const releaseByRow = new Map(releases.map(({ row, release }) => [row, release]));
  const releaseOf = new Map<string, HistoryRelease>();
  const listed: HistoryRelease[] = [];

  const readUnclaimed = (tip: number): number[] => {
    const rows = new Set<number>();
    for (const pending = [tip]; pending.length > 0;) {
      const row = pending.pop()!;
      const commit = history[row]!;
      if (rows.has(row) || releaseOf.has(commit.hash)) continue;
      rows.add(row);
      for (const parent of commit.parents) {
        const parentRow = rowByHash.get(parent);
        if (parentRow !== undefined) pending.push(parentRow);
      }
    }
    return [...rows];
  };
  const claim = (tip: number): void => {
    const release = releaseByRow.get(tip)!;
    listed.push(release);
    for (const row of readUnclaimed(tip)) releaseOf.set(history[row]!.hash, release);
  };
  // Without a usable date, the lower row is the older release.
  for (const { row } of [...releases].sort((left, right) => left.time - right.time || right.row - left.row)) {
    if (releaseOf.has(history[row]!.hash)) continue;
    const olderReleases = readUnclaimed(row).filter((candidate) => candidate !== row && releaseByRow.has(candidate));
    for (const older of olderReleases.sort((left, right) => right - left)) claim(older);
    claim(row);
  }

  const commitsByRelease = new Map<HistoryRelease, GitCommitGraphRow[]>([UNRELEASED, ...listed.reverse()].map((release) => [release, []]));
  for (const commit of history) {
    const release = releaseOf.get(commit.hash) ?? UNRELEASED;
    releaseOf.set(commit.hash, release);
    commitsByRelease.get(release)!.push(commit);
  }
  return { history: [...commitsByRelease.values()].flat(), releaseOf };
}
