import { useCallback, useEffect, useMemo, useRef } from "react";
import { findStashEntry } from "./stashIdentity";
import type { GitFileDiff, GitStashDetails, GitStashEntry } from "../shared/types";
import { useLatestState } from "./useLatestState";

export interface GitStashWorkspaceState {
  loadedRepoPath: string | null;
  entries: GitStashEntry[];
  loading: boolean;
  error: string;
  selectedRef: string | null;
  details: GitStashDetails | null;
  detailsLoading: boolean;
  detailsError: string;
  selectedFilePath: string | null;
  diff: GitFileDiff | null;
  diffLoading: boolean;
  diffError: string;
}

/**
 * List, details and diff are nested, so replacing a parent drops what was loaded for it. A reply carries its request
 * number and is ignored when no state is waiting for it any more.
 */
type FileState =
  | { kind: "none" }
  | { kind: "loading"; path: string; request: number }
  | { kind: "ready"; path: string; diff: GitFileDiff }
  | { kind: "failed"; path: string; error: string };

type DetailsState =
  | { kind: "none" }
  | { kind: "loading"; request: number }
  | { kind: "ready"; details: GitStashDetails; file: FileState }
  | { kind: "failed"; error: string };

type ListState =
  | { kind: "idle" }
  | { kind: "loading"; request: number }
  | { kind: "failed"; error: string };

interface StashState {
  loaded: { repoPath: string; entries: GitStashEntry[] } | null;
  list: ListState;
  selection: { ref: string; details: DetailsState } | null;
}

const NO_ENTRIES: GitStashEntry[] = [];
const INITIAL_STATE: StashState = { loaded: null, list: { kind: "idle" }, selection: null };

function clearSelectionDetails(selection: StashState["selection"]): StashState["selection"] {
  return selection && { ref: selection.ref, details: { kind: "none" } };
}

function updateFile(state: StashState, request: number, file: FileState): StashState {
  const { selection } = state;
  if (selection?.details.kind !== "ready" || selection.details.file.kind !== "loading" || selection.details.file.request !== request) return state;
  return { ...state, selection: { ...selection, details: { ...selection.details, file } } };
}

function toWorkspaceState({ loaded, list, selection }: StashState): GitStashWorkspaceState {
  const details = selection?.details ?? null;
  const file = details?.kind === "ready" ? details.file : null;
  return {
    loadedRepoPath: loaded?.repoPath ?? null,
    entries: loaded?.entries ?? NO_ENTRIES,
    loading: list.kind === "loading",
    error: list.kind === "failed" ? list.error : "",
    selectedRef: selection?.ref ?? null,
    details: details?.kind === "ready" ? details.details : null,
    detailsLoading: details?.kind === "loading",
    detailsError: details?.kind === "failed" ? details.error : "",
    selectedFilePath: file && file.kind !== "none" ? file.path : null,
    diff: file?.kind === "ready" ? file.diff : null,
    diffLoading: file?.kind === "loading",
    diffError: file?.kind === "failed" ? file.error : file?.kind === "ready" && file.diff.kind === "error" ? file.diff.text : ""
  };
}

export function useGitStashes(repoPath: string, enabled: boolean, active: boolean) {
  const { state, latest, update } = useLatestState(INITIAL_STATE);
  const scope = enabled ? repoPath : "";
  const scopeRef = useRef(scope);
  const requests = useRef(0);

  useEffect(() => {
    scopeRef.current = scope;
    update(() => INITIAL_STATE);
  }, [scope, update]);

  /** False for a callback that was kept from an earlier repository. */
  const isCurrentScope = useCallback((): boolean => scope !== "" && scopeRef.current === scope, [scope]);

  const loadDiff = useCallback(async (stashRef: string, path: string): Promise<void> => {
    const { selection } = latest.current;
    if (!isCurrentScope() || !path || selection?.ref !== stashRef || selection.details.kind !== "ready") return;
    const request = ++requests.current;
    const details: DetailsState = { ...selection.details, file: { kind: "loading", path, request } };
    update((current) => ({ ...current, selection: { ref: stashRef, details } }));
    try {
      const diff = await window.githead.getStashFileDiff({ repoPath: scope, stashRef, path, requestId: `stash-diff:${request}` });
      update((current) => updateFile(current, request, { kind: "ready", path, diff }));
    } catch (error) {
      update((current) => updateFile(current, request, {
        kind: "failed", path, error: error instanceof Error ? error.message : "Unable to read the stash diff."
      }));
    }
  }, [isCurrentScope, latest, scope, update]);

  const select = useCallback(async (stashRef: string): Promise<void> => {
    if (!isCurrentScope() || !stashRef) return;
    const request = ++requests.current;
    const finish = (details: DetailsState): boolean => {
      const { selection } = latest.current;
      if (selection?.details.kind !== "loading" || selection.details.request !== request) return false;
      update((current) => ({ ...current, selection: { ref: stashRef, details } }));
      return true;
    };
    update((current) => ({ ...current, selection: { ref: stashRef, details: { kind: "loading", request } } }));
    try {
      const details = await window.githead.getStashDetails({ repoPath: scope, stashRef, requestId: `stash-details:${request}` });
      const firstPath = details.files[0]?.path;
      if (finish({ kind: "ready", details, file: { kind: "none" } }) && firstPath) void loadDiff(stashRef, firstPath);
    } catch (error) {
      finish({ kind: "failed", error: error instanceof Error ? error.message : "Unable to read stash details." });
    }
  }, [isCurrentScope, latest, loadDiff, scope, update]);

  const refresh = useCallback(async (): Promise<void> => {
    if (!isCurrentScope()) return;
    const request = ++requests.current;
    const finish = (next: (current: StashState) => StashState): void => {
      update((current) => current.list.kind === "loading" && current.list.request === request ? next(current) : current);
    };
    update((current) => ({ ...current, list: { kind: "loading", request }, selection: clearSelectionDetails(current.selection) }));
    try {
      const entries = await window.githead.getStashes({ repoPath: scope, requestId: `stash-list:${request}` });
      finish((current) => {
        const previousEntries = current.loaded?.entries ?? NO_ENTRIES;
        const selectedEntry = previousEntries.find((entry) => entry.ref === current.selection?.ref);
        const ref = findStashEntry(entries, selectedEntry, previousEntries)?.ref ?? (active ? entries[0]?.ref : undefined);
        return {
          loaded: { repoPath: scope, entries },
          list: { kind: "idle" },
          selection: ref ? { ref, details: { kind: "none" } } : null
        };
      });
    } catch (error) {
      finish((current) => ({ ...current, list: { kind: "failed", error: error instanceof Error ? error.message : "Unable to read stashes." } }));
    }
  }, [active, isCurrentScope, scope, update]);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!active || state.loaded?.repoPath !== scope || state.list.kind === "loading") return;
    const { entries } = state.loaded;
    const { selection } = state;
    const selectedEntry = entries.find((entry) => entry.ref === selection?.ref) ?? entries[0];
    if (!selectedEntry || (selection?.ref === selectedEntry.ref && selection.details.kind !== "none")) return;
    void select(selectedEntry.ref);
  }, [active, scope, select, state]);

  const selectedRef = state.selection?.ref;
  const selectFile = useCallback((path: string): void => {
    if (selectedRef) void loadDiff(selectedRef, path);
  }, [loadDiff, selectedRef]);

  const workspaceState = useMemo(() => toWorkspaceState(state), [state]);
  return { state: workspaceState, refresh, select, selectFile };
}
