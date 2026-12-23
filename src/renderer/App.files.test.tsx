// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  createCommit,
  createCommitResult, createOperationResult,
  createStatusFile,
  createSummary,
  createTextDiff,
  createUpdateState,
  cleanupGitOutput,
  cleanupRepoChanged,
  cleanupUpdateState,
  defer,
  emitRepoChanged,
  flushRendererAsync,
  gitOutputCallback,
  githead,
  chooseSwitcherOption,
  openAddRepository,
  openQuickSwitcher,
  openWorkspaceView,
  repoPath,
  repositoryRecents,
  updateStateCallback,
  waitForRepositoryWorkspace,
  type GitFileDiff,
  type GitIdentitySettings,
  type GitCommitAndPushResult,
} from "./AppTestHarness";
import { App } from "./App";

function installHistoryPreloadProbe(): () => void {
  let callback: IdleRequestCallback | null = null;
  vi.stubGlobal("requestIdleCallback", vi.fn((nextCallback: IdleRequestCallback) => {
    callback = nextCallback;
    return 1;
  }));
  vi.stubGlobal("cancelIdleCallback", vi.fn());

  return () => {
    const scheduledCallback = callback;
    if (!scheduledCallback) throw new Error("Expected a history preload callback to be scheduled.");
    act(() => {
      scheduledCallback({ didTimeout: false, timeRemaining: () => 50 });
    });
  };
}

