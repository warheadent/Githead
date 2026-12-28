import {
  ArrowRight,
  CheckCircle2,
  Clock3,
  ExternalLink,
  FileCode2,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  Loader2,
  MessageSquare,
  UserRound,
  X,
  XCircle
} from "lucide-react";
import {
  lazy,
  memo,
  Suspense,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode
} from "react";
import { Button, TooltipButton } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PULL_REQUEST_MOVED_MESSAGE } from "../shared/types";
import type {
  GitHubCheckDetail,
  GitHubIssue,
  GitHubIssueDetail,
  GitHubPullRequest,
  GitHubPullRequestDetail,
  GitHubPullRequestList,
  GitHubPullRequestPreview,
  GitHubUserSummary
} from "../shared/types";
import { DiffRows } from "./DiffRows";
import { runGitHubChange, useGitHubDetail, type GitHubDetailSelection } from "./useGitHubQueries";
import {
  DetailCardHeader,
  FactRow,
  FactsSidebar,
  GitHubDetailRefreshButton,
  GitHubDetailStatus,
  OpenOnGitHubButton,
  StateBadge,
  ignoreRepeatedClicks,
  type StateBadgeTone
} from "./GitHubDetailStatus";
import { formatCount } from "./analyticsFormat";
import { formatDateTime, formatRelativeDate } from "./relativeTime";
import { MotionCollapse } from "./motion";

const MarkdownPreview = lazy(() => import("./MarkdownPreview.js").then((module) => ({ default: module.MarkdownPreview })));

export type ReviewConsoleSelection =
  | { itemType: "pullRequest"; item: GitHubPullRequest }
  | { itemType: "issue"; item: GitHubIssue };

interface ReviewConsoleProps {
  repoPath: string;
  githubFullName: string;
  selection: ReviewConsoleSelection;
  active?: boolean;
  onClose: () => void;
  onCheckout: (pullRequest: GitHubPullRequest) => void;
  onOpenExternalUrl: (url: string) => void;
  onMerged: () => void;
}

type MutationKind = "approve" | "comment" | "merge";
type MutationState = { kind: MutationKind | null; message: string; error: string };

const IDLE_MUTATION: MutationState = { kind: null, message: "", error: "" };

