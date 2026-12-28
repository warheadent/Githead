// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createCommit, createCommitDetails, createCommitResult, createStatusFile, createSummary, defer, githead, repoPath, waitForRepositoryWorkspace
} from "./AppTestHarness";
import { App } from "./App";
import type { GitAmendResult, GitCommitAndPushResult } from "../shared/types";

const staged = createSummary({
  upstream: "origin/main",
  files: [createStatusFile("src/a.ts", { indexStatus: "M", isStaged: true })]
});

async function renderComposer(user: ReturnType<typeof userEvent.setup>, message: string): Promise<HTMLTextAreaElement> {
  vi.mocked(githead.getRepoSummary).mockResolvedValue(staged);
  render(<App />);
  await screen.findByRole("option", { name: /src\/a\.ts/ });
  const composer = screen.getByRole("textbox", { name: "Commit message" }) as HTMLTextAreaElement;
  await user.type(composer, message);
  return composer;
}

async function saveIdentity(user: ReturnType<typeof userEvent.setup>, action: string): Promise<void> {
  const dialog = await screen.findByRole("dialog", { name: "Set Git author identity" });
  await user.type(within(dialog).getByLabelText("Name"), "Ada");
  await user.type(within(dialog).getByLabelText("Email"), "ada@example.test");
  await user.click(within(dialog).getByRole("button", { name: action }));
}

describe("commit message box during a commit", { timeout: 20_000 }, () => {
  it("keeps text typed for the next commit", async () => {
    const user = userEvent.setup();
    const commit = defer<Awaited<ReturnType<typeof githead.commitWithRemoteCheck>>>();
    vi.mocked(githead.commitWithRemoteCheck).mockReturnValueOnce(commit.promise);
    const composer = await renderComposer(user, "fix: first");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(githead.commitWithRemoteCheck).toHaveBeenCalledOnce());

    fireEvent.change(composer, { target: { value: "feat: second" } });
    await act(async () => { commit.resolve(createCommitResult()); });
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledTimes(2));
    expect(composer.value).toBe("feat: second");
  });
});

describe("a commit that was cancelled after Git created it", { timeout: 20_000 }, () => {
  it("empties the message box and says that the commit exists", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({ interruptedCommit: "created", stderr: "Command was cancelled." }));
    const composer = await renderComposer(user, "fix: slow hook");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    expect(await screen.findByText(/The commit was created, but it was stopped before Git finished/)).toBeTruthy();
    expect(composer.value).toBe("");
  });
});

