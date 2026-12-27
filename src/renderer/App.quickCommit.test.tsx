// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStatusFile, createSummary, defer, emitRepoChanged, githead, gitOutputCallback, repoPath } from "./AppTestHarness";
import { App } from "./App";
import type { GenerateAndCommitResult, GitCommitAndPushResult } from "../shared/types";

function selectFilesFixture() {
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
    createStatusFile("src/selected.ts", { isUnstaged: true, worktreeStatus: "M" }),
    createStatusFile("docs/other.md", { isUnstaged: true, worktreeStatus: "M" })
  ] }));
}

async function commitAndPush(user: ReturnType<typeof userEvent.setup>) {
  fireEvent.contextMenu(await screen.findByRole("button", { name: /^Quick Commit 1 file/ }));
  await user.click(await screen.findByRole("menuitem", { name: "Quick Commit & Push" }));
}

describe("File Status Quick Commit", () => {
  it("runs from the main button when the message is empty, and keeps a draft typed meanwhile", async () => {
    selectFilesFixture();
    const pending = defer<GenerateAndCommitResult>();
    vi.mocked(githead.generateAndCommit).mockReturnValue(pending.promise);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    await user.click(screen.getByRole("button", { name: "Quick Commit 1 file" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "unstaged", paths: ["src/selected.ts"], operationId: expect.any(String) }));
    expect(screen.getByRole("button", { name: "Generating…" }).hasAttribute("disabled")).toBe(true);
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "My manual draft");
    const request = vi.mocked(githead.generateAndCommit).mock.calls[0]![0];
    act(() => gitOutputCallback?.({ repoPath, runId: request.operationId, action: "quick-commit-committing", stream: "system", text: "Committing selected files", timestamp: new Date().toISOString() }));
    expect(screen.getByRole("button", { name: "Committing…" }).hasAttribute("disabled")).toBe(true);
    await act(async () => pending.resolve({ repoPath, exitCode: 0, stdout: "Committed", stderr: "", generatedMessage: "AI message" }));
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveProperty("value", "My manual draft");
    expect(githead.generateAndCommit).toHaveBeenCalledTimes(1);
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.stageFiles).not.toHaveBeenCalled();
    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it.each(["staged.ts", "unstaged.ts"])("commits every staged file when %s is selected", async (selected) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("other.ts", { isStaged: true, indexStatus: "A" }),
      createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" }),
      createStatusFile("unstaged.ts", { isUnstaged: true, worktreeStatus: "M" })
    ] }));
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: new RegExp(`^(?!un).*\\b${selected}`) }));
    await user.click(screen.getByRole("button", { name: "Quick Commit 2 files" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "staged", paths: ["other.ts", "staged.ts"], operationId: expect.any(String) }));
  });

  it("allows a staged deletion even if the same path is untracked", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("selected.ts", { isStaged: true, indexStatus: "D" }),
      createStatusFile("selected.ts", { isUnstaged: true, indexStatus: "?", worktreeStatus: "?" })
    ] }));
    const user = userEvent.setup();
    render(<App />);
    const staged = await screen.findByRole("listbox", { name: "Staged files" });
    await user.click(within(staged).getByRole("option", { name: /selected.ts/ }));
    await user.click(screen.getByRole("button", { name: "Quick Commit 1 file" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "staged", paths: ["selected.ts"], operationId: expect.any(String) }));
  });

  it("saves a missing identity without retrying the whole index after a staged Quick Commit", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("selected.ts", { isStaged: true, indexStatus: "M" }),
      createStatusFile("other.ts", { isStaged: true, indexStatus: "A" })
    ] }));
    vi.mocked(githead.generateAndCommit).mockResolvedValue({
      repoPath, exitCode: 1, stdout: "", stderr: "Author identity unknown", errorKind: "missing-author-identity", generatedMessage: "Update selected"
    });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Quick Commit 2 files" }));
    const dialog = await screen.findByRole("dialog", { name: "Set Git author identity" });
    await user.type(within(dialog).getByLabelText("Name"), "Taylor");
    await user.type(within(dialog).getByLabelText("Email"), "taylor@example.test");
    await user.click(within(dialog).getByRole("button", { name: "Save identity" }));
    await waitFor(() => expect(githead.saveGitIdentity).toHaveBeenCalledTimes(1));
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.generateAndCommit).toHaveBeenCalledTimes(1);
  });

  // Good test: caught a broken accessible name on the Commit button.
  it("uses the typed message for the staged files", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })] }));
    const user = userEvent.setup();
    render(<App />);
    expect(await screen.findByRole("button", { name: "Quick Commit 1 file" })).toBeTruthy();
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Manual message");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(githead.commitWithRemoteCheck).toHaveBeenCalledWith({ repoPath, message: "Manual message", operationId: expect.any(String) }));
    expect(githead.generateAndCommit).not.toHaveBeenCalled();
  });

  it("does not commit selected unstaged files with a typed message", async () => {
    selectFilesFixture();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Manual message");
    expect(screen.getByRole("button", { name: "Commit" })).toHaveProperty("disabled", true);
  });

  it("does not offer the committed files again before the file list refreshes", async () => {
    const stagedSummary = createSummary({ files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })] });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(stagedSummary);
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Quick Commit 1 file" });
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Manual message");
    const refresh = defer<void>();
    const readStatus = vi.mocked(githead.getRepoStatus).getMockImplementation()!;
    vi.mocked(githead.getRepoStatus).mockImplementation(async (request) => { await refresh.promise; return readStatus(request); });
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveProperty("value", ""));
    expect(screen.queryByRole("button", { name: /Quick Commit 1 file/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Commit 1 file/ })).toHaveProperty("disabled", true);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("next.ts", { isStaged: true, indexStatus: "M" })] }));
    await act(async () => refresh.resolve());
    expect(await screen.findByRole("button", { name: /Quick Commit 1 file/ })).toHaveProperty("disabled", false);
  });

  it("ignores a status read that started before the commit finished", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })] }));
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("button", { name: "Quick Commit 1 file" });
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Manual message");
    const reads = [defer<void>(), defer<void>()];
    const readStatus = vi.mocked(githead.getRepoStatus).getMockImplementation()!;
    let started = 0;
    vi.mocked(githead.getRepoStatus).mockClear();
    vi.mocked(githead.getRepoStatus).mockImplementation(async (request) => { await reads[started++]?.promise; return readStatus(request); });
    emitRepoChanged({ reason: "filesystem" });
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveProperty("value", ""));
    await act(async () => reads[0]!.resolve());
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /Quick Commit 1 file/ })).toBeNull();
    await act(async () => reads[1]!.resolve());
    expect(await screen.findByRole("button", { name: /Quick Commit 1 file/ })).toHaveProperty("disabled", false);
  });

  it("needs a typed message when the list of staged files is incomplete", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })],
      statusTruncation: { shownFileCount: 1, outputLimitBytes: 8 * 1024 * 1024, trackedComplete: false }
    }));
    render(<App />);
    expect(await screen.findByRole("button", { name: "Commit 1 file" })).toHaveProperty("disabled", true);
  });

  it("asks for a message when no AI provider is ready", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })] }));
    const ai = await githead.getAiSettings();
    vi.mocked(githead.getAiSettings).mockResolvedValue({ ...ai, commitMessagePrompt: "" });
    render(<App />);
    expect(await screen.findByRole("button", { name: "Commit 1 file" })).toHaveProperty("disabled", true);
    expect(screen.getByRole("textbox", { name: "Commit message" }).getAttribute("placeholder")).toBe("Summarize staged changes...");
  });

  it("commits only the selected files still visible under the filter", async () => {
    selectFilesFixture();
    const user = userEvent.setup();
    render(<App />);
    const file = await screen.findByRole("option", { name: /src\/selected.ts/ });
    fireEvent.click(file);
    fireEvent.keyDown(file, { key: "a", ctrlKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "src/" } });
    await user.click(screen.getByRole("button", { name: "Quick Commit 1 file" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "unstaged", paths: ["src/selected.ts"], operationId: expect.any(String) }));
  });

  it("retains the generated message separately when committing fails", async () => {
    selectFilesFixture();
    vi.mocked(githead.generateAndCommit).mockResolvedValue({ repoPath, exitCode: 1, stdout: "", stderr: "Selected files changed", generatedMessage: "Generated recovery message" });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    await user.click(screen.getByRole("button", { name: "Quick Commit 1 file" }));
    expect(within(await screen.findByRole("status", { name: "Generated commit message suggestion" })).getByText("Generated recovery message")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveProperty("value", "");
  });

  it("keeps Push as the primary action for a clean repository", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [], upstream: "origin/main", ahead: 2, behind: 0 }));
    render(<App />);
    expect(await within(await screen.findByRole("region", { name: "Commit staged files" })).findByRole("button", { name: "Push 2 commits" })).toBeTruthy();
  });

  describe("Quick Commit & Push", () => {
    const pushRequest = { repoPath, side: "unstaged", paths: ["src/selected.ts"], push: true, operationId: expect.any(String) };

    function failedPush(details: Partial<GitCommitAndPushResult>): GenerateAndCommitResult {
      const failure = { repoPath, exitCode: 1, stdout: "", stderr: "The push failed." };
      return {
        ...failure,
        generatedMessage: "AI message",
        commitAndPush: {
          ...failure, outcome: "push-failed", commitCreated: true, branchName: "main", ahead: 0, behind: 0,
          previousHeadOid: "a".repeat(40), headOid: "b".repeat(40), canUndoCommit: true, ...details
        }
      };
    }

    it("pushes from the right-click menu and shows the push progress", async () => {
      selectFilesFixture();
      const pending = defer<GenerateAndCommitResult>();
      vi.mocked(githead.generateAndCommit).mockReturnValue(pending.promise);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith(pushRequest));
      const request = vi.mocked(githead.generateAndCommit).mock.calls[0]![0];
      act(() => gitOutputCallback?.({ repoPath, runId: request.operationId, action: "quick-commit-pushing", stream: "system", text: "Pushing the branch", timestamp: new Date().toISOString() }));
      expect(screen.getByRole("button", { name: "Pushing…" }).hasAttribute("disabled")).toBe(true);
      await act(async () => pending.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "AI message" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    // Good test: caught a Push switch that did nothing.
    it.each([
      { name: "a detached HEAD", summary: { branch: null } },
      { name: "a branch behind its upstream", summary: { upstream: "origin/main", ahead: 0, behind: 2 } },
      { name: "a repository without commits", summary: { hasHead: false } },
      { name: "a repository without remotes", summary: { upstream: null, ahead: null, behind: null, remotes: [] } }
    ])("is disabled for $name while Quick Commit stays available", async ({ summary }) => {
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
        ...summary, files: [createStatusFile("src/selected.ts", { isUnstaged: true, worktreeStatus: "M" })]
      }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      const button = screen.getByRole("button", { name: "Quick Commit 1 file" });
      expect(button).toHaveProperty("disabled", false);
      fireEvent.contextMenu(button);
      expect((await screen.findByRole("menuitem", { name: "Quick Commit & Push" })).getAttribute("data-disabled")).not.toBeNull();
    });

    it("clears the earlier alert on retry and the saved message once it commits", async () => {
      selectFilesFixture();
      const retry = defer<GenerateAndCommitResult>();
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({ outcome: "remote-ahead", commitCreated: false, canUndoCommit: false }))
        .mockReturnValueOnce(retry.promise);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      await screen.findByRole("alert");
      await commitAndPush(user);
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => retry.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "AI message" }));
      expect(screen.queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
    });

    // Good test: caught a commit that never stopped waiting for the new file list.
    it("keeps the undo for an unpushed commit when a later attempt creates no commit", async () => {
      selectFilesFixture();
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({}))
        .mockResolvedValueOnce({ repoPath, exitCode: 1, stdout: "", stderr: "The AI provider failed." })
        .mockResolvedValueOnce(failedPush({ outcome: "diverged", commitCreated: false, canUndoCommit: false, stderr: "The branches have diverged." }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      for (const attempt of [1, 2, 3]) {
        await commitAndPush(user);
        await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(attempt));
        expect(await screen.findByRole("button", { name: "Undo commit" })).toBeTruthy();
      }
      expect(await screen.findByText("The branches have diverged.", { selector: "[role=alert] p" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Undo commit" })).toBeTruthy();
    });

    it("keeps the message of a failed attempt after committing other files", async () => {
      selectFilesFixture();
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({ outcome: "commit-failed", commitCreated: false, canUndoCommit: false }))
        .mockResolvedValueOnce({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "Other message" });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      await screen.findByRole("status", { name: "Generated commit message suggestion" });
      await user.click(screen.getByRole("option", { name: /docs\/other.md/ }));
      await commitAndPush(user);
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
      expect(within(screen.getByRole("status", { name: "Generated commit message suggestion" })).getByText("AI message")).toBeTruthy();
    });

    it("asks to publish a branch without an upstream before generating", async () => {
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
        upstream: null, ahead: null, behind: null,
        remotes: [{ name: "origin", url: "https://example.test/repo.git", direction: "push" }],
        files: [createStatusFile("src/selected.ts", { isUnstaged: true, worktreeStatus: "M" })]
      }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      expect(await screen.findByRole("dialog", { name: "Publish branch" })).toBeTruthy();
      expect(githead.generateAndCommit).not.toHaveBeenCalled();
    });

    it("offers undo without a retry suggestion when only the push fails", async () => {
      selectFilesFixture();
      vi.mocked(githead.generateAndCommit).mockResolvedValue(failedPush({}));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      await user.click(await screen.findByRole("button", { name: "Undo commit" }));
      await waitFor(() => expect(githead.undoCommitAndKeepStaged).toHaveBeenCalledWith({
        repoPath, branchName: "main", expectedHeadOid: "b".repeat(40), previousHeadOid: "a".repeat(40), operationId: expect.any(String)
      }));
      expect(screen.queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
    });

    it("keeps the message and explains the failure when no commit was created", async () => {
      selectFilesFixture();
      vi.mocked(githead.generateAndCommit).mockResolvedValue(failedPush({
        outcome: "remote-ahead", commitCreated: false, canUndoCommit: false, stderr: "The remote branch has 1 new commit. No commit was created."
      }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await commitAndPush(user);
      expect((await screen.findByRole("alert")).textContent).toContain("No commit was created");
      expect(within(screen.getByRole("status", { name: "Generated commit message suggestion" })).getByText("AI message")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Undo commit" })).toBeNull();
    });
  });
});