export function ReviewConsole({
  repoPath,
  githubFullName,
  selection,
  active = true,
  onClose,
  onCheckout,
  onOpenExternalUrl,
  onMerged
}: ReviewConsoleProps): ReactNode {
  const itemSelection: GitHubDetailSelection = { itemType: selection.itemType, number: selection.item.number };
  const detail = useGitHubDetail<GitHubPullRequestDetail | GitHubIssueDetail>({ repoPath, githubFullName }, itemSelection, active);
  const [activeTab, setActiveTab] = useState("overview");
  const [mutation, setMutation] = useState<MutationState>(IDLE_MUTATION);
  /** The head commit that was shown when the merge question opened. A later refresh must not change what is merged. */
  const [confirmMergeSha, setConfirmMergeSha] = useState<string | null>(null);
  /** The head commit the user is reviewing. Automatic refreshes can show a newer one, which needs another look before approval. */
  const reviewedShaRef = useRef("");
  const commentRef = useRef<HTMLTextAreaElement>(null);
  const commentDraftRef = useRef<{ itemKey: string; value: string }>({ itemKey: "", value: "" });
  const clearCommentDraftRef = useRef<(() => void) | null>(null);
  const commentFormId = useId();
  const mutationGeneration = useRef(0);
  const mutationKindRef = useRef<MutationKind | null>(null);
  mutationKindRef.current = mutation.kind;
  const detailRefreshRef = useRef(detail.refresh);
  detailRefreshRef.current = detail.refresh;
  const onMergedRef = useRef(onMerged);
  onMergedRef.current = onMerged;
  const itemKey = `${repoPath}\0${githubFullName}\0${selection.itemType}:${selection.item.number}`;
  const pullRequestDetail = selection.itemType === "pullRequest" && detail.data ? detail.data as GitHubPullRequestDetail : null;
  const preview = selection.itemType === "pullRequest" && !detail.data ? selection.item.preview ?? null : null;
  const issueDetail = selection.itemType === "issue" && detail.data ? detail.data as GitHubIssueDetail : null;
  const titleId = `review-console-title-${selection.itemType}-${selection.item.number}`;
  const externalUrl = detail.data?.url || selection.item.url;

  useEffect(() => {
    mutationGeneration.current += 1;
    commentDraftRef.current = { itemKey, value: "" };
    setActiveTab("overview");
    setMutation(IDLE_MUTATION);
    setConfirmMergeSha(null);
    reviewedShaRef.current = "";
    return () => { mutationGeneration.current += 1; };
  }, [itemKey]);

  const shownSha = pullRequestDetail?.sourceSha ?? "";
  useEffect(() => {
    reviewedShaRef.current ||= shownSha;
  }, [itemKey, shownSha]);

  const runMutation = useCallback(async (
    kind: MutationKind,
    operation: () => ReturnType<typeof window.githead.commentOnGitHubItem>,
    onSuccess?: () => void
  ): Promise<void> => {
    const generation = mutationGeneration.current + 1;
    mutationGeneration.current = generation;
    setMutation({ kind, message: mutationLabel(kind), error: "" });
    try {
      const result = await runGitHubChange(operation());
      if (generation !== mutationGeneration.current) return;
      if (!result.ok) {
        setMutation({ kind: null, message: "", error: formatMutationError(result.error.message, result.error.outcomeUnknown) });
        // GitHub refuses a merge when the pull request has changed, so show what changed before the next try.
        // The same applies to an approval that was not sent because the head has moved.
        if (result.error.movedHeadSha) reviewedShaRef.current = result.error.movedHeadSha;
        if (kind === "merge" || result.error.movedHeadSha) await detailRefreshRef.current().catch(() => undefined);
        return;
      }
      setMutation({ kind: null, message: result.data.message, error: "" });
      onSuccess?.();
      if (kind === "merge") onMergedRef.current();
      await detailRefreshRef.current().catch(() => undefined);
    } catch (error) {
      if (generation !== mutationGeneration.current) return;
      setMutation({ kind: null, message: "", error: formatMutationError(error instanceof Error ? error.message : "The GitHub action failed.", true) });
    }
  }, []);

  const submitComment = useCallback((body: string, onSuccess: () => void): void => {
    const trimmed = body.trim();
    if (!trimmed || mutationKindRef.current) return;
    void runMutation("comment", () => window.githead.commentOnGitHubItem({
      repoPath,
      itemType: selection.itemType,
      number: selection.item.number,
      body: trimmed,
      operationId: createOperationId("comment")
    }), onSuccess);
  }, [repoPath, runMutation, selection.item.number, selection.itemType]);

  const approve = (): void => {
    if (reviewedShaRef.current !== shownSha) {
      reviewedShaRef.current = shownSha;
      setMutation({ kind: null, message: "", error: PULL_REQUEST_MOVED_MESSAGE });
      return;
    }
    void runMutation("approve", () => window.githead.approveGitHubPullRequest({ repoPath, number: selection.item.number, sha: shownSha, operationId: createOperationId("approve") }));
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key !== "Escape" || !event.currentTarget.contains(document.activeElement)) return;
    event.preventDefault();
    onClose();
  };

  const state = pullRequestDetail?.displayState ?? issueDetail?.state ?? (
    selection.itemType === "pullRequest" && selection.item.draft ? "draft" : selection.item.state
  );
  const authorLogin = detail.data?.author.login ?? selection.item.authorLogin;
  const updatedAt = detail.data?.updatedAt ?? selection.item.updatedAt;

  const targetBranch = pullRequestDetail?.targetBranch || (selection.itemType === "pullRequest" ? selection.item.targetBranch : "");
  const sourceBranch = pullRequestDetail?.sourceBranch || (selection.itemType === "pullRequest" ? selection.item.sourceBranch : "");
  const title = detail.data?.title ?? selection.item.title;

  return (
    <aside className="review-console" role="region" aria-labelledby={titleId} onKeyDown={handleKeyDown}>
      <DetailCardHeader
        titleId={titleId}
        title={title}
        number={`#${selection.item.number}`}
        divider={selection.itemType !== "pullRequest"}
        meta={(
          <>
            <StateBadge tone={getStateTone(state)}>{capitalize(state)}</StateBadge>
            <span>{authorLogin}</span>
            <span aria-hidden="true">·</span>
            <time dateTime={updatedAt} title={formatDateTime(updatedAt)}>updated {formatRelativeDate(updatedAt)}</time>
            {selection.itemType === "pullRequest" ? (
              <span className="github-detail-branches" role="group" aria-label="Pull request branches">
                <code title={sourceBranch}>{sourceBranch || "Unknown source"}</code>
                <ArrowRight aria-hidden="true" />
                <code title={targetBranch}>{targetBranch || "Unknown target"}</code>
              </span>
            ) : null}
            {pullRequestDetail ? (
              <span className="review-console-line-stats" role="group" aria-label="Line changes">
                <span className="is-add" aria-label={`${pullRequestDetail.additions} lines added`}>+{pullRequestDetail.additions}</span>
                <span className="is-delete" aria-label={`${pullRequestDetail.deletions} lines removed`}>−{pullRequestDetail.deletions}</span>
              </span>
            ) : null}
          </>
        )}
        actions={(
          <>
            <OpenOnGitHubButton onOpen={() => onOpenExternalUrl(externalUrl)} />
            <GitHubDetailRefreshButton detail={detail} />
            <TooltipButton type="button" variant="ghost" size="icon-sm" aria-label="Close review console" tooltip="Close" onClick={onClose}>
              <X />
            </TooltipButton>
          </>
        )}
      />

      {selection.itemType === "pullRequest" ? (
        <Tabs value={activeTab} onValueChange={setActiveTab} className="review-console-tabs">
          <TabsList variant="line" aria-label="Pull request details" className="review-console-tab-list">
            <TabsTrigger value="overview">Overview{pullRequestDetail ? <span className="review-console-tab-count">{formatListCount(pullRequestDetail, ["comments", "reviews"])}</span> : null}</TabsTrigger>
            <TabsTrigger value="files">Files{pullRequestDetail ? <span className="review-console-tab-count">{formatListCount(pullRequestDetail, ["files"])}</span> : null}</TabsTrigger>
            <TabsTrigger value="checks">Checks{pullRequestDetail ? <span className="review-console-tab-count">{formatListCount(pullRequestDetail, ["checks"])}</span> : null}</TabsTrigger>
            <TabsTrigger value="commits">Commits{pullRequestDetail ? <span className="review-console-tab-count">{pullRequestDetail.incompleteLists?.commits === undefined ? pullRequestDetail.commitCount : formatListCount(pullRequestDetail, ["commits"])}</span> : null}</TabsTrigger>
          </TabsList>
          {preview && activeTab === "overview" ? null : <GitHubDetailStatus detail={detail} />}
          {pullRequestDetail ? <IncompleteListNotice detail={pullRequestDetail} activeTab={activeTab} /> : null}
          {/* One element for the preview and the details, so the description keeps its scroll position and text selection. */}
          {pullRequestDetail || preview ? (
            <TabsContent key={itemKey} value="overview" className="review-console-tab-content">
              <PullRequestOverview repoPath={repoPath} detail={pullRequestDetail} preview={preview} loadFailed={detail.status === "error"} itemKey={itemKey} commentRef={commentRef} commentDraftRef={commentDraftRef} clearCommentDraftRef={clearCommentDraftRef} commentBusy={mutation.kind === "comment"} onSubmitComment={submitComment} />
            </TabsContent>
          ) : null}
          {preview && activeTab === "overview" ? <GitHubDetailStatus detail={detail} preview /> : null}
          {pullRequestDetail ? (
            <>
              <TabsContent value="files" className="review-console-tab-content"><FilesTab detail={pullRequestDetail} /></TabsContent>
              <TabsContent value="checks" className="review-console-tab-content"><ChecksTab checks={pullRequestDetail.checks} onOpenExternalUrl={onOpenExternalUrl} /></TabsContent>
              <TabsContent value="commits" className="review-console-tab-content"><CommitsTab detail={pullRequestDetail} /></TabsContent>
            </>
          ) : null}
        </Tabs>
      ) : (
        <div className="review-console-tabs">
          <GitHubDetailStatus detail={detail} />
          {issueDetail ? <IssueOverview repoPath={repoPath} detail={issueDetail} itemKey={itemKey} commentRef={commentRef} commentDraftRef={commentDraftRef} clearCommentDraftRef={clearCommentDraftRef} commentFormId={commentFormId} commentBusy={mutation.kind === "comment"} onSubmitComment={submitComment} onOpenExternalUrl={onOpenExternalUrl} /> : null}
        </div>
      )}

      <div className="review-console-mutation" aria-live="polite" aria-atomic="true">
        <MotionCollapse present={Boolean(mutation.error)}><p role="alert">{mutation.error}</p></MotionCollapse>
        <span className="sr-only">{mutation.message}</span>
      </div>

      <footer className="github-detail-footer" {...ignoreRepeatedClicks}>
        {selection.itemType === "pullRequest" ? (
          confirmMergeSha !== null ? (
            <div className="github-detail-confirmation" role="group" aria-label="Confirm merge">
              <span>Merge #{selection.item.number} into {targetBranch || "the target branch"}?</span>
              <Button type="button" variant="ghost" size="sm" disabled={Boolean(mutation.kind)} onClick={() => setConfirmMergeSha(null)}>Cancel</Button>
              <Button type="button" size="sm" disabled={Boolean(mutation.kind) || !pullRequestDetail?.canMerge} onClick={() => {
                if (mutation.kind || !pullRequestDetail?.canMerge) return;
                setConfirmMergeSha(null);
                void runMutation("merge", () => window.githead.mergeGitHubPullRequest({ repoPath, number: selection.item.number, sha: confirmMergeSha, operationId: createOperationId("merge") }));
              }}>{mutation.kind === "merge" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : <GitMerge />}Confirm merge</Button>
            </div>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" disabled={Boolean(mutation.kind)} onClick={() => onCheckout(selection.item)}>Check out</Button>
              <span className="github-detail-footer-spacer" />
              <Button type="button" variant="outline" size="sm" disabled={Boolean(mutation.kind) || !pullRequestDetail} onClick={approve}>{mutation.kind === "approve" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}Approve</Button>
              <TooltipButton type="button" size="sm" disabled={Boolean(mutation.kind) || !pullRequestDetail?.canMerge} tooltip="Merge pull request" disabledTooltip={mutation.kind ? "Wait for the current action to finish." : getMergeDisabledReason(pullRequestDetail, detail.status === "error")} onClick={() => setConfirmMergeSha(pullRequestDetail?.sourceSha ?? "")}>
                {mutation.kind === "merge" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}
                {targetBranch ? `Merge into ${targetBranch}` : "Merge"}
              </TooltipButton>
            </>
          )
        ) : (
          <>
            <span className="github-detail-footer-spacer" />
            {/* Submits the issue composer; with an empty draft it moves focus to the composer instead. */}
            <Button type="submit" form={commentFormId} size="sm" disabled={Boolean(mutation.kind) || !issueDetail} onClick={(event) => {
              if (commentRef.current?.value.trim()) return;
              event.preventDefault();
              commentRef.current?.focus();
            }}>{mutation.kind === "comment" ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}Comment</Button>
          </>
        )}
      </footer>
    </aside>
  );
}

