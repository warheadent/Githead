// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  chooseSwitcherOption, createCommit, createCommitDetails, createGitHubSummary, createRepositoryOperationState, createRunResult, createStatusFile,
  createSummary, defer,
  emitRepoChanged, flushRendererAsync, githead, openWorkspaceView, repoPath, repositoryRecents, waitForRepositoryWorkspace
} from "./AppTestHarness";
import { App } from "./App";
import type { GitHubIssue, GitHubOperationResult, GitOperationResult, GitWorktree, RepositoryGroup } from "../shared/types";

const head = createCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", refs: [{ kind: "branch", name: "main" }], subject: "HEAD commit" });

function mockHistory(): void {
  vi.mocked(githead.getCommitHistory).mockResolvedValue([head]);
  vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(head.hash));
}

async function openCommitDialog(user: ReturnType<typeof userEvent.setup>, item: RegExp): Promise<void> {
  await user.click(screen.getByRole("tab", { name: /^History$/ }));
  fireEvent.contextMenu(await screen.findByRole("option", { name: /HEAD commit/ }));
  await user.click(await screen.findByRole("menuitem", { name: item }));
}

/** Starts a fetch that the test ends, as an automatic fetch would run behind an open dialog. */
async function startBackgroundFetch(): Promise<{ finish: () => Promise<void> }> {
  const pending = defer<Awaited<ReturnType<typeof githead.runGitAction>>>();
  vi.mocked(githead.runGitAction).mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole("button", { name: /^Fetch/, hidden: true }));
  await waitFor(() => expect(githead.runGitAction).toHaveBeenCalledOnce());
  return {
    finish: () => act(async () => { pending.resolve(createRunResult("fetch")); await pending.promise; })
  };
}