describe("retry after the Git identity prompt", { timeout: 20_000 }, () => {
  it("repeats an amend as an amend", async () => {
    const user = userEvent.setup();
    const head = createCommit({ hash: "a".repeat(40), refs: [{ kind: "branch", name: "main" }], subject: "HEAD commit" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(staged);
    vi.mocked(githead.getCommitHistory).mockResolvedValue([head]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(head.hash));
    vi.mocked(githead.getAmendPreview).mockImplementation(async (request) => ({
      outcome: "ready",
      message: "Review and confirm the amend.",
      preview: {
        repoPath, repositoryId: "repository", snapshotId: "snapshot", source: request.source, mode: "message-only", defaultMode: "message-only",
        currentBranch: "main", headOid: head.hash, shortHeadOid: "aaaaaaa", subject: "HEAD commit", message: "old message",
        authorName: "Ada", authorEmail: "ada@example.test", commitDate: "2026-08-09T00:00:00Z", stagedFiles: [], indexFingerprint: "index",
        upstream: "origin/main", publication: "local-ahead", publishedRefs: [], blockingReasons: [], recoveryPoints: []
      }
    }));
    const result: GitAmendResult = {
      repoPath, exitCode: 0, stdout: "", stderr: "", outcome: "completed", message: "The last commit was amended. No push was started.",
      previousHeadOid: head.hash, headOid: "b".repeat(40), recoveryRef: null
    };
    vi.mocked(githead.amendLastCommit)
      .mockResolvedValueOnce({ ...result, exitCode: 1, outcome: "failed", message: "Git needs an author name.", amendErrorKind: "missing-author-identity" })
      .mockResolvedValueOnce(result);

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /HEAD commit/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Amend last commit…" }));
    const dialog = await screen.findByRole("dialog", { name: "Amend last commit" });
    fireEvent.change(await within(dialog).findByLabelText("Commit message"), { target: { value: "new message" } });
    await user.click(screen.getByRole("button", { name: "Amend last commit" }));
    await saveIdentity(user, "Save and retry amend");

    await waitFor(() => expect(githead.amendLastCommit).toHaveBeenCalledTimes(2));
    expect(vi.mocked(githead.amendLastCommit).mock.calls[1]![0]).toMatchObject({ message: "new message", expectedSnapshotId: "snapshot" });
    expect(await screen.findByText("The last commit was amended. No push was started.")).toBeTruthy();
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.commitChanges).not.toHaveBeenCalled();
  });

  it("repeats Commit & Push with its push, and shows no failure from the first attempt", async () => {
    const user = userEvent.setup();
    const failed: GitCommitAndPushResult = {
      repoPath, exitCode: 1, stdout: "", stderr: "Author identity unknown", errorKind: "missing-author-identity", commitTargetId: "reviewed-target",
      outcome: "commit-failed",
      commitCreated: false, canUndoCommit: false, branchName: "main", ahead: 0, behind: 0, previousHeadOid: "a".repeat(40), headOid: null
    };
    const pushed: GitCommitAndPushResult = {
      repoPath, exitCode: 0, stdout: "", stderr: "", outcome: "pushed",
      commitCreated: true, canUndoCommit: false, branchName: "main", ahead: 0, behind: 0, previousHeadOid: "a".repeat(40), headOid: "b".repeat(40),
      push: { branchSucceeded: true, partialSuccess: false, remoteName: "origin", tagPushBehavior: "none", tagOutcome: "not-started" }
    };
    vi.mocked(githead.commitAndPush).mockResolvedValueOnce(failed).mockResolvedValueOnce(pushed);
    const composer = await renderComposer(user, "feat: publish");
    fireEvent.contextMenu(screen.getByRole("button", { name: "Commit 1 file" }));
    await user.click(await screen.findByRole("menuitem", { name: /push/i }));
    await saveIdentity(user, "Save and retry commit and push");

    await waitFor(() => expect(githead.commitAndPush).toHaveBeenCalledTimes(2));
    expect(vi.mocked(githead.commitAndPush).mock.calls.map(([request]) => request.expectedTargetId)).toEqual([undefined, "reviewed-target"]);
    await waitFor(() => expect(composer.value).toBe(""));
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(screen.queryByText(/Author identity unknown/)).toBeNull();
  });

  it("does not repeat a commit that Githead cannot identify", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({ exitCode: 1, stderr: "Author identity unknown", errorKind: "missing-author-identity" }));
    const composer = await renderComposer(user, "fix: first");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await saveIdentity(user, "Save identity");

    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Set Git author identity" })).toBeNull());
    expect(githead.commitWithRemoteCheck).toHaveBeenCalledOnce();
    expect(composer.value).toBe("fix: first");
  });
});

describe("saving repository actions", { timeout: 20_000 }, () => {
  it("saves an edit made while the trust check was running", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("button", { name: "Repository actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Manage repository actions…" }));
    await user.click(screen.getByRole("button", { name: "Add action" }));
    await user.type(screen.getByLabelText("Name"), "Build");
    await user.type(screen.getByLabelText("Command"), "make");

    const trust = defer<{ trusted: boolean }>();
    vi.mocked(githead.getRepoTrust).mockReturnValueOnce(trust.promise);
    fireEvent.click(screen.getByRole("button", { name: "Save Shared" }));
    fireEvent.change(screen.getByLabelText("Command"), { target: { value: "make all" } });
    await act(async () => { trust.resolve({ trusted: true }); });

    await waitFor(() => expect(githead.saveConfiguredActions).toHaveBeenCalledOnce());
    expect(vi.mocked(githead.saveConfiguredActions).mock.calls[0]![0].actions).toMatchObject([{ name: "Build", command: "make all" }]);
    expect(screen.getByLabelText("Command")).toHaveProperty("value", "make all");
  });
});
