import { useCallback, useState } from "react";
import { parseCommitSubject } from "../shared/commitSubject";
import type { CommitHistoryOrder, GitCommitGraphRow } from "../shared/types";
import { DEFAULT_MAIN_BRANCH_REFS } from "./commitGraph";
import type { HistoryMerge, HistoryMerges } from "./historyMerges";

export type HistoryGrouping = "none" | "day";

export const HISTORY_GROUPING_STORAGE_KEY = "githead.history.group-by";

export const HISTORY_GROUPING_OPTIONS = [
  { value: "none", label: "None" },
  { value: "day", label: "Day" }
] as const satisfies readonly { value: HistoryGrouping; label: string }[];

/** Day headings need date order. In topological order the days of parallel branches would repeat. */
export function getHistoryOrder(grouping: HistoryGrouping): CommitHistoryOrder {
  return grouping === "day" ? "date" : "topology";
}

function readStoredGrouping(): HistoryGrouping {
  try {
    return window.localStorage.getItem(HISTORY_GROUPING_STORAGE_KEY) === "day" ? "day" : "none";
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

export interface HistoryDay {
  /** Unique in the list, and stable while more history loads below it. */
  key: string;
  /** The local calendar day as YYYY-MM-DD, or "" when the date cannot be read. */
  date: string;
  commits: GitCommitGraphRow[];
  features: number;
  fixes: number;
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
  | { kind: "day"; key: string; day: HistoryDay; open: boolean };

export function isHistoryDayKey(key: string): boolean {
  return key.startsWith(DAY_KEY_PREFIX);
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
): HistoryDay[] {
  const days: HistoryDay[] = [];
  const seen = new Map<string, number>();
  let current: HistoryDay | undefined;
  for (const commit of history) {
    const date = current && mergeOf?.has(commit.hash) ? current.date : getLocalDate(new Date(commit.committerDate));
    if (!current || current.date !== date) {
      const count = (seen.get(date) ?? 0) + 1;
      seen.set(date, count);
      current = { key: `${DAY_KEY_PREFIX}${date}${count > 1 ? `#${count}` : ""}`, date, commits: [], features: 0, fixes: 0 };
      days.push(current);
    }
    current.commits.push(commit);
    const type = parseCommitSubject(commit.subject)?.type;
    if (type === "feat") current.features += 1;
    else if (type === "fix") current.fixes += 1;
  }
  return days;
}

export function buildHistoryListRows(
  history: readonly GitCommitGraphRow[],
  days: readonly HistoryDay[] | null,
  closedDays: ReadonlySet<string>,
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
  if (!days) return toRows(history);
  return days.flatMap((day) => {
    const open = !closedDays.has(day.key);
    const heading: HistoryListRow = { kind: "day", key: day.key, day, open };
    return open ? [heading, ...toRows(day.commits)] : [heading];
  });
}

/**
 * The commit graph's input, with one entry per list row. An open heading is a
 * row without a commit. A closed day is one node that stands for its commits:
 * it takes their references and every parent that lies outside the day. A
 * folded merge keeps its first parent and the links its commits still need.
 */
export function buildHistoryGraphRows(
  rows: readonly HistoryListRow[],
  mainBranchRefs: readonly string[] = DEFAULT_MAIN_BRANCH_REFS
): (GitCommitGraphRow | null)[] {
  // The node that stands for a hidden commit.
  const nodeByHash = new Map<string, string>();
  for (const row of rows) {
    if (row.kind === "day") {
      if (!row.open) for (const commit of row.day.commits) nodeByHash.set(commit.hash, row.key);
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
    const outside = row.day.commits.flatMap((commit) => commit.parents)
      .filter((parent) => nodeByHash.get(parent) !== row.key);
    // The first parent keeps the node's lane, so the main branch goes first to stay a straight line.
    const parents = [...outside.filter((parent) => mainChain.has(parent)), ...outside.filter((parent) => !mainChain.has(parent))];
    return {
      ...row.day.commits[0]!,
      hash: row.key,
      refs: row.day.commits.flatMap((commit) => commit.refs),
      parents: [...new Set(parents.map((parent) => nodeByHash.get(parent) ?? parent))]
    };
  });
}

/** The commits on the main branch's first-parent line, including the first one that is not loaded. */
function getMainChain(rows: readonly HistoryListRow[], mainBranchRefs: readonly string[]): ReadonlySet<string> {
  const byHash = new Map<string, GitCommitGraphRow>();
  for (const row of rows) {
    if (row.kind === "commit") byHash.set(row.commit.hash, row.commit);
    else for (const commit of row.day.commits) byHash.set(commit.hash, commit);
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

/** Counts a day's commits. `partial` marks the last loaded day, which can continue on the next page. */
export function formatHistoryDayCount(day: HistoryDay, partial: boolean): string {
  const count = day.commits.length;
  return `${count}${partial ? "+" : ""} ${count === 1 && !partial ? "commit" : "commits"}`;
}

export function formatHistoryDaySummary({ features, fixes }: HistoryDay): string {
  return [
    features ? `${features} ${features === 1 ? "feature" : "features"}` : "",
    fixes ? `${fixes} ${fixes === 1 ? "fix" : "fixes"}` : ""
  ].filter(Boolean).join(", ");
}