describe("dialogs beside an operation they did not start", { timeout: 20_000 }, () => {
  it("closes the Reset dialog without cancelling a running message generation", async () => {
    const user = userEvent.setup();
    mockHistory();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/a.ts", { indexStatus: "M", isStaged: true })]
    }));
    const generation = defer<GitOperationResult>();
    vi.mocked(githead.generateCommitMessage).mockReturnValueOnce(generation.promise);
    render(<App />);
    await screen.findByRole("option", { name: /src\/a\.ts/ });
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(githead.generateCommitMessage).toHaveBeenCalledOnce());

    await openCommitDialog(user, /Reset current branch to this commit/);
    const dialog = await screen.findByRole("dialog", { name: /Reset/ });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));

    await waitFor(() => expect(screen.queryByRole("dialog", { name: /Reset/ })).toBeNull());
    expect(githead.cancelGitOperation).not.toHaveBeenCalled();
    await act(async () => { generation.resolve({ repoPath, exitCode: 0, stdout: "feat: message", stderr: "" }); });
  });

  it("closes the Tag dialog and explains a blocked submit while a fetch runs", async () => {
    const user = userEvent.setup();
    mockHistory();
    render(<App />);
    await waitForRepositoryWorkspace();
    await openCommitDialog(user, /tag/i);
    const dialog = await screen.findByRole("dialog", { name: /tag/i });
    await user.type(within(dialog).getByLabelText("Tag name"), "v1");
    const fetch = await startBackgroundFetch();

    await user.click(within(dialog).getByRole("button", { name: "Create tag" }));
    expect((await within(dialog).findByRole("alert")).textContent).toContain("Wait for the current operation to finish");
    expect(githead.createTag).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /tag/i })).toBeNull());
    expect(githead.cancelGitOperation).not.toHaveBeenCalled();
    await fetch.finish();
  });

  it.each([
    ["Amend", /Amend last commit/, "Amend last commit", "Amend last commit"],
    ["Cherry-pick", /Cherry-pick/, /cherry-pick/i, /cherry-pick/i]
  ])("keeps the %s dialog usable while a fetch runs", async (_name, item, title, action) => {
    const user = userEvent.setup();
    mockHistory();
    const settings = await githead.getAppSettings();
    vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, gitBehaviors: { ...settings.gitBehaviors, allowCherryPickingContainedCommits: true } });
    render(<App />);
    await waitForRepositoryWorkspace();
    await openCommitDialog(user, item);
    const dialog = await screen.findByRole("dialog", { name: title });
    await waitFor(() => expect(dialog.getAttribute("aria-busy")).toBe("false"));
    const fetch = await startBackgroundFetch();

    expect(dialog.getAttribute("aria-busy")).toBe("false");
    for (const button of within(dialog).queryAllByRole("button", { name: action })) expect(button).toHaveProperty("disabled", true);
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: title })).toBeNull());
    expect(githead.cancelGitOperation).not.toHaveBeenCalled();
    await fetch.finish();
  });

  it("does not present an automatic fetch as a recovery action, and keeps the conflict editor usable", async () => {
    const user = userEvent.setup();
    const settings = await githead.getAppSettings();
    vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, autoFetchIntervalMinutes: 1 / 300 });
    vi.mocked(githead.getRepoTrust).mockResolvedValue({ trusted: true });
    const pendingFetch = defer<Awaited<ReturnType<typeof githead.runGitAction>>>();
    vi.mocked(githead.runGitAction).mockReturnValue(pendingFetch.promise);
    const operationState = createRepositoryOperationState("merge");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("conflict.txt", { indexStatus: "U", worktreeStatus: "U", isStaged: true, isUnstaged: true, isConflicted: true })],
      operationState
    }));
    vi.mocked(githead.getConflictResolution).mockResolvedValue({
      outcome: "ready", path: "conflict.txt", state: operationState, baseText: "base\n", currentText: "current\n", incomingText: "incoming\n",
      workingText: "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n", workingHash: "working-hash", message: "Choose a result."
    });
    render(<App />);
    await waitForRepositoryWorkspace();
    const banner = await screen.findByRole("region", { name: /recovery guide/ });
    await waitFor(() => expect(githead.runGitAction).toHaveBeenCalledOnce());
    expect(banner.getAttribute("aria-busy")).toBe("false");
    expect(within(banner).queryByRole("button", { name: "Cancel command" })).toBeNull();
    expect(within(banner).getByRole("button", { name: /^Abort/ })).toHaveProperty("disabled", true);

    await user.click(within(banner).getByRole("button", { name: "Resolve conflict" }));
    const dialog = await screen.findByRole("dialog", { name: "Resolve conflict.txt" });
    await user.click(await within(dialog).findByRole("button", { name: "Use current" }));
    expect(within(dialog).getByRole("button", { name: "Save and stage" })).toHaveProperty("disabled", true);
    await act(async () => { pendingFetch.resolve(createRunResult("fetch")); });
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Save and stage" })).toHaveProperty("disabled", false));
  });

  it("does not present a background fetch as the creation or removal of a worktree", async () => {
    const user = userEvent.setup();
    const worktree = (path: string, branch: string, isMain: boolean): GitWorktree => ({
      path, head: null, branch, isMain, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null
    });
    const group: RepositoryGroup = {
      id: "repo", kind: "git", anchorPath: repoPath, lastUsedPath: repoPath, recentPaths: [repoPath], commonDir: `${repoPath}\\.git`,
      worktrees: [worktree(repoPath, "main", true)], error: ""
    };
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([group]);
    render(<App />);
    await waitForRepositoryWorkspace();
    await chooseSwitcherOption(/^Add worktree/, user);
    const dialog = await screen.findByRole("dialog", { name: "Add worktree" });
    const fetch = await startBackgroundFetch();

    expect(within(dialog).queryByText("Creating worktree...")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add worktree" })).toBeNull());
    expect(githead.cancelGitOperation).not.toHaveBeenCalled();
    await fetch.finish();
  });

  it("drops a cherry-pick dialog when another repository opens", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Other";
    const picker = defer<string | null>();
    mockHistory();
    vi.mocked(githead.chooseRepo).mockReturnValue(picker.promise);
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (path) => createSummary({ repoPath: path, currentTag: null }));
    const settings = await githead.getAppSettings();
    vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, gitBehaviors: { ...settings.gitBehaviors, allowCherryPickingContainedCommits: true } });
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.keyboard("{Control>}o{/Control}");
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await openCommitDialog(user, /Cherry-pick/);
    expect(await screen.findByRole("dialog", { name: /cherry-pick/i })).toBeTruthy();

    await act(async () => { picker.resolve(otherRepo); });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /cherry-pick/i })).toBeNull());
  });
});