const TAB_LISTS: Record<string, GitHubPullRequestList[]> = { overview: ["comments", "reviews"], files: ["files"], checks: ["checks"], commits: ["commits"] };

function IncompleteListNotice({ detail, activeTab }: { detail: GitHubPullRequestDetail; activeTab: string }): ReactNode {
  const lists = (TAB_LISTS[activeTab] ?? []).filter((list) => detail.incompleteLists?.[list] !== undefined);
  if (!lists.length) return null;
  const counts = lists.map((list) => `${formatListCount(detail, [list])} ${list}`).join(" and ");
  return <p className="review-console-incomplete">Showing {counts}. Open the pull request on GitHub to see the rest.</p>;
}

const PullRequestOverview = memo(function PullRequestOverview({ repoPath, detail, preview, loadFailed, itemKey, commentRef, commentDraftRef, clearCommentDraftRef, commentBusy, onSubmitComment }: {
  repoPath: string;
  detail: GitHubPullRequestDetail | null;
  /** Shown until the details load. */
  preview: GitHubPullRequestPreview | null;
  loadFailed: boolean;
  itemKey: string;
  commentRef: React.RefObject<HTMLTextAreaElement | null>;
  commentDraftRef: React.RefObject<{ itemKey: string; value: string }>;
  clearCommentDraftRef: React.RefObject<(() => void) | null>;
  commentBusy: boolean;
  onSubmitComment: (body: string, onSuccess: () => void) => void;
}): ReactNode {
  const description = detail ?? preview;
  const timeline = useMemo(() => [
    ...(detail?.comments ?? []).map((commentEntry) => ({ type: "comment" as const, at: commentEntry.createdAt, value: commentEntry })),
    ...(detail?.reviews ?? []).map((review) => ({ type: "review" as const, at: review.submittedAt, value: review }))
  ].sort((a, b) => a.at.localeCompare(b.at)), [detail?.comments, detail?.reviews]);
  return (
    <div className="github-detail-body review-console-overview">
      <main className="review-console-thread">
        {description ? <article className="review-console-description">
          <PersonHeader user={description.author} date={description.createdAt} />
          <Markdown repoPath={repoPath} text={description.body || "No description provided."} />
        </article> : null}
        {timeline.map((entry) => entry.type === "comment" ? (
          <article className="review-console-timeline-entry" key={`comment-${entry.value.id}`}>
            <PersonHeader user={entry.value.author} date={entry.value.createdAt} />
            {entry.value.kind === "review" && entry.value.path ? <p className="review-console-context"><FileCode2 />{entry.value.path}{entry.value.line ? ` · line ${entry.value.line}` : ""}</p> : null}
            <Markdown repoPath={repoPath} text={entry.value.body || "No comment body."} />
          </article>
        ) : (
          <article className={`review-console-review-event is-${entry.value.state}`} key={`review-${entry.value.id}`}>
            {entry.value.state === "approved" ? <CheckCircle2 /> : entry.value.state === "changes_requested" ? <XCircle /> : <MessageSquare />}
            <div><strong>{entry.value.author.login}</strong> {formatReviewState(entry.value.state)}<span>{formatDateTime(entry.value.submittedAt)}</span>{entry.value.body ? <Markdown repoPath={repoPath} text={entry.value.body} /> : null}</div>
          </article>
        ))}
        {detail ? <CommentComposer key={itemKey} itemKey={itemKey} inputRef={commentRef} draftRef={commentDraftRef} clearDraftRef={clearCommentDraftRef} busy={commentBusy} onSubmit={onSubmitComment} /> : null}
      </main>
      {detail ? <MergeReadiness detail={detail} /> : (
        <FactsSidebar label="Merge readiness" heading="Merge readiness">
          <FactRow label="Overall"><span>{loadFailed ? "Could not load" : "Loading"}</span></FactRow>
        </FactsSidebar>
      )}
    </div>
  );
});

