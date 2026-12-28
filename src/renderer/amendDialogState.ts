import type {
  GitAmendMode,
  GitAmendPreview,
  GitAmendPreviewResult,
  GitAmendRecoveryPoint,
  GitAmendResult
} from "../shared/types";

type EditingStatus =
  | { kind: "refreshing" }
  /** `error` says why the last amend or restore did not run. */
  | { kind: "ready"; error: string }
  | { kind: "blocked"; message: string }
  /** The preview's snapshot has expired. Only a new preview leaves this status. */
  | { kind: "stale"; message: string };

/** The preview that a finished operation reloads to find its recovery point. */
type RecoveryLookup =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "loaded"; preview: GitAmendPreview; restoreTarget: GitAmendRecoveryPoint | null };

export type AmendPhase =
  | { kind: "loading" }
  | { kind: "failed"; message: string }
  | { kind: "editing"; preview: GitAmendPreview; status: EditingStatus; restoreTarget: GitAmendRecoveryPoint | null }
  /** A restore result also fits here: it only lacks the optional amend fields. */
  | { kind: "completed"; result: GitAmendResult; recovery: RecoveryLookup };

export interface AmendDialogState {
  phase: AmendPhase;
  mode: GitAmendMode;
  message: string;
  /** The commit that `message` was written for. */
  messageHeadOid: string;
  /** A new object asks for a new preview. Without a mode, Git's staged changes decide it. */
  previewRequest: { mode: GitAmendMode | null };
}

export type AmendDialogEvent =
  | { type: "closed" }
  | { type: "previewRequested" }
  | { type: "previewLoaded"; response: GitAmendPreviewResult }
  | { type: "previewFailed"; message: string }
  | { type: "modeSelected"; mode: GitAmendMode }
  | { type: "refreshSelected" }
  | { type: "messageChanged"; message: string }
  | { type: "restoreSelected"; target: GitAmendRecoveryPoint | null }
  | { type: "operationStarted" }
  | { type: "operationFinished"; result: GitAmendResult; stale: boolean; fallbackError: string };

export const initialAmendDialogState: AmendDialogState = {
  phase: { kind: "loading" },
  mode: "message-only",
  message: "",
  messageHeadOid: "",
  previewRequest: { mode: null }
};

export function getRestoreTarget(phase: AmendPhase): GitAmendRecoveryPoint | null {
  if (phase.kind === "editing") return phase.restoreTarget;
  return phase.kind === "completed" && phase.recovery.kind === "loaded" ? phase.recovery.restoreTarget : null;
}

export function getAmendError(phase: AmendPhase): string {
  if (phase.kind === "failed") return phase.message;
  if (phase.kind !== "editing" || phase.status.kind === "refreshing") return "";
  return phase.status.kind === "ready" ? phase.status.error : phase.status.message;
}

export function reduceAmendDialog(state: AmendDialogState, event: AmendDialogEvent): AmendDialogState {
  const { phase } = state;
  switch (event.type) {
    case "closed":
      return initialAmendDialogState;
    case "previewRequested":
      if (phase.kind === "completed") return { ...state, phase: { ...phase, recovery: { kind: "loading" } } };
      return {
        ...state,
        phase: phase.kind === "editing" ? { ...phase, status: { kind: "refreshing" } } : { kind: "loading" }
      };
    case "previewLoaded": {
      const { outcome, preview, message } = event.response;
      if (!preview) return previewUnavailable(state, message);
      const next = {
        ...state,
        mode: preview.mode,
        // An amend or an outside change replaces HEAD, and the draft belonged to the old commit.
        message: state.messageHeadOid === preview.headOid ? state.message : preview.message,
        messageHeadOid: preview.headOid
      };
      // The amend is done, so what would block another one is not news here.
      if (phase.kind === "completed") {
        return { ...next, phase: { ...phase, recovery: { kind: "loaded", preview, restoreTarget: null } } };
      }
      return {
        ...next,
        phase: {
          kind: "editing",
          preview,
          status: outcome === "blocked" ? { kind: "blocked", message } : { kind: "ready", error: "" },
          restoreTarget: getRestoreTarget(phase)
        }
      };
    }
    case "previewFailed":
      return previewUnavailable(state, event.message);
    case "modeSelected":
      return { ...state, mode: event.mode, previewRequest: { mode: event.mode } };
    case "refreshSelected":
      return { ...state, previewRequest: { mode: state.mode } };
    case "messageChanged":
      return { ...state, message: event.message, phase: clearError(phase) };
    case "restoreSelected":
      if (phase.kind === "editing") return { ...state, phase: { ...phase, restoreTarget: event.target } };
      if (phase.kind === "completed" && phase.recovery.kind === "loaded") {
        return { ...state, phase: { ...phase, recovery: { ...phase.recovery, restoreTarget: event.target } } };
      }
      return state;
    case "operationStarted":
      return { ...state, phase: clearError(phase) };
    case "operationFinished": {
      const { result } = event;
      if (result.outcome === "completed") {
        return {
          ...state,
          phase: { kind: "completed", result, recovery: { kind: "loading" } },
          messageHeadOid: "",
          previewRequest: { mode: null }
        };
      }
      // A restore can also start from the completed view, and its failure returns to the editor.
      const preview = phase.kind === "editing" ? phase.preview
        : phase.kind === "completed" && phase.recovery.kind === "loaded" ? phase.recovery.preview : null;
      if (!preview) return state;
      const message = result.message || result.stderr || event.fallbackError;
      return {
        ...state,
        phase: {
          kind: "editing",
          preview,
          status: event.stale ? { kind: "stale", message }
            : preview.blockingReasons.length > 0 ? { kind: "blocked", message } : { kind: "ready", error: message },
          restoreTarget: null
        }
      };
    }
  }
}

function previewUnavailable(state: AmendDialogState, message: string): AmendDialogState {
  return {
    ...state,
    phase: state.phase.kind === "completed"
      ? { ...state.phase, recovery: { kind: "unavailable" } }
      : { kind: "failed", message }
  };
}

function clearError(phase: AmendPhase): AmendPhase {
  return phase.kind === "editing" && phase.status.kind === "ready" && phase.status.error
    ? { ...phase, status: { kind: "ready", error: "" } }
    : phase;
}