describe("work that arrives during an operation", { timeout: 20_000 }, () => {
  it("refreshes the changed files after a message generation ends", async () => {
    const user = userEvent.setup();
    const staged = createStatusFile("src/a.ts", { indexStatus: "M", isStaged: true });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [staged] }));
    const generation = defer<GitOperationResult>();
    vi.mocked(githead.generateCommitMessage).mockReturnValueOnce(generation.promise);
    render(<App />);
    await screen.findByRole("option", { name: /src\/a\.ts/ });
    await user.click(screen.getByRole("button", { name: "Generate" }));
    await waitFor(() => expect(githead.generateCommitMessage).toHaveBeenCalledOnce());

    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [staged, createStatusFile("src/outside.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    act(() => emitRepoChanged({ reason: "filesystem" }));
    await flushRendererAsync();
    expect(screen.queryByRole("option", { name: /src\/outside\.ts/ })).toBeNull();

    await act(async () => { generation.resolve({ repoPath, exitCode: 0, stdout: "feat: message", stderr: "" }); });
    expect(await screen.findByRole("option", { name: /src\/outside\.ts/ })).toBeTruthy();
  });
});

describe("issue creation that was closed before its result", { timeout: 20_000 }, () => {
  async function submitAndClose(user: ReturnType<typeof userEvent.setup>) {
    const creation = defer<GitHubOperationResult<GitHubIssue>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createGitHubSummary());
    vi.mocked(githead.getGitHubIssues).mockResolvedValue({ ok: true, data: { items: [], page: 1, nextPage: null, totalCount: 0 }, rateLimit: null });
    vi.mocked(githead.createGitHubIssue).mockReturnValueOnce(creation.promise as ReturnType<typeof githead.createGitHubIssue>);
    render(<App />);
    await openWorkspaceView("Issues", user);
    await user.click(await screen.findByRole("button", { name: "New issue" }));
    const dialog = screen.getByRole("dialog", { name: "New issue" });
    await user.type(within(dialog).getByLabelText("Title"), "Possibly created");
    await user.click(within(dialog).getByRole("button", { name: "Create issue" }));
    await waitFor(() => expect(githead.createGitHubIssue).toHaveBeenCalledOnce());
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "New issue" })).toBeNull());
    return creation;
  }

  it("asks to check GitHub before another attempt", async () => {
    const user = userEvent.setup();
    const creation = await submitAndClose(user);
    await act(async () => { creation.resolve({ ok: false, error: { kind: "timeout", message: "Cancelled.", retryable: false, retryAfterAt: null, outcomeUnknown: true, source: "combined", rateLimit: null } }); });

    await user.click(screen.getByRole("button", { name: "New issue" }));
    const dialog = screen.getByRole("dialog", { name: "New issue" });
    expect(await within(dialog).findByText(/A previous creation may have reached GitHub/)).toBeTruthy();
    await user.type(within(dialog).getByLabelText("Title"), "Again");
    expect(within(dialog).getByRole("button", { name: "Create issue" })).toHaveProperty("disabled", true);
    await user.click(within(dialog).getByRole("button", { name: "Open issues" }));
    expect(within(dialog).getByRole("button", { name: "Create issue" })).toHaveProperty("disabled", false);
  });

  it("refreshes the list when GitHub had created the issue", async () => {
    const user = userEvent.setup();
    const creation = await submitAndClose(user);
    const loads = vi.mocked(githead.getGitHubIssues).mock.calls.length;
    await act(async () => { creation.resolve({ ok: true, data: {} as GitHubIssue, rateLimit: null }); });
    await waitFor(() => expect(vi.mocked(githead.getGitHubIssues).mock.calls.length).toBeGreaterThan(loads));

    await user.click(screen.getByRole("button", { name: "New issue" }));
    expect(within(screen.getByRole("dialog", { name: "New issue" })).queryByText(/A previous creation may have reached GitHub/)).toBeNull();
  });
});