const MergeReadiness = memo(function MergeReadiness({ detail }: { detail: GitHubPullRequestDetail }): ReactNode {
  const passed = detail.checks.filter(isPassedCheck).length;
  const active = detail.checks.filter(isActiveCheck).length;
  const failed = detail.checks.length - passed - active;
  const checksIncomplete = detail.incompleteLists?.checks !== undefined;
  return (
    <FactsSidebar label="Merge readiness" heading="Merge readiness">
      <FactRow label="Overall"><MergeStatus status={detail.mergeStatus} /></FactRow>
      <FactRow label="Mergeability"><span>{detail.mergeable === null ? "Checking" : detail.mergeable ? "Mergeable" : "Not mergeable"}</span></FactRow>
      <FactRow label="Conflicts"><span className={detail.mergeStatus === "conflicting" ? "is-bad" : "is-good"}>{detail.mergeStatus === "conflicting" ? "Conflicts found" : "None reported"}</span></FactRow>
      <FactRow label="Review"><span>{formatReviewStatus(detail.reviewStatus)}</span></FactRow>
      <FactRow label="Requested reviewers"><span>{detail.requestedReviewers.length ? detail.requestedReviewers.map((reviewer) => reviewer.login).join(", ") : "None"}</span></FactRow>
      <FactRow label="CI checks"><span className={failed ? "is-bad" : active || checksIncomplete ? "is-pending" : detail.checks.length ? "is-good" : undefined}>{detail.checks.length ? `${passed} passed${active ? `, ${active} active` : ""}${failed ? `, ${failed} failed` : ""}${checksIncomplete ? " (not all loaded)" : ""}` : checksIncomplete ? "Not loaded" : "No checks"}</span></FactRow>
      <FactRow label="Commits"><span>{detail.commitCount}</span></FactRow>
      <FactRow label="Relationship"><span>{detail.branchRelationship}</span></FactRow>
      <FactRow label="Source"><code>{detail.sourceBranch || "-"}</code></FactRow>
      <FactRow label="Target"><code>{detail.targetBranch || "-"}</code></FactRow>
      <FactRow label="Ahead"><span>{detail.aheadBy}</span></FactRow>
      <FactRow label="Behind"><span>{detail.behindBy}</span></FactRow>
    </FactsSidebar>
  );
});

