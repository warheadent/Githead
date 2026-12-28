import { AlertTriangle, GitCompareArrows, History, Loader2, RotateCcw, ShieldCheck } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GitPullRecovery, GitPullRecoveryAction } from "../shared/types";

export interface PullRecoveryDialogProps {
  recovery: GitPullRecovery | null;
  open: boolean;
  /** The recovery itself is running. */
  busy: boolean;
  /** Any operation is running, so the recovery cannot start. */
  blocked: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  onAction: (action: GitPullRecoveryAction) => void;
  onReview: () => void;
  onOpenFileStatus: () => void;
  onOpenActivityLog: () => void;
  onCancel: () => void;
}

const WORKING_FILES_LABELS: Record<GitPullRecovery["workingFiles"], string> = {
  clean: "Clean",
  changed: "Changes present",
  unknown: "Could not be checked"
};

export function PullRecoveryDialog({
  recovery,
  open,
  busy,
  blocked,
  error,
  onOpenChange,
  onAction,
  onReview,
  onOpenFileStatus,
  onOpenActivityLog,
  onCancel
}: PullRecoveryDialogProps): ReactNode {
  const localCommitLabel = `${recovery?.localCommitCount ?? 0} local ${recovery?.localCommitCount === 1 ? "commit" : "commits"}`;
  const isConflict = recovery?.phase === "rebase-conflicts";
  const canReapply = Boolean(recovery?.canReapply && recovery.localCommitCount > 0 && recovery.workingFiles === "clean");
  const canMatch = recovery?.workingFiles === "clean";

  return (
    <Dialog open={open && Boolean(recovery)} onOpenChange={(nextOpen) => { if (!busy) onOpenChange(nextOpen); }}>
      <DialogContent className="max-w-2xl" aria-busy={busy}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0 text-status-modified" aria-hidden="true" />
            {isConflict ? "Reapply paused because of conflicts" : "Remote branch history changed"}
          </DialogTitle>
          <DialogDescription>
            {isConflict
              ? "Resolve the conflicting files, then continue. You can also abort and return to the branch state from before recovery."
              : `${recovery?.upstreamName ?? "The remote branch"} was rewritten. Githead did not change your local branch or working files.`}
          </DialogDescription>
        </DialogHeader>

        {recovery ? (
          <div className="grid gap-4">
            <div className="dialog-notice" data-tone="neutral">
              <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2">
                <dt className="text-muted-foreground">Branch</dt>
                <dd className="min-w-0 truncate font-medium">{recovery.branchName}</dd>
                <dt className="text-muted-foreground">Remote change</dt>
                <dd className="font-mono text-xs">{shortOid(recovery.oldUpstreamOid)} → {shortOid(recovery.newUpstreamOid)}</dd>
                <dt className="text-muted-foreground">Local work</dt>
                <dd>{localCommitLabel}</dd>
                <dt className="text-muted-foreground">Working files</dt>
                <dd>{WORKING_FILES_LABELS[recovery.workingFiles]}</dd>
              </dl>
            </div>

            {error ? <p className="dialog-error" role="alert">{error}</p> : null}

            {isConflict ? (
              <div className="grid gap-2">
                <Button type="button" onClick={onOpenFileStatus} disabled={busy} className="justify-start">
                  <GitCompareArrows />Open Changes
                </Button>
                <div className="grid grid-cols-2 gap-2">
                  <Button type="button" variant="outline" onClick={() => onAction("abort")} disabled={blocked}>
                    <RotateCcw />Abort and restore
                  </Button>
                  <Button type="button" onClick={() => onAction("continue")} disabled={blocked}>
                    {busy ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                    Continue after resolution
                  </Button>
                </div>
              </div>
            ) : (
              <div className="grid gap-2">
                {recovery.workingFiles !== "clean" ? (
                  <p className="dialog-notice" data-tone="warning" role="status">
                    <AlertTriangle aria-hidden="true" />
                    <span>{recovery.workingFiles === "changed"
                      ? "Commit or stash working-file changes before recovery. Githead will not discard them."
                      : "Git could not check the working files for changes, so recovery is not available. Fix the problem that \"git status\" reports, then reopen this dialog."}</span>
                  </p>
                ) : null}
                <Button type="button" onClick={() => onAction(recovery.localCommitCount > 0 ? "reapply" : "match")} disabled={blocked || (recovery.localCommitCount > 0 ? !canReapply : !canMatch)} className="justify-start">
                  {busy ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
                  {recovery.localCommitCount > 0 ? `Reapply my ${localCommitLabel}` : "Match the remote branch"}
                </Button>
                {recovery.localCommitCount > 0 ? (
                  <Button type="button" variant="outline" onClick={() => onAction("match")} disabled={blocked || !canMatch} className="justify-start">
                    <RotateCcw />Match the remote branch
                  </Button>
                ) : null}
                <Button type="button" variant="ghost" onClick={onReview} disabled={busy} className="justify-start">
                  <History />Review commit history
                </Button>
              </div>
            )}
          </div>
        ) : null}

        <DialogFooter className="sm:justify-between">
          <Button type="button" variant="ghost" onClick={onOpenActivityLog} disabled={busy}>View activity log</Button>
          {busy
            ? <Button type="button" variant="destructive" onClick={onCancel}>Cancel operation</Button>
            : <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>Keep current branch</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function shortOid(oid: string): string {
  return oid.slice(0, 8);
}
