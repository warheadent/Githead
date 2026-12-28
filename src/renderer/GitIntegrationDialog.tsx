import { AlertTriangle, ArrowDown, CheckCircle2, ChevronDown, CircleAlert, GitMerge, Loader2, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useReducer, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import type {
  GitCommitGraphRow,
  GitIntegrationExecuteRequest,
  GitIntegrationPreview,
  GitIntegrationPreviewRequest,
  GitIntegrationPreviewResult,
  GitIntegrationRef,
  GitIntegrationResult,
  GitMergeMode,
  GitRemoteBranch,
  GitBranch
} from "../shared/types";
import { MotionCollapse } from "./motion";

export interface GitIntegrationDialogProps {
  open: boolean;
  kind: "merge" | "rebase" | "cherry-pick";
  repoPath: string;
  currentBranch: string | null;
  branches: GitBranch[];
  remoteBranches: GitRemoteBranch[];
  commit: GitCommitGraphRow | null;
  allowAlreadyContainedCherryPick: boolean;
  /** The integration itself is running. */
  busy: boolean;
  /** Any operation is running, so this one cannot start. */
  blocked: boolean;
  onOpenChange(open: boolean): void;
  onRun(request: GitIntegrationExecuteRequest): Promise<GitIntegrationResult | null>;
}

type PreviewPhase =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; preview: GitIntegrationPreview }
  | { kind: "failed"; message: string };

interface ReviewState {
  phase: PreviewPhase;
  /** Why the last confirmed operation did not run. It stays while the preview reloads. */
  rejection: string;
  /** The preview whose published rewrite the user allowed. Another snapshot needs a new answer. */
  acknowledgedSnapshotId: string | null;
  /** Changes to load the preview again for the same selection. */
  reload: number;
}

type ReviewEvent =
  | { type: "closed" }
  | { type: "previewRequested" }
  | { type: "previewLoaded"; response: GitIntegrationPreviewResult }
  | { type: "previewFailed"; message: string }
  | { type: "previewAbandoned" }
  | { type: "selectionChanged" }
  | { type: "refreshSelected" }
  | { type: "rewriteAcknowledged"; acknowledged: boolean }
  | { type: "operationStarted" }
  | { type: "operationRejected"; message: string };

const initialReviewState: ReviewState = { phase: { kind: "idle" }, rejection: "", acknowledgedSnapshotId: null, reload: 0 };

function reduceReview(state: ReviewState, event: ReviewEvent): ReviewState {
  switch (event.type) {
    case "closed":
      return initialReviewState;
    case "previewRequested":
      return { ...state, phase: { kind: "loading" } };
    case "previewLoaded":
      return {
        ...state,
        phase: event.response.preview
          ? { kind: "ready", preview: event.response.preview }
          : { kind: "failed", message: event.response.message }
      };
    case "previewFailed":
      return { ...state, phase: { kind: "failed", message: event.message } };
    case "previewAbandoned":
      return state.phase.kind === "loading" ? { ...state, phase: { kind: "idle" } } : state;
    case "selectionChanged":
      return { ...state, rejection: "", acknowledgedSnapshotId: null };
    case "refreshSelected":
      return { ...state, rejection: "", reload: state.reload + 1 };
    case "rewriteAcknowledged":
      return {
        ...state,
        acknowledgedSnapshotId: event.acknowledged && state.phase.kind === "ready" ? state.phase.preview.snapshotId : null
      };
    case "operationStarted":
      return { ...state, rejection: "" };
    case "operationRejected":
      return { ...state, phase: { kind: "loading" }, rejection: event.message, reload: state.reload + 1 };
  }
}

