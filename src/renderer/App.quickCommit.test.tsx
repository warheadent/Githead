// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStatusFile, createSummary, defer, githead, gitOutputCallback, repoPath } from "./AppTestHarness";
import { App } from "./App";
import type { GenerateAndCommitResult, GitBehaviorSettings, GitCommitAndPushResult } from "../shared/types";

function selectFilesFixture() {
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
    createStatusFile("src/selected.ts", { isUnstaged: true, worktreeStatus: "M" }),
    createStatusFile("docs/other.md", { isUnstaged: true, worktreeStatus: "M" })
  ] }));
}

async function useGitBehaviors(gitBehaviors: Partial<GitBehaviorSettings>) {
  const settings = await githead.getAppSettings();
  vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, gitBehaviors: { ...settings.gitBehaviors, ...gitBehaviors } });
}

const useQuickDefault = () => useGitBehaviors({ defaultCommitAction: "quick-commit" });

describe("File Status Quick Commit", { timeout: 15_000 }, () => {
  it("runs from the compose menu, displays progress, and preserves the manual draft", async () => {
    selectFilesFixture();
    const pending = defer<GenerateAndCommitResult>();
    vi.mocked(githead.generateAndCommit).mockReturnValue(pending.promise);
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "My manual draft");
    expect(screen.getByRole("button", { name: "Commit" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Quick Commit" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "unstaged", paths: ["src/selected.ts"], operationId: expect.any(String) }));
    expect(screen.getByRole("button", { name: "Generating…" }).hasAttribute("disabled")).toBe(true);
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

  it("swaps Quick Commit onto the button and Commit into the menu", async () => {
    selectFilesFixture();
    await useQuickDefault();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    expect(screen.getByRole("button", { name: "Quick Commit" }).hasAttribute("disabled")).toBe(false);
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    expect(await screen.findByRole("menuitem", { name: "Commit" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "Quick Commit" })).toBeNull();
    await user.keyboard("{Escape}");
    await user.click(screen.getByRole("button", { name: "Quick Commit" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(1));
  });

  it.each(["staged", "unstaged"] as const)("quick commits a %s selection with other files staged", async (side) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("other.ts", { isStaged: true, indexStatus: "A" }),
      createStatusFile("selected.ts", side === "staged" ? { isStaged: true, indexStatus: "M" } : { isUnstaged: true, worktreeStatus: "M" })
    ] }));
    await useQuickDefault();
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /selected.ts/ }));
    const button = screen.getByRole("button", { name: "Quick Commit" });
    expect(button).toHaveProperty("disabled", false);
    await user.click(button);
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side, paths: ["selected.ts"], operationId: expect.any(String) }));
  });

  it("allows a staged deletion even if the same path is untracked", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("selected.ts", { isStaged: true, indexStatus: "D" }),
      createStatusFile("selected.ts", { isUnstaged: true, indexStatus: "?", worktreeStatus: "?" })
    ] }));
    await useQuickDefault();
    const user = userEvent.setup();
    render(<App />);
    const staged = await screen.findByRole("listbox", { name: "Staged files" });
    await user.click(within(staged).getByRole("option", { name: /selected.ts/ }));
    expect(screen.getByRole("button", { name: "Quick Commit" })).toHaveProperty("disabled", false);
    await user.click(screen.getByRole("button", { name: "Quick Commit" }));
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
    await user.click(await screen.findByRole("option", { name: /selected.ts/ }));
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Quick Commit" }));
    const dialog = await screen.findByRole("dialog", { name: "Set Git author identity" });
    await user.type(within(dialog).getByLabelText("Name"), "Taylor");
    await user.type(within(dialog).getByLabelText("Email"), "taylor@example.test");
    await user.click(within(dialog).getByRole("button", { name: "Save identity" }));
    await waitFor(() => expect(githead.saveGitIdentity).toHaveBeenCalledTimes(1));
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.generateAndCommit).toHaveBeenCalledTimes(1);
  });

  it("keeps normal Commit usable in the menu without a file selection", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" })] }));
    await useQuickDefault();
    const user = userEvent.setup();
    render(<App />);
    await screen.findByRole("option", { name: /staged.ts/ });
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Manual message");
    expect(screen.getByRole("button", { name: "Quick Commit" }).hasAttribute("disabled")).toBe(true);
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit" }));
    await waitFor(() => expect(githead.commitWithRemoteCheck).toHaveBeenCalledWith({ repoPath, message: "Manual message", operationId: expect.any(String) }));
    expect(githead.generateAndCommit).not.toHaveBeenCalled();
  });

  it("commits only the selected files still visible under the filter", async () => {
    selectFilesFixture();
    await useQuickDefault();
    const user = userEvent.setup();
    render(<App />);
    const file = await screen.findByRole("option", { name: /src\/selected.ts/ });
    fireEvent.click(file);
    fireEvent.keyDown(file, { key: "a", ctrlKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "src/" } });
    await user.click(screen.getByRole("button", { name: "Quick Commit" }));
    await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "unstaged", paths: ["src/selected.ts"], operationId: expect.any(String) }));
  });

  it("retains the generated message separately when committing fails", async () => {
    selectFilesFixture();
    await useQuickDefault();
    vi.mocked(githead.generateAndCommit).mockResolvedValue({ repoPath, exitCode: 1, stdout: "", stderr: "Selected files changed", generatedMessage: "Generated recovery message" });
    const user = userEvent.setup();
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
    await user.type(screen.getByRole("textbox", { name: "Commit message" }), "Keep this draft");
    await user.click(screen.getByRole("button", { name: "Quick Commit" }));
    expect(within(await screen.findByRole("status", { name: "Generated commit message suggestion" })).getByText("Generated recovery message")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Commit message" })).toHaveProperty("value", "Keep this draft");
  });

  it("keeps Push as the primary action for a clean repository", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [], upstream: "origin/main", ahead: 2, behind: 0 }));
    await useQuickDefault();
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

    it("pushes from the main button and shows the push progress", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      const pending = defer<GenerateAndCommitResult>();
      vi.mocked(githead.generateAndCommit).mockReturnValue(pending.promise);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      expect(screen.queryByRole("button", { name: "Quick Commit" })).toBeNull();
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith(pushRequest));
      const request = vi.mocked(githead.generateAndCommit).mock.calls[0]![0];
      act(() => gitOutputCallback?.({ repoPath, runId: request.operationId, action: "quick-commit-pushing", stream: "system", text: "Pushing the branch", timestamp: new Date().toISOString() }));
      expect(screen.getByRole("button", { name: "Pushing…" }).hasAttribute("disabled")).toBe(true);
      await act(async () => pending.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "AI message" }));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("is in the menu beside Quick Commit when Commit is the main button", async () => {
      selectFilesFixture();
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "More commit actions" }));
      expect(await screen.findByRole("menuitem", { name: "Quick Commit" })).toBeTruthy();
      await user.click(screen.getByRole("menuitem", { name: "Quick Commit & Push" }));
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith(pushRequest));
    });

    it("keeps Commit and a local-only Quick Commit in the menu when it is the main button", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "More commit actions" }));
      expect(await screen.findByRole("menuitem", { name: "Commit" })).toBeTruthy();
      expect(screen.queryByRole("menuitem", { name: "Quick Commit & Push" })).toBeNull();
      await user.click(screen.getByRole("menuitem", { name: "Quick Commit" }));
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledWith({ repoPath, side: "unstaged", paths: ["src/selected.ts"], operationId: expect.any(String) }));
    });

    it.each([
      { name: "a detached HEAD", summary: { branch: null } },
      { name: "a branch behind its upstream", summary: { upstream: "origin/main", ahead: 0, behind: 2 } },
      { name: "a repository without commits", summary: { hasHead: false } },
      { name: "a repository without remotes", summary: { upstream: null, ahead: null, behind: null, remotes: [] } }
    ])("is disabled for $name while Quick Commit stays available", async ({ summary }) => {
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
        ...summary, files: [createStatusFile("src/selected.ts", { isUnstaged: true, worktreeStatus: "M" })]
      }));
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      expect(screen.getByRole("button", { name: "Quick Commit & Push" })).toHaveProperty("disabled", true);
      await user.click(screen.getByRole("button", { name: "More commit actions" }));
      expect((await screen.findByRole("menuitem", { name: "Quick Commit" })).getAttribute("data-disabled")).toBeNull();
    });

    it("clears the earlier alert on retry and the saved message once it commits", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      const retry = defer<GenerateAndCommitResult>();
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({ outcome: "remote-ahead", commitCreated: false, canUndoCommit: false }))
        .mockReturnValueOnce(retry.promise);
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      await screen.findByRole("alert");
      await user.click(screen.getByRole("button", { name: /^Quick Commit & Push/ }));
      await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("alert")).toBeNull();
      await act(async () => retry.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "AI message" }));
      expect(screen.queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
    });

    it("keeps the undo for an unpushed commit when a later attempt creates no commit", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({}))
        .mockResolvedValueOnce({ repoPath, exitCode: 1, stdout: "", stderr: "The AI provider failed." })
        .mockResolvedValueOnce(failedPush({ outcome: "diverged", commitCreated: false, canUndoCommit: false, stderr: "The branches have diverged." }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      for (const attempt of [1, 2, 3]) {
        await user.click(await screen.findByRole("button", { name: /^Quick Commit & Push/ }));
        await waitFor(() => expect(githead.generateAndCommit).toHaveBeenCalledTimes(attempt));
        expect(await screen.findByRole("button", { name: "Undo commit" })).toBeTruthy();
      }
      expect(await screen.findByText("The branches have diverged.", { selector: "[role=alert] p" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "Undo commit" })).toBeTruthy();
    });

    it("keeps the message of a failed attempt after committing other files", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      vi.mocked(githead.generateAndCommit)
        .mockResolvedValueOnce(failedPush({ outcome: "commit-failed", commitCreated: false, canUndoCommit: false }))
        .mockResolvedValueOnce({ repoPath, exitCode: 0, stdout: "", stderr: "", generatedMessage: "Other message" });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      await screen.findByRole("status", { name: "Generated commit message suggestion" });
      await user.click(screen.getByRole("option", { name: /docs\/other.md/ }));
      await user.click(screen.getByRole("button", { name: /^Quick Commit & Push/ }));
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
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      expect(await screen.findByRole("dialog", { name: "Publish branch" })).toBeTruthy();
      expect(githead.generateAndCommit).not.toHaveBeenCalled();
    });

    it("offers undo without a retry suggestion when only the push fails", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      vi.mocked(githead.generateAndCommit).mockResolvedValue(failedPush({}));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      await user.click(await screen.findByRole("button", { name: "Undo commit" }));
      await waitFor(() => expect(githead.undoCommitAndKeepStaged).toHaveBeenCalledWith({
        repoPath, branchName: "main", expectedHeadOid: "b".repeat(40), previousHeadOid: "a".repeat(40), operationId: expect.any(String)
      }));
      expect(screen.queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
    });

    it("keeps the message and explains the failure when no commit was created", async () => {
      selectFilesFixture();
      await useGitBehaviors({ defaultCommitAction: "quick-commit-and-push" });
      vi.mocked(githead.generateAndCommit).mockResolvedValue(failedPush({
        outcome: "remote-ahead", commitCreated: false, canUndoCommit: false, stderr: "The remote branch has 1 new commit. No commit was created."
      }));
      const user = userEvent.setup();
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/selected.ts/ }));
      await user.click(screen.getByRole("button", { name: "Quick Commit & Push" }));
      expect((await screen.findByRole("alert")).textContent).toContain("No commit was created");
      expect(within(screen.getByRole("status", { name: "Generated commit message suggestion" })).getByText("AI message")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Undo commit" })).toBeNull();
    });
  });
});