function MergeStatus({ status }: { status: GitHubPullRequestDetail["mergeStatus"] }): ReactNode {
  const positive = status === "ready" || status === "merged";
  const icon = positive ? <CheckCircle2 /> : status === "checking" ? <Clock3 /> : <XCircle />;
  return <span className={`review-console-merge-status ${positive ? "is-good" : status === "checking" ? "" : "is-bad"}`}>{icon}{formatMergeStatus(status)}</span>;
}

const FilesTab = memo(function FilesTab({ detail }: { detail: GitHubPullRequestDetail }): ReactNode {
  const [selectedPath, setSelectedPath] = useState(detail.files[0]?.path ?? "");
  useEffect(() => {
    if (!detail.files.some((file) => file.path === selectedPath)) setSelectedPath(detail.files[0]?.path ?? "");
  }, [detail.files, selectedPath]);
  const selected = detail.files.find((file) => file.path === selectedPath) ?? detail.files[0] ?? null;
  return (
    <div className="review-console-files">
      <div className="review-console-file-list" role="listbox" aria-label="Changed files">
        {detail.files.length ? detail.files.map((file) => (
          <button type="button" role="option" aria-selected={file.path === selected?.path} key={file.path} onClick={() => setSelectedPath(file.path)}>
            <span className="review-console-file-path">{file.path}</span>
            {file.previousPath ? <span className="review-console-previous-path">from {file.previousPath}</span> : null}
            <span className="review-console-file-meta"><span>{file.status}</span><span className="is-add">+{file.additions}</span><span className="is-delete">−{file.deletions}</span></span>
          </button>
        )) : <p className="review-console-empty">No changed files were returned.</p>}
      </div>
      <section className="review-console-file-diff" aria-label={selected ? `Diff for ${selected.path}` : "File diff"}>
        {selected ? <><header><div><strong>{selected.path}</strong>{selected.previousPath ? <span>Previously {selected.previousPath}</span> : null}</div><span><span className="is-add">+{selected.additions}</span> <span className="is-delete">−{selected.deletions}</span></span></header><Patch filePath={selected.path} patch={selected.patch} /></> : <p className="review-console-empty">Select a changed file.</p>}
      </section>
    </div>
  );
});

