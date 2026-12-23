import { useCallback, useState } from "react";
import { parseCommitSubject } from "../shared/commitSubject";
import type { CommitHistoryOrder, GitCommitGraphRow } from "../shared/types";
import { DEFAULT_MAIN_BRANCH_REFS } from "./commitGraph";
import type { HistoryMerge, HistoryMerges } from "./historyMerges";
import type { HistoryRelease } from "./historyReleases";

export type HistoryGrouping = "none" | "day" | "release";

export const HISTORY_GROUPING_STORAGE_KEY = "githead.history.group-by";

export const HISTORY_GROUPING_OPTIONS = [
  { value: "none", label: "None" },
  { value: "day", label: "Day" },
  { value: "release", label: "Release" }
] as const satisfies readonly { value: HistoryGrouping; label: string }[];

/** Day headings need date order. In topological order the days of parallel branches would repeat. */
export function getHistoryOrder(grouping: HistoryGrouping): CommitHistoryOrder {
  return grouping === "day" ? "date" : "topology";
}

export function toHistoryGrouping(value: string | null): HistoryGrouping {
  return value === "day" || value === "release" ? value : "none";
}

function readStoredGrouping(): HistoryGrouping {
  try {
    return toHistoryGrouping(window.localStorage.getItem(HISTORY_GROUPING_STORAGE_KEY));
  } catch {
    return "none";
  }
}

/** The History grouping, shared by every repository like the row height. */
export function usePersistentHistoryGrouping(): [HistoryGrouping, (grouping: HistoryGrouping) => void] {
  const [grouping, setGrouping] = useState(readStoredGrouping);
  const updateGrouping = useCallback((next: HistoryGrouping) => {
    setGrouping(next);
    try {
      window.localStorage.setItem(HISTORY_GROUPING_STORAGE_KEY, next);
    } catch {
      // A read-only storage area keeps the choice for this session only.
    }
  }, []);
  return [grouping, updateGrouping];
}

const DAY_KEY_PREFIX = "day:";
const RELEASE_KEY_PREFIX = "release:";

/** The commits under one heading: a day or a release. */
export interface HistoryGroup {
  kind: "day" | "release";
  /** Unique in the list, and stable while more history loads below it. */
  key: string;
  /** The release's version tag, or "" for a day and for unreleased commits. */
  name: string;
  /** The local calendar day as YYYY-MM-DD, or "" when there is none or it cannot be read. */
  date: string;
  commits: GitCommitGraphRow[];
  features: number;
  fixes: number;
  /** The group reaches the last loaded row or an unloaded parent, so more of it can be on the next page. */
  openEnded: boolean;
}

export type HistoryListRow =
  | {
    kind: "commit";
    key: string;
    commit: GitCommitGraphRow;
    /** The commits this merge brought in, while merges are folded. */
    merge: HistoryMerge | null;
    mergeOpen: boolean;
    /** The commit is listed under an open merge. */
    nested: boolean;
  }
  | { kind: "group"; key: string; group: HistoryGroup; open: boolean };

export function isHistoryGroupKey(key: string): boolean {
  return key.startsWith(DAY_KEY_PREFIX) || key.startsWith(RELEASE_KEY_PREFIX);
}

export function getHistoryListRowKey(row: HistoryListRow): string {
  return row.key;
}

export function getLocalDate(value: Date): string {
  if (!Number.isFinite(value.getTime())) return "";
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
}

/**
 * Splits history in date order into the local days its commits were created on.
 * A commit made on a clock that ran ahead can hold back its older parents, so a
 * day can appear twice; the second one gets its own key. Commits in `mergeOf`
 * follow their merge and count towards the day it landed.
 */
