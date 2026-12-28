import type { GitConfiguredActionFile } from "../shared/types";
import type { RepositoryActionDraft } from "./RepositoryActionsDialog";

interface DeletedAction {
  action: RepositoryActionDraft;
  index: number;
}

interface FileState {
  /** Null, or an action that is gone, shows the first action. */
  selectedId: string | null;
  /** Deletions that no save has written yet, oldest first. */
  deleted: DeletedAction[];
}

export interface RepositoryActionsDialogState {
  activeTarget: GitConfiguredActionFile;
  files: Record<GitConfiguredActionFile, FileState>;
  /** The parent creates the new action, so it is the one in the next draft that `knownIds` does not hold. */
  awaitedAdd: { target: GitConfiguredActionFile; knownIds: ReadonlySet<string> } | null;
  savingTarget: GitConfiguredActionFile | null;
  confirmDiscard: boolean;
}

export type RepositoryActionsDialogEvent =
  | { type: "closed" }
  | { type: "targetSelected"; target: GitConfiguredActionFile }
  | { type: "actionSelected"; target: GitConfiguredActionFile; id: string }
  | { type: "addRequested"; target: GitConfiguredActionFile; knownIds: ReadonlySet<string> }
  | { type: "added"; target: GitConfiguredActionFile; id: string }
  | { type: "deleted"; target: GitConfiguredActionFile; action: RepositoryActionDraft; index: number }
  | { type: "restored"; target: GitConfiguredActionFile; id: string }
  | { type: "saveChanged"; savingTarget: GitConfiguredActionFile | null; error: string }
  | { type: "discardRequested" }
  | { type: "discardCancelled" };

export const initialRepositoryActionsDialogState: RepositoryActionsDialogState = {
  activeTarget: "shared",
  files: { shared: { selectedId: null, deleted: [] }, local: { selectedId: null, deleted: [] } },
  awaitedAdd: null,
  savingTarget: null,
  confirmDiscard: false
};

export function getInitialRepositoryActionsDialogState(): RepositoryActionsDialogState {
  return initialRepositoryActionsDialogState;
}

export function reduceRepositoryActionsDialog(
  state: RepositoryActionsDialogState,
  event: RepositoryActionsDialogEvent
): RepositoryActionsDialogState {
  const updateFile = (target: GitConfiguredActionFile, patch: Partial<FileState>): RepositoryActionsDialogState["files"] => ({
    ...state.files,
    [target]: { ...state.files[target], ...patch }
  });

  switch (event.type) {
    case "closed":
      return initialRepositoryActionsDialogState;
    case "targetSelected":
      return { ...state, activeTarget: event.target };
    case "actionSelected":
      return { ...state, files: updateFile(event.target, { selectedId: event.id }) };
    case "addRequested":
      return { ...state, awaitedAdd: { target: event.target, knownIds: event.knownIds } };
    case "added":
      return { ...state, awaitedAdd: null, files: updateFile(event.target, { selectedId: event.id }) };
    case "deleted":
      return {
        ...state,
        awaitedAdd: null,
        files: updateFile(event.target, {
          selectedId: null,
          deleted: [...state.files[event.target].deleted, { action: event.action, index: event.index }]
        })
      };
    case "restored":
      return {
        ...state,
        awaitedAdd: null,
        files: updateFile(event.target, { selectedId: event.id, deleted: state.files[event.target].deleted.slice(0, -1) })
      };
    case "saveChanged": {
      const saved = state.savingTarget !== null && event.savingTarget !== state.savingTarget && !event.error
        ? state.savingTarget
        : null;
      return {
        ...state,
        savingTarget: event.savingTarget,
        // A failed or cancelled save leaves the deletions unsaved, so Undo has to keep working.
        files: saved ? updateFile(saved, { deleted: [] }) : state.files,
        confirmDiscard: state.confirmDiscard && event.savingTarget === null
      };
    }
    case "discardRequested":
      return state.savingTarget === null ? { ...state, confirmDiscard: true } : state;
    case "discardCancelled":
      return { ...state, confirmDiscard: false };
  }
}