const Patch = memo(function Patch({ filePath, patch }: { filePath: string; patch: string }): ReactNode {
  if (!patch) return <p className="review-console-empty">GitHub did not provide patch content for this file.</p>;
  return (
    <div className="review-console-patch diff-output text">
      <DiffRows filePath={filePath} text={patch} truncated={false} />
    </div>
  );
});

const ChecksTab = memo(function ChecksTab({ checks, onOpenExternalUrl }: { checks: GitHubCheckDetail[]; onOpenExternalUrl: (url: string) => void }): ReactNode {
  const groups = [
    { label: "Failed", checks: checks.filter((check) => !isPassedCheck(check) && !isActiveCheck(check)) },
    { label: "Active", checks: checks.filter(isActiveCheck) },
    { label: "Passed", checks: checks.filter(isPassedCheck) }
  ].filter((group) => group.checks.length);
  return <div className="review-console-checks">{groups.length ? groups.map((group) => <section key={group.label}><h3>{group.label}<span>{group.checks.length}</span></h3>{group.checks.map((check) => <div className="review-console-check-row" key={check.id || check.name}>{isActiveCheck(check) ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : isPassedCheck(check) ? <CheckCircle2 className="is-good" /> : <XCircle className="is-bad" />}<div><strong>{check.name}</strong><span>{check.status} · {check.conclusion ?? "pending"}</span></div>{check.detailsUrl ? <Button type="button" variant="ghost" size="sm" onClick={() => onOpenExternalUrl(check.detailsUrl)}>Details <ExternalLink /></Button> : null}</div>)}</section>) : <p className="review-console-empty">No CI checks were returned.</p>}</div>;
});

const CommitsTab = memo(function CommitsTab({ detail }: { detail: GitHubPullRequestDetail }): ReactNode {
  return <div className="review-console-commits">{detail.commits.length ? detail.commits.map((commit) => <article key={commit.sha}><GitCommitHorizontal /><div><strong>{commit.message || "Untitled commit"}</strong><span>{commit.author} committed {formatDateTime(commit.authoredAt)}</span></div><code>{commit.shortSha}</code></article>) : <p className="review-console-empty">No commits were returned.</p>}</div>;
});

