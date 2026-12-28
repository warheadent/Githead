import type { GitDiffSide, GitFileDiff } from "../shared/types";

export interface DiffTarget {
  path: string;
  side: GitDiffSide;
}

interface LoadedDiff {
  diff: GitFileDiff;
  /** The file changed after its diff was read. */
  outdated: boolean;
}

/** The diff of the selected file. It names its file, so it can never be shown for another one. */
export type SelectedDiff =
  | { status: "none" }
  | { status: "loading"; target: DiffTarget; requestId: number; previous: LoadedDiff | null }
  | { status: "loaded"; target: DiffTarget; loaded: LoadedDiff };

export const NO_SELECTED_DIFF: SelectedDiff = { status: "none" };

/** Drops a diff that belongs to another file or side than `selection`, together with its pending read. */
export function reconcileSelectedDiff(selected: SelectedDiff, selection: DiffTarget | null): SelectedDiff {
  return selected.status === "none" || (selection && isSameTarget(selected.target, selection)) ? selected : NO_SELECTED_DIFF;
}

/** A reload keeps showing the diff it replaces. */
export function startDiffLoad(selected: SelectedDiff, target: DiffTarget, requestId: number): SelectedDiff {
  const current = reconcileSelectedDiff(selected, target);
  return {
    status: "loading",
    target: { path: target.path, side: target.side },
    requestId,
    previous: current.status === "loaded" ? current.loaded : current.status === "loading" ? current.previous : null
  };
}

/** Ignores the result of a read that a newer one, or a selection change, replaced. */
export function finishDiffLoad(selected: SelectedDiff, requestId: number, diff: GitFileDiff): SelectedDiff {
  return selected.status === "loading" && selected.requestId === requestId
    ? { status: "loaded", target: selected.target, loaded: { diff, outdated: false } }
    : selected;
}

export function markDiffOutdated(selected: SelectedDiff, diff: GitFileDiff): SelectedDiff {
  return selected.status === "loaded" && selected.loaded.diff === diff
    ? { ...selected, loaded: { diff, outdated: true } }
    : selected;
}

function getLoadedDiff(selected: SelectedDiff): LoadedDiff | null {
  return selected.status === "loaded" ? selected.loaded : selected.status === "loading" ? selected.previous : null;
}

export function getShownDiff(selected: SelectedDiff): GitFileDiff | null {
  return getLoadedDiff(selected)?.diff ?? null;
}

export function isShownDiffOutdated(selected: SelectedDiff): boolean {
  return getLoadedDiff(selected)?.outdated ?? false;
}

function isSameTarget(left: DiffTarget, right: DiffTarget): boolean {
  return left.path === right.path && left.side === right.side;
}