export function buildHistoryDays(
  history: readonly GitCommitGraphRow[],
  mergeOf?: ReadonlyMap<string, string>
): HistoryGroup[] {
  const days: HistoryGroup[] = [];
  const seen = new Map<string, number>();
  let current: HistoryGroup | undefined;
  for (const commit of history) {
    const date = current && mergeOf?.has(commit.hash) ? current.date : getLocalDate(new Date(commit.committerDate));
    if (!current || current.date !== date) {
      const count = (seen.get(date) ?? 0) + 1;
      seen.set(date, count);
      current = createGroup("day", `${date}${count > 1 ? `#${count}` : ""}`, "", date);
      days.push(current);
    }
    addCommit(current, commit);
  }
  const last = days.at(-1);
  if (last) last.openEnded = true;
  return days;
}

/** Splits history that `readHistoryReleases` put in order. Folding merges must keep each release together. */
export function buildHistoryReleaseGroups(
  history: readonly GitCommitGraphRow[],
  releaseOf: ReadonlyMap<string, HistoryRelease>
): HistoryGroup[] {
  const groups: HistoryGroup[] = [];
  const loaded = new Set(history.map((commit) => commit.hash));
  let currentRelease: HistoryRelease | undefined;
  for (const commit of history) {
    const release = releaseOf.get(commit.hash)!;
    if (release !== currentRelease) {
      currentRelease = release;
      groups.push(createGroup("release", release.name, release.name, release.name ? getLocalDate(new Date(release.committerDate)) : ""));
    }
    const group = groups.at(-1)!;
    addCommit(group, commit);
    if (commit.parents.some((parent) => !loaded.has(parent))) group.openEnded = true;
  }
  return groups;
}

function createGroup(kind: HistoryGroup["kind"], id: string, name: string, date: string): HistoryGroup {
  const prefix = kind === "day" ? DAY_KEY_PREFIX : RELEASE_KEY_PREFIX;
  return { kind, key: `${prefix}${id}`, name, date, commits: [], features: 0, fixes: 0, openEnded: false };
}

function addCommit(group: HistoryGroup, commit: GitCommitGraphRow): void {
  group.commits.push(commit);
  const type = parseCommitSubject(commit.subject)?.type;
  if (type === "feat") group.features += 1;
  else if (type === "fix") group.fixes += 1;
}

export function buildHistoryListRows(
  history: readonly GitCommitGraphRow[],
  groups: readonly HistoryGroup[] | null,
  closedGroups: ReadonlySet<string>,
  merges: HistoryMerges | null = null,
  openMerges: ReadonlySet<string> = new Set()
): HistoryListRow[] {
  const toRows = (commits: readonly GitCommitGraphRow[]): HistoryListRow[] => commits.flatMap((commit): HistoryListRow[] => {
    const mergeHash = merges?.mergeOf.get(commit.hash);
    if (mergeHash !== undefined && !openMerges.has(mergeHash)) return [];
    return [{
      kind: "commit",
      key: commit.hash,
      commit,
      merge: merges?.byHash.get(commit.hash) ?? null,
      mergeOpen: openMerges.has(commit.hash),
      nested: mergeHash !== undefined
    }];
  });
  if (!groups) return toRows(history);
  return groups.flatMap((group) => {
    const open = !closedGroups.has(group.key);
    const heading: HistoryListRow = { kind: "group", key: group.key, group, open };
    return open ? [heading, ...toRows(group.commits)] : [heading];
  });
}

/**
 * The commit graph's input, with one entry per list row. An open heading is a
 * row without a commit. A closed group is one node that stands for its commits:
 * it takes their references and every parent that lies outside the group. A
 * folded merge keeps its first parent and the links its commits still need.
 */
export function buildHistoryGraphRows(
  rows: readonly HistoryListRow[],
  mainBranchRefs: readonly string[] = DEFAULT_MAIN_BRANCH_REFS
): (GitCommitGraphRow | null)[] {
  // The node that stands for a hidden commit.
  const nodeByHash = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === "group") {
      if (!row.open) for (const commit of row.group.commits) nodeByHash.set(commit.hash, row.key);
    } else if (row.merge && !row.mergeOpen) {
      for (const commit of row.merge.commits) nodeByHash.set(commit.hash, row.key);
    }
  }
  if (nodeByHash.size === 0) return rows.map((row) => row.kind === "commit" ? row.commit : null);

  const mainChain = getMainChain(rows, mainBranchRefs);
  return rows.map((row) => {
    if (row.kind === "commit") {
      const folded = row.merge !== null && !row.mergeOpen;
      const parents = folded ? [...row.commit.parents.slice(0, 1), ...row.merge!.links] : row.commit.parents;
      return folded || parents.some((parent) => nodeByHash.has(parent))
        ? { ...row.commit, parents: [...new Set(parents.map((parent) => nodeByHash.get(parent) ?? parent))] }
        : row.commit;
    }
    if (row.open) return null;
    const outside = row.group.commits.flatMap((commit) => commit.parents)
      .filter((parent) => nodeByHash.get(parent) !== row.key);
    // The first parent keeps the node's lane, so the main branch goes first to stay a straight line.
    const parents = [...outside.filter((parent) => mainChain.has(parent)), ...outside.filter((parent) => !mainChain.has(parent))];
    return {
      ...row.group.commits[0]!,
      hash: row.key,
      refs: row.group.commits.flatMap((commit) => commit.refs),
      parents: [...new Set(parents.map((parent) => nodeByHash.get(parent) ?? parent))]
    };
  });
}

