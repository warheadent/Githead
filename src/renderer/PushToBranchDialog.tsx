import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { GitBranch, Loader2, Plus, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { GitPushCommitCount, GitRemoteBranch } from "../shared/types";
import type { PushToBranchDialogState } from "./pushToBranchState";
import { ReferencePicker } from "./ReferencePicker";
export { emptyPushToBranchDialog, type PushToBranchDialogState } from "./pushToBranchState";

const fieldLayout = "grid min-w-0 items-center gap-1 sm:grid-cols-[7.5rem_minmax(0,1fr)] sm:gap-3";
const PUSH_NEW_BRANCH_VALUE = ":githead:new";

export function PushToBranchDialog({
  repoPath,
  state,
  remotes,
  remoteBranches,
  currentUpstream,
  saving,
  onOpenChange,
  onStateChange,
  onPush
}: {
  repoPath: string;
  state: PushToBranchDialogState;
  remotes: string[];
  remoteBranches: GitRemoteBranch[];
  currentUpstream: string | null;
  saving: boolean;
  onOpenChange: (open: boolean) => void;
  onStateChange: (state: PushToBranchDialogState) => void;
  onPush: (event: FormEvent<HTMLFormElement>) => void;
}): ReactNode {
  const destinations = remoteBranches.filter((remoteBranch) =>
    remoteBranch.remote === state.remoteName && remoteBranch.name !== currentUpstream
  );
  const destinationValue = state.destinationMode === "new"
    ? PUSH_NEW_BRANCH_VALUE
    : state.destinationBranch;
  const destinationReady = state.destinationMode === "new"
    ? Boolean(state.newBranchName.trim())
    : Boolean(state.destinationBranch);
  const destinationName = (state.destinationMode === "new" ? state.newBranchName : state.destinationBranch).trim();
  // A name typed as new can match a branch that is already on the remote.
  const destinationExists = remoteBranches.some((remoteBranch) =>
    remoteBranch.remote === state.remoteName && remoteBranch.branch === destinationName
  );
  const commitCount = usePushCommitCount({
    repoPath,
    sourceBranch: state.sourceBranch,
    remoteName: state.remoteName,
    destinationBranch: destinationExists ? destinationName : null,
    enabled: state.open && !saving && destinationReady,
    remoteBranches
  });

  return (
    <Dialog open={state.open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-[min(440px,calc(100%-2rem))] p-5 sm:max-w-[440px]" aria-busy={saving}>
        <form className="grid min-w-0 gap-3" onSubmit={(event) => {
          if (saving) {
            event.preventDefault();
            return;
          }
          onPush(event);
        }}>
          <DialogHeader>
            <DialogTitle>Push to another branch</DialogTitle>
            <DialogDescription>
              This push won’t change your upstream branch.
            </DialogDescription>
          </DialogHeader>

          <div className={fieldLayout}>
            <Label>Source branch</Label>
            <div className="commit-action-value selectable-text" title={state.sourceBranch}>{state.sourceBranch || "No current branch"}</div>
          </div>

          <div className={fieldLayout}>
            <Label htmlFor="push-target-remote">Remote</Label>
            <ReferencePicker
              id="push-target-remote"
              value={state.remoteName}
              options={remotes.map((remoteName) => ({ value: remoteName, label: remoteName, icon: <Upload /> }))}
              disabled={saving || remotes.length <= 1}
              ariaLabel="Select push remote"
              placeholder="No push remote configured"
              searchPlaceholder="Search remotes…"
              emptyMessage="No push remotes found."
              triggerIcon={<Upload />}
              onValueChange={(remoteName) => {
                onStateChange({
                  ...state,
                  remoteName,
                  destinationMode: "existing",
                  destinationBranch: "",
                  newBranchName: "",
                  error: ""
                });
              }}
            />
          </div>

          <div className={fieldLayout}>
            <Label htmlFor="push-target-branch">Destination branch</Label>
            <ReferencePicker
              id="push-target-branch"
              value={destinationValue}
              options={[
                ...destinations.map((remoteBranch) => ({ value: remoteBranch.branch, label: remoteBranch.branch, detail: remoteBranch.remote, icon: <GitBranch /> })),
                { value: PUSH_NEW_BRANCH_VALUE, label: "New branch…", icon: <Plus /> }
              ]}
              disabled={saving || !state.remoteName}
              ariaLabel="Select destination branch"
              placeholder="Select a branch"
              searchPlaceholder="Search branches…"
              emptyMessage="No matching branches."
              triggerIcon={<GitBranch />}
              onValueChange={(value) => {
                onStateChange({
                  ...state,
                  destinationMode: value === PUSH_NEW_BRANCH_VALUE ? "new" : "existing",
                  destinationBranch: value === PUSH_NEW_BRANCH_VALUE ? "" : value,
                  newBranchName: "",
                  error: ""
                });
              }}
            />
          </div>

          {state.destinationMode === "new" ? (
            <div className={fieldLayout}>
              <Label htmlFor="push-target-new-branch">New branch name</Label>
              <Input
                id="push-target-new-branch"
                value={state.newBranchName}
                disabled={saving}
                autoFocus
                autoComplete="off"
                placeholder="feature/my-branch"
                onChange={(event) => {
                  onStateChange({
                    ...state,
                    newBranchName: event.currentTarget.value,
                    error: ""
                  });
                }}
              />
            </div>
          ) : null}

          {destinationReady ? (
            <p className="min-h-5 text-sm" role="status">
              {commitCount ? describePushCommitCount(commitCount, destinationExists) : null}
            </p>
          ) : null}
          <p className="dialog-error empty:hidden" role="alert">{state.error}</p>
          <DialogFooter className="flex-row justify-end">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {saving ? "Cancel push" : "Cancel"}
            </Button>
            <Button type="submit" disabled={saving || !state.sourceBranch || !state.remoteName || !destinationReady}>
              {saving ? <Loader2 className="animate-spin" /> : <Upload />}
              {saving ? "Pushing" : "Push"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function usePushCommitCount({ repoPath, sourceBranch, remoteName, destinationBranch, enabled, remoteBranches }: {
  repoPath: string;
  sourceBranch: string;
  remoteName: string;
  destinationBranch: string | null;
  enabled: boolean;
  /** Changes when the repository refreshes, which can move the compared refs. */
  remoteBranches: GitRemoteBranch[];
}): GitPushCommitCount | null {
  const key = JSON.stringify([repoPath, sourceBranch, remoteName, destinationBranch]);
  const [loaded, setLoaded] = useState<{ key: string; count: GitPushCommitCount | null } | null>(null);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    void window.githead.getPushCommitCount({ repoPath, remoteName, destinationBranch })
      // The count is informational, so a failed read leaves it out and never blocks the push.
      .catch(() => null)
      .then((count) => {
        if (!cancelled) setLoaded({ key, count });
      });
    return () => { cancelled = true; };
  }, [destinationBranch, enabled, key, remoteBranches, remoteName, repoPath]);

  return loaded?.key === key ? loaded.count : null;
}

function describePushCommitCount({ ahead, behind }: GitPushCommitCount, destinationExists: boolean): string {
  if (!destinationExists) {
    return ahead === 0
      ? "No new commits to push. Git will still create the branch."
      : `Create the branch and push ${formatCommitCount(ahead)}.`;
  }
  const summary = ahead === 0 ? "No commits to push." : `${formatCommitCount(ahead)} to push.`;
  return behind === 0
    ? summary
    : `${summary} Your branch is missing ${formatCommitCount(behind)} from the destination. Git may reject the push.`;
}

function formatCommitCount(count: number): string {
  return `${count.toLocaleString()} ${count === 1 ? "commit" : "commits"}`;
}
