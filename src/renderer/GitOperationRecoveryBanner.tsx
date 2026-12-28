import { AlertTriangle, CheckCircle2, ChevronDown, ChevronUp, Loader2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Button, TooltipButton } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GitRepositoryOperationAction, GitRepositoryOperationState } from "../shared/types";
import { MotionCollapse } from "./motion";

export interface GitOperationRecoveryBannerProps {
  state: GitRepositoryOperationState;
  /** A recovery action itself is running. */
  busy: boolean;
  /** Any operation is running, so a recovery action cannot start. */
  blocked: boolean;
  cancellable: boolean;
  error: string;
  onAction(action: GitRepositoryOperationAction): void;
  onOpenConflict(path: string): void;
  onOpenConflictFile(path: string): void;
  onCancel(): void;
}

/**
 * A popout over the bottom right of the workspace while a Git operation is unfinished. It floats, so the
 * workspace keeps its layout, and it collapses to a pill that keeps the operation visible.
 */
export function GitOperationRecoveryBanner({
  state,
  busy,
  blocked,
  cancellable,
  error,
  onAction,
  onOpenConflict,
  onOpenConflictFile,
  onCancel
}: GitOperationRecoveryBannerProps): ReactNode {
  const [confirmationAction, setConfirmationAction] = useState<"skip" | "keep-empty" | "abort" | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const moveFocusRef = useRef(false);
  const operationName = formatOperationName(state);
  const operationKindName = formatOperationKindName(state.kind);
  const kindLabel = operationKindName.toLowerCase();
  const emptyCommit = state.phase === "empty-commit";
  const nextConflict = emptyCommit ? undefined : state.conflictedPaths[0];
  const readyToContinue = state.phase !== "conflicts" && state.actions.continue.enabled;

  useEffect(() => {
    setConfirmationAction(null);
  }, [state.stateId]);

  // A failure needs to be read, so it reopens the popout.
  useEffect(() => {
    if (error) setCollapsed(false);
  }, [error]);

  // The pill and the collapse button replace each other, so keyboard focus moves between them.
  useEffect(() => {
    if (!moveFocusRef.current) return;
    moveFocusRef.current = false;
    toggleRef.current?.focus();
  }, [collapsed]);

  const toggleCollapsed = (next: boolean): void => {
    moveFocusRef.current = true;
    setCollapsed(next);
  };

  const requestAction = (action: GitRepositoryOperationAction): void => {
    if ((action === "skip" || action === "keep-empty" || action === "abort") && state.actions[action].requiresConfirmation) {
      setConfirmationAction(action);
      return;
    }
    onAction(action);
  };

  const title = formatOperationTitle(state);
  const tone = error ? "danger" : readyToContinue ? "success" : "warning";
  const icon = (
    <span className="operation-popout-icon" aria-hidden="true">
      {busy ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : tone === "success" ? <CheckCircle2 /> : <AlertTriangle />}
    </span>
  );

  // An empty commit makes Skip one of the two answers, so it moves next to Keep.
  const skipButton = state.actions.skip.supported ? (
    <Button type="button" size="sm" variant={emptyCommit ? "outline" : "ghost"} disabled={blocked || !state.actions.skip.enabled} onClick={() => requestAction("skip")}>
      Skip commit…
    </Button>
  ) : null;

  return (
    <>
      <section className="operation-popout" data-tone={tone} data-collapsed={collapsed} aria-label={`${operationName} recovery guide`} aria-busy={busy}>
        {collapsed ? (
          <button ref={toggleRef} type="button" className="operation-popout-pill" aria-expanded={false} onClick={() => toggleCollapsed(false)}>
            {icon}
            <span className="operation-popout-pill-title">{title}</span>
            <span className="operation-popout-pill-status">{formatPillStatus(state, readyToContinue)}</span>
            <ChevronUp aria-hidden="true" />
          </button>
        ) : (
          <>
            <div className="operation-popout-header">
              {icon}
              <h3 className="operation-popout-title">{title}</h3>
              {state.sequence ? <span className="operation-popout-sequence">{state.kind === "am" ? "Patch" : "Commit"} {state.sequence.current} of {state.sequence.total}</span> : null}
              <TooltipButton ref={toggleRef} type="button" size="icon-xs" variant="ghost" tooltip="Collapse" aria-label="Collapse" aria-expanded onClick={() => toggleCollapsed(true)}>
                <ChevronDown />
              </TooltipButton>
            </div>
            <p className="operation-popout-description">
              <NextStep state={state} nextConflict={nextConflict} readyToContinue={readyToContinue} />
            </p>
            <div className="operation-banner-details">
              <MotionCollapse present={Boolean(error)}>
                <p className="dialog-error operation-banner-error" role="alert">{error}</p>
              </MotionCollapse>
            </div>
            <div className="operation-popout-actions" role="group" aria-label={`${operationName} recovery options`}>
              <Button type="button" size="sm" variant="ghost" disabled={blocked || !state.actions.abort.enabled} onClick={() => requestAction("abort")}>
                Abort {kindLabel}…
              </Button>
              {emptyCommit ? null : skipButton}
              <span className="operation-popout-spacer" />
              {busy && cancellable ? (
                <Button type="button" size="sm" variant="outline" onClick={onCancel}>Cancel command</Button>
              ) : null}
              {emptyCommit ? skipButton : null}
              {emptyCommit && state.actions["keep-empty"].supported ? (
                <Button type="button" size="sm" variant="outline" disabled={blocked || !state.actions["keep-empty"].enabled} onClick={() => requestAction("keep-empty")}>
                  Keep empty commit…
                </Button>
              ) : null}
              {/* The last button is always the next step: resolve a conflict, then continue. */}
              {nextConflict !== undefined ? (
                <>
                  <Button type="button" size="sm" variant="outline" title={nextConflict} disabled={blocked} onClick={() => onOpenConflictFile(nextConflict)}>
                    Open file
                  </Button>
                  <Button type="button" size="sm" title={nextConflict} disabled={busy} onClick={() => onOpenConflict(nextConflict)}>
                    Resolve conflict
                  </Button>
                </>
              ) : emptyCommit ? null : (
                <Button type="button" size="sm" disabled={blocked || !state.actions.continue.enabled} onClick={() => requestAction("continue")}>
                  Continue {kindLabel}
                </Button>
              )}
            </div>
          </>
        )}
      </section>

      <Dialog open={confirmationAction !== null} onOpenChange={(open) => { if (!open) setConfirmationAction(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirmationAction === "abort"
              ? `Abort ${operationKindName.toLowerCase()}?`
              : confirmationAction === "keep-empty"
                ? "Keep an empty commit?"
                : `Skip the current ${operationKindName.toLowerCase()} commit?`}</DialogTitle>
            <DialogDescription>
              {confirmationAction === "abort"
                ? "Git may discard conflict-resolution work made during this operation. Untracked files are not automatically removed."
                : confirmationAction === "keep-empty"
                  ? "Git will create a commit with the original message but no file changes, then continue the cherry-pick sequence."
                : "Git will discard conflict-resolution work for the current commit and omit that commit from the sequence."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmationAction(null)}>Go back</Button>
            <Button
              type="button"
              variant={confirmationAction === "keep-empty" ? "default" : "destructive"}
              disabled={blocked || confirmationAction === null}
              onClick={() => {
                if (!confirmationAction) return;
                const action = confirmationAction;
                setConfirmationAction(null);
                onAction(action);
              }}
            >
              {confirmationAction === "abort" ? "Abort operation" : confirmationAction === "keep-empty" ? "Keep empty commit" : "Skip commit"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** One sentence that says what is left to do. */
function NextStep({ state, nextConflict, readyToContinue }: {
  state: GitRepositoryOperationState;
  nextConflict: string | undefined;
  readyToContinue: boolean;
}): ReactNode {
  if (state.phase === "empty-commit") return "This commit adds no changes. Skip it or keep it empty.";
  if (nextConflict !== undefined) {
    const count = state.conflictedPaths.length;
    const file = <strong className="operation-popout-file" title={state.conflictedPaths.join("\n")}>{getFileName(nextConflict)}</strong>;
    return count === 1
      ? <>Resolve and stage {file} to continue.</>
      : <>Resolve and stage {count} files. Next: {file}</>;
  }
  if (readyToContinue) return "No conflicts left.";
  return state.actions.continue.disabledReason ?? state.summary;
}

function formatPillStatus(state: GitRepositoryOperationState, readyToContinue: boolean): string {
  if (state.phase === "empty-commit") return "Empty commit";
  if (state.phase === "nothing-staged") return "Nothing staged";
  if (readyToContinue) return "Ready";
  const count = state.conflictedPaths.length;
  return `${count} ${count === 1 ? "conflict" : "conflicts"}`;
}

function getFileName(filePath: string): string {
  return filePath.slice(filePath.lastIndexOf("/") + 1) || filePath;
}

function formatOperationTitle(state: GitRepositoryOperationState): string {
  const branch = state.originalBranch ?? state.currentBranch;
  switch (state.kind) {
    case "merge": return branch ? `Merging into ${branch}` : "Merging";
    case "rebase": return branch ? `Rebasing ${branch}` : "Rebasing";
    case "cherry-pick": return branch ? `Cherry-picking onto ${branch}` : "Cherry-picking";
    case "revert": return branch ? `Reverting on ${branch}` : "Reverting";
    case "am": return branch ? `Applying patches to ${branch}` : "Applying patches";
  }
}

function formatOperationKindName(kind: GitRepositoryOperationState["kind"]): string {
  if (kind === "cherry-pick") return "Cherry-pick";
  if (kind === "am") return "Patch series";
  return `${kind[0]?.toUpperCase() ?? ""}${kind.slice(1)}`;
}

function formatOperationName(state: GitRepositoryOperationState): string {
  const name = formatOperationKindName(state.kind);
  return state.kind === "rebase" && state.backend ? `${name} (${state.backend} backend)` : name;
}