export function GitIntegrationDialog(props: GitIntegrationDialogProps): ReactNode {
  const { open, kind, repoPath, currentBranch, branches, remoteBranches, commit, allowAlreadyContainedCherryPick, busy, blocked, onOpenChange, onRun } = props;
  const options = useMemo(() => createRefOptions(branches, remoteBranches, currentBranch), [branches, remoteBranches, currentBranch]);
  const [selectedValue, setSelectedValue] = useState("");
  const [review, dispatch] = useReducer(reduceReview, initialReviewState);
  const [mergeMode, setMergeMode] = useState<GitMergeMode>("normal");
  const [noCommit, setNoCommit] = useState(false);
  const [preserveMerges, setPreserveMerges] = useState(false);

  const selectedRef = parseRefValue(selectedValue);
  const previewRequest: GitIntegrationPreviewRequest | null = kind === "cherry-pick"
    ? commit ? {
        kind,
        repoPath,
        commitOids: [commit.hash],
        allowAlreadyContained: allowAlreadyContainedCherryPick
      } : null
    : selectedRef ? kind === "merge" ? { kind, repoPath, source: selectedRef } : { kind, repoPath, newBase: selectedRef } : null;

  useEffect(() => {
    if (!open) {
      dispatch({ type: "closed" });
      setSelectedValue("");
      setMergeMode("normal");
      setNoCommit(false);
      setPreserveMerges(false);
      return;
    }
    if (kind !== "cherry-pick" && !selectedValue && options[0]) setSelectedValue(options[0].value);
  }, [kind, open, options, selectedValue]);

  useEffect(() => {
    if (!open) return;
    if (!previewRequest) {
      dispatch({ type: "previewAbandoned" });
      return;
    }
    let cancelled = false;
    dispatch({ type: "previewRequested" });
    void window.githead.getIntegrationPreview(previewRequest).then((response) => {
      if (!cancelled) dispatch({ type: "previewLoaded", response });
    }).catch((loadError: unknown) => {
      if (cancelled) return;
      dispatch({ type: "previewFailed", message: loadError instanceof Error ? loadError.message : "Unable to load the integration preview." });
    });
    return () => { cancelled = true; };
  }, [open, repoPath, kind, selectedValue, commit?.hash, allowAlreadyContainedCherryPick, review.reload]);

  const { phase, rejection } = review;
  const loading = phase.kind === "loading";
  const preview = phase.kind === "ready" ? phase.preview : null;
  const previewError = phase.kind === "failed" ? phase.message : "";
  const rewriteAcknowledged = preview !== null && review.acknowledgedSnapshotId === preview.snapshotId;
  const canIntegrate = preview !== null && preview.blockingReasons.length === 0;
  const publishedRewrite = preview?.kind === "rebase" && preview.published && preview.expectedRewrittenCommitCount > 0 && !preview.alreadyUpToDate;
  const canConfirm = !blocked && canIntegrate && (!publishedRewrite || rewriteAcknowledged);

  const submit = async (): Promise<void> => {
    if (!preview || !canConfirm) return;
    dispatch({ type: "operationStarted" });
    const request: GitIntegrationExecuteRequest = preview.kind === "merge"
      ? { kind: "merge", repoPath, source: preview.source, mode: mergeMode, expectedSnapshotId: preview.snapshotId }
      : preview.kind === "rebase"
        ? { kind: "rebase", repoPath, newBase: preview.newBase, preserveMerges, expectedSnapshotId: preview.snapshotId }
        : {
            kind: "cherry-pick",
            repoPath,
            commitOids: preview.commitOids,
            noCommit,
            allowAlreadyContained: allowAlreadyContainedCherryPick,
            expectedSnapshotId: preview.snapshotId
          };
    const result = await onRun(request);
    if (!result) return;
    if (result.outcome === "stale" || result.outcome === "failed") {
      dispatch({ type: "operationRejected", message: result.message || result.stderr });
      return;
    }
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!busy || next) onOpenChange(next); }}>
      <DialogContent className={`max-h-[88vh] grid-rows-[auto_minmax(0,1fr)_auto] overflow-hidden ${kind === "cherry-pick" ? "sm:max-w-3xl" : "sm:max-w-xl"}`} aria-busy={loading || busy}>
        <DialogHeader>
          {kind === "cherry-pick" ? <p className="eyebrow">Integrate changes</p> : null}
          <DialogTitle>{kind === "merge" ? `Merge into ${currentBranch ?? "current branch"}` : kind === "rebase" ? `Rebase ${currentBranch ?? "current branch"}` : dialogTitle(kind)}</DialogTitle>
          <DialogDescription>{kind === "merge" ? "Choose a branch to bring into the branch you’re on." : kind === "rebase" ? "Choose a new base for this branch." : dialogDescription(kind)}</DialogDescription>
        </DialogHeader>

        <div className="-m-1 grid min-h-0 gap-4 overflow-y-auto p-1 pr-2">
          {kind !== "cherry-pick" ? (
            <div className="grid gap-2">
              <Label htmlFor="integration-ref">{kind === "merge" ? "Branch to merge" : "New base"}</Label>
              <select
                id="integration-ref"
                className="form-select"
                value={selectedValue}
                disabled={busy || loading}
                onChange={(event) => { setSelectedValue(event.target.value); dispatch({ type: "selectionChanged" }); }}
                autoFocus
              >
                {options.length === 0 ? <option value="">No other branches available</option> : null}
                {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </select>
            </div>
          ) : null}

          {kind === "cherry-pick" ? (
            <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 rounded-lg border bg-surface p-3" aria-label="Integration direction">
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Source</p><p className="truncate font-medium">{commit ? `${commit.shortHash} ${commit.subject}` : "Selected commit"}</p></div>
              <ArrowDown className="size-4 -rotate-90 text-muted-foreground" aria-hidden="true" />
              <div className="min-w-0"><p className="text-xs text-muted-foreground">Destination</p><p className="truncate font-medium">{currentBranch ?? "Detached HEAD"}</p></div>
            </div>
          ) : null}

          {loading ? <div className="flex min-h-32 items-center justify-center gap-2 text-sm text-muted-foreground" role="status"><Loader2 className="size-4 animate-spin" />Loading a fresh Git preview…</div> : null}

          {preview ? (
            <>
              {preview.kind === "cherry-pick" ? <PreviewFacts preview={preview} /> : null}
              {preview.blockingReasons.map((reason) => <p key={reason} className="dialog-notice" data-tone="danger" role="alert"><CircleAlert aria-hidden="true" /><span>{reason} {reason.includes("stash") ? "Open Changes to use the stash action." : ""}</span></p>)}
              {preview.kind === "rebase" ? null : preview.warnings.map((warning) => <p key={warning} className="dialog-notice" data-tone="warning" role="status"><AlertTriangle aria-hidden="true" /><span>{warning}</span></p>)}
              {preview.kind === "merge" ? (
                <MergePreview preview={preview} mode={mergeMode} busy={busy} onModeChange={setMergeMode} />
              ) : preview.kind === "rebase" ? (
                <RebasePreview
                  preview={preview}
                  busy={busy}
                  preserveMerges={preserveMerges}
                  rewriteAcknowledged={rewriteAcknowledged}
                  onPreserveMergesChange={setPreserveMerges}
                  onRewriteAcknowledgedChange={(acknowledged) => dispatch({ type: "rewriteAcknowledged", acknowledged })}
                />
              ) : (
                <>
                  <CommitPreview preview={preview} />
                  <label className="choice-card"><input type="checkbox" checked={noCommit} disabled={busy} onChange={(event) => setNoCommit(event.target.checked)} /><span><strong>Apply without committing</strong><small>Stage the selected commit’s changes so you can review or combine them before committing.</small></span></label>
                </>
              )}
            </>
          ) : null}

          <MotionCollapse present={Boolean(rejection)}>
            <p className="dialog-error" role="alert">{rejection}</p>
          </MotionCollapse>
          <MotionCollapse present={Boolean(previewError)}>
            <p className="dialog-error" role="alert">{previewError}</p>
          </MotionCollapse>
          <p className="sr-only" aria-live="polite">{loading ? "Integration preview loading" : preview ? `${preview.commits.length} commits in preview` : previewError}</p>
        </div>

        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
          {kind === "cherry-pick" ? <Button type="button" variant="outline" disabled={busy || loading || !previewRequest} onClick={() => dispatch({ type: "refreshSelected" })}><RefreshCw />Refresh preview</Button> : null}
          <Button type="button" disabled={!canConfirm} onClick={() => { void submit(); }}>{busy ? <Loader2 className="animate-spin" /> : <GitMerge />}{confirmLabel(kind, mergeMode, noCommit)}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function MergePreview({
  preview,
  mode,
  busy,
  onModeChange
}: {
  preview: Extract<GitIntegrationPreview, { kind: "merge" }>;
  mode: GitMergeMode;
  busy: boolean;
  onModeChange(mode: GitMergeMode): void;
}): ReactNode {
  const commitCount = preview.commits.length;
  const fileCount = preview.files.length;
  const headline = preview.alreadyUpToDate
    ? `${preview.currentBranch ?? "The current branch"} is already up to date`
    : `Bring ${commitCount} ${commitCount === 1 ? "commit" : "commits"} from ${preview.source.name} into ${preview.currentBranch ?? "the current branch"}`;
  const outcome = mergeOutcome(preview, mode);

  return (
    <div className="grid gap-3">
      <IntegrationSummaryCard
        headline={headline}
        explanation={mergeExplanation(preview, mode)}
        outcome={outcome}
        meta={preview.alreadyUpToDate ? null : `${commitCount} ${commitCount === 1 ? "commit" : "commits"} · ${fileCount} ${fileCount === 1 ? "file" : "files"}`}
      />

      <AdvancedSection summary={mode === "normal" ? "Git’s default merge behavior" : mergeModeLabel(mode)}>
          <div className="grid gap-2">
            <Label htmlFor="merge-mode">Merge behavior</Label>
            <select id="merge-mode" className="form-select" value={mode} disabled={busy} onChange={(event) => onModeChange(event.target.value as GitMergeMode)}>
              <option value="normal">Default, use this repository's Git settings</option>
              <option value="ff-only">Fast-forward only, stop if histories diverged</option>
              <option value="no-ff">Always create a merge commit</option>
              <option value="squash">Squash, stage one combined change</option>
            </select>
            {mode === "squash" ? <p className="text-xs text-muted-foreground">This stages the combined changes without creating a commit. Finish in the existing commit composer.</p> : null}
          </div>
          <p className="text-xs text-muted-foreground">The destination has {preview.ahead} unique {preview.ahead === 1 ? "commit" : "commits"}; the source has {preview.behind} to integrate.</p>
          <CommitPreview preview={preview} />
      </AdvancedSection>
    </div>
  );
}

function RebasePreview({
  preview,
  busy,
  preserveMerges,
  rewriteAcknowledged,
  onPreserveMergesChange,
  onRewriteAcknowledgedChange
}: {
  preview: Extract<GitIntegrationPreview, { kind: "rebase" }>;
  busy: boolean;
  preserveMerges: boolean;
  rewriteAcknowledged: boolean;
  onPreserveMergesChange(value: boolean): void;
  onRewriteAcknowledgedChange(value: boolean): void;
}): ReactNode {
  const commitCount = preview.expectedRewrittenCommitCount;
  const fileCount = preview.files.length;
  const publishedRewrite = preview.published && commitCount > 0 && !preview.alreadyUpToDate;
  const branchName = preview.currentBranch ?? "The current branch";
  const headline = preview.alreadyUpToDate
    ? `${branchName} is already based on ${preview.newBase.name}`
    : `Replay ${commitCount} ${commitCount === 1 ? "commit" : "commits"} from ${branchName} onto ${preview.newBase.name}`;

  return (
    <div className="grid gap-3">
      <IntegrationSummaryCard
        headline={headline}
        explanation={preview.alreadyUpToDate
          ? "No commits need to be replayed."
          : publishedRewrite
            ? "This creates new IDs for published commits. Githead will not push."
            : "This creates new commit IDs. Githead will not push."}
        outcome={preview.alreadyUpToDate ? "Up to date" : publishedRewrite ? "Published rewrite" : "Rewrites commits"}
        meta={preview.alreadyUpToDate ? null : `${commitCount} ${commitCount === 1 ? "commit" : "commits"} · ${fileCount} ${fileCount === 1 ? "file" : "files"}`}
      />

      {publishedRewrite ? (
        <div className="dialog-notice" data-tone="warning">
          <AlertTriangle aria-hidden="true" />
          <label className="flex items-start gap-3 text-sm font-normal text-foreground">
            <input type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={rewriteAcknowledged} disabled={busy} onChange={(event) => onRewriteAcknowledgedChange(event.target.checked)} />
            <span>
              <span className="block font-medium">Allow rewriting {preview.upstream ?? "the published branch"}</span>
              <span className="block text-xs text-muted-foreground">Publishing later needs a separate force-with-lease push. Plain force is never used.</span>
            </span>
          </label>
        </div>
      ) : null}

      <AdvancedSection summary={preview.alreadyUpToDate ? "Options and details" : `${commitCount} ${commitCount === 1 ? "commit" : "commits"} and options`}>
        <label className="choice-card">
          <input type="checkbox" checked={preserveMerges} disabled={busy} onChange={(event) => onPreserveMergesChange(event.target.checked)} />
          <span>
            <strong>Keep merge commits</strong>
            <small>Keep the branch’s existing merge structure.</small>
          </span>
        </label>
        {preview.warnings.length > 0 ? (
          <div className="grid gap-2">
            <Label>Notes</Label>
            <ul className="grid gap-2 rounded-md border bg-muted p-3 text-xs text-muted-foreground">
              {preview.warnings.map((warning) => <li key={warning} className="flex items-start gap-2"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" /><span>{warning}</span></li>)}
            </ul>
          </div>
        ) : null}
        <CommitPreview preview={preview} />
      </AdvancedSection>
    </div>
  );
}

function IntegrationSummaryCard({ headline, explanation, outcome, meta }: { headline: string; explanation: string; outcome: string; meta: string | null }): ReactNode {
  return (
    <div className="rounded-lg border bg-surface p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium leading-snug">{headline}</p>
          <p className="mt-1 text-sm text-muted-foreground">{explanation}</p>
        </div>
        <Badge variant="outline" className="shrink-0">{outcome}</Badge>
      </div>
      {meta ? <p className="mt-3 text-xs text-muted-foreground">{meta}</p> : null}
    </div>
  );
}

function AdvancedSection({ summary, children }: { summary: string; children: ReactNode }): ReactNode {
  return (
    <details className="group rounded-md border">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-medium [&::-webkit-details-marker]:hidden">
        <span>Advanced</span>
        <span className="text-xs font-normal text-muted-foreground">{summary}</span>
        <ChevronDown className="ml-auto size-4 text-muted-foreground transition-transform duration-150 group-open:rotate-180" aria-hidden="true" />
      </summary>
      <div className="grid gap-4 border-t p-3">{children}</div>
    </details>
  );
}

function mergeOutcome(preview: Extract<GitIntegrationPreview, { kind: "merge" }>, mode: GitMergeMode): string {
  if (preview.alreadyUpToDate) return "Up to date";
  if (mode === "squash") return "Stage changes";
  if (mode === "no-ff") return "Merge commit";
  if (mode === "ff-only") return "Fast-forward only";
  return preview.canFastForward ? "Fast-forward" : "Merge commit";
}

function mergeExplanation(preview: Extract<GitIntegrationPreview, { kind: "merge" }>, mode: GitMergeMode): string {
  if (preview.alreadyUpToDate) return `There are no new commits to bring in from ${preview.source.name}.`;
  if (mode === "squash") return "Githead will stage one combined change so you can review and commit it yourself.";
  if (mode === "no-ff") return "Githead will preserve the branch boundary by creating a merge commit.";
  if (mode === "ff-only") return preview.canFastForward ? "The branch can move forward directly without creating a merge commit." : "The branches have diverged, so this setting will stop without changing anything.";
  return preview.canFastForward ? "Git can move the current branch forward directly without creating a merge commit." : "Git will combine the two branch histories in a merge commit.";
}

function mergeModeLabel(mode: GitMergeMode): string {
  if (mode === "ff-only") return "Fast-forward only";
  if (mode === "no-ff") return "Always create a merge commit";
  if (mode === "squash") return "Squash and stage";
  return "Default";
}

function PreviewFacts({ preview }: { preview: Extract<GitIntegrationPreview, { kind: "cherry-pick" }> }): ReactNode {
  return <div className="grid grid-cols-2 gap-2 text-sm"><Fact label="Commits" value={preview.commits.length} /><Fact label="Application order" value="Oldest to newest" /></div>;
}

function Fact({ label, value }: { label: string; value: ReactNode }): ReactNode {
  return <div className="rounded-md border p-2"><p className="text-xs text-muted-foreground">{label}</p><p className="font-medium">{value}</p></div>;
}

function CommitPreview({ preview }: { preview: GitIntegrationPreview }): ReactNode {
  return <div className="grid gap-2"><div className="flex items-center justify-between"><Label>Commits and affected files</Label><Badge variant="outline">{preview.commits.length} {preview.commits.length === 1 ? "commit" : "commits"} · {preview.files.length} {preview.files.length === 1 ? "file" : "files"}</Badge></div><div className="max-h-48 overflow-auto rounded-md border"><ol className="divide-y">{preview.commits.length === 0 ? <li className="p-3 text-sm text-muted-foreground"><CheckCircle2 className="mr-2 inline size-4" />No commits need integrating.</li> : preview.commits.map((commit, index) => <li key={commit.oid} className="p-3"><div className="flex items-baseline gap-2"><span className="text-xs tabular-nums text-muted-foreground">{index + 1}</span><span className="min-w-0 flex-1 truncate text-sm font-medium">{commit.subject || "Untitled commit"}</span><code className="text-xs">{commit.shortOid}</code></div><p className="mt-1 pl-5 text-xs text-muted-foreground">{commit.authorName} · {commit.files.length} affected {commit.files.length === 1 ? "file" : "files"}</p>{commit.files.length > 0 ? <p className="mt-1 truncate pl-5 text-xs text-muted-foreground" title={commit.files.map((file) => file.path).join("\n")}>{commit.files.slice(0, 3).map((file) => file.path).join(", ")}{commit.files.length > 3 ? `, +${commit.files.length - 3} more` : ""}</p> : null}</li>)}</ol></div></div>;
}

function createRefOptions(branches: GitBranch[], remotes: GitRemoteBranch[], currentBranch: string | null): Array<{ value: string; label: string }> {
  return [
    ...branches.filter((branch) => branch.name !== currentBranch).map((branch) => ({ value: refValue({ kind: "local", name: branch.name }), label: `${branch.name}, local${branch.worktreePath ? ", open in another worktree" : ""}` })),
    ...remotes.map((branch) => ({ value: refValue({ kind: "remote", name: branch.name }), label: `${branch.name}, fetched remote` }))
  ];
}

function refValue(ref: GitIntegrationRef): string { return `${ref.kind}\0${ref.name}`; }
function parseRefValue(value: string): GitIntegrationRef | null { const split = value.indexOf("\0"); if (split < 0) return null; const kind = value.slice(0, split); const name = value.slice(split + 1); return (kind === "local" || kind === "remote") && name ? { kind, name } : null; }
function dialogTitle(kind: GitIntegrationDialogProps["kind"]): string { return kind === "cherry-pick" ? "Cherry-pick commit" : "Integrate changes"; }
function dialogDescription(kind: GitIntegrationDialogProps["kind"]): string { return kind === "cherry-pick" ? "Apply this commit’s changes to the current checkout as a new commit." : "Choose how to integrate these changes."; }
function confirmLabel(kind: GitIntegrationDialogProps["kind"], mergeMode: GitMergeMode, noCommit: boolean): string { if (kind === "merge") return mergeMode === "squash" ? "Stage squash" : "Merge"; if (kind === "rebase") return "Rebase"; return noCommit ? "Apply changes" : "Cherry-pick commit"; }
