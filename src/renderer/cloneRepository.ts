import type { FormEvent } from "react";
import type { GitHubCloneRepository } from "../shared/types";
import { NO_CANCELLATION, type ActiveRendererOperation, type OperationCancellation } from "./rendererOperation";

export interface CloneDraft {
  source: string;
  parentPath: string;
  directoryName: string;
  branchName: string;
  depth: string;
  recurseSubmodules: boolean;
  skipLfs?: boolean;
  sourceRefPath?: string;
}

export const emptyCloneDraft: CloneDraft = {
  source: "", parentPath: "", directoryName: "", branchName: "", depth: "0", recurseSubmodules: true
};

export type CloneAccessCheck =
  | { status: "idle" }
  | { status: "success"; branches: string[] }
  | { status: "error"; message: string };

export const UNCHECKED_CLONE: CloneAccessCheck = { status: "idle" };

/** What the clone panel is doing. It checks or clones, never both, and only a running request can be cancelled. */
export type ClonePanelActivity =
  | { status: "editing"; check: CloneAccessCheck; error: string }
  | { status: "checking"; cancellation: OperationCancellation }
  | { status: "cloning"; check: CloneAccessCheck; cancellation: OperationCancellation };

export function getClonePanelActivity(
  operation: ActiveRendererOperation | null,
  check: CloneAccessCheck,
  error: string
): ClonePanelActivity {
  if (operation?.kind === "clone-check") return { status: "checking", cancellation: operation };
  if (operation?.kind === "clone") return { status: "cloning", check, cancellation: operation };
  return { status: "editing", check, error };
}

export function getCloneCheck(clone: ClonePanelActivity): CloneAccessCheck {
  return clone.status === "checking" ? UNCHECKED_CLONE : clone.check;
}

export function getCloneBranches(clone: ClonePanelActivity): string[] {
  const check = getCloneCheck(clone);
  return check.status === "success" ? check.branches : [];
}

export function getCloneError(clone: ClonePanelActivity): string {
  return clone.status === "editing" ? clone.error : "";
}

export function getCloneCancellation(clone: ClonePanelActivity): OperationCancellation {
  return clone.status === "editing" ? NO_CANCELLATION : clone.cancellation;
}

export interface CloneRepositoryControls {
  cloneDraft: CloneDraft;
  clone: ClonePanelActivity;
  onCloneDraftChange(draft: CloneDraft): void;
  onCloneSourceChange(draft: CloneDraft): void;
  onChooseCloneParent(): void;
  onCheckRepositoryAccess(): void;
  onClone(event: FormEvent<HTMLFormElement>, fork?: boolean): void;
  onCancelOperation(): void;
}

export function repositoryMeta(repository: GitHubCloneRepository): string {
  const pushed = repository.pushedAt ? Date.parse(repository.pushedAt) : NaN;
  const days = Math.max(0, Math.floor((Date.now() - pushed) / 86_400_000));
  const hours = Math.max(0, Math.floor((Date.now() - pushed) / 3_600_000));
  return [Number.isFinite(pushed) ? `updated ${days ? `${days}d` : hours ? `${hours}h` : "just now"}${days || hours ? " ago" : ""}` : "", repository.language].filter(Boolean).join(" · ");
}
