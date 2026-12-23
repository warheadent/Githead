import { useCallback, useState } from "react";
import type { GitCommitGraphRow } from "../shared/types";
import { DEFAULT_MAIN_BRANCH_REFS } from "./commitGraph";

export const HISTORY_FOLD_MERGES_STORAGE_KEY = "githead.history.fold-merges";

function readStoredFoldMerges(): boolean {
  try {
    return window.localStorage.getItem(HISTORY_FOLD_MERGES_STORAGE_KEY) === "true";
  } catch {
    return false;
  }
}

/** Whether History folds merged branches, shared by every repository like the row height. */
export function usePersistentFoldMerges(): [boolean, (foldMerges: boolean) => void] {
  const [foldMerges, setFoldMerges] = useState(readStoredFoldMerges);
  const updateFoldMerges = useCallback((next: boolean) => {
    setFoldMerges(next);
    try {
      window.localStorage.setItem(HISTORY_FOLD_MERGES_STORAGE_KEY, String(next));
    } catch {
      // A read-only storage area keeps the choice for this session only.
    }
  }, []);
  return [foldMerges, updateFoldMerges];
}

export interface HistoryMerge {
  /** The commits the merge brought in, newest first. */
  commits: GitCommitGraphRow[];
  /** The author names of `commits`, without repeats. */
  authors: string[];
  /** A commit has a parent that is not loaded, so more of the branch can follow on the next page. */
  openEnded: boolean;
  /** Parents to keep connected while folded. The fork from the merge's own line is left out. */
  links: string[];
}

export interface HistoryMerges {
  /** The same commits, with each merge directly followed by the commits it brought in. */
  history: GitCommitGraphRow[];
  byHash: ReadonlyMap<string, HistoryMerge>;
  /** Maps each commit in a merge to the hash of that merge. */
  mergeOf: ReadonlyMap<string, string>;
}

/**
 * Finds the commits each merge brought in: those that its other parents reach
 * and its first parent does not. The main branch is read first, so a branch
 * that merges main does not fold main's own commits. Merges inside a merged
 * branch belong to the outer merge.
 *
 * Rows must list children before parents. The result keeps that, so a commit
 * that a row further down still builds on stays where it was, outside the merge.
 * So does a commit in another group than the merge: a hotfix that was released
 * before it was merged back stays under its own release.
 */
export function buildHistoryMerges(
  history: readonly GitCommitGraphRow[],
  mainBranchRefs: readonly string[] = DEFAULT_MAIN_BRANCH_REFS,
  groupOf?: ReadonlyMap<string, unknown>
): HistoryMerges {
  const rowByHash = new Map(history.map((commit, row) => [commit.hash, row]));
  const childrenByHash = new Map<string, string[]>();
  for (const commit of history) {
    for (const parent of commit.parents) {
      const children = childrenByHash.get(parent);
      if (children) children.push(commit.hash);
      else childrenByHash.set(parent, [commit.hash]);
    }
  }

  // Each commit belongs to the first line, such as main, that reaches it.
  const lineByHash = new Map<string, number>();
  const broughtInByMerge = new Map<string, GitCommitGraphRow[]>();
  let lineCount = 0;
  const readLine = (tip: GitCommitGraphRow): void => {
    const line = lineCount;
    lineCount += 1;
    const commits: GitCommitGraphRow[] = [];
    for (let commit: GitCommitGraphRow | undefined = tip; commit && !lineByHash.has(commit.hash);) {
      lineByHash.set(commit.hash, line);
      commits.push(commit);
      const parentRow: number | undefined = rowByHash.get(commit.parents[0] ?? "");
      commit = parentRow === undefined ? undefined : history[parentRow];
    }
    // From the oldest up, everything the line has claimed is an ancestor of the next commit's first parent.
    for (const merge of commits.reverse()) {
      if (merge.parents.length < 2) continue;
      const broughtIn: GitCommitGraphRow[] = [];
      const pending = merge.parents.slice(1);
      for (let hash = pending.pop(); hash !== undefined; hash = pending.pop()) {
        const row = rowByHash.get(hash);
        if (row === undefined || lineByHash.has(hash)) continue;
        lineByHash.set(hash, line);
        broughtIn.push(history[row]!);
        pending.push(...history[row]!.parents);
      }
      if (broughtIn.length > 0) {
        broughtIn.sort((left, right) => rowByHash.get(left.hash)! - rowByHash.get(right.hash)!);
        broughtInByMerge.set(merge.hash, broughtIn);
      }
    }
  };
  // After a fetch the remote main is ahead of the local one, so start from whichever comes first.
  const mainTip = history.find((commit) => commit.refs.some((ref) => (
    (ref.kind === "branch" || ref.kind === "remote") && mainBranchRefs.includes(ref.name)
  )));
  if (mainTip) readLine(mainTip);
  for (const commit of history) if (!lineByHash.has(commit.hash)) readLine(commit);

  const ordered: GitCommitGraphRow[] = [];
  const placed = new Set<string>();
  const byHash = new Map<string, HistoryMerge>();
  const mergeOf = new Map<string, string>();
  const place = (commit: GitCommitGraphRow): void => {
    ordered.push(commit);
    placed.add(commit.hash);
  };
  for (const commit of history) {
    if (placed.has(commit.hash)) continue;
    place(commit);
    const broughtIn = broughtInByMerge.get(commit.hash);
    if (!broughtIn) continue;
    const commits: GitCommitGraphRow[] = [];
    const left = new Set<string>();
    for (const candidate of broughtIn) {
      if (groupOf?.get(candidate.hash) === groupOf?.get(commit.hash)
        && childrenByHash.get(candidate.hash)!.every((child) => placed.has(child))) {
        place(candidate);
        commits.push(candidate);
        mergeOf.set(candidate.hash, commit.hash);
      } else {
        left.add(candidate.hash);
      }
    }
    if (commits.length === 0) continue;
    const line = lineByHash.get(commit.hash);
    const outside = [...commit.parents.slice(1), ...commits.flatMap((member) => member.parents)]
      .filter((parent) => mergeOf.get(parent) !== commit.hash);
    byHash.set(commit.hash, {
      commits,
      authors: [...new Set(commits.map((member) => member.authorName))],
      openEnded: outside.some((parent) => !rowByHash.has(parent)),
      links: [...new Set(outside.filter((parent) => (
        left.has(parent) || (rowByHash.has(parent) && lineByHash.get(parent) !== line)
      )))]
    });
  }
  return { history: ordered, byHash, mergeOf };
}

/** Counts a merge's commits. The "+" says that more can be on the next page. */
export function formatHistoryMergeCount(merge: HistoryMerge, historyHasMore: boolean): string {
  const count = merge.commits.length;
  const partial = merge.openEnded && historyHasMore;
  return `${count}${partial ? "+" : ""} ${count === 1 && !partial ? "commit" : "commits"}`;
}

/** Names up to two authors, for example "Mara, Tomas +1". */
export function formatHistoryMergeAuthors({ authors }: HistoryMerge): string {
  return `${authors.slice(0, 2).join(", ")}${authors.length > 2 ? ` +${authors.length - 2}` : ""}`;
}