const IssueOverview = memo(function IssueOverview({ repoPath, detail, itemKey, commentRef, commentDraftRef, clearCommentDraftRef, commentFormId, commentBusy, onSubmitComment, onOpenExternalUrl }: {
  repoPath: string;
  detail: GitHubIssueDetail;
  itemKey: string;
  commentRef: React.RefObject<HTMLTextAreaElement | null>;
  commentDraftRef: React.RefObject<{ itemKey: string; value: string }>;
  clearCommentDraftRef: React.RefObject<(() => void) | null>;
  commentFormId: string;
  commentBusy: boolean;
  onSubmitComment: (body: string, onSuccess: () => void) => void;
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  return (
    <div className="github-detail-body review-console-overview review-console-issue-overview">
      <main className="review-console-thread">
        <article className="review-console-description"><PersonHeader user={detail.author} date={detail.createdAt} /><Markdown repoPath={repoPath} text={detail.body || "No description provided."} /></article>
        <div className="github-section-heading review-console-activity-heading">
          <h3>Activity</h3>
          <span aria-hidden="true">·</span>
          <span>{detail.comments.length} {detail.comments.length === 1 ? "comment" : "comments"}</span>
        </div>
        {detail.comments.map((commentEntry) => <article className="review-console-timeline-entry" key={commentEntry.id}><PersonHeader user={commentEntry.author} date={commentEntry.createdAt} /><Markdown repoPath={repoPath} text={commentEntry.body || "No comment body."} /></article>)}
        <CommentComposer key={itemKey} itemKey={itemKey} formId={commentFormId} inputRef={commentRef} draftRef={commentDraftRef} clearDraftRef={clearCommentDraftRef} busy={commentBusy} submitInFooter onSubmit={onSubmitComment} />
      </main>
      <FactsSidebar label="Issue metadata" heading="Issue details">
        <FactRow label="State"><span className={detail.state === "open" ? "capitalize is-good" : "capitalize"}>{detail.state}</span></FactRow>
        {detail.closedAt ? <FactRow label="Closed"><time dateTime={detail.closedAt}>{formatDateTime(detail.closedAt)}</time></FactRow> : null}
        <FactRow label="Assignees"><IssueAssignees assignees={detail.assignees} onOpenExternalUrl={onOpenExternalUrl} /></FactRow>
        <FactRow label="Labels"><IssueLabels labels={detail.labels} /></FactRow>
        <FactRow label="Milestone">{detail.milestone?.url ? <button type="button" className="review-console-detail-link" onClick={() => onOpenExternalUrl(detail.milestone?.url ?? "")}>{detail.milestone.title}<ExternalLink aria-hidden="true" /></button> : <span>{detail.milestone?.title ?? "None"}</span>}</FactRow>
        <div className="review-console-linked-prs"><h4>Linked pull requests <span>{detail.linkedPullRequests.length}</span></h4>{detail.linkedPullRequests.length ? detail.linkedPullRequests.map((pullRequest) => <button type="button" key={pullRequest.number} onClick={() => onOpenExternalUrl(pullRequest.url)}><GitPullRequest /><span>#{pullRequest.number} {pullRequest.title}</span><small>{pullRequest.state}</small></button>) : <p>None</p>}</div>
      </FactsSidebar>
    </div>
  );
});

function IssueAssignees({ assignees, onOpenExternalUrl }: { assignees: GitHubUserSummary[]; onOpenExternalUrl: (url: string) => void }): ReactNode {
  if (!assignees.length) return <span>None</span>;
  return <span className="review-console-assignees">
    {assignees.map((assignee) => assignee.url ? <button type="button" key={assignee.login} onClick={() => onOpenExternalUrl(assignee.url)}>
      {assignee.avatarUrl ? <img src={assignee.avatarUrl} alt="" /> : <UserRound aria-hidden="true" />}
      <span>{assignee.login}</span>
    </button> : <span key={assignee.login}>{assignee.login}</span>)}
  </span>;
}

function IssueLabels({ labels }: { labels: GitHubIssueDetail["labels"] }): ReactNode {
  if (!labels.length) return <span>None</span>;
  return <span className="review-console-issue-labels">
    {labels.map((label) => {
      const color = /^[0-9a-f]{6}$/i.test(label.color) ? `#${label.color}` : null;
      return <span className="github-label-chip review-console-issue-label" key={label.name}>
        {color ? <span className="review-console-issue-label-color" style={{ backgroundColor: color }} aria-hidden="true" /> : null}
        {label.name}
      </span>;
    })}
  </span>;
}

// With submitInFooter the detail footer's Comment button submits this form through formId, so the composer has no button of its own.
const CommentComposer = memo(function CommentComposer({ itemKey, formId, inputRef, draftRef, clearDraftRef, busy, submitInFooter = false, onSubmit }: {
  itemKey: string;
  formId?: string;
  inputRef: React.RefObject<HTMLTextAreaElement | null>;
  draftRef: React.RefObject<{ itemKey: string; value: string }>;
  clearDraftRef: React.RefObject<(() => void) | null>;
  busy: boolean;
  submitInFooter?: boolean;
  onSubmit: (body: string, onSuccess: () => void) => void;
}): ReactNode {
  const inputId = useId();
  const [value, setValue] = useState(() => (draftRef.current.itemKey === itemKey ? draftRef.current.value : ""));

  useEffect(() => {
    const clear = () => setValue("");
    clearDraftRef.current = clear;
    return () => {
      if (clearDraftRef.current === clear) clearDraftRef.current = null;
    };
  }, [clearDraftRef]);

  const handleSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (!value.trim() || busy) return;
    onSubmit(value, () => {
      if (draftRef.current.itemKey === itemKey) {
        draftRef.current = { itemKey, value: "" };
        clearDraftRef.current?.();
      }
    });
  };

  return (
    <form id={formId} className="review-console-composer" aria-label="Add a comment" onSubmit={handleSubmit}>
      <label htmlFor={inputId} className="sr-only">Write a comment</label>
      <textarea
        id={inputId}
        ref={inputRef}
        value={value}
        disabled={busy}
        placeholder="Write a comment"
        onChange={(event) => {
          const nextValue = event.target.value;
          draftRef.current = { itemKey, value: nextValue };
          setValue(nextValue);
        }}
      />
      <div><span>Markdown supported</span>{submitInFooter ? null : <Button type="submit" variant="outline" size="sm" disabled={busy || !value.trim()}>{busy ? <Loader2 className="animate-spin motion-reduce:animate-none" /> : null}Add comment</Button>}</div>
    </form>
  );
});

const PersonHeader = memo(function PersonHeader({ user, date }: { user: GitHubUserSummary; date: string }): ReactNode {
  return <header className="review-console-person">{user.avatarUrl ? <img src={user.avatarUrl} alt="" /> : <span aria-hidden="true"><UserRound /></span>}<div><strong>{user.login}</strong><time dateTime={date}>{formatDateTime(date)}</time></div></header>;
});

const Markdown = memo(function Markdown({ text, repoPath }: { text: string; repoPath: string }): ReactNode {
  return <div className="review-console-markdown"><Suspense fallback={<p>Loading Markdown…</p>}><MarkdownPreview text={text} githubRepoPath={repoPath} /></Suspense></div>;
});

function getStateTone(state: string): StateBadgeTone {
  const normalized = state.toLowerCase();
  if (normalized === "open") return "success";
  if (normalized === "merged") return "info";
  if (normalized === "closed") return "danger";
  return "neutral";
}

function isPassedCheck(check: GitHubCheckDetail): boolean {
  return check.status === "completed" && check.conclusion !== null && ["success", "neutral", "skipped"].includes(check.conclusion);
}

function isActiveCheck(check: GitHubCheckDetail): boolean {
  return check.status !== "completed";
}

function formatListCount(detail: GitHubPullRequestDetail, lists: GitHubPullRequestList[]): string {
  const shown = lists.reduce((sum, list) => sum + detail[list].length, 0);
  const totals = lists.map((list) => detail.incompleteLists?.[list]);
  if (totals.every((total) => total === undefined)) return String(shown);
  if (totals.includes(null)) return `${formatCount(shown)} of more than ${formatCount(shown)}`;
  return `${formatCount(shown)} of ${formatCount(lists.reduce((sum, list) => sum + (detail.incompleteLists?.[list] ?? detail[list].length), 0))}`;
}

function formatReviewState(state: string): string {
  if (state === "approved") return "approved these changes";
  if (state === "changes_requested") return "requested changes";
  if (state === "dismissed") return "had a review dismissed";
  return "reviewed these changes";
}

function formatReviewStatus(status: GitHubPullRequestDetail["reviewStatus"]): string {
  if (status === "changesRequested") return "Changes requested";
  if (status === "reviewRequired") return "Review required";
  if (status === "approved") return "Approved";
  return "No reviews";
}

function formatMergeStatus(status: GitHubPullRequestDetail["mergeStatus"]): string {
  return ({ ready: "Ready to merge", blocked: "Blocked", conflicting: "Conflicts", checking: "Checking", closed: "Closed", merged: "Merged", draft: "Draft" })[status];
}

function getMergeDisabledReason(detail: GitHubPullRequestDetail | null, loadFailed: boolean): string | undefined {
  if (!detail) return loadFailed ? "Mergeability could not load." : "Mergeability is still loading.";
  if (detail.canMerge) return undefined;
  if (detail.mergeStatus === "conflicting") return "GitHub reports merge conflicts.";
  if (detail.mergeStatus === "blocked" && detail.incompleteLists?.checks !== undefined) return "Merge is unavailable because not all checks could be loaded.";
  if (detail.mergeStatus === "blocked" && detail.incompleteLists?.reviews !== undefined) return "Merge is unavailable because not all reviews could be loaded.";
  return `Merge is unavailable while the pull request is ${formatMergeStatus(detail.mergeStatus).toLowerCase()}.`;
}

function mutationLabel(kind: MutationKind): string {
  return kind === "approve" ? "Approving pull request" : kind === "merge" ? "Merging pull request" : "Adding comment";
}

function formatMutationError(message: string, outcomeUnknown: boolean): string {
  return outcomeUnknown ? `${message} GitHub may have accepted the request. Refresh details or check GitHub before trying again.` : message;
}

function capitalize(value: string): string {
  return value ? `${value[0]?.toUpperCase()}${value.slice(1)}` : "Unknown";
}

function createOperationId(kind: MutationKind): string {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `github-${kind}-${suffix}`;
}
