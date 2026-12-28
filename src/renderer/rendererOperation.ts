import type { GitAction } from "../shared/types";

/** A cancel error exists only after a failed cancel request. */
export type OperationCancellation =
  | { cancelStatus: "idle" | "canceling"; cancelError: "" }
  | { cancelStatus: "error"; cancelError: string };

export const NO_CANCELLATION: OperationCancellation = { cancelStatus: "idle", cancelError: "" };

export type RunningAction = GitAction | "publish";
export type QuickCommitPhase = "generating" | "committing" | "pushing";

/**
 * What the user started the operation for. A dialog owns only the operation with its own purpose, so it can close
 * while another operation runs, and its Cancel button never stops that other operation.
 */
export type OperationPurpose =
  | "amend"
  | "branch"
  | "branch-manager"
  | "commit-message"
  | "conflict-resolution"
  | "create-pull-request"
  | "force-lease"
  | "git-identity"
  | "integration"
  | "publish"
  | "pull-recovery"
  | "push-to-branch"
  | "remote-manager"
  | "repository-actions"
  | "repository-operation"
  | "reset-commit"
  | "reset-files"
  | "revert-commit"
  | "safe-directory"
  | "settings"
  | "tag"
  | "tag-checkout"
  | "worktree-create"
  | "worktree-remove";

interface OperationIdentity {
  token: number;
  operationId: string;
  label: string;
  repoPath: string;
  purpose: OperationPurpose | null;
  cancellable: boolean;
  coordinated: boolean;
  /** Shows the progress banner while the operation runs. */
  showProgress: boolean;
}

interface RepositoryWork {
  kind: "repo-operation";
  quickCommitPhase: QuickCommitPhase | null;
}

export type RepositoryOperation = OperationIdentity & OperationCancellation & RepositoryWork;

export type OperationWork =
  | RepositoryWork
  /** A fetch never touches the index, so files can be staged and unstaged beside it. */
  | { kind: "action"; action: "fetch"; staging: RepositoryOperation | null }
  | { kind: "action"; action: Exclude<RunningAction, "fetch"> }
  | { kind: "pr-generation"; field: "title" | "description" }
  | { kind: "pr-push"; action: "publish" | "push" }
  | { kind: "pr-create" | "clone" | "clone-check" | "safe-directory" | "action-save" | "identity-save" | "settings-save" };

export type ActiveRendererOperation = OperationIdentity & OperationCancellation & OperationWork;

export function getStagingBesideFetch(operation: ActiveRendererOperation | null): RepositoryOperation | null {
  return operation?.kind === "action" && operation.action === "fetch" ? operation.staging : null;
}

/** The operation that remains when `operation` ends. A staging that outlasts its fetch becomes the running operation. */
export function getOperationAfter(operation: ActiveRendererOperation): ActiveRendererOperation | null {
  return getStagingBesideFetch(operation);
}

export function getRunningAction(operation: ActiveRendererOperation | null): RunningAction | null {
  return operation?.kind === "action" || operation?.kind === "pr-push" ? operation.action : null;
}

/** The label of a running repository operation, for display only. */
export function getRunningOperationLabel(operation: ActiveRendererOperation | null): string | null {
  return operation?.kind === "repo-operation" || operation?.kind === "pr-generation" || operation?.kind === "pr-create"
    ? operation.label
    : null;
}

export function getQuickCommitPhase(operation: ActiveRendererOperation | null): QuickCommitPhase | null {
  return operation?.kind === "repo-operation" ? operation.quickCommitPhase : null;
}

export function isOperationFor(operation: ActiveRendererOperation | null, purpose: OperationPurpose): boolean {
  return operation?.purpose === purpose;
}

/** The cancel state to show in the dialog that owns `purpose`. */
export function getCancellationFor(operation: ActiveRendererOperation | null, purpose: OperationPurpose): OperationCancellation {
  return operation?.purpose === purpose ? operation : NO_CANCELLATION;
}

export type CreatePullRequestActivity = "idle" | "generating-title" | "generating-description" | "pushing" | "creating";

export function getCreatePullRequestActivity(operation: ActiveRendererOperation | null): CreatePullRequestActivity {
  if (operation?.kind === "pr-generation") return operation.field === "title" ? "generating-title" : "generating-description";
  if (operation?.kind === "pr-push") return "pushing";
  return operation?.kind === "pr-create" ? "creating" : "idle";
}