describe("App", { timeout: 10_000 }, () => {
  it("filters both sides by path and side-specific status, then stages only matching files", async () => {
    const files = [
      createStatusFile("src/mixed.ts", { isStaged: true, indexStatus: "A", isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("docs/guide.md", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("src/new.ts", { isUnstaged: true, worktreeStatus: "?" })
    ];
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    render(<App />);
    await screen.findByRole("option", { name: /src\/new.ts/ });
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "SRC/" } });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Filter files by status" }));
    await user.click(await screen.findByRole("menuitemradio", { name: "Modified" }));
    expect(screen.getByRole("button", { name: "Filter files by status" }).textContent).toBe("Modified");
    expect(within(screen.getByRole("listbox", { name: "Staged files" })).queryAllByRole("option")).toHaveLength(0);
    const unstaged = screen.getByRole("listbox", { name: "Unstaged files" });
    expect(within(unstaged).getAllByRole("option")).toHaveLength(1);
    expect(screen.getByRole("heading", { name: "Changes 1 of 3" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Stage 1 matching" }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/mixed.ts"], operationId: expect.any(String) }));
  });

  it("shows a non-blocking notice while File Status lists only the first files", async () => {
    const files = [
      createStatusFile("src/app.ts", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("node_modules/a.js", { isUnstaged: true, indexStatus: "?", worktreeStatus: "?" })
    ];
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files, statusTruncation: { shownFileCount: 12_345, outputLimitBytes: 8 * 1024 * 1024, trackedComplete: true } }));
    render(<App />);
    const notice = (await screen.findByText("Too many untracked files")).closest("[role='status']");
    expect(notice?.textContent).toContain("Showing the first 12,345 changed files. Every staged and modified file is listed.");
    expect(screen.getByRole("option", { name: /node_modules\/a.js/ })).toBeTruthy();

    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files, statusTruncation: { shownFileCount: 2, outputLimitBytes: 8 * 1024 * 1024, trackedComplete: false } }));
    act(() => emitRepoChanged({ reason: "filesystem" }));
    await waitFor(() => expect(screen.getByText("Too many changed files")).toBeTruthy());
    // Working-tree refreshes let the main process reuse submodule checkout state.
    expect(githead.getRepoStatus).toHaveBeenLastCalledWith(expect.objectContaining({ statusOnly: true }));
    expect(vi.mocked(githead.getRepoStatus).mock.calls[0]?.[0]).not.toHaveProperty("statusOnly");
    expect(screen.getByText(/Some staged or modified files are not listed/)).toBeTruthy();

    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files, statusTruncation: null }));
    act(() => emitRepoChanged({ reason: "filesystem" }));
    await waitFor(() => expect(screen.queryByText("Too many changed files")).toBeNull());
    expect(screen.getByRole("option", { name: /src\/app.ts/ })).toBeTruthy();
  });

  it("keeps filtered range selection and context actions scoped to matching files", async () => {
    const files = ["src/a.ts", "src/b.md", "src/c.ts"].map((path) => createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" }));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    render(<App />);
    const first = await screen.findByRole("option", { name: /src\/a.ts/ });
    fireEvent.click(first);
    fireEvent.keyDown(first, { key: "a", ctrlKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: ".ts" } });
    expect(screen.getByRole("button", { name: "Stage 2 files" })).toBeTruthy();
    fireEvent.click(screen.getByRole("option", { name: /src\/a.ts/ }));
    const last = screen.getByRole("option", { name: /src\/c.ts/ });
    fireEvent.click(last, { shiftKey: true });
    fireEvent.contextMenu(last);
    expect(screen.getByRole("menuitem", { name: "Discard changes in 2 files…" })).toBeTruthy();
    fireEvent.click(screen.getByRole("menuitem", { name: "Stage 2 files" }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/a.ts", "src/c.ts"], operationId: expect.any(String) }));
  });

  it("selects all matching files with Ctrl+A and searches the original rename path", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("src/renamed.ts", { originalPath: "legacy/old.ts", isUnstaged: true, worktreeStatus: "R" }),
      createStatusFile("src/hidden.ts", { isUnstaged: true, worktreeStatus: "M" })
    ] }));
    render(<App />);
    await screen.findByRole("option", { name: /src\/hidden.ts/ });
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "legacy/" } });
    const file = screen.getByRole("option", { name: /legacy\/old.ts -> src\/renamed.ts/ });
    fireEvent.click(file);
    fireEvent.keyDown(file, { key: "a", ctrlKey: true });
    // A single selected file has no header selection button; its context menu acts on the selection.
    expect(screen.queryByRole("button", { name: /^Stage \d+ files?$/ })).toBeNull();
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Stage 1 file" }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/renamed.ts"], operationId: expect.any(String) }));
  });

  it.each(["list", "tree"])("navigates the full virtual %s with End, Home, arrows, and Shift", async (viewMode) => {
    const files = Array.from({ length: 1_000 }, (_, index) => createStatusFile(`src/file-${String(index).padStart(4, "0")}.ts`, { isUnstaged: true, worktreeStatus: "M" }));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    render(<App />);
    await screen.findByRole("listbox", { name: "Unstaged files" });
    if (viewMode === "tree") {
      fireEvent.click(screen.getByRole("button", { name: "Tree view" }));
      await screen.findByRole("tree", { name: "Unstaged files" });
    }
    const role = viewMode === "tree" ? "treeitem" : "option";
    const first = screen.getByRole(role, { name: /src\/file-0000.ts/ });
    const list = screen.getByRole(viewMode === "tree" ? "tree" : "listbox", { name: "Unstaged files" });
    const scroller = document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 340 });
    fireEvent.click(first);
    fireEvent.keyDown(first, { key: "End", shiftKey: true });
    const last = screen.getByRole(role, { name: /src\/file-0999.ts/ });
    expect(document.activeElement).toBe(last);
    expect(last.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("button", { name: "Stage 1000 files" })).toBeTruthy();
    expect(within(list).getAllByRole(role).length).toBeLessThan(100);
    fireEvent.keyDown(last, { key: "ArrowUp" });
    expect(document.activeElement).toBe(screen.getByRole(role, { name: /src\/file-0998.ts/ }));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    if (viewMode === "tree") {
      expect(document.activeElement).toBe(screen.getByRole("treeitem", { name: "src" }));
      fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
      expect(screen.getByRole("treeitem", { name: "src" }).getAttribute("aria-expanded")).toBe("false");
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
    }
    expect(document.activeElement).toBe(screen.getByRole(role, { name: /src\/file-0000.ts/ }));
  });

  it("lets users expand an empty group and distinguishes no matches from a clean tree", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    render(<App />);
    await screen.findByRole("option", { name: /change.ts/ });
    const expand = screen.getByRole("button", { name: "Expand staged files" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(expand);
    expect(screen.getByRole("button", { name: "Collapse staged files" }).getAttribute("aria-expanded")).toBe("true");
    expect(within(screen.getByRole("listbox", { name: "Staged files" })).getByText("No staged files")).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "missing" } });
    expect(screen.getByText("No files match your search and filter")).toBeTruthy();
    expect(screen.queryByText("Working tree clean")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Clear file search" }));
    expect(screen.getByRole("option", { name: /change.ts/ })).toBeTruthy();
  });

  it("shows one clean state instead of two empty groups", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [] }));
    render(<App />);
    expect(await screen.findByText("Working tree clean")).toBeTruthy();
    expect(screen.getByText("Nothing to commit on main")).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Staged files" })).toBeNull();
    expect(screen.queryByRole("region", { name: "Unstaged files" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stage all" })).toBeNull();
  });

  it("collapses a group with files and keeps its icon action named for assistive technology", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    render(<App />);
    await screen.findByRole("option", { name: /change.ts/ });
    expect(screen.getByRole("button", { name: "Stage all" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Unstage all" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Collapse unstaged files" }));
    expect(screen.getByRole("button", { name: "Expand unstaged files" }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("option", { name: /change.ts/ })).toBeNull();
    expect(screen.getByRole("heading", { name: "Changes 1" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Expand unstaged files" }));
    expect(screen.getByRole("option", { name: /change.ts/ })).toBeTruthy();
  });

  it.each(["filesystem", "filesystem-metadata"] as const)("cancels discard and refuses a discard after a %s change", async (reason) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    render(<App />);
    const file = await screen.findByRole("option", { name: /change.ts/ });
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("change.ts")).toBeTruthy();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(false));
    vi.mocked(githead.getDiscardSnapshot).mockResolvedValue("changed-snapshot");
    emitRepoChanged({ repoPath, reason });
    await screen.findByText("The selected files changed. Close this dialog and review the files again.");
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
  });

  it("acts on one file from its row buttons and confirms a row discard", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("src/staged.ts", { isStaged: true, indexStatus: "M" }),
      createStatusFile("src/first.ts", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("src/second.ts", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("src/new.ts", { isUnstaged: true, worktreeStatus: "?" })
    ] }));
    render(<App />);
    const first = await screen.findByRole("option", { name: /src\/first\.ts/ });
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("option", { name: /src\/second\.ts/ }), { ctrlKey: true });
    // The row buttons stay out of the tab order and act on their own file, not on the selection.
    const stage = screen.getByRole("button", { name: "Stage src/first.ts" });
    expect(stage.tabIndex).toBe(-1);
    expect(screen.getByRole("button", { name: "Stage src/new.ts" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Discard changes in src/new.ts" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Stage src/staged.ts" })).toBeNull();
    fireEvent.click(stage);
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/first.ts"], operationId: expect.any(String) }));

    const unstage = screen.getByRole("button", { name: "Unstage src/staged.ts" });
    await waitFor(() => expect(unstage.hasAttribute("disabled")).toBe(false));
    fireEvent.click(unstage);
    await waitFor(() => expect(githead.unstageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/staged.ts"], operationId: expect.any(String) }));

    const discard = screen.getByRole("button", { name: "Discard changes in src/second.ts" });
    await waitFor(() => expect(discard.hasAttribute("disabled")).toBe(false));
    fireEvent.click(discard);
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("src/second.ts")).toBeTruthy();
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(githead.revertFileChanges).toHaveBeenCalledWith({
      repoPath, paths: ["src/second.ts"], side: "unstaged", expectedSnapshot: "unchanged-snapshot", operationId: expect.any(String)
    }));
  });

  describe("refresh after index-only operations", () => {
    const indexOnlyFiles = [
      createStatusFile("src/staged.ts", { isStaged: true, indexStatus: "M" }),
      createStatusFile("src/first.ts", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("src/new.ts", { isUnstaged: true, worktreeStatus: "?" })
    ];
    const operations: Array<[string, () => unknown, () => Promise<void>]> = [
      ["stage files", () => githead.stageFiles, async () => {
        fireEvent.click(screen.getByRole("button", { name: "Stage src/first.ts" }));
      }],
      ["unstage files", () => githead.unstageFiles, async () => {
        fireEvent.click(screen.getByRole("button", { name: "Unstage src/staged.ts" }));
      }],
      ["discard file changes", () => githead.revertFileChanges, async () => {
        fireEvent.click(screen.getByRole("button", { name: "Discard changes in src/first.ts" }));
        const dialog = await screen.findByRole("dialog");
        const confirm = within(dialog).getByRole("button", { name: "Discard changes" });
        await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
        fireEvent.click(confirm);
      }],
      ["delete untracked files", () => githead.deleteFiles, async () => {
        fireEvent.contextMenu(screen.getByRole("option", { name: /src\/new\.ts/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete \d+ files?$/ }));
      }],
      ["stage a hunk", () => githead.stageHunk, async () => {
        fireEvent.click(screen.getByRole("option", { name: /src\/first\.ts/ }));
        fireEvent.click(await screen.findByRole("button", { name: /^Stage hunk$/ }));
      }],
      ["unstage a hunk", () => githead.unstageHunk, async () => {
        fireEvent.click(screen.getByRole("option", { name: /src\/staged\.ts/ }));
        fireEvent.click(await screen.findByRole("button", { name: /^Unstage hunk$/ }));
      }],
      ["revert a hunk", () => githead.discardHunk, async () => {
        fireEvent.click(screen.getByRole("option", { name: /src\/first\.ts/ }));
        fireEvent.click(await screen.findByRole("button", { name: "Discard hunk" }));
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard changes" }));
      }]
    ];

    async function renderIndexOnlyRepository(): Promise<void> {
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: indexOnlyFiles }));
      vi.mocked(githead.getFileDiff).mockImplementation(async ({ path, side }) => createTextDiff(path, `${side}-hunk`, side));
      render(<App />);
      await screen.findByRole("option", { name: /src\/first\.ts/ });
      await flushRendererAsync();
      vi.mocked(githead.getRepoIdentity).mockClear();
      vi.mocked(githead.getRepoStatus).mockClear();
      vi.mocked(githead.getRepoMetadata).mockClear();
    }

    it.each(operations)("refreshes file status alone once after a successful %s", async (_label, getOperation, run) => {
      await renderIndexOnlyRepository();
      await run();
      await waitFor(() => expect(getOperation()).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledTimes(1));
      await flushRendererAsync();

      expect(githead.getRepoStatus).toHaveBeenCalledTimes(1);
      expect(githead.getRepoStatus).toHaveBeenCalledWith(expect.objectContaining({ repoPath, statusOnly: true }));
      expect(githead.getRepoIdentity).not.toHaveBeenCalled();
      expect(githead.getRepoMetadata).not.toHaveBeenCalled();
    });

    it.each(operations)("refreshes every section once after a failed %s", async (_label, getOperation, run) => {
      vi.mocked(getOperation() as typeof githead.stageFiles).mockResolvedValue(createOperationResult({ exitCode: 1, stderr: "failed partway" }));
      await renderIndexOnlyRepository();
      await run();
      await waitFor(() => expect(getOperation()).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(githead.getRepoMetadata).toHaveBeenCalledTimes(1));
      await flushRendererAsync();

      expect(githead.getRepoIdentity).toHaveBeenCalledTimes(1);
      expect(githead.getRepoStatus).toHaveBeenCalledTimes(1);
      expect(githead.getRepoStatus).not.toHaveBeenCalledWith(expect.objectContaining({ statusOnly: true }));
    });

    it("keeps loaded history after a successful index-only operation", async () => {
      const user = userEvent.setup();
      const runHistoryPreload = installHistoryPreloadProbe();
      vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "Loaded history" })]);
      await renderIndexOnlyRepository();
      await user.click(await screen.findByRole("tab", { name: /^History$/ }));
      expect(await screen.findByText("Loaded history")).toBeTruthy();
      expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
      await user.click(screen.getByRole("tab", { name: /^Changes/ }));

      fireEvent.click(await screen.findByRole("button", { name: "Stage src/first.ts" }));
      await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledWith(expect.objectContaining({ statusOnly: true })));
      await flushRendererAsync();

      // Invalidated history would reload when the idle preload runs.
      runHistoryPreload();
      await flushRendererAsync();
      expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
    });

    const actionsConfigPath = ".githead/actions.toml";
    const workingTreeOperations: Array<[string, () => unknown, () => Promise<void>]> = [
      ["discard file changes", () => githead.revertFileChanges, async () => {
        fireEvent.click(screen.getByRole("button", { name: `Discard changes in ${actionsConfigPath}` }));
        const dialog = await screen.findByRole("dialog");
        const confirm = within(dialog).getByRole("button", { name: "Discard changes" });
        await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
        fireEvent.click(confirm);
      }],
      ["delete files", () => githead.deleteFiles, async () => {
        fireEvent.contextMenu(screen.getByRole("option", { name: /actions\.toml/ }));
        fireEvent.click(await screen.findByRole("menuitem", { name: /^Delete \d+ files?$/ }));
      }],
      ["revert a hunk", () => githead.discardHunk, async () => {
        fireEvent.click(screen.getByRole("option", { name: /actions\.toml/ }));
        fireEvent.click(await screen.findByRole("button", { name: "Discard hunk" }));
        fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard changes" }));
      }]
    ];

    it.each(workingTreeOperations)("refreshes repository actions after %s on a repository action file", async (_label, getOperation, run) => {
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile(actionsConfigPath, { isUnstaged: true, worktreeStatus: "M" })] }));
      vi.mocked(githead.getFileDiff).mockImplementation(async ({ path, side }) => createTextDiff(path, `${side}-hunk`, side));
      render(<App />);
      await screen.findByRole("option", { name: /actions\.toml/ });
      await flushRendererAsync();
      vi.mocked(githead.getRepoIdentity).mockClear();
      vi.mocked(githead.getRepoStatus).mockClear();
      vi.mocked(githead.getRepoMetadata).mockClear();

      await run();
      await waitFor(() => expect(getOperation()).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(githead.getRepoMetadata).toHaveBeenCalledTimes(1));
      await flushRendererAsync();
      expect(githead.getRepoIdentity).toHaveBeenCalledTimes(1);
      expect(githead.getRepoStatus).toHaveBeenCalledTimes(1);
      expect(githead.getRepoStatus).not.toHaveBeenCalledWith(expect.objectContaining({ statusOnly: true }));
    });

    it("keeps a queued full refresh when an index-only operation asks for file status", async () => {
      await renderIndexOnlyRepository();
      const identityGate = defer<void>();
      const loadIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
      vi.mocked(githead.getRepoIdentity).mockImplementationOnce(async (request) => {
        await identityGate.promise;
        return loadIdentity(request);
      });
      // The first refresh holds the queue; the second waits behind it as a full refresh.
      emitRepoChanged({ reason: "filesystem-metadata" });
      await waitFor(() => expect(githead.getRepoIdentity).toHaveBeenCalledTimes(1));
      emitRepoChanged({ reason: "filesystem-metadata" });
      fireEvent.click(screen.getByRole("button", { name: "Stage src/first.ts" }));
      await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledTimes(1));
      await flushRendererAsync();

      identityGate.resolve();
      await waitFor(() => expect(githead.getRepoMetadata).toHaveBeenCalledTimes(2));
      await flushRendererAsync();
      expect(githead.getRepoIdentity).toHaveBeenCalledTimes(2);
      expect(githead.getRepoStatus).toHaveBeenCalledTimes(2);
      expect(githead.getRepoStatus).not.toHaveBeenCalledWith(expect.objectContaining({ statusOnly: true }));
    });
  });

  it.each(["filesystem", "filesystem-metadata", "focus"] as const)("allows discard of unchanged files after %s activity", async (reason) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    render(<App />);
    fireEvent.contextMenu(await screen.findByRole("option", { name: /change.ts/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(false));
    if (reason === "focus") {
      act(() => {
        window.dispatchEvent(new Event("blur"));
        window.dispatchEvent(new Event("focus"));
      });
    } else {
      emitRepoChanged({ repoPath, reason });
    }
    await flushRendererAsync();
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(githead.revertFileChanges).toHaveBeenCalledWith({
      repoPath, paths: ["change.ts"], side: "unstaged", expectedSnapshot: "unchanged-snapshot", operationId: expect.any(String)
    }));
  });

  it("keeps discard disabled when the selected files cannot be checked", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    vi.mocked(githead.getDiscardSnapshot).mockRejectedValue(new Error("read failed"));
    render(<App />);
    fireEvent.contextMenu(await screen.findByRole("option", { name: /change.ts/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    await screen.findByText("Unable to check the selected files. Close this dialog and try again.");
    expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(true);
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
  });

  it("does not apply a completed check to a reopened discard dialog", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("change.ts", { isUnstaged: true, worktreeStatus: "M" })] }));
    const firstCheck = defer<string>();
    const secondCheck = defer<string>();
    vi.mocked(githead.getDiscardSnapshot).mockReturnValueOnce(firstCheck.promise).mockReturnValueOnce(secondCheck.promise);
    render(<App />);
    const file = await screen.findByRole("option", { name: /change.ts/ });
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
    fireEvent.contextMenu(file);
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 1 file…" }));
    await act(async () => { firstCheck.resolve("old-snapshot"); });
    expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(true);
    await act(async () => { secondCheck.resolve("new-snapshot"); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Discard changes" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(githead.revertFileChanges).toHaveBeenCalledWith(expect.objectContaining({ expectedSnapshot: "new-snapshot" })));
  });

  it("stages multiple ctrl-selected unstaged files through the preload API", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(secondFile.getAttribute("aria-selected")).toBe("true");

    await user.click(screen.getByRole("button", { name: /^Stage(?: \d+ files?)?$/ }));

    await waitFor(() => {
      expect(githead.stageFiles).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/first.ts",
          "src/second.ts"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("unstages multiple ctrl-selected staged files through the preload API", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          indexStatus: "M",
          isStaged: true
        }),
        createStatusFile("src/second.ts", {
          indexStatus: "M",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(secondFile.getAttribute("aria-selected")).toBe("true");

    await user.click(screen.getByRole("button", { name: /^Unstage(?: \d+ files?)?$/ }));

    await waitFor(() => {
      expect(githead.unstageFiles).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/first.ts",
          "src/second.ts"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("selects every unstaged file with Ctrl+A while keeping the focused file primary", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/staged.ts", {
          indexStatus: "M",
          isStaged: true
        }),
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const stagedFile = await screen.findByRole("option", { name: /src\/staged\.ts/ });
    const firstFile = screen.getByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(secondFile);
    fireEvent.keyDown(secondFile, { key: "a", ctrlKey: true });

    expect(stagedFile.getAttribute("aria-selected")).toBe("false");
    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(secondFile.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("listbox", { name: "Unstaged files" }).getAttribute("aria-multiselectable")).toBe("true");

    await waitFor(() => {
      expect(githead.getFileDiff).toHaveBeenLastCalledWith({
        repoPath,
        path: "src/second.ts",
        side: "unstaged",
        requestId: expect.any(String)
      });
    });
  });

  it("selects every staged file with Cmd+A without selecting unstaged files", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          indexStatus: "M",
          isStaged: true
        }),
        createStatusFile("src/second.ts", {
          indexStatus: "M",
          isStaged: true
        }),
        createStatusFile("src/unstaged.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    const unstagedFile = screen.getByRole("option", { name: /src\/unstaged\.ts/ });
    await user.click(firstFile);
    fireEvent.keyDown(firstFile, { key: "a" });

    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(secondFile.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(firstFile, { key: "A", metaKey: true });

    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(secondFile.getAttribute("aria-selected")).toBe("true");
    expect(unstagedFile.getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("listbox", { name: "Staged files" }).getAttribute("aria-multiselectable")).toBe("true");
  });

  it("keeps a 10,000-file status list viewport-proportional and selects across unmounted rows", async () => {
    const files = Array.from({ length: 10_000 }, (_, index) => createStatusFile(
      `generated/file-${index.toString().padStart(5, "0")}.ts`,
      { isUnstaged: true, worktreeStatus: "M" }
    ));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));

    render(<App />);

    const list = await screen.findByRole("listbox", { name: "Unstaged files" });
    const initiallyMounted = within(list).getAllByRole("option");
    expect(initiallyMounted.length).toBeLessThan(100);
    expect(initiallyMounted[0]?.getAttribute("aria-setsize")).toBe("10000");
    expect(initiallyMounted[0]?.getAttribute("aria-posinset")).toBe("1");

    fireEvent.click(initiallyMounted[0]!);
    const scroller = document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 340 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 500 * 32 });
    fireEvent.scroll(scroller);

    expect(within(list).queryByText("generated/file-00000.ts")).toBeNull();
    const target = within(list).getByRole("option", { name: /generated\/file-00500\.ts/ });
    fireEvent.click(target, { shiftKey: true });
    fireEvent.click(screen.getByRole("button", { name: /^Stage(?: \d+ files?)?$/ }));

    await waitFor(() => {
      const request = vi.mocked(githead.stageFiles).mock.calls.at(-1)?.[0];
      expect(request?.paths).toHaveLength(501);
      expect(request?.paths[0]).toBe("generated/file-00000.ts");
      expect(request?.paths.at(-1)).toBe("generated/file-00500.ts");
    });
  });

  it("keeps the shared file scroller in place when a selected row moves to the other group", async () => {
    const paths = Array.from({ length: 1_000 }, (_, index) => `generated/file-${index.toString().padStart(4, "0")}.ts`);
    const movedPath = paths[500]!;
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: paths.map((path) => createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" })) }))
      .mockResolvedValue(createSummary({ files: paths.map((path) => path === movedPath
        ? createStatusFile(path, { isStaged: true, indexStatus: "M" })
        : createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" })) }));
    render(<App />);

    const list = await screen.findByRole("listbox", { name: "Unstaged files" });
    const scroller = document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 340 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 495 * 32 });
    fireEvent.scroll(scroller);
    fireEvent.click(within(list).getByRole("option", { name: new RegExp(movedPath) }));

    fireEvent.click(screen.getByRole("button", { name: `Stage ${movedPath}` }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: [movedPath], operationId: expect.any(String) }));
    emitRepoChanged();

    const staged = await screen.findByRole("listbox", { name: "Staged files" });
    await waitFor(() => expect(within(staged).getByRole("option", { name: new RegExp(movedPath) }).getAttribute("aria-selected")).toBe("true"));
    expect(scroller.scrollTop).toBe(495 * 32);
  });

  it("keeps the selection and the shared file scroller in place when the final hunk of a file is staged", async () => {
    const paths = Array.from({ length: 1_000 }, (_, index) => `generated/file-${index.toString().padStart(4, "0")}.ts`);
    const movedPath = paths[500]!;
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: paths.map((path) => createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" })) }))
      .mockResolvedValue(createSummary({ files: paths.map((path) => path === movedPath
        ? createStatusFile(path, { isStaged: true, indexStatus: "M" })
        : createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" })) }));
    vi.mocked(githead.getFileDiff).mockImplementation(async ({ path, side }) => createTextDiff(path, `${side}-hunk`, side));
    render(<App />);

    const list = await screen.findByRole("listbox", { name: "Unstaged files" });
    const scroller = document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 340 });
    Object.defineProperty(scroller, "scrollTop", { configurable: true, writable: true, value: 495 * 32 });
    fireEvent.scroll(scroller);
    fireEvent.click(within(list).getByRole("option", { name: new RegExp(movedPath) }));
    expect(await screen.findByText("unstaged-hunk")).toBeTruthy();

    // Hold the metadata section so the refreshed status renders on its own, as it can in the app.
    const metadataGate = defer<void>();
    const loadMetadata = vi.mocked(githead.getRepoMetadata).getMockImplementation()!;
    vi.mocked(githead.getRepoMetadata).mockImplementation(async (request) => {
      await metadataGate.promise;
      return loadMetadata(request);
    });
    fireEvent.click(screen.getByRole("button", { name: /^Stage hunk$/ }));
    await waitFor(() => expect(githead.stageHunk).toHaveBeenCalledWith(expect.objectContaining({ path: movedPath, side: "unstaged" })));

    const staged = await screen.findByRole("listbox", { name: "Staged files" });
    await waitFor(() => expect(within(staged).queryByRole("option", { name: new RegExp(movedPath) })?.getAttribute("aria-selected")).toBe("true"));
    expect(scroller.scrollTop).toBe(495 * 32);

    metadataGate.resolve();
    expect(await screen.findByText("staged-hunk")).toBeTruthy();
    expect(within(staged).getByRole("option", { name: new RegExp(movedPath) }).getAttribute("aria-selected")).toBe("true");
    expect(scroller.scrollTop).toBe(495 * 32);
  });

  it("stages all 10,000 selected files without repeatedly scanning their paths", async () => {
    let pathReads = 0;
    const files = Array.from({ length: 10_000 }, (_, index) => {
      const path = `generated/file-${index.toString().padStart(5, "0")}.ts`;
      const file = createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" });
      Object.defineProperty(file, "path", { enumerable: true, get: () => { pathReads += 1; return path; } });
      return file;
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    render(<App />);

    const list = await screen.findByRole("listbox", { name: "Unstaged files" });
    const first = within(list).getAllByRole("option")[0]!;
    fireEvent.click(first);
    fireEvent.keyDown(first, { key: "a", ctrlKey: true });
    const stage = screen.getByRole("button", { name: /^Stage(?: \d+ files?)?$/ });

    pathReads = 0;
    fireEvent.click(stage);
    expect(pathReads).toBeLessThan(files.length * 100);

    await waitFor(() => {
      const request = vi.mocked(githead.stageFiles).mock.calls.at(-1)?.[0];
      expect(request?.paths).toEqual(files.map((file) => file.path));
    });
  });

  it.each(["Stage 1 file", "Stage all"])("%s excludes submodules that cannot be staged", async (buttonName) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/change.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("vendor/submodule", {
          isUnstaged: true,
          worktreeStatus: "M",
          submodule: {
            commitChanged: false, trackedChanges: true, untrackedChanges: false,
            initialized: true, canStage: false, canUnstage: false
          }
        })
      ]
    }));
    render(<App />);

    const first = await screen.findByRole("option", { name: /src\/change.ts/ });
    fireEvent.click(first);
    fireEvent.keyDown(first, { key: "a", ctrlKey: true });
    fireEvent.click(screen.getByRole("button", { name: buttonName }));

    await waitFor(() => {
      expect(githead.stageFiles).toHaveBeenCalledWith({
        repoPath, paths: ["src/change.ts"], operationId: expect.any(String)
      });
    });
  });

  it("keeps a 10,000-file status tree viewport-proportional during file selection", async () => {
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10, colorTheme: "githead", appearanceMode: "system", uiFont: "inter", codeFont: "system-mono", zoomFactor: 1, statusFileViewMode: "tree", wrapDiffLines: false, gitBehaviors: { tagPushBehavior: "all" }, privacy: { shareAnonymousDiagnostics: true }
    });
    const files = Array.from({ length: 10_000 }, (_, index) => createStatusFile(
      `generated/file-${index.toString().padStart(5, "0")}.ts`,
      { isUnstaged: true, worktreeStatus: "M" }
    ));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));

    render(<App />);

    const tree = await screen.findByRole("tree", { name: "Unstaged files" });
    expect(within(tree).getAllByRole("treeitem").length).toBeLessThan(100);
    expect(within(tree).queryByText("file-00500.ts")).toBeNull();

    const firstFile = within(tree).getByRole("treeitem", { name: /file-00000\.ts/ });
    const firstRow = firstFile.closest<HTMLElement>(".file-row")!;
    expect(firstRow.style.position).toBe("absolute");
    expect(firstRow.style.top).toBe("32px");
    fireEvent.click(firstFile);

    expect(firstFile.getAttribute("aria-selected")).toBe("true");
    expect(within(tree).getAllByRole("treeitem").length).toBeLessThan(100);
    await waitFor(() => expect(githead.getFileDiff).toHaveBeenCalledWith(expect.objectContaining({ path: "generated/file-00000.ts" })));
  });

  it("lazily evaluates folder context menu actions in tree view and stages only stageable descendants", async () => {
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10, colorTheme: "githead", appearanceMode: "system", uiFont: "inter", codeFont: "system-mono", zoomFactor: 1, statusFileViewMode: "tree", wrapDiffLines: false, gitBehaviors: { tagPushBehavior: "all" }, privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/a.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("src/new.ts", { isUnstaged: true, worktreeStatus: "?" }),
        createStatusFile("src/sub", {
          isUnstaged: true,
          worktreeStatus: "M",
          submodule: {
            commitChanged: false, trackedChanges: true, untrackedChanges: false,
            initialized: true, canStage: false, canUnstage: false
          }
        })
      ]
    }));

    render(<App />);

    const folderItem = await screen.findByRole("treeitem", { name: "src" });
    fireEvent.contextMenu(folderItem);

    const stageItem = await screen.findByRole("menuitem", { name: "Stage 2 files in folder" });
    // Only the modified file has changes to discard; the untracked file and submodule are left alone.
    const discardItem = screen.getByRole("menuitem", { name: "Discard changes in 1 file…" });
    expect(discardItem.getAttribute("aria-disabled")).toBeNull();

    fireEvent.click(stageItem);
    await waitFor(() => {
      expect(githead.stageFiles).toHaveBeenCalledWith({
        repoPath,
        paths: ["src/a.ts", "src/new.ts"],
        operationId: expect.any(String)
      });
    });
  });

  it("discards the discardable files in a folder and names the files it leaves", async () => {
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10, colorTheme: "githead", appearanceMode: "system", uiFont: "inter", codeFont: "system-mono", zoomFactor: 1, statusFileViewMode: "tree", wrapDiffLines: false, gitBehaviors: { tagPushBehavior: "all" }, privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/a.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("src/new.ts", { isUnstaged: true, worktreeStatus: "?" }),
        createStatusFile("src/sub", {
          isUnstaged: true,
          worktreeStatus: "M",
          submodule: {
            commitChanged: false, trackedChanges: true, untrackedChanges: false,
            initialized: true, canStage: false, canUnstage: false
          }
        })
      ]
    }));

    render(<App />);

    fireEvent.contextMenu(await screen.findByRole("treeitem", { name: "src" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Discard changes in 1 file…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("src/a.ts")).toBeTruthy();
    expect(within(dialog).getByText("2 other files will be left as they are. Untracked, conflicted, and submodule files can't be discarded here.")).toBeTruthy();
    const confirm = within(dialog).getByRole("button", { name: "Discard changes" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
    fireEvent.click(confirm);
    await waitFor(() => expect(githead.revertFileChanges).toHaveBeenCalledWith(expect.objectContaining({ paths: ["src/a.ts"], side: "unstaged" })));
  });

  it("reconciles a windowed multi-selection when a watcher refresh removes selected paths", async () => {
    const first = createStatusFile("src/first.ts", { isUnstaged: true, worktreeStatus: "M" });
    const second = createStatusFile("src/second.ts", { isUnstaged: true, worktreeStatus: "M" });
    const third = createStatusFile("src/third.ts", { isUnstaged: true, worktreeStatus: "M" });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: [first, second, third] }))
      .mockResolvedValue(createSummary({ files: [second, third] }));

    render(<App />);

    const firstRow = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondRow = screen.getByRole("option", { name: /src\/second\.ts/ });
    fireEvent.click(firstRow);
    fireEvent.click(secondRow, { ctrlKey: true });
    emitRepoChanged();

    await waitFor(() => expect(screen.queryByRole("option", { name: /src\/first\.ts/ })).toBeNull());
    const remainingRow = screen.getByRole("option", { name: /src\/second\.ts/ });
    expect(remainingRow.getAttribute("aria-selected")).toBe("true");
    fireEvent.contextMenu(remainingRow);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Stage(?: \d+ files?)?$/ }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/second.ts"], operationId: expect.any(String) }));
  });

  it("unstages multiple selected staged files from a selected row context menu", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          indexStatus: "M",
          isStaged: true
        }),
        createStatusFile("src/second.ts", {
          indexStatus: "M",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    fireEvent.contextMenu(firstFile);
    await user.click(await screen.findByRole("menuitem", { name: /^Unstage(?: \d+ files?)?$/ }));

    await waitFor(() => {
      expect(githead.unstageFiles).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/first.ts",
          "src/second.ts"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("deletes multiple selected files from a selected row context menu", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    fireEvent.contextMenu(firstFile);
    await user.click(await screen.findByRole("menuitem", { name: /^Delete \d+ files?$/ }));

    await waitFor(() => {
      expect(githead.deleteFiles).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/first.ts",
          "src/second.ts"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("discards only the files with changes to discard from a mixed selection", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("src/new-a.ts", { isUnstaged: true, worktreeStatus: "?" }),
        createStatusFile("src/second.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("src/new-b.ts", { isUnstaged: true, worktreeStatus: "?" })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    await user.click(firstFile);
    fireEvent.keyDown(firstFile, { key: "a", ctrlKey: true });
    fireEvent.contextMenu(firstFile);
    expect(screen.getByText("4 files selected")).toBeTruthy();
    await user.click(await screen.findByRole("menuitem", { name: "Discard changes in 2 files…" }));

    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "Discard changes in 2 files?" })).toBeTruthy();
    expect(within(dialog).getByText("src/first.ts")).toBeTruthy();
    expect(within(dialog).getByText("src/second.ts")).toBeTruthy();
    expect(within(dialog).queryByText("src/new-a.ts")).toBeNull();
    expect(within(dialog).getByText("2 untracked files will be left as they are. Use Delete to remove them.")).toBeTruthy();
    expect(githead.getDiscardSnapshot).toHaveBeenCalledWith({ repoPath, paths: ["src/first.ts", "src/second.ts"], side: "unstaged" });

    const confirm = within(dialog).getByRole("button", { name: "Discard changes" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
    await user.click(confirm);
    await waitFor(() => expect(githead.revertFileChanges).toHaveBeenCalledWith({
      repoPath,
      paths: ["src/first.ts", "src/second.ts"],
      side: "unstaged",
      expectedSnapshot: "unchanged-snapshot",
      operationId: expect.any(String)
    }));
  });

  it("disables discard when no selected file has changes to discard", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/new-a.ts", { isUnstaged: true, worktreeStatus: "?" }),
        createStatusFile("src/new-b.ts", { isUnstaged: true, worktreeStatus: "?" })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/new-a\.ts/ });
    fireEvent.click(firstFile);
    fireEvent.click(screen.getByRole("option", { name: /src\/new-b\.ts/ }), { ctrlKey: true });
    fireEvent.contextMenu(firstFile);
    expect(screen.getByRole("menuitem", { name: "Discard changes…" }).getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("menuitem", { name: "Delete 2 files" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("reverts multiple selected files from a selected row context menu", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    fireEvent.contextMenu(secondFile);
    await user.click(await screen.findByRole("menuitem", { name: /^Discard changes in \d+ files?…$/ }));
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Discard changes" }));

    await waitFor(() => {
      expect(githead.revertFileChanges).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/first.ts",
          "src/second.ts"
        ],
        side: "unstaged",
        expectedSnapshot: "unchanged-snapshot",
        operationId: expect.any(String)
      });
    });
  });

  it("opens the stash composer from the selected-file context menu", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      branch: "feature/cache",
      files: [
        createStatusFile("src/first.ts", { isUnstaged: true, worktreeStatus: "M" }),
        createStatusFile("src/second.ts", { isUnstaged: true, worktreeStatus: "M" })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });
    fireEvent.contextMenu(firstFile);
    await user.click(await screen.findByRole("menuitem", { name: /^Stash \d+ files?…$/ }));

    const stashDialog = await screen.findByRole("dialog", { name: "New stash" });
    expect(stashDialog).toBeTruthy();
    expect(screen.getByText("Source branch: feature/cache")).toBeTruthy();
    expect(screen.getByText("Selected files (2)")).toBeTruthy();
    await user.type(screen.getByLabelText("Message"), "cache cleanup");
    await user.click(screen.getByRole("button", { name: "Create stash" }));

    await waitFor(() => {
      expect(githead.createStash).toHaveBeenCalledWith({
        repoPath,
        message: "cache cleanup",
        scope: "selected",
        paths: ["src/first.ts", "src/second.ts"],
        includeUntracked: false,
        keepIndex: false,
        operationId: expect.any(String)
      });
    });
  });

  it("generates a message for the selected stash files", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/cache.ts", { isUnstaged: true, worktreeStatus: "M" })]
    }));
    vi.mocked(githead.generateCommitMessage).mockResolvedValue({
      repoPath,
      exitCode: 0,
      stdout: "Refactor cache cleanup",
      stderr: ""
    });

    render(<App />);
    const file = await screen.findByRole("option", { name: /src\/cache\.ts/ });
    fireEvent.contextMenu(file);
    await user.click(await screen.findByRole("menuitem", { name: /^Stash \d+ files?…$/ }));
    const dialog = await screen.findByRole("dialog", { name: "New stash" });
    await user.click(within(dialog).getByRole("button", { name: "Generate stash message" }));

    await waitFor(() => expect(githead.generateCommitMessage).toHaveBeenCalledWith({
      repoPath,
      stashSelection: {
        scope: "selected",
        paths: ["src/cache.ts"],
        includeUntracked: false,
        keepIndex: false
      },
      operationId: expect.any(String)
    }));
    expect((within(dialog).getByLabelText("Message") as HTMLInputElement).value).toBe("Refactor cache cleanup");
  });

  it("shows saved stashes in the Stashes workspace", async () => {
    const user = userEvent.setup();
    const stash = {
      ref: "stash@{0}",
      hash: "a".repeat(40),
      message: "cache cleanup",
      sourceBranch: "feature/cache",
      createdAt: "2026-08-04T20:00:00-07:00"
    };
    vi.mocked(githead.getStashes).mockResolvedValue([stash]);
    vi.mocked(githead.getStashDetails).mockResolvedValue({ stash, files: [{ path: "src/cache.ts", status: "M" }] });
    vi.mocked(githead.getStashFileDiff).mockResolvedValue(createTextDiff("src/cache.ts", "cached-change"));

    render(<App />);
    await openWorkspaceView("Stashes", user);

    expect(await screen.findByRole("option", { name: /cache cleanup/ })).toBeTruthy();
    expect(await screen.findByText("cached-change")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Apply stash" }));
    await waitFor(() => expect(githead.applyStash).toHaveBeenCalledWith({ repoPath, stashRef: "stash@{0}", operationId: expect.any(String) }));
  });

  it("offers no Stashes view when the repository has no stashes", async () => {
    render(<App />);

    await waitFor(() => expect(githead.getStashes).toHaveBeenCalled());
    expect(screen.queryByRole("tab", { name: /^Stashes/ })).toBeNull();
    const switcher = await openQuickSwitcher();
    expect(within(switcher).getByRole("option", { name: /^Activity log/ })).toBeTruthy();
    expect(within(switcher).queryByRole("option", { name: /^Stashes/ })).toBeNull();
  });

  it("uses only an unselected context-menu row instead of the previous multi-selection", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/third.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));

    render(<App />);

    const firstFile = await screen.findByRole("option", { name: /src\/first\.ts/ });
    const secondFile = screen.getByRole("option", { name: /src\/second\.ts/ });
    const thirdFile = screen.getByRole("option", { name: /src\/third\.ts/ });
    await user.click(firstFile);
    fireEvent.click(secondFile, { ctrlKey: true });

    fireEvent.contextMenu(thirdFile);
    await user.click(await screen.findByRole("menuitem", { name: /^Stage(?: \d+ files?)?$/ }));

    await waitFor(() => {
      expect(githead.stageFiles).toHaveBeenCalledWith({
        repoPath,
        paths: [
          "src/third.ts"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("ignores stale file diff responses when selection changes quickly", async () => {
    const user = userEvent.setup();
    const firstDiff = defer<GitFileDiff>();
    const secondDiff = defer<GitFileDiff>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/first.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        }),
        createStatusFile("src/second.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.getFileDiff)
      .mockReturnValueOnce(firstDiff.promise)
      .mockReturnValueOnce(secondDiff.promise);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/first\.ts/ }));
    await user.click(screen.getByRole("option", { name: /src\/second\.ts/ }));

    secondDiff.resolve(createTextDiff("src/second.ts", "second-value"));
    expect(await screen.findByText("second-value")).toBeTruthy();

    firstDiff.resolve(createTextDiff("src/first.ts", "first-value"));
    await waitFor(() => {
      expect(screen.queryByText("first-value")).toBeNull();
    });
  });

  it("names the staged count on Commit and shows the diff card header with status, line stats and raw hunk bands", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/a.ts", { isStaged: true, indexStatus: "M" }),
        createStatusFile("src/b.ts", { isStaged: true, indexStatus: "A" })
      ]
    }));
    vi.mocked(githead.getFileDiff).mockResolvedValue({
      path: "src/a.ts",
      side: "staged",
      kind: "text",
      text: [
        "diff --git a/src/a.ts b/src/a.ts",
        "--- a/src/a.ts",
        "+++ b/src/a.ts",
        "@@ -1,2 +1,2 @@ export function run()",
        "-old-value",
        "+new-value",
        " same-value"
      ].join("\n")
    });

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/a\.ts/ }));
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: two files");
    expect((screen.getByRole("button", { name: "Commit 2 files" }) as HTMLButtonElement).disabled).toBe(false);

    const diffPanel = screen.getByRole("region", { name: "Staged diff" });
    expect(await within(diffPanel).findByText("new-value")).toBeTruthy();
    expect(within(diffPanel).getByRole("heading", { name: "src/a.ts" })).toBeTruthy();
    expect(diffPanel.querySelector(".diff-panel-header .status-chip")?.getAttribute("data-status-tone")).toBe("modified");
    expect(within(diffPanel).getByText("1 line added, 1 line deleted")).toBeTruthy();
    expect(within(diffPanel).getByText("@@ -1,2 +1,2 @@ export function run()")).toBeTruthy();
    expect(within(diffPanel).getByRole("button", { name: "Unstage hunk" })).toBeTruthy();
    expect(within(diffPanel).getByRole("button", { name: "Refresh diff" })).toBeTruthy();
    expect(within(diffPanel).queryByText("Staged diff")).toBeNull();
  });

  it("keeps the selected diff current when a watcher comparison finds unchanged content", async () => {
    const user = userEvent.setup();
    const summary = createSummary({
      files: [
        createStatusFile("src/app.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(summary);
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff("src/app.ts", "initial-value"));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/app\.ts/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();

    const summaryCallsBeforeWatchEvent = vi.mocked(githead.getRepoSummary).mock.calls.length;
    vi.mocked(githead.getFileDiff).mockClear();
    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });

    await waitFor(() => {
      expect(githead.getRepoSummary).toHaveBeenCalledTimes(summaryCallsBeforeWatchEvent + 1);
    });
    expect(githead.getFileDiff).toHaveBeenCalledOnce();
    expect(vi.mocked(githead.getFileDiff).mock.calls[0]?.[0].requestId).toMatch(/^diff-freshness:/);
    expect(screen.queryByText("Loaded diff is out of date")).toBeNull();
  });

  it("checks selected diff freshness by fingerprint without reloading the diff", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/app.ts", { isUnstaged: true, worktreeStatus: "M" })]
    }));
    vi.mocked(githead.getFileDiff).mockResolvedValue({ ...createTextDiff("src/app.ts", "initial-value"), fingerprint: "loaded" });
    vi.mocked(githead.getFileDiffFingerprint).mockResolvedValue({ fingerprint: "loaded" });

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/app\.ts/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();
    vi.mocked(githead.getFileDiff).mockClear();

    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });
    await waitFor(() => expect(githead.getFileDiffFingerprint).toHaveBeenCalledOnce());
    expect(vi.mocked(githead.getFileDiffFingerprint).mock.calls[0]?.[0]).toMatchObject({
      path: "src/app.ts",
      side: "unstaged",
      requestId: expect.stringMatching(/^diff-freshness:/)
    });
    expect(githead.getFileDiff).not.toHaveBeenCalled();
    expect(screen.queryByText("Loaded diff is out of date")).toBeNull();

    vi.mocked(githead.getFileDiffFingerprint).mockResolvedValue({ fingerprint: "changed" });
    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });
    expect(await screen.findByText("Loaded diff is out of date")).toBeTruthy();
    expect(screen.getByText("initial-value")).toBeTruthy();
    expect(githead.getFileDiff).not.toHaveBeenCalled();
  });

  it("compares full diffs when the latest diff cannot be fingerprinted", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("child", { isUnstaged: true, worktreeStatus: "M" })]
    }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce({ ...createTextDiff("child", "initial-value"), fingerprint: "loaded" })
      .mockResolvedValue(createTextDiff("child", "changed-value"));
    vi.mocked(githead.getFileDiffFingerprint).mockResolvedValue({ fingerprint: null });

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /child/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();
    vi.mocked(githead.getFileDiff).mockClear();

    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });
    expect(await screen.findByText("Loaded diff is out of date")).toBeTruthy();
    expect(githead.getFileDiffFingerprint).toHaveBeenCalledOnce();
    expect(githead.getFileDiff).toHaveBeenCalledOnce();
    expect(vi.mocked(githead.getFileDiff).mock.calls[0]?.[0].requestId).toMatch(/^diff-freshness:/);
  });

  it("keeps stale content visible when a watcher comparison finds a changed diff", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          })
        ]
      }))
      .mockResolvedValue(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "D"
          })
        ]
      }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce(createTextDiff("src/app.ts", "initial-value"))
      .mockResolvedValue(createTextDiff("src/app.ts", "changed-value"));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/app\.ts/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();

    const summaryCallsBeforeWatchEvent = vi.mocked(githead.getRepoSummary).mock.calls.length;
    vi.mocked(githead.getFileDiff).mockClear();
    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });

    await waitFor(() => {
      expect(githead.getRepoSummary).toHaveBeenCalledTimes(summaryCallsBeforeWatchEvent + 1);
    });
    expect(screen.getByText("initial-value")).toBeTruthy();
    expect(screen.queryByText("changed-value")).toBeNull();
    expect(githead.getFileDiff).toHaveBeenCalledOnce();
    expect(await screen.findByText("Loaded diff is out of date")).toBeTruthy();
  });

  it("refreshes the selected diff when Refresh diff is clicked after file status changes", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          })
        ]
      }))
      .mockResolvedValue(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "D"
          })
        ]
      }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce(createTextDiff("src/app.ts", "initial-value"))
      .mockResolvedValue(createTextDiff("src/app.ts", "changed-value"));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/app\.ts/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();

    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });

    await user.click(await screen.findByRole("button", { name: "New diff available" }));

    expect(await screen.findByText("changed-value")).toBeTruthy();
    expect(githead.getFileDiff).toHaveBeenCalledTimes(3);
  });

  it("does not refresh the selected diff when a watcher refresh only changes another file", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          }),
          createStatusFile("src/other.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          })
        ]
      }))
      .mockResolvedValue(createSummary({
        files: [
          createStatusFile("src/app.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          }),
          createStatusFile("src/other.ts", {
            isUnstaged: true,
            worktreeStatus: "D"
          })
        ]
      }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff("src/app.ts", "initial-value"));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/app\.ts/ }));
    expect(await screen.findByText("initial-value")).toBeTruthy();

    const summaryCallsBeforeWatchEvent = vi.mocked(githead.getRepoSummary).mock.calls.length;
    vi.mocked(githead.getFileDiff).mockClear();
    await act(async () => {
      emitRepoChanged();
      await flushRendererAsync();
    });

    await waitFor(() => {
      expect(githead.getRepoSummary).toHaveBeenCalledTimes(summaryCallsBeforeWatchEvent + 1);
    });
    expect(githead.getFileDiff).toHaveBeenCalledOnce();
    expect(screen.queryByText("Loaded diff is out of date")).toBeNull();
  });

  it("logs commit output without rendering it as inline commit feedback", async () => {
    const user = userEvent.setup();
    const longCommitOutput = [
      "[main 1234567] feat: log commit output",
      " create mode 100644 src/renderer/App.tsx",
      " create mode 100644 src/renderer/App.test.tsx"
    ].join("\n");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({ stdout: longCommitOutput }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    expect((screen.getByRole("button", { name: "Commit 1 file" }) as HTMLButtonElement).disabled).toBe(true);

    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: log commit output");
    expect((screen.getByRole("button", { name: "Commit 1 file" }) as HTMLButtonElement).disabled).toBe(false);

    const commitButton = screen.getByRole("button", { name: "Commit 1 file" });
    await user.click(commitButton);

    await waitFor(() => {
      expect(githead.commitWithRemoteCheck).toHaveBeenCalledWith({
        repoPath,
        message: "feat: log commit output",
        operationId: expect.any(String)
      });
    });

    await waitFor(() => {
      expect(commitButton.querySelector(".operation-button-feedback")?.getAttribute("data-feedback")).toBe("success");
    });

    expect(screen.getByLabelText("Commit staged files").querySelector(".status-text")).toBeNull();
    await openWorkspaceView("Activity log", user);
    expect(await screen.findByText("Output available")).toBeTruthy();
    expect(screen.getByText(/create mode 100644 src\/renderer\/App\.tsx/)).toBeTruthy();
  });

  it("generates a commit message from the primary Generate button", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.generateCommitMessage).mockResolvedValue({
      repoPath,
      exitCode: 0,
      stdout: "feat: add generated context menu",
      stderr: ""
    });

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));

    await waitFor(() => {
      expect(githead.generateCommitMessage).toHaveBeenCalledWith({
        repoPath,
        operationId: expect.any(String)
      });
    });
    expect((screen.getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement).value).toBe("feat: add generated context menu");
  });

  it("keeps a newer draft and offers a late generated message as a suggestion", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    const message = within(commitPanel).getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement;
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));
    await user.type(message, "fix: keep my draft");

    pendingGeneration.resolve({
      repoPath,
      exitCode: 0,
      stdout: "feat: use generated draft",
      stderr: ""
    });

    const suggestion = await within(commitPanel).findByRole("status", { name: "Generated commit message suggestion" });
    expect(message.value).toBe("fix: keep my draft");
    expect(suggestion.textContent).toContain("feat: use generated draft");
    expect(within(suggestion).getByRole("button", { name: "Replace" })).toBeTruthy();
    expect(within(suggestion).getByRole("button", { name: "Dismiss" })).toBeTruthy();

    await user.click(within(suggestion).getByRole("button", { name: "Replace" }));
    expect(message.value).toBe("feat: use generated draft");
    expect(within(commitPanel).queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
  });

  it("applies a generated message when a filesystem event leaves staged changes unchanged", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/context.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    const message = within(commitPanel).getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement;
    await user.type(message, "fix: keep current context");
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));
    act(() => emitRepoChanged());

    pendingGeneration.resolve({
      repoPath,
      exitCode: 0,
      stdout: "fix: generated from old context",
      stderr: "",
      sourceChanged: false
    });

    await waitFor(() => expect(message.value).toBe("fix: generated from old context"));
    expect(within(commitPanel).queryByRole("status", { name: "Generated commit message suggestion" })).toBeNull();
  });

  it("offers a generated message for review when staged changes change during generation", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/context.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    const message = within(commitPanel).getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement;
    await user.type(message, "fix: keep current context");
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));
    act(() => emitRepoChanged());

    pendingGeneration.resolve({
      repoPath,
      exitCode: 0,
      stdout: "fix: generated from old context",
      stderr: "",
      sourceChanged: true
    });

    const suggestion = await within(commitPanel).findByRole("status", { name: "Generated commit message suggestion" });
    expect(message.value).toBe("fix: keep current context");
    expect(suggestion.textContent).toContain("Staged changes changed while this message was being generated.");
  });

  it("shows accessible progress on the primary Generate button", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/progress.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));

    const generatingButton = await within(commitPanel).findByRole("button", { name: "Generating…" });
    expect((generatingButton as HTMLButtonElement).disabled).toBe(true);
    expect(generatingButton.getAttribute("aria-busy")).toBe("true");
    expect(generatingButton.querySelector(".animate-spin")).toBeTruthy();
    expect(within(commitPanel).getByRole("status", { name: "Commit message generation status" }).textContent).toBe("Generating commit message.");

    pendingGeneration.resolve({ repoPath, exitCode: 0, stdout: "fix: show progress", stderr: "" });
    await waitFor(() => expect(within(commitPanel).getByRole("button", { name: /^Generate$/ })).toBeTruthy());
  });

  it("stops commit message generation without reporting cancellation as a failure", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/cancel.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: /^Generate$/ }));
    await user.click(await screen.findByRole("button", { name: "Stop" }));

    const operationId = vi.mocked(githead.generateCommitMessage).mock.calls[0]?.[0].operationId;
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId }));
    expect((screen.getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(true);

    pendingGeneration.resolve({ repoPath, exitCode: -1, stdout: "", stderr: "Operation was cancelled." });
    await waitFor(() => expect(within(commitPanel).getByRole("button", { name: /^Generate$/ })).toBeTruthy());
    expect(within(commitPanel).queryByRole("alert")).toBeNull();

    await openWorkspaceView("Activity log", user);
    expect(screen.queryByText(/Operation was cancelled/)).toBeNull();
    expect(screen.queryByText(/Generating commit message exited with code/)).toBeNull();
  });

  it("opens Generate with context and sends trimmed context with the request", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.generateCommitMessage).mockResolvedValue({
      repoPath,
      exitCode: 0,
      stdout: "fix: preserve project naming",
      stderr: ""
    });

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: "More generate actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Generate with context" }));

    const dialog = await screen.findByRole("dialog", { name: "Generate with context" });
    await user.type(within(dialog).getByLabelText("Change context"), "  Preserve legacy project naming.  ");
    await user.click(within(dialog).getByRole("button", { name: /^Generate$/ }));

    await waitFor(() => {
      expect(githead.generateCommitMessage).toHaveBeenCalledWith({
        repoPath,
        additionalContext: "Preserve legacy project naming.",
        operationId: expect.any(String)
      });
    });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Generate with context" })).toBeNull();
    });
  });

  it("stops Generate with context and closes the dialog after one action", async () => {
    const user = userEvent.setup();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitMessage>>>();
    const pendingCancellation = defer<Awaited<ReturnType<typeof githead.cancelGitOperation>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/context.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.generateCommitMessage).mockReturnValue(pendingGeneration.promise);
    vi.mocked(githead.cancelGitOperation).mockReturnValue(pendingCancellation.promise);

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: "More generate actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Generate with context" }));

    const dialog = await screen.findByRole("dialog", { name: "Generate with context" });
    await user.type(within(dialog).getByLabelText("Change context"), "Explain the behavior");
    await user.click(within(dialog).getByRole("button", { name: /^Generate$/ }));
    await user.click(within(dialog).getByRole("button", { name: "Stop" }));

    expect((within(dialog).getByRole("button", { name: "Stopping…" }) as HTMLButtonElement).disabled).toBe(true);
    pendingCancellation.resolve({ accepted: true, state: "cancelling" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Generate with context" })).toBeNull());

    pendingGeneration.resolve({ repoPath, exitCode: -1, stdout: "", stderr: "Operation was cancelled." });
    await waitFor(() => expect(within(commitPanel).getByRole("button", { name: /^Generate$/ })).toBeTruthy());
  });

  it("keeps Generate with context open when generation fails", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.generateCommitMessage).mockResolvedValue({
      repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "OpenRouter request failed."
    });

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: "More generate actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Generate with context" }));

    const dialog = await screen.findByRole("dialog", { name: "Generate with context" });
    const contextInput = within(dialog).getByLabelText("Change context") as HTMLTextAreaElement;
    await user.type(contextInput, "Important product context");
    await user.click(within(dialog).getByRole("button", { name: /^Generate$/ }));

    await waitFor(() => {
      expect(githead.generateCommitMessage).toHaveBeenCalledWith({
        repoPath,
        additionalContext: "Important product context",
        operationId: expect.any(String)
      });
    });
    expect(await screen.findByRole("dialog", { name: "Generate with context" })).toBeTruthy();
    expect(contextInput.value).toBe("Important product context");
    expect(within(dialog).getByRole("alert").textContent).toBe("OpenRouter request failed.");
  });

  it("keeps Generate with context disabled until context is provided", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    const commitPanel = await screen.findByLabelText("Commit staged files");
    await user.click(within(commitPanel).getByRole("button", { name: "More generate actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Generate with context" }));

    const dialog = await screen.findByRole("dialog", { name: "Generate with context" });
    const submitButton = within(dialog).getByRole("button", { name: /^Generate$/ });
    expect((submitButton as HTMLButtonElement).disabled).toBe(true);

    await user.type(within(dialog).getByLabelText("Change context"), "   ");
    expect((submitButton as HTMLButtonElement).disabled).toBe(true);

    await user.type(within(dialog).getByLabelText("Change context"), "why");
    expect((submitButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps repository status and history cached after commit plan generation succeeds", async () => {
    const user = userEvent.setup();
    const runHistoryPreload = installHistoryPreloadProbe();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/plan.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "Existing history"
    })]);
    vi.mocked(githead.generateCommitPlan).mockResolvedValue({
      repoPath,
      exitCode: 0,
      plan: {
        granularity: "file",
        changes: [{
          id: "change-1",
          path: "src/plan.ts",
          kind: "file",
          label: "Whole file",
          fingerprint: "b".repeat(64)
        }],
        groups: [{
          id: "group-1",
          message: "feat: keep generation read-only",
          rationale: "Keeps cached repository views intact.",
          changeIds: ["change-1"]
        }],
        unassignedChangeIds: []
      },
      stderr: ""
    });

    render(<App />);

    await user.click(await screen.findByRole("tab", { name: /^History$/ }));
    expect(await screen.findByText("Existing history")).toBeTruthy();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));

    vi.mocked(githead.getRepoIdentity).mockClear();
    vi.mocked(githead.getRepoStatus).mockClear();
    vi.mocked(githead.getRepoMetadata).mockClear();
    await user.click(screen.getByRole("button", { name: "Generate plan" }));
    expect(await screen.findByDisplayValue("feat: keep generation read-only")).toBeTruthy();
    await flushRendererAsync();

    expect(githead.getRepoIdentity).not.toHaveBeenCalled();
    expect(githead.getRepoStatus).not.toHaveBeenCalled();
    expect(githead.getRepoMetadata).not.toHaveBeenCalled();

    runHistoryPreload();
    await flushRendererAsync();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps repository status and history cached after commit plan generation fails", async () => {
    const user = userEvent.setup();
    const runHistoryPreload = installHistoryPreloadProbe();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/failed-plan.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "Cached history"
    })]);
    vi.mocked(githead.generateCommitPlan).mockResolvedValue({
      repoPath,
      exitCode: 1,
      plan: null,
      stderr: "Provider unavailable."
    });

    render(<App />);

    await user.click(await screen.findByRole("tab", { name: /^History$/ }));
    expect(await screen.findByText("Cached history")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));

    vi.mocked(githead.getRepoIdentity).mockClear();
    vi.mocked(githead.getRepoStatus).mockClear();
    vi.mocked(githead.getRepoMetadata).mockClear();
    await user.click(screen.getByRole("button", { name: "Generate plan" }));
    expect((await screen.findByRole("alert")).textContent).toBe("Provider unavailable.");
    await flushRendererAsync();

    expect(githead.getRepoIdentity).not.toHaveBeenCalled();
    expect(githead.getRepoStatus).not.toHaveBeenCalled();
    expect(githead.getRepoMetadata).not.toHaveBeenCalled();
    runHistoryPreload();
    await flushRendererAsync();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
  });

  it("keeps repository state cached and treats accepted commit plan cancellation as neutral", async () => {
    const user = userEvent.setup();
    const runHistoryPreload = installHistoryPreloadProbe();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitPlan>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/cancelled-plan.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({
      hash: "d".repeat(40),
      shortHash: "ddddddd",
      subject: "Still cached"
    })]);
    vi.mocked(githead.generateCommitPlan).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    await user.click(await screen.findByRole("tab", { name: /^History$/ }));
    expect(await screen.findByText("Still cached")).toBeTruthy();
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));

    vi.mocked(githead.getRepoIdentity).mockClear();
    vi.mocked(githead.getRepoStatus).mockClear();
    vi.mocked(githead.getRepoMetadata).mockClear();
    await user.click(screen.getByRole("button", { name: "Generate plan" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    const operationId = vi.mocked(githead.generateCommitPlan).mock.calls[0]?.[0].operationId;
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId }));
    pendingGeneration.resolve({
      repoPath,
      exitCode: -1,
      plan: null,
      stderr: "Operation was cancelled."
    });
    await waitFor(() => expect(screen.getByRole("button", { name: "Generate plan" })).toBeTruthy());
    await flushRendererAsync();

    expect(screen.queryByRole("alert")).toBeNull();
    expect(githead.getRepoIdentity).not.toHaveBeenCalled();
    expect(githead.getRepoStatus).not.toHaveBeenCalled();
    expect(githead.getRepoMetadata).not.toHaveBeenCalled();
    runHistoryPreload();
    await flushRendererAsync();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);

    await openWorkspaceView("Activity log", user);
    expect(screen.queryByText(/Operation was cancelled/)).toBeNull();
    expect(screen.queryByText(/Generating commit plan exited with code/)).toBeNull();
  });

  it("starts only one commit plan generation while a trust check is pending", async () => {
    const user = userEvent.setup();
    const pendingTrust = defer<{ trusted: boolean }>();
    const pendingGeneration = defer<Awaited<ReturnType<typeof githead.generateCommitPlan>>>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/concurrent-plan.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    vi.mocked(githead.generateCommitPlan).mockReturnValue(pendingGeneration.promise);

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));
    vi.mocked(githead.getRepoTrust).mockClear();
    vi.mocked(githead.getRepoTrust).mockReturnValue(pendingTrust.promise);

    const generateButton = screen.getByRole("button", { name: "Generate plan" });
    act(() => {
      generateButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      generateButton.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await waitFor(() => expect(githead.getRepoTrust).toHaveBeenCalledTimes(1));

    pendingTrust.resolve({ trusted: true });
    await flushRendererAsync();

    expect(githead.generateCommitPlan).toHaveBeenCalledTimes(1);
    const operationId = vi.mocked(githead.generateCommitPlan).mock.calls[0]?.[0].operationId;
    await user.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId }));

    pendingGeneration.resolve({ repoPath, exitCode: -1, plan: null, stderr: "Operation was cancelled." });
    await waitFor(() => expect(screen.getByRole("button", { name: "Generate plan" })).toBeTruthy());
  });

  it("requests repository trust once before committing and remembers the decision", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockResolvedValueOnce({ trusted: false })
      .mockResolvedValue({ trusted: true });
    vi.mocked(githead.addRepoTrust).mockResolvedValue({
      trusted: true
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: trust repo");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    await waitFor(() => {
      expect(githead.addRepoTrust).toHaveBeenCalledWith({
        repoPath
      });
      expect(githead.commitWithRemoteCheck).toHaveBeenCalledWith({
        repoPath,
        message: "feat: trust repo",
        operationId: expect.any(String)
      });
    });
    expect(githead.addRepoTrust).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog", { name: "Do you trust this workspace?" })).toBeNull();
  });

  it("does not run risky git operations when repository trust is declined", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockResolvedValue({ trusted: false });
    vi.mocked(githead.addRepoTrust).mockResolvedValue({ trusted: false });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: decline trust");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    await waitFor(() => {
      expect(githead.addRepoTrust).toHaveBeenCalledWith({
        repoPath
      });
    });
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
  });

  it("does not repeat a declined trust request during the modal focus refresh", async () => {
    const user = userEvent.setup();
    const pendingTrust = defer<{ trusted: boolean }>();
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockResolvedValue({ trusted: false });
    vi.mocked(githead.addRepoTrust).mockReturnValueOnce(pendingTrust.promise);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: decline trust once");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(githead.addRepoTrust).toHaveBeenCalledTimes(1));

    fireEvent.blur(window);
    fireEvent.focus(window);
    pendingTrust.resolve({ trusted: false });
    await flushRendererAsync();

    expect(githead.addRepoTrust).toHaveBeenCalledTimes(1);
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
  });

  it("does not retarget a pending repository trust request after a repository switch", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Trust-B";
    const pendingRepositoryChoice = defer<string | null>();
    const pendingTrust = defer<{ trusted: boolean }>();
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingRepositoryChoice.promise);
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockResolvedValueOnce({ trusted: false })
      .mockResolvedValue({ trusted: true });
    vi.mocked(githead.addRepoTrust).mockReturnValueOnce(pendingTrust.promise);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      files: [createStatusFile("src/trust.ts", { indexStatus: "M", isStaged: true })]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/trust\.ts/ });
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.chooseRepo).toHaveBeenCalledTimes(1));
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: trust A");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    await waitFor(() => expect(githead.addRepoTrust).toHaveBeenCalledWith({ repoPath }));
    pendingRepositoryChoice.resolve(otherRepo);

    await waitFor(() => expect(screen.getByRole("button", { name: "Switch repository: Trust-B" })).toBeTruthy());
    pendingTrust.resolve({ trusted: true });
    await flushRendererAsync();

    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
  });

  it("prompts for Git identity when commit fails with missing author identity and retries after saving", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitWithRemoteCheck)
      .mockResolvedValueOnce(createCommitResult({
        exitCode: 1,
        stderr: "Author identity unknown",
        errorKind: "missing-author-identity"
      }))
      .mockResolvedValueOnce(createCommitResult({
        stdout: "[main abc123] feat: identify author\n"
      }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: identify author");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    expect(await screen.findByRole("dialog", { name: "Set Git author identity" })).toBeTruthy();
    await user.type(screen.getByLabelText("Name"), "Taylor");
    await user.type(screen.getByLabelText("Email"), "taylor@example.test");
    await user.click(screen.getByRole("button", { name: "Save and retry commit" }));

    await waitFor(() => {
      expect(githead.saveGitIdentity).toHaveBeenCalledWith({
        repoPath,
        name: "Taylor",
        email: "taylor@example.test",
        scope: "repository",
        operationId: expect.any(String)
      });
      expect(githead.commitWithRemoteCheck).toHaveBeenCalledTimes(2);
      expect(githead.commitWithRemoteCheck).toHaveBeenLastCalledWith({
        repoPath,
        message: "feat: identify author",
        operationId: expect.any(String)
      });
    });
    expect((screen.getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement).value).toBe("");
  });

  it("does not open an old repository identity retry after identity loading crosses a repository switch", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Identity-B";
    const pendingIdentity = defer<GitIdentitySettings>();
    const pendingRepositoryChoice = defer<string | null>();
    let waitForRepositoryAIdentity = false;
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingRepositoryChoice.promise);
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      files: [createStatusFile(
        requestedRepoPath === repoPath ? "src/identity-a.ts" : "src/identity-b.ts",
        { indexStatus: "M", isStaged: true }
      )]
    }));
    vi.mocked(githead.getGitIdentity).mockImplementation((requestedRepoPath) => {
      if (requestedRepoPath === repoPath && waitForRepositoryAIdentity) {
        return pendingIdentity.promise;
      }
      return Promise.reject(new Error("Identity unavailable during startup."));
    });
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({
      exitCode: 1,
      stderr: "Author identity unknown",
      errorKind: "missing-author-identity"
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/identity-a\.ts/ });
    await waitFor(() => expect(vi.mocked(githead.getGitIdentity).mock.calls.length).toBeGreaterThan(0));
    await flushRendererAsync();
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.chooseRepo).toHaveBeenCalledTimes(1));
    const identityCallsBeforeCommit = vi.mocked(githead.getGitIdentity).mock.calls.length;
    waitForRepositoryAIdentity = true;
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: identity A");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(vi.mocked(githead.getGitIdentity).mock.calls.length).toBeGreaterThan(identityCallsBeforeCommit));

    pendingRepositoryChoice.resolve(otherRepo);
    await screen.findByRole("option", { name: /src\/identity-b\.ts/ });
    pendingIdentity.resolve({
      scope: "repository",
      repositoryOverrideEnabled: true,
      name: "Repository A User",
      email: "a@example.test",
      repository: { name: "Repository A User", email: "a@example.test" },
      global: { name: "", email: "" }
    });
    await flushRendererAsync();

    expect(screen.queryByRole("dialog", { name: "Set Git author identity" })).toBeNull();
    expect(githead.saveGitIdentity).not.toHaveBeenCalled();
    expect(githead.commitWithRemoteCheck).toHaveBeenCalledTimes(1);
  });

  it("saves missing Git identity globally when selected", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitWithRemoteCheck)
      .mockResolvedValueOnce(createCommitResult({
        exitCode: 1,
        stderr: "fatal: unable to auto-detect email address",
        errorKind: "missing-author-identity"
      }))
      .mockResolvedValueOnce(createCommitResult());

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: global identity");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await screen.findByRole("dialog", { name: "Set Git author identity" });
    await user.type(screen.getByLabelText("Name"), "Taylor");
    await user.type(screen.getByLabelText("Email"), "taylor@example.test");
    await user.click(screen.getByRole("radio", { name: "Global" }));
    await user.click(screen.getByRole("button", { name: "Save and retry commit" }));

    await waitFor(() => {
      expect(githead.saveGitIdentity).toHaveBeenCalledWith(expect.objectContaining({
        scope: "global",
        operationId: expect.any(String)
      }));
    });
  });

  it("keeps the Git identity prompt open when saving identity fails", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({
      exitCode: 1,
      stderr: "Author identity unknown",
      errorKind: "missing-author-identity"
    }));
    vi.mocked(githead.saveGitIdentity).mockRejectedValue(new Error("error: could not lock config file"));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: identity failure");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await user.type(await screen.findByLabelText("Name"), "Taylor");
    await user.type(screen.getByLabelText("Email"), "taylor@example.test");
    await user.click(screen.getByRole("button", { name: "Save and retry commit" }));

    expect(await screen.findByText("error: could not lock config file")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Set Git author identity" })).toBeTruthy();
    expect(githead.commitWithRemoteCheck).toHaveBeenCalledTimes(1);
  });

  it("does not retry the commit when the Git identity prompt is canceled", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "A",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({
      exitCode: 1,
      stderr: "Author identity unknown",
      errorKind: "missing-author-identity"
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: cancel identity");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await user.click(await screen.findByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Set Git author identity" })).toBeNull();
    });
    expect(githead.saveGitIdentity).not.toHaveBeenCalled();
    expect(githead.commitWithRemoteCheck).toHaveBeenCalledTimes(1);
  });

  it("commits without the upstream check when it is turned off", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: false,
      gitBehaviors: {
        tagPushBehavior: "all",
        requireUpToDateUpstreamBeforeCommit: false
      },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/safe.ts", { indexStatus: "M", isStaged: true })]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/safe\.ts/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "fix: local commit");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    await waitFor(() => expect(githead.commitChanges).toHaveBeenCalledWith({
      repoPath,
      message: "fix: local commit",
      operationId: expect.any(String)
    }));
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
  });

  it("says when a commit went ahead without reaching the remote", async () => {
    const user = userEvent.setup();
    const remoteCheckWarning = "Githead could not check origin for new commits. It compared with the last fetched origin/main instead.";
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/offline.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue(createCommitResult({ remoteCheckWarning }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/offline\.ts/ });
    const message = screen.getByPlaceholderText("Summarize staged changes...");
    await user.type(message, "fix: offline commit");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    expect(await screen.findByText(remoteCheckWarning)).toBeTruthy();
    expect((message as HTMLTextAreaElement).value).toBe("");
  });

  it("keeps the upstream safety check when retrying after Git identity is saved", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: false,
      gitBehaviors: {
        tagPushBehavior: "all",
        requireUpToDateUpstreamBeforeCommit: true
      },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/safe-identity.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.commitWithRemoteCheck)
      .mockResolvedValueOnce({
        repoPath,
        exitCode: 1,
        stdout: "",
        stderr: "Author identity unknown",
        errorKind: "missing-author-identity",
        outcome: "commit-failed",
        commitCreated: false,
        branchName: "main",
        ahead: 0,
        behind: 0
      })
      .mockResolvedValueOnce({
        repoPath,
        exitCode: 0,
        stdout: "[main abc123] fix: safe identity retry\n",
        stderr: "",
        outcome: "committed",
        commitCreated: true,
        branchName: "main",
        ahead: 0,
        behind: 0
      });

    render(<App />);

    await screen.findByRole("option", { name: /src\/safe-identity\.ts/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "fix: safe identity retry");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await user.type(await screen.findByLabelText("Name"), "Taylor");
    await user.type(screen.getByLabelText("Email"), "taylor@example.test");
    await user.click(screen.getByRole("button", { name: "Save and retry commit" }));

    await waitFor(() => expect(githead.commitWithRemoteCheck).toHaveBeenCalledTimes(2));
    expect(githead.commitWithRemoteCheck).toHaveBeenLastCalledWith({
      repoPath,
      message: "fix: safe identity retry",
      operationId: expect.any(String)
    });
    expect(githead.commitChanges).not.toHaveBeenCalled();
  });

  it("keeps the staged commit ready when the upstream check finds remote commits", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: false,
      gitBehaviors: {
        tagPushBehavior: "all",
        requireUpToDateUpstreamBeforeCommit: true
      },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/safe.ts", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.commitWithRemoteCheck).mockResolvedValue({
      repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "The remote branch has 1 new commit. Pull or rebase before committing. No commit was created.",
      outcome: "remote-ahead",
      commitCreated: false,
      branchName: "main",
      ahead: 0,
      behind: 1
    });

    render(<App />);

    await screen.findByRole("option", { name: /src\/safe\.ts/ });
    const message = screen.getByPlaceholderText("Summarize staged changes...");
    await user.type(message, "fix: safe commit");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));

    expect((await screen.findByRole("alert")).textContent).toContain("No commit was created");
    expect((message as HTMLTextAreaElement).value).toBe("fix: safe commit");
    expect(githead.commitChanges).not.toHaveBeenCalled();
  });

  it("uses one coordinated safety check, commit, and push operation", async () => {
    const user = userEvent.setup();
    const pendingCommit = defer<GitCommitAndPushResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      ahead: 0,
      behind: 0,
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "M",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitAndPush).mockReturnValue(pendingCommit.promise);

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "fix: restore commit and push");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));
    await waitFor(() => expect(githead.commitAndPush).toHaveBeenCalledWith({
      repoPath,
      message: "fix: restore commit and push",
      operationId: expect.any(String)
    }));
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.runGitAction).not.toHaveBeenCalled();

    pendingCommit.resolve({
      ...createOperationResult(),
      outcome: "pushed",
      commitCreated: true,
      branchName: "main",
      ahead: 0,
      behind: 0,
      previousHeadOid: "a".repeat(40),
      headOid: "b".repeat(40),
      canUndoCommit: false
    });
    await waitFor(() => expect((screen.getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement).value).toBe(""));
  });

  it("keeps a partial automatic tag-push failure out of the commit box", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      ahead: 0,
      behind: 0,
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "M",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitAndPush).mockResolvedValue({
      ...createOperationResult({
        exitCode: 1,
        stderr: "Branch push to 'origin' succeeded, but the automatic tag push failed. The branch remains pushed and was not rolled back."
      }),
      outcome: "push-failed",
      commitCreated: true,
      branchName: "main",
      ahead: 0,
      behind: 0,
      previousHeadOid: "a".repeat(40),
      headOid: "b".repeat(40),
      canUndoCommit: false,
      push: {
        branchSucceeded: true,
        partialSuccess: true,
        remoteName: "origin",
        tagPushBehavior: "all",
        tagOutcome: "failed"
      }
    });

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    const message = screen.getByPlaceholderText("Summarize staged changes...");
    await user.type(message, "fix: keep tag failures in activity");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));

    await waitFor(() => expect((message as HTMLTextAreaElement).value).toBe(""));
    expect(screen.queryByRole("alert")).toBeNull();
    const activityLog = screen.getByRole("button", { name: "Activity log, unread error details available" });
    expect(activityLog.getAttribute("data-attention")).toBe("error");
    expect(activityLog.querySelector(".activity-log-attention-indicator")?.getAttribute("data-attention")).toBe("error");
  });

  it("shows a safety warning without creating a commit when the fetched remote is ahead", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/renderer/App.tsx", {
          indexStatus: "M",
          isStaged: true
        })
      ]
    }));
    vi.mocked(githead.commitAndPush).mockResolvedValue({
      ...createOperationResult({ exitCode: -1, stderr: "The remote branch has 2 new commits. Pull or rebase before committing and pushing. No commit was created." }),
      outcome: "remote-ahead",
      commitCreated: false,
      branchName: "main",
      ahead: 0,
      behind: 2,
      previousHeadOid: null,
      headOid: null,
      canUndoCommit: false
    });

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "fix: failed commit");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));
    expect((await screen.findByRole("alert")).textContent).toContain("No commit was created");
    expect(githead.commitAndPush).toHaveBeenCalledTimes(1);
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it("asks the user to publish an untracked branch before creating the commit", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      upstream: null,
      ahead: null,
      behind: null,
      remotes: [
        { name: "origin", url: "https://example.test/repo.git", direction: "fetch" },
        { name: "origin", url: "https://example.test/repo.git", direction: "push" }
      ],
      files: [createStatusFile("src/renderer/App.tsx", { indexStatus: "M", isStaged: true })]
    }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: publish safely");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));

    expect(await screen.findByRole("dialog", { name: "Publish branch" })).toBeTruthy();
    expect(screen.getByText(/No commit has been created/)).toBeTruthy();
    expect(githead.commitAndPush).not.toHaveBeenCalled();
    expect(githead.commitWithRemoteCheck).not.toHaveBeenCalled();
  });

  it("offers and runs the guarded undo after a non-fast-forward race", async () => {
    const user = userEvent.setup();
    const previousHeadOid = "a".repeat(40);
    const headOid = "b".repeat(40);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/renderer/App.tsx", { indexStatus: "M", isStaged: true })]
    }));
    vi.mocked(githead.commitAndPush).mockResolvedValue({
      ...createOperationResult({ exitCode: 1, stderr: "The remote changed after the safety check. You can undo the new commit and keep its changes staged." }),
      outcome: "push-failed",
      commitCreated: true,
      branchName: "main",
      ahead: 0,
      behind: 0,
      previousHeadOid,
      headOid,
      canUndoCommit: true
    });
    vi.mocked(githead.undoCommitAndKeepStaged).mockResolvedValue(createOperationResult({ stdout: "Commit undone. Its changes remain staged." }));

    render(<App />);

    await screen.findByRole("option", { name: /src\/renderer\/App\.tsx/ });
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "fix: raced push");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));
    await user.click(await screen.findByRole("button", { name: "Undo commit" }));

    await waitFor(() => expect(githead.undoCommitAndKeepStaged).toHaveBeenCalledWith({
      repoPath,
      branchName: "main",
      expectedHeadOid: headOid,
      previousHeadOid,
      operationId: expect.any(String)
    }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Undo commit" })).toBeNull());
  });

  it("does not apply a late commit-and-push result to a newly selected repository", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Commit-B";
    const pendingCommit = defer<GitCommitAndPushResult>();
    const pendingRepositoryChoice = defer<string | null>();
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingRepositoryChoice.promise);
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      ahead: 1,
      behind: 0,
      files: [createStatusFile(
        requestedRepoPath === repoPath ? "src/a.ts" : "src/b.ts",
        { indexStatus: "M", isStaged: true }
      )]
    }));
    vi.mocked(githead.commitAndPush).mockReturnValue(pendingCommit.promise);

    render(<App />);

    await screen.findByRole("option", { name: /src\/a\.ts/ });
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.chooseRepo).toHaveBeenCalledTimes(1));
    await user.type(screen.getByPlaceholderText("Summarize staged changes..."), "feat: repository A");
    await user.click(screen.getByRole("button", { name: "More commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Commit & Push" }));
    await waitFor(() => expect(githead.commitAndPush).toHaveBeenCalledWith({
      repoPath,
      message: "feat: repository A",
      operationId: expect.any(String)
    }));

    pendingCommit.resolve({
      ...createOperationResult({ repoPath }),
      outcome: "pushed",
      commitCreated: true,
      branchName: "main",
      ahead: 0,
      behind: 0,
      previousHeadOid: "a".repeat(40),
      headOid: "b".repeat(40),
      canUndoCommit: false
    });
    pendingRepositoryChoice.resolve(otherRepo);
    await screen.findByRole("option", { name: /src\/b\.ts/ });
    const message = screen.getByPlaceholderText("Summarize staged changes...") as HTMLTextAreaElement;
    await user.clear(message);
    await user.type(message, "feat: repository B");

    await flushRendererAsync();

    expect(message.value).toBe("feat: repository B");
  });

  it("subscribes to git output and removes the listener on unmount", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());
    const view = render(<App />);

    await waitForRepositoryWorkspace();
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "fetch output\n",
      timestamp: new Date().toISOString()
    });

    const activityLog = await screen.findByRole("button", { name: "Activity log, unread output available" });
    expect(activityLog.querySelector(".activity-log-attention-indicator")).not.toBeNull();
    await chooseSwitcherOption("Activity log, unread output available", user);
    await waitFor(() => expect(activityLog.getAttribute("data-attention")).toBe("none"));
    expect(screen.getByRole("tab", { name: "Activity log", selected: true })).toBeTruthy();
    expect(await screen.findByText("Output available")).toBeTruthy();
    expect(screen.getByText(/fetch output/)).toBeTruthy();

    view.unmount();

    expect(cleanupGitOutput).toHaveBeenCalledTimes(1);
    expect(cleanupRepoChanged).toHaveBeenCalledTimes(1);
    expect(cleanupUpdateState).toHaveBeenCalledTimes(1);
  });

  it("downloads an available app update from the update control", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "available",
      availableVersion: "0.1.1",
      checkedAt: "2026-05-31T10:00:00Z"
    }));

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Update available" }));

    await waitFor(() => {
      expect(githead.downloadUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it("renders app update download progress from update state events", async () => {
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState());

    render(<App />);

    await waitForRepositoryWorkspace();
    updateStateCallback?.(createUpdateState({
      status: "downloading",
      availableVersion: "0.1.1",
      downloadPercent: 42
    }));

    const button = await screen.findByRole("button", { name: "Downloading 42%" });
    expect((button as HTMLButtonElement).disabled).toBe(true);
  });

  it("installs a downloaded app update after confirmation", async () => {
    const user = userEvent.setup();
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "downloaded",
      availableVersion: "0.1.1",
      downloadedVersion: "0.1.1",
      downloadPercent: 100
    }));

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Restart to update" }));

    await waitFor(() => {
      expect(githead.installUpdate).toHaveBeenCalledTimes(1);
    });
  });

  it("shows app release notes in a popover beside the update version", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "downloaded",
      availableVersion: "0.1.1",
      downloadedVersion: "0.1.1",
      downloadPercent: 100,
      releaseNotes: {
        version: "0.1.1",
        url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1",
        title: "Githead 0.1.1",
        body: "## Changes\n\n- Fixed update UI\n\n<strong>hidden</strong>",
        loading: false,
        error: null
      }
    }));

    render(<App />);

    expect(await screen.findByText("Version 0.1.1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Release notes" })).toBeNull();
    await user.hover(screen.getByRole("button", { name: "Restart to update" }));

    expect(await screen.findByRole("heading", { name: "Githead 0.1.1" })).toBeTruthy();
    // The release notes body uses the lazily loaded Markdown renderer, which can take longer than the default wait under a loaded full run.
    expect(await screen.findByRole("heading", { name: "Changes" }, { timeout: 5_000 })).toBeTruthy();
    expect(screen.getByText("Fixed update UI")).toBeTruthy();
    expect(document.querySelector("strong")).toBeNull();

    await user.click(screen.getByRole("button", { name: "Open on GitHub" }));
    expect(githead.openExternalUrl).toHaveBeenCalledWith({
      url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1"
    });
  });

  it("shows app release notes loading state", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "available",
      availableVersion: "0.1.1",
      releaseNotes: {
        version: "0.1.1",
        url: null,
        title: null,
        body: null,
        loading: true,
        error: null
      }
    }));

    render(<App />);

    await user.hover(await screen.findByRole("button", { name: "Update available" }));

    expect((await screen.findByRole("status")).textContent).toBe("Loading release notes");
  });

  it("shows app release notes errors without hiding update actions", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "available",
      availableVersion: "0.1.1",
      releaseNotes: {
        version: "0.1.1",
        url: null,
        title: null,
        body: null,
        loading: false,
        error: "Release notes are not published for this version."
      }
    }));

    render(<App />);

    expect(await screen.findByRole("button", { name: "Update available" })).toBeTruthy();
    await user.hover(screen.getByRole("button", { name: "Update available" }));

    expect((await screen.findByRole("status")).textContent).toBe("Release notes are not published for this version.");
  });

  it("retries app update checks from an error state", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getUpdateState).mockResolvedValue(createUpdateState({
      status: "error",
      message: "Could not check for updates. The GitHub release feed is not publicly available yet.",
      errorContext: "check",
      canRetry: true
    }));

    render(
      <TooltipProvider>
        <App />
      </TooltipProvider>
    );

    const button = await screen.findByRole("button", {
      name: "Update check failed: Could not check for updates. The GitHub release feed is not publicly available yet."
    });
    expect(button).toBeTruthy();
    expect(button.textContent).toContain("Update check failed");
    expect(button.getAttribute("aria-label")).toBe(
      "Update check failed: Could not check for updates. The GitHub release feed is not publicly available yet."
    );
    expect(screen.queryByText("Could not check for updates. The GitHub release feed is not publicly available yet.")).toBeNull();
    await user.click(button);

    await waitFor(() => {
      expect(githead.checkForUpdates).toHaveBeenCalledTimes(1);
    });
  });

  it("moves log clearing into the activity log tab", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());

    render(<App />);

    await waitForRepositoryWorkspace();
    expect(within(screen.getByLabelText("Commit staged files")).queryByRole("button", { name: /Clear log/ })).toBeNull();

    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "fetch output\n",
      timestamp: new Date().toISOString()
    });

    await openWorkspaceView("Activity log", user);
    expect(screen.getByText(/fetch output/)).toBeTruthy();

    const clearButton = screen.getByRole("button", { name: /Clear log/ }) as HTMLButtonElement;
    expect(clearButton.disabled).toBe(false);

    await user.click(clearButton);

    await waitFor(() => {
      expect(screen.queryByText(/fetch output/)).toBeNull();
    });
    expect((screen.getByRole("button", { name: /Clear log/ }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText("Empty")).toBeTruthy();
  });

  it("renders ANSI output without repeating stream labels for adjacent chunks", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());

    render(<App />);

    await waitForRepositoryWorkspace();
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "\u001B[36mcolored ",
      timestamp: new Date().toISOString()
    });
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "output\u001B[39m\n",
      timestamp: new Date().toISOString()
    });

    await openWorkspaceView("Activity log", user);

    expect((await screen.findByRole("log")).textContent).toContain("colored output");
    expect(screen.queryByText(String.fromCharCode(0x1b))).toBeNull();
    expect(screen.getAllByText("stdout")).toHaveLength(1);
  });

  it("copies raw activity log output", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());

    render(<App />);

    await waitForRepositoryWorkspace();
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "fetch output\n",
      timestamp: new Date().toISOString()
    });

    await openWorkspaceView("Activity log", user);
    await user.click(await screen.findByRole("button", { name: "Copy raw" }));

    expect(githead.copyTextToClipboard).toHaveBeenCalledWith({
      text: "[stdout] fetch output\n"
    });
  });

  it("toggles activity log line wrapping", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());

    render(<App />);

    await waitForRepositoryWorkspace();
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "long output\n",
      timestamp: new Date().toISOString()
    });

    await openWorkspaceView("Activity log", user);
    const wrapButton = await screen.findByRole("button", { name: "Enable line wrap" });
    expect(wrapButton.getAttribute("aria-pressed")).toBe("false");

    await user.click(wrapButton);

    expect(screen.getByRole("button", { name: "Disable line wrap" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("pauses activity log auto-scroll when the user scrolls away from the bottom", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary());

    render(<App />);

    await waitForRepositoryWorkspace();
    gitOutputCallback?.({
      runId: "run-1",
      action: "fetch",
      stream: "stdout",
      text: "fetch output\n",
      timestamp: new Date().toISOString()
    });

    await openWorkspaceView("Activity log", user);
    const output = await screen.findByRole("log");
    Object.defineProperty(output, "scrollHeight", {
      configurable: true,
      value: 1000
    });
    Object.defineProperty(output, "clientHeight", {
      configurable: true,
      value: 100
    });
    Object.defineProperty(output, "scrollTop", {
      configurable: true,
      writable: true,
      value: 100
    });

    fireEvent.scroll(output);

    expect(await screen.findByRole("button", { name: "Jump to latest" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Jump to latest" }));

    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Jump to latest" })).toBeNull();
    });
  });
});