/** The commits on the main branch's first-parent line, including the first one that is not loaded. */
function getMainChain(rows: readonly HistoryListRow[], mainBranchRefs: readonly string[]): ReadonlySet<string> {
  const byHash = new Map<string, GitCommitGraphRow>();
  for (const row of rows) {
    if (row.kind === "commit") byHash.set(row.commit.hash, row.commit);
    else for (const commit of row.group.commits) byHash.set(commit.hash, commit);
  }
  const commits = [...byHash.values()];
  const tip = mainBranchRefs.map((name) => commits.find((commit) => commit.refs.some((ref) => (
    (ref.kind === "branch" || ref.kind === "remote") && ref.name === name
  )))).find((commit) => commit !== undefined) ?? commits[0];
  const chain = new Set<string>();
  for (let hash = tip?.hash; hash !== undefined && !chain.has(hash); hash = byHash.get(hash)?.parents[0]) chain.add(hash);
  return chain;
}

const DAY_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric" });
const DAY_WITH_YEAR_FORMAT = new Intl.DateTimeFormat(undefined, { weekday: "short", month: "short", day: "numeric", year: "numeric" });

/** Names a local day, for example "Today", "Yesterday", "Wed, Dec 16", or "Tue, Dec 16, 2025". */
export function formatHistoryDay(date: string, today: string): string {
  const day = parseLocalDate(date);
  const now = parseLocalDate(today);
  if (!day || !now) return "Unknown date";
  if (date === today) return "Today";
  // The Date constructor rolls day 0 back to the previous month, so this also holds across clock changes.
  if (date === getLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1))) return "Yesterday";
  return (day.getFullYear() === now.getFullYear() ? DAY_FORMAT : DAY_WITH_YEAR_FORMAT).format(day);
}

function parseLocalDate(date: string): Date | null {
  const [year, month, day] = date.split("-").map(Number);
  return year && month && day ? new Date(year, month - 1, day) : null;
}

/** Counts a group's commits. The "+" says that more can be on the next page. */
export function formatHistoryGroupCount(group: HistoryGroup, historyHasMore: boolean): string {
  const count = group.commits.length;
  const partial = group.openEnded && historyHasMore;
  return `${count}${partial ? "+" : ""} ${count === 1 && !partial ? "commit" : "commits"}`;
}

/** A group's heading, for example "Yesterday" or "v1.2.0". */
export function formatHistoryGroupLabel(group: HistoryGroup, today: string): string {
  if (group.kind === "day") return formatHistoryDay(group.date, today);
  return group.name || "Not released yet";
}

/** What a group holds, for example "2 features, 1 fix". A release starts with its day. */
export function formatHistoryGroupSummary({ kind, date, features, fixes }: HistoryGroup, today: string): string {
  const changes = [
    features ? `${features} ${features === 1 ? "feature" : "features"}` : "",
    fixes ? `${fixes} ${fixes === 1 ? "fix" : "fixes"}` : ""
  ].filter(Boolean).join(", ");
  return [kind === "release" && date ? formatHistoryDay(date, today) : "", changes].filter(Boolean).join(" · ");
}
