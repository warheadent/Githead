// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { gitCapabilities } from "../shared/types";
import {
  closeQuickSwitcher,
  createActionsConfig,
  createCommit,
  createCommitDetails,
  createOperationResult,
  createRepoSyncStatus,
  createRunResult,
  createSafeDirectorySummary,
  createStatusFile,
  createSummary,
  createTextDiff,
  defer,
  emitRepoChanged,
  flushRendererAsync,
  githead,
  openAddRepository,
  openBranchSwitcher,
  openQuickSwitcher,
  openSettings,
  openWorkspaceView,
  repoPath,
  repositoryOption,
  repositoryRecents,
  switchToRepository,
  waitForRepositoryWorkspace,
  type GitFileDiff,
  type GitheadApi,
  type GitIdentitySettings,
  type GitOperationResult,
  type GitRunResult,
  type RepoSummary
} from "./AppTestHarness";
import { App } from "./App";
import { REPOSITORY_ORGANIZATION_KEY } from "./repositoryOrganization";

type User = ReturnType<typeof userEvent.setup>;

/** Checks that the quick switcher marks this saved repository as the open one, then closes the switcher. */
async function expectCurrentRepository(path: string, user?: User): Promise<void> {
  expect((await repositoryOption(path, user)).getAttribute("aria-current")).toBe("true");
  await closeQuickSwitcher(user);
}

/** The repository rows of the open quick switcher, in order. */
function switcherRepositoryNames(): Array<string | null> {
  return within(screen.getByRole("dialog", { name: "Quick switcher" }))
    .getAllByRole("option", { name: /^Switch to / })
    .map((option) => option.getAttribute("aria-label"));
}

describe("App", () => {
  it("refreshes File Status after active repository file changes", async () => {
    const changedFile = createStatusFile("src/App.tsx", {
      isUnstaged: true,
      worktreeStatus: "M"
    });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary())
      .mockResolvedValue(createSummary({
        files: [
          changedFile
        ]
      }));

    render(<App />);
    await flushRendererAsync();
    await waitForRepositoryWorkspace();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);

    emitRepoChanged();
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("option", { name: /src\/App\.tsx/ })).toBeTruthy();
  });

  it("does not refresh File Status on idle timers", async () => {
    vi.useFakeTimers();

    render(<App />);
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).toHaveBeenCalledWith({
      repoPath,
      action: "fetch",
      operationId: expect.any(String)
    });
  });

  it("releases an old auto-fetch owner when the native picker switches repositories", async () => {
    vi.useFakeTimers();
    const nextRepoPath = "D:\\Work\\Picked";
    const pendingPicker = defer<string | null>();
    const pendingFetch = defer<GitRunResult>();
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingPicker.promise);
    vi.mocked(githead.runGitAction).mockReturnValue(pendingFetch.promise);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath
    }));

    render(<App />);
    await flushRendererAsync();
    // Fake timers stall the async helper's polling, so press the shortcut directly.
    fireEvent.keyDown(window, { key: "o", ctrlKey: true });
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("button", { name: "Open local folder…" }));
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();
    expect(githead.runGitAction).toHaveBeenCalledWith({
      repoPath,
      action: "fetch",
      operationId: expect.any(String)
    });

    await act(async () => {
      pendingPicker.resolve(nextRepoPath);
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    await flushRendererAsync();
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledWith(nextRepoPath);
    expect(screen.getByRole("button", { name: "Switch repository: Picked" })).toBeTruthy();
    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(false);

    pendingFetch.resolve(createRunResult("fetch", { repoPath }));
    await flushRendererAsync();

    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("Fetch running")).toBeNull();
  });

  it("refreshes repository state after a successful auto-fetch", async () => {
    vi.useFakeTimers();

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);
  });

  it("keeps the auto-fetch countdown after an intervening repository refresh", async () => {
    vi.useFakeTimers();

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    emitRepoChanged();
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).toHaveBeenCalledWith({
      repoPath,
      action: "fetch",
      operationId: expect.any(String)
    });
  });

  it("does not auto-fetch while another repository operation is running", async () => {
    vi.useFakeTimers();
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/pending.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/pending\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/pending.ts" }));
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
    pendingStage.resolve(createOperationResult());
    await flushRendererAsync();
  });

  it("lets the user cancel a pending repository operation", async () => {
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/pending.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/pending\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/pending.ts" }));
    await flushRendererAsync();

    const operationId = vi.mocked(githead.stageFiles).mock.calls[0]?.[0].operationId;
    expect(operationId).toEqual(expect.any(String));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flushRendererAsync();

    expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId });
    expect((screen.getByRole("button", { name: "Cancelling" }) as HTMLButtonElement).disabled).toBe(true);
    pendingStage.resolve(createOperationResult({ exitCode: -1, stderr: "Operation was cancelled." }));
    await flushRendererAsync();
  });

  it("recovers stale operation state when cancellation reports it missing", async () => {
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/stale.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);
    vi.mocked(githead.cancelGitOperation).mockResolvedValueOnce({ accepted: false, state: "not-found" });

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/stale\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/stale.ts" }));
    await flushRendererAsync();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flushRendererAsync();

    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(false);
    pendingStage.resolve(createOperationResult());
    await flushRendererAsync();
  });

  it("recovers a lost operation result from authoritative main-process state", async () => {
    vi.useFakeTimers();
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/lost-result.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);
    vi.mocked(githead.getGitOperationStates).mockImplementation(async ({ operationIds }) => (
      operationIds.map((operationId) => ({ operationId, state: "not-found" }))
    ));

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/lost-result\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/lost-result.ts" }));
    await flushRendererAsync();

    const operationId = vi.mocked(githead.stageFiles).mock.calls[0]?.[0].operationId;
    vi.mocked(githead.getRepoStatus).mockClear();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    await flushRendererAsync();

    expect(githead.getGitOperationStates).toHaveBeenCalledWith({ operationIds: [operationId] });
    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(false);
    expect(githead.getRepoStatus).toHaveBeenCalled();

    pendingStage.resolve(createOperationResult());
    await flushRendererAsync();
    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("keeps an operation locked when cancellation transport fails and permits a retry", async () => {
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/retry-cancel.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);
    vi.mocked(githead.cancelGitOperation)
      .mockRejectedValueOnce(new Error("Cancellation IPC failed."))
      .mockResolvedValueOnce({ accepted: true, state: "cancelling" });

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/retry-cancel\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/retry-cancel.ts" }));
    await flushRendererAsync();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await flushRendererAsync();

    expect(screen.getByRole("alert").textContent).toContain("Cancellation IPC failed.");
    expect((screen.getByRole("button", { name: /^Fetch$/ }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Retry Cancel" }));
    await flushRendererAsync();

    expect(githead.cancelGitOperation).toHaveBeenCalledTimes(2);
    expect((screen.getByRole("button", { name: "Cancelling" }) as HTMLButtonElement).disabled).toBe(true);

    pendingStage.resolve(createOperationResult({ exitCode: -1, stderr: "Operation was cancelled." }));
    await flushRendererAsync();
  });

  it("does not start auto-fetch if an operation begins while trust is loading", async () => {
    vi.useFakeTimers();
    const pendingTrust = defer<{ trusted: boolean }>();
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockReturnValueOnce(pendingTrust.promise);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/race.ts", {
          isUnstaged: true,
          worktreeStatus: "M"
        })
      ]
    }));
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    fireEvent.click(screen.getByRole("option", { name: /src\/race\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/race.ts" }));
    await flushRendererAsync();

    pendingTrust.resolve({
      trusted: true
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
    pendingStage.resolve(createOperationResult());
    await flushRendererAsync();
  });

  it("does not auto-fetch repositories without fetch capability", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      capabilities: {
        ...gitCapabilities(),
        fetch: false
      }
    }));

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it("does not auto-fetch repositories without fetch remotes", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      remotes: []
    }));

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it("skips untrusted repositories during auto-fetch without prompting", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getRepoTrust)
      .mockResolvedValueOnce({ trusted: true })
      .mockResolvedValue({ trusted: false });

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
    expect(githead.addRepoTrust).not.toHaveBeenCalled();
  });

  it("does not auto-fetch when the interval is disabled", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 0,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: false,
      gitBehaviors: { tagPushBehavior: "all" },
      privacy: { shareAnonymousDiagnostics: true }
    });

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it("lets a repository override turn off global auto-fetch", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getRepositorySyncSettings).mockResolvedValue({
      repoPath,
      enabled: true,
      autoFetchIntervalMinutes: 0
    });

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).not.toHaveBeenCalled();
  });

  it("lets a repository override enable auto-fetch when the global setting is off", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 0,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: false,
      gitBehaviors: { tagPushBehavior: "all" },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepositorySyncSettings).mockResolvedValue({
      repoPath,
      enabled: true,
      autoFetchIntervalMinutes: 5
    });

    render(<App />);
    await flushRendererAsync();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(5 * 60_000);
    });
    await flushRendererAsync();

    expect(githead.runGitAction).toHaveBeenCalledWith({
      repoPath,
      action: "fetch",
      operationId: expect.any(String)
    });
  });

  it("refreshes File Status when the window is refocused", async () => {
    const changedFile = createStatusFile("src/focused.ts", {
      isUnstaged: true,
      worktreeStatus: "M"
    });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary())
      .mockResolvedValue(createSummary({
        files: [
          changedFile
        ]
      }));

    render(<App />);
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new Event("blur"));
    });
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("option", { name: /src\/focused\.ts/ })).toBeTruthy();
  });

  describe("repository group and sync status refresh scope", () => {
    const otherRepos = ["D:\\Work\\Other0", "D:\\Work\\Other1"];
    const groupsFor = (paths: string[]) => paths.map((path) => ({
      id: path, kind: "git" as const, anchorPath: path, lastUsedPath: path,
      recentPaths: [path], commonDir: `${path}\\.git`, worktrees: [], error: ""
    }));
    const refocus = async (): Promise<void> => {
      await act(async () => {
        window.dispatchEvent(new Event("blur"));
      });
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
      });
      await flushRendererAsync();
    };
    const groupRequests = () => vi.mocked(githead.getRepositoryGroups).mock.calls.map(([request]) => request.repoPaths);
    const syncRequests = () => vi.mocked(githead.getRepoSyncStatuses).mock.calls.map(([paths]) => paths);
    const renderWithRecents = async (): Promise<void> => {
      vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, ...otherRepos));
      vi.mocked(githead.getRepositoryGroups).mockImplementation(async (request) => groupsFor(request.repoPaths));
      vi.mocked(githead.getRepoSyncStatuses).mockImplementation(async (paths) => paths.map((path) => createRepoSyncStatus({ repoPath: path })));
      render(<App />);
      await flushRendererAsync();
      await waitForRepositoryWorkspace();
    };

    it("refreshes only the active repository's group when the window is refocused, and every repository once a list of them is open", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        await renderWithRecents();
        const groupScans = groupRequests().length;
        const syncScans = syncRequests().length;
        expect(groupRequests().at(-1)).toEqual([repoPath, ...otherRepos]);

        await refocus();
        expect(groupRequests().slice(groupScans)).toEqual([[repoPath]]);
        expect(syncRequests().slice(syncScans)).toEqual([[repoPath]]);

        now.mockReturnValue(1_029_999);
        await refocus();
        expect(groupRequests()).toHaveLength(groupScans + 1);
        expect(syncRequests()).toHaveLength(syncScans + 1);

        now.mockReturnValue(1_030_000);
        await refocus();
        expect(groupRequests().slice(groupScans)).toEqual([[repoPath], [repoPath]]);

        now.mockReturnValue(9_000_000);
        await refocus();
        expect(groupRequests().slice(groupScans)).toEqual([[repoPath], [repoPath], [repoPath]]);
        expect(syncRequests().slice(syncScans)).toEqual([[repoPath], [repoPath], [repoPath]]);

        await openQuickSwitcher();
        await flushRendererAsync();
        expect(groupRequests()).toHaveLength(groupScans + 4);
        expect(groupRequests().at(-1)).toEqual([repoPath, ...otherRepos]);
        expect(syncRequests().at(-1)).toEqual([repoPath, ...otherRepos]);

        now.mockReturnValue(9_300_000);
        await refocus();
        expect(groupRequests()).toHaveLength(groupScans + 5);
        expect(groupRequests().at(-1)).toEqual([repoPath, ...otherRepos]);
      } finally {
        now.mockRestore();
      }
    });

    it("keeps the header's incoming dot current on focus by reading only the open repository's group", async () => {
      window.localStorage.setItem(REPOSITORY_ORGANIZATION_KEY, JSON.stringify({
        version: 1,
        projects: [{ id: "tools", name: "Tools" }],
        repositories: Object.fromEntries([repoPath, otherRepos[0]!].map((path) => [
          path.toLowerCase(), { projectId: "tools", pinned: false, alias: "", hidden: false }
        ]))
      }));
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        await renderWithRecents();
        const groupScans = groupRequests().length;
        const syncScans = syncRequests().length;
        screen.getByRole("button", { name: "Repository group: Tools" });

        // Another program fetched commits for the other repository in the group.
        vi.mocked(githead.getRepoSyncStatuses).mockImplementation(async (paths) => paths.map((path) =>
          createRepoSyncStatus({ repoPath: path, behind: path === otherRepos[0] ? 2 : 0 })));
        now.mockReturnValue(1_300_000);
        await refocus();
        screen.getByRole("button", { name: "Switch repository: Githead, other repositories in Tools have commits to pull" });
        expect(syncRequests().slice(syncScans)).toContainEqual([repoPath, otherRepos[0]]);
        expect(syncRequests().slice(syncScans).flat()).not.toContain(otherRepos[1]);
        expect(groupRequests().slice(groupScans).flat()).toEqual([repoPath]);
      } finally {
        now.mockRestore();
        window.localStorage.removeItem(REPOSITORY_ORGANIZATION_KEY);
      }
    });

    it("reads each repository's sync status once at launch and adds linked worktrees after the group scan", async () => {
      const linked = "D:\\Work\\Linked";
      const worktree = { head: null, branch: "main", isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null };
      const all = [repoPath, ...otherRepos];
      vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(...all));
      vi.mocked(githead.getRepositoryGroups).mockImplementation(async (request) => groupsFor(request.repoPaths).map((group) =>
        group.id === otherRepos[0]
          ? { ...group, worktrees: [{ ...worktree, path: group.id, isMain: true }, { ...worktree, path: linked, branch: "topic", isMain: false }] }
          : group));
      vi.mocked(githead.getRepoSyncStatuses).mockImplementation(async (paths) => paths.map((path) => createRepoSyncStatus({ repoPath: path })));
      render(<App />);
      await flushRendererAsync();
      await waitForRepositoryWorkspace();
      expect(syncRequests()).toEqual([all, [linked]]);
    });

    it("retries only the repositories the launch-time sync pass could not read", async () => {
      vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, ...otherRepos));
      vi.mocked(githead.getRepositoryGroups).mockImplementation(async (request) => groupsFor(request.repoPaths));
      let finish: (statuses: ReturnType<typeof createRepoSyncStatus>[]) => void = () => {};
      vi.mocked(githead.getRepoSyncStatuses)
        .mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
        .mockImplementation(async (paths) => paths.map((path) => createRepoSyncStatus({ repoPath: path })));
      render(<App />);
      await flushRendererAsync();
      await waitForRepositoryWorkspace();
      expect(syncRequests()).toHaveLength(1);
      await act(async () => {
        finish([createRepoSyncStatus({ repoPath }), createRepoSyncStatus({ repoPath: otherRepos[0]! })]);
      });
      await flushRendererAsync();
      expect(syncRequests().slice(1)).toEqual([[otherRepos[1]]]);
    });

    it("does not probe other recent repositories when the active repository's refs change", async () => {
      await renderWithRecents();
      const groupScans = groupRequests().length;

      const syncScans = syncRequests().length;

      await act(async () => {
        emitRepoChanged({ reason: "filesystem-metadata" });
      });
      await flushRendererAsync();

      expect(groupRequests().slice(groupScans)).toEqual([[repoPath]]);
      expect(syncRequests().slice(syncScans)).toEqual([[repoPath]]);
    });

    it("backs off a failed scan of every recent repository and retries after the failure interval", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        vi.mocked(githead.getRepositoryGroups).mockRejectedValueOnce(new Error("Group scan failed"));
        await renderWithRecents();
        const groupScans = groupRequests().length;

        // Immediate events right after failure do not trigger a retry storm.
        now.mockReturnValue(1_029_999);
        await act(async () => {
          emitRepoChanged({ reason: "filesystem-metadata" });
        });
        await flushRendererAsync();
        expect(groupRequests()).toHaveLength(groupScans);

        // Once the failure backoff elapses, the next event retries without waiting 5 minutes.
        now.mockReturnValue(1_030_000);
        await act(async () => {
          emitRepoChanged({ reason: "filesystem-metadata" });
        });
        await flushRendererAsync();

        expect(groupRequests().slice(groupScans)).toEqual([[repoPath, ...otherRepos]]);
      } finally {
        now.mockRestore();
      }
    });

    it("rescans every recent repository when the repository switcher opens after the last scan is stale", async () => {
      const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
      try {
        await renderWithRecents();
        const groupScans = groupRequests().length;

        await openQuickSwitcher();
        await flushRendererAsync();
        expect(groupRequests()).toHaveLength(groupScans);
        await closeQuickSwitcher();

        now.mockReturnValue(1_030_000);
        await openQuickSwitcher();
        await flushRendererAsync();
        expect(groupRequests().slice(groupScans)).toEqual([[repoPath, ...otherRepos]]);
        await closeQuickSwitcher();
      } finally {
        now.mockRestore();
      }
    });
  });

  it("restores parent-owned file data and retains the used Commit History panel", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: Array.from({ length: 20 }, (_, index) => createStatusFile(`persisted-${index}.ts`, {
        isUnstaged: true,
        worktreeStatus: "M"
      }))
    }));

    render(<App />);
    await screen.findByRole("listbox", { name: "Unstaged files" });
    const statusScroller = document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")!;
    statusScroller.scrollTop = 340;
    fireEvent.scroll(statusScroller);
    const fileOption = await screen.findByRole("option", { name: /persisted-18\.ts/ });
    await user.click(fileOption);
    expect(fileOption.getAttribute("aria-selected")).toBe("true");
    statusScroller.scrollTop = 340;
    fireEvent.scroll(statusScroller);
    expect(screen.queryByRole("listbox", { name: "Commit history" })).toBeNull();

    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(await screen.findByRole("listbox", { name: "Commit history" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /persisted-18\.ts/ })).toBeNull();

    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    expect((await screen.findByRole("option", { name: /persisted-18\.ts/ })).getAttribute("aria-selected")).toBe("true");
    await waitFor(() => {
      expect(document.querySelector<HTMLElement>("[data-workspace-scroll-key='status-files']")?.scrollTop).toBe(340);
    });
    expect(screen.getByRole("listbox", { name: "Commit history" })).toBeTruthy();
  });

  it("keeps Commit History mounted after its first use", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ subject: "feat: retained history row" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);

    render(<App />);
    await user.click(await screen.findByRole("tab", { name: /^History$/ }));
    const historyRow = await screen.findByRole("option", { name: /retained history row/ });

    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    expect(screen.getByRole("option", { name: /retained history row/ })).toBe(historyRow);
    expect(document.querySelectorAll(".history-row")).toHaveLength(1);

    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(await screen.findByRole("option", { name: /retained history row/ })).toBe(historyRow);
  });

  it("renders a bounded window of Commit History rows", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getCommitHistory).mockResolvedValue(Array.from({ length: 200 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"),
      shortHash: index.toString(16).padStart(7, "0"),
      subject: `feat: virtual history ${index}`
    })));

    render(<App />);
    await user.click(await screen.findByRole("tab", { name: /^History$/ }));
    const firstRow = await screen.findByRole("option", { name: /virtual history 0/ });

    expect(document.querySelectorAll(".history-row").length).toBeLessThan(200);
    expect(firstRow.getAttribute("aria-setsize")).toBe("200");
  });

  it("ignores file change events for stale repositories", async () => {
    render(<App />);
    await flushRendererAsync();

    emitRepoChanged({
      repoPath: "D:\\Other"
    });
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);
  });

  it.each([
    { view: "Changes", tabName: /^Changes/ },
    { view: "History", tabName: /^History$/ }
  ])("coalesces file changes during an in-flight refresh into one trailing refresh in $view", async ({ tabName }) => {
    const pendingRefresh = defer<RepoSummary>();
    const largeFiles = Array.from({ length: 10_000 }, (_, index) => createStatusFile(
      `generated/live-${index.toString().padStart(5, "0")}.ts`,
      { isUnstaged: true, worktreeStatus: "M" }
    ));
    const finalFile = createStatusFile("src/final.ts", {
      isUnstaged: true,
      worktreeStatus: "M"
    });
    let activeSummaryCalls = 0;
    let maxActiveSummaryCalls = 0;
    vi.mocked(githead.getRepoSummary).mockImplementation(async () => {
      const call = vi.mocked(githead.getRepoSummary).mock.calls.length;
      activeSummaryCalls += 1;
      maxActiveSummaryCalls = Math.max(maxActiveSummaryCalls, activeSummaryCalls);
      try {
        if (call === 2) {
          return await pendingRefresh.promise;
        }
        return createSummary({
          files: call === 1 ? largeFiles : call === 3 ? [finalFile] : []
        });
      } finally {
        activeSummaryCalls -= 1;
      }
    });

    render(<App />);
    await flushRendererAsync();
    expect(screen.getAllByRole("option").length).toBeLessThan(100);
    fireEvent.mouseDown(screen.getByRole("tab", { name: tabName }), { button: 0 });
    await flushRendererAsync();
    const metadataCallsBeforeLiveUpdate = vi.mocked(githead.getRepoMetadata).mock.calls.length;
    emitRepoChanged();
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);

    emitRepoChanged();
    emitRepoChanged();
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);

    pendingRefresh.resolve(createSummary());
    await flushRendererAsync();

    expect(githead.getRepoSummary).toHaveBeenCalledTimes(3);
    expect(githead.getRepoMetadata).toHaveBeenCalledTimes(metadataCallsBeforeLiveUpdate);
    expect(maxActiveSummaryCalls).toBe(1);
    expect(screen.getByRole("tab", { name: "Changes 1" })).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole("tab", { name: /^Changes/ }), { button: 0 });
    await flushRendererAsync();
    expect(screen.getByRole("option", { name: /src\/final\.ts/ })).toBeTruthy();
  });

  it("keeps file changes dirty instead of refreshing during repository operations", async () => {
    vi.useFakeTimers();
    const pendingStage = defer<GitOperationResult>();
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({
        files: [
          createStatusFile("src/pending.ts", {
            isUnstaged: true,
            worktreeStatus: "M"
          })
        ]
      }))
      .mockResolvedValue(createSummary());
    vi.mocked(githead.stageFiles).mockReturnValue(pendingStage.promise);

    render(<App />);
    await flushRendererAsync();
    fireEvent.click(screen.getByRole("option", { name: /src\/pending\.ts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Stage src/pending.ts" }));
    await flushRendererAsync();

    emitRepoChanged();
    await flushRendererAsync();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(1);

    pendingStage.resolve(createOperationResult());
    await flushRendererAsync();
  });

  it("loads recent repositories and starts on the most recent repo", async () => {
    const recentRepo = "D:\\Work\\Recent";
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    expect(screen.getByRole("button", { name: "Switch repository: Recent" })).toBeTruthy();
    const current = await repositoryOption(recentRepo);
    expect(current.getAttribute("aria-current")).toBe("true");
    expect(within(current).getByText("Recent")).toBeTruthy();
    const other = await repositoryOption(otherRepo);
    expect(other.getAttribute("aria-current")).toBeNull();
    // Rows lead with the display name; the full path is the secondary detail.
    expect(within(other).getByText("Other")).toBeTruthy();
    expect(within(other).getByText(otherRepo)).toBeTruthy();
    expect(githead.getRepoSummary).toHaveBeenCalledWith(recentRepo);
  });

  it("groups linked worktrees and opens an occupied branch in its workspace", async () => {
    const user = userEvent.setup();
    const linked = "D:\\Githead-feature";
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([{
      id: "d:\\githead\\.git",
      kind: "git",
      anchorPath: repoPath,
      lastUsedPath: repoPath,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [
        { path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null },
        { path: linked, head: "def", branch: "feature/worktrees", isMain: false, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }
      ]
    }]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      branch: requestedRepoPath === linked ? "feature/worktrees" : "main",
      branches: [
        { name: "main", current: requestedRepoPath === repoPath, upstream: null, worktreePath: repoPath },
        { name: "feature/worktrees", current: requestedRepoPath === linked, upstream: null, worktreePath: linked }
      ]
    }));

    render(<App />);
    await waitForRepositoryWorkspace();
    // Worktrees nest under their repository row in the quick switcher.
    const switcher = await openQuickSwitcher(user);
    const linkedRow = await within(switcher).findByRole("option", { name: `Switch to worktree feature/worktrees at ${linked}` });
    expect(linkedRow.getAttribute("data-depth")).toBe("1");
    const mainRow = within(switcher).getByRole("option", { name: `Switch to worktree main at ${repoPath}` });
    expect(mainRow.getAttribute("aria-current")).toBe("true");
    await closeQuickSwitcher(user);

    const branches = await openBranchSwitcher(user);
    expect(within(branches).getByRole("option", { name: "Add worktree…" })).toBeTruthy();
    await user.click(within(branches).getByRole("option", { name: /feature\/worktrees/ }));
    await waitFor(() => expect(githead.getRepoSummary).toHaveBeenCalledWith(linked));
    expect(githead.switchBranch).not.toHaveBeenCalled();
  });

  it("opens a repository's last-used worktree from its repository row", async () => {
    const user = userEvent.setup();
    const linked = "D:\\Githead-feature";
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([{
      id: "d:\\githead\\.git",
      kind: "git",
      anchorPath: repoPath,
      lastUsedPath: linked,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [
        { path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null },
        { path: linked, head: "def", branch: "feature/worktrees", isMain: false, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }
      ]
    }]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));
    vi.mocked(githead.addRepoRecent).mockResolvedValue([{ anchorPath: repoPath, lastUsedPath: linked }]);

    render(<App />);
    await waitForRepositoryWorkspace();
    await switchToRepository(repoPath, user);

    await waitFor(() => expect(githead.getRepoSummary).toHaveBeenCalledWith(linked));
    expect(githead.addRepoRecent).toHaveBeenCalledWith({ repoPath: linked, anchorPath: repoPath });
  });

  it("creates a new worktree with the guided sibling destination", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([{
      id: "d:\\githead\\.git",
      kind: "git",
      anchorPath: repoPath,
      lastUsedPath: repoPath,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [{ path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }]
    }]);

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(within(await openBranchSwitcher(user)).getByRole("option", { name: "Add worktree…" }));
    await user.type(screen.getByLabelText("Branch"), "feature/worktrees");
    await waitFor(() => expect((screen.getByLabelText("Destination") as HTMLInputElement).value).toBe("D:\\Githead-feature-worktrees"));
    await user.click(screen.getByRole("button", { name: "Create worktree" }));

    await waitFor(() => expect(githead.createWorktree).toHaveBeenCalledWith({
      repoPath,
      mode: "new-branch",
      branchName: "feature/worktrees",
      destinationPath: "D:\\Githead-feature-worktrees",
      startPoint: "HEAD",
      track: false,
      operationId: expect.any(String)
    }));
  });

  it("cancels worktree creation directly and keeps the draft for recovery", async () => {
    const user = userEvent.setup();
    const pending = defer<GitOperationResult>();
    vi.mocked(githead.createWorktree).mockReturnValue(pending.promise);
    vi.mocked(githead.cancelGitOperation).mockResolvedValue({ accepted: true, state: "cancelling" });
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([{
      id: "d:\\githead\\.git",
      kind: "git",
      anchorPath: repoPath,
      lastUsedPath: repoPath,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [{ path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }]
    }]);

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(within(await openBranchSwitcher(user)).getByRole("option", { name: "Add worktree…" }));
    await user.type(screen.getByLabelText("Branch"), "feature/worktrees");
    await waitFor(() => expect((screen.getByLabelText("Destination") as HTMLInputElement).value).toBe("D:\\Githead-feature-worktrees"));
    await user.click(screen.getByRole("button", { name: "Create worktree" }));

    const request = vi.mocked(githead.createWorktree).mock.calls[0]![0];
    await user.click(screen.getByRole("button", { name: "Cancel operation" }));
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId: request.operationId }));
    expect(screen.getByRole("dialog", { name: "Add worktree" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancelling..." })).toBeTruthy();
    await act(async () => pending.resolve({ repoPath, exitCode: -1, stdout: "", stderr: "Command was cancelled.", errorKind: "cancelled" }));
    await waitFor(() => expect(screen.getByRole("dialog", { name: "Add worktree" }).textContent).toContain("Worktree creation cancelled"));
    expect((screen.getByLabelText("Branch") as HTMLInputElement).value).toBe("feature/worktrees");
    expect((screen.getByRole("button", { name: "Create worktree" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("does not switch to a created worktree after the user moves repositories during group reload", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Worktree-B";
    const destinationPath = "D:\\Githead-feature-late";
    const pendingGroupReload = defer<Awaited<ReturnType<GitheadApi["getRepositoryGroups"]>>>();
    const pendingRepositoryChoice = defer<string | null>();
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingRepositoryChoice.promise);
    const groups = [{
      id: "d:\\githead\\.git",
      kind: "git" as const,
      anchorPath: repoPath,
      lastUsedPath: repoPath,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [{ path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }]
    }];
    let blockGroupReload = false;
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepositoryGroups).mockImplementation(() => (
      blockGroupReload ? pendingGroupReload.promise : Promise.resolve(groups)
    ));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));

    render(<App />);
    await waitForRepositoryWorkspace();
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.chooseRepo).toHaveBeenCalledTimes(1));
    await user.click(within(await openBranchSwitcher(user)).getByRole("option", { name: "Add worktree…" }));
    await user.type(screen.getByLabelText("Branch"), "feature/late");
    await user.clear(screen.getByLabelText("Destination"));
    await user.type(screen.getByLabelText("Destination"), destinationPath);
    const groupCallsBeforeCreate = vi.mocked(githead.getRepositoryGroups).mock.calls.length;
    blockGroupReload = true;
    await user.click(screen.getByRole("button", { name: "Create worktree" }));

    await waitFor(() => expect(githead.createWorktree).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(githead.getRepositoryGroups).toHaveBeenCalledTimes(groupCallsBeforeCreate + 1));
    pendingRepositoryChoice.resolve(otherRepo);
    await waitFor(() => expect(githead.getRepoSummary).toHaveBeenCalledWith(otherRepo));

    pendingGroupReload.resolve(groups);
    await flushRendererAsync();

    expect(vi.mocked(githead.getRepoSummary).mock.calls.some(([requestedRepoPath]) => requestedRepoPath === destinationPath)).toBe(false);
  });

  it("shows local push and pull counts beside recent repositories", async () => {
    const recentRepo = "D:\\Work\\Recent";
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.getRepoSyncStatuses).mockResolvedValue([
      createRepoSyncStatus({
        repoPath: recentRepo,
        ahead: 1,
        behind: 4
      }),
      createRepoSyncStatus({
        repoPath: otherRepo,
        behind: 2
      })
    ]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      ahead: 1,
      behind: 4
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    const switcher = await openQuickSwitcher();
    const recentButton = await within(switcher).findByRole("option", { name: `Switch to ${recentRepo}, 1 commit ahead, 4 commits behind` });
    const otherButton = within(switcher).getByRole("option", { name: `Switch to ${otherRepo}, 2 commits behind` });
    expect(recentButton).toBeTruthy();
    expect(otherButton).toBeTruthy();
    expect(within(recentButton).getByText("1 ↑")).toBeTruthy();
    expect(within(recentButton).getByText("4 ↓")).toBeTruthy();
    expect(within(otherButton).getByText("2 ↓")).toBeTruthy();
  });

  it("shows VCS icons beside recent repositories", async () => {
    const loreRepo = "D:\\Work\\Story";
    const gitRepo = "D:\\Work\\Git";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(loreRepo, gitRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(loreRepo, gitRepo));
    vi.mocked(githead.getRepoSyncStatuses).mockResolvedValue([
      createRepoSyncStatus({
        repoPath: loreRepo,
        kind: "lore"
      }),
      createRepoSyncStatus({
        repoPath: gitRepo
      })
    ]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      kind: requestedRepoPath === loreRepo ? "lore" : "git"
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    await openQuickSwitcher();
    expect(within(await repositoryOption(loreRepo)).getByLabelText("Lore repository")).toBeTruthy();
    expect(within(await repositoryOption(gitRepo)).getByLabelText("Git repository")).toBeTruthy();
  });

  it("leaves recent repository names unchanged when sync counts are zero or unavailable", async () => {
    const recentRepo = "D:\\Work\\Recent";
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(recentRepo, otherRepo));
    vi.mocked(githead.getRepoSyncStatuses).mockResolvedValue([
      createRepoSyncStatus({
        repoPath: recentRepo
      }),
      createRepoSyncStatus({
        repoPath: otherRepo,
        isValid: false,
        error: "Selected folder is not a git repository."
      })
    ]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    const switcher = await openQuickSwitcher();
    expect(within(await repositoryOption(recentRepo)).getByText("Recent")).toBeTruthy();
    // A repository that failed its sync check offers its repair row, still under its folder name.
    expect(within(within(switcher).getByRole("option", { name: `Repair repository location for ${otherRepo}` })).getByText("Other")).toBeTruthy();
    expect(within(switcher).queryByText(/\d+ ↑|\d+ ↓/)).toBeNull();
  });

  it("stops repository startup and explains when Git is not installed", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitExecutableStatus).mockResolvedValue({
      available: false,
      reason: "not-found"
    });

    render(<App />);

    expect(await screen.findByRole("heading", { name: "Git is required" })).toBeTruthy();
    expect(screen.getByText("Githead could not find Git on this computer. Install Git before opening or cloning repositories.")).toBeTruthy();
    expect(githead.getRepoRecents).not.toHaveBeenCalled();
    expect(githead.getRepoSummary).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Download Git" }));
    expect(githead.openExternalUrl).toHaveBeenCalledWith({
      url: "https://git-scm.com/downloads"
    });
  });

  it("continues startup after Git becomes available", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitExecutableStatus)
      .mockResolvedValueOnce({ available: false, reason: "not-found" })
      .mockResolvedValueOnce({ available: true, version: "git version 2.51.0" });
    vi.mocked(githead.getRepoRecents).mockResolvedValue([]);

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Check again" }));

    expect(await screen.findByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
  });

  it.each(["invalid", "exception"])("keeps the workspace when opening a recent repository fails: %s", async (failure) => {
    const user = userEvent.setup();
    const missingRepo = "D:\\MissingRepo";
    const reason = "Repository is no longer available.";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, missingRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => {
      if (requestedRepoPath === missingRepo && failure === "exception") throw new Error(reason);
      return createSummary({ repoPath: requestedRepoPath, isValid: requestedRepoPath !== missingRepo,
        validationErrors: requestedRepoPath === missingRepo ? [reason] : [] });
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    await switchToRepository(missingRepo, user);

    expect(await screen.findByRole("heading", { name: "Repository unavailable" })).toBeTruthy();
    expect(screen.queryByText("Open a local folder or clone a repository to this computer.")).toBeNull();
    // The header keeps only the repository switcher, so another repository stays one click away.
    const header = screen.getByRole("navigation", { name: "Workspace navigation" });
    expect(within(header).getByRole("button", { name: "Switch repository: MissingRepo" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Switch branch" })).toBeNull();
    expect(screen.getByRole("alert").textContent).toContain(reason);

    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));
    await user.click(screen.getByRole("button", { name: "Try again" }));
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Repository unavailable" })).toBeNull());
    await expectCurrentRepository(missingRepo, user);
  });

  it("can select another repository after a recent repository fails to open", async () => {
    const user = userEvent.setup();
    const missingRepo = "D:\\MissingRepo";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, missingRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      isValid: requestedRepoPath !== missingRepo,
      validationErrors: requestedRepoPath === missingRepo ? ["Repository is unavailable."] : []
    }));
    render(<App />);
    await waitForRepositoryWorkspace();
    await switchToRepository(missingRepo, user);
    await screen.findByRole("heading", { name: "Repository unavailable" });
    await switchToRepository(repoPath, user);
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Repository unavailable" })).toBeNull());
    await expectCurrentRepository(repoPath, user);
  });

  it("can allow a Git ownership exception after opening a recent repository fails", async () => {
    const user = userEvent.setup();
    const blockedRepo = "D:\\Work\\Blocked";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, blockedRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) =>
      requestedRepoPath === blockedRepo ? createSafeDirectorySummary(blockedRepo) : createSummary());
    render(<App />);
    await waitForRepositoryWorkspace();
    await switchToRepository(blockedRepo, user);
    await screen.findByRole("heading", { name: "Repository unavailable" });
    await user.click(screen.getByRole("button", { name: "Allow Git exception" }));
    expect(await screen.findByRole("dialog")).toBeTruthy();
    expect(screen.queryByText("Open a local folder or clone a repository to this computer.")).toBeNull();
  });

  it("shows the setup screen when the initial recent repository is invalid", async () => {
    const invalidRepo = "D:\\MissingRepo";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(invalidRepo));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      repoPath: invalidRepo,
      isValid: false,
      validationErrors: [
        "Selected folder is not a git repository."
      ]
    }));

    render(<App />);

    expect(await screen.findByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
    expect(screen.getByText("Selected folder is not a git repository.")).toBeTruthy();
    expect(screen.getByText("MissingRepo")).toBeTruthy();
    const recents = screen.getByRole("region", { name: "Repositories" });
    expect(within(recents).getByRole("button", { name: `Switch to ${invalidRepo}` })).toBeTruthy();
    expect(within(recents).queryByText(invalidRepo)).toBeNull();
  });

  it("explains an unavailable repository and can remove it from the recovery dialog", async () => {
    const user = userEvent.setup();
    const invalidRepo = "D:\\MissingRepo";
    const reason = "Selected folder is not a git repository.";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(invalidRepo));
    vi.mocked(githead.getRepoSyncStatuses).mockResolvedValue([createRepoSyncStatus({
      repoPath: invalidRepo,
      isValid: false,
      error: reason
    })]);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      repoPath: invalidRepo,
      isValid: false,
      validationErrors: [reason]
    }));
    vi.mocked(githead.removeRepoRecent).mockResolvedValue([]);

    render(<App />);

    const repairButton = await screen.findByRole("button", { name: `Repair repository location for ${invalidRepo}` });
    await user.hover(repairButton);
    expect((await screen.findByRole("tooltip")).textContent).toContain(reason);
    await user.click(repairButton);

    const dialog = await screen.findByRole("dialog", { name: "Repository unavailable" });
    expect(within(dialog).getByText(invalidRepo)).toBeTruthy();
    expect(within(dialog).getByText(reason)).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Choose new location" })).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Remove repository" }));
    await waitFor(() => expect(githead.removeRepoRecent).toHaveBeenCalledWith(invalidRepo));
  });

  it("replaces a moved repository after its new location passes validation", async () => {
    const user = userEvent.setup();
    const invalidRepo = "D:\\MissingRepo";
    const replacementRepo = "D:\\Work\\FoundRepo";
    const reason = "Selected folder is not a git repository.";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(invalidRepo));
    vi.mocked(githead.chooseRepo).mockResolvedValue(replacementRepo);
    vi.mocked(githead.getRepoSyncStatuses).mockImplementation(async (repoPaths) => repoPaths.map((requestedRepoPath) => createRepoSyncStatus({
      repoPath: requestedRepoPath,
      isValid: requestedRepoPath === replacementRepo,
      error: requestedRepoPath === replacementRepo ? "" : reason
    })));
    vi.mocked(githead.replaceRepoRecent).mockResolvedValue(repositoryRecents(replacementRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      isValid: requestedRepoPath === replacementRepo,
      validationErrors: requestedRepoPath === replacementRepo ? [] : [reason]
    }));

    render(<App />);

    await user.click(await screen.findByRole("button", { name: `Repair repository location for ${invalidRepo}` }));
    const dialog = await screen.findByRole("dialog", { name: "Repository unavailable" });
    await user.click(within(dialog).getByRole("button", { name: "Choose new location" }));

    await waitFor(() => expect(githead.replaceRepoRecent).toHaveBeenCalledWith({
      repoPath: invalidRepo,
      replacementRepoPath: replacementRepo
    }));
    await waitForRepositoryWorkspace();
    await expectCurrentRepository(replacementRepo, user);
  });

  it("shows a safe.directory prompt for an initial recent repository blocked by dubious ownership", async () => {
    const blockedRepo = "D:\\Work\\Blocked";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(blockedRepo));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSafeDirectorySummary(blockedRepo));

    render(<App />);

    expect(await screen.findByText("Git ownership check blocked this repository.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Allow Git exception" })).toBeTruthy();
    expect(screen.getByText("D:/Work/Blocked")).toBeTruthy();
  });

  it("restores each repository's in-session commit history scope", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));
    vi.mocked(githead.getCommitHistory).mockImplementation(async ({ repoPath: requestedRepoPath, scope }) => [createCommit({
      hash: requestedRepoPath === repoPath ? "a".repeat(40) : "b".repeat(40),
      subject: `${scope} history for ${requestedRepoPath}`,
      refs: scope === "all" ? [{ name: "origin/feature", kind: "remote" }] : []
    })]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await user.click(screen.getByRole("button", { name: "All branches" }));
    await screen.findByText(`all history for ${repoPath}`);

    await switchToRepository(otherRepo, user);
    await screen.findByText(`current history for ${otherRepo}`);
    expect(screen.getByRole("button", { name: "Current branch" }).getAttribute("aria-pressed")).toBe("true");

    await switchToRepository(repoPath, user);
    await screen.findByText(`all history for ${repoPath}`);
    expect(screen.getByRole("button", { name: "All branches" }).getAttribute("aria-pressed")).toBe("true");
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({
      repoPath,
      scope: "all"
    })));
  });

  it("keeps only the active Repository summary visible during rapid A to B to A switching", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    const pendingOther = defer<RepoSummary>();
    const pendingReturn = defer<RepoSummary>();
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({
        files: [createStatusFile("src/initial-a.ts", { isUnstaged: true, worktreeStatus: "M" })]
      }))
      .mockReturnValueOnce(pendingOther.promise)
      .mockReturnValueOnce(pendingReturn.promise);

    render(<App />);
    await screen.findByRole("option", { name: /src\/initial-a\.ts/ });

    await switchToRepository(otherRepo, user);
    await switchToRepository(repoPath, user);
    expect(screen.getByRole("option", { name: /src\/initial-a\.ts/ })).toBeTruthy();
    pendingReturn.resolve(createSummary({
      files: [createStatusFile("src/final-a.ts", { isUnstaged: true, worktreeStatus: "M" })]
    }));
    await screen.findByRole("option", { name: /src\/final-a\.ts/ });

    pendingOther.resolve(createSummary({
      repoPath: otherRepo,
      files: [createStatusFile("src/stale-b.ts", { isUnstaged: true, worktreeStatus: "M" })]
    }));
    await flushRendererAsync();

    expect(screen.getByRole("button", { name: "Switch repository: Githead" })).toBeTruthy();
    expect(screen.queryByRole("option", { name: /src\/stale-b\.ts/ })).toBeNull();
    expect(vi.mocked(githead.getRepoSummary).mock.calls.map(([path]) => path)).toEqual([
      repoPath,
      otherRepo,
      repoPath
    ]);
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "identity:2" });
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "status:2" });
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "metadata:2" });
  });

  it("renders Repository identity before deferred File Status and metadata", async () => {
    const pendingStatus = defer<Awaited<ReturnType<GitheadApi["getRepoStatus"]>>>();
    const pendingMetadata = defer<Awaited<ReturnType<GitheadApi["getRepoMetadata"]>>>();
    vi.mocked(githead.getRepoIdentity).mockResolvedValue({ repoPath, generation: 1, kind: "git", capabilities: gitCapabilities(), isValid: true, branch: "fast/identity", hasHead: true, safeDirectory: null, validationErrors: [] });
    vi.mocked(githead.getRepoStatus).mockReturnValue(pendingStatus.promise);
    vi.mocked(githead.getRepoMetadata).mockReturnValue(pendingMetadata.promise);

    render(<App />);

    expect(await screen.findByText("fast/identity")).toBeTruthy();
    expect(screen.queryByRole("option", { name: /src\/later\.ts/ })).toBeNull();
    pendingStatus.resolve({ repoPath, generation: 1, ahead: null, behind: null, files: [createStatusFile("src/later.ts", { isUnstaged: true, worktreeStatus: "M" })], operationState: null });
    expect(await screen.findByRole("option", { name: /src\/later\.ts/ })).toBeTruthy();
  });

  it("renders metadata while File Status is pending and preserves it when status arrives", async () => {
    const pendingStatus = defer<Awaited<ReturnType<GitheadApi["getRepoStatus"]>>>();
    vi.mocked(githead.getRepoStatus).mockReturnValue(pendingStatus.promise);
    vi.mocked(githead.getRepoMetadata).mockResolvedValue({
      repoPath, generation: 1, upstream: null, branches: [], remotes: [], remoteBranches: [],
      defaultRemoteBranch: null, commitsAheadOfDefaultBranch: null,
      githubRepository: { owner: "example", name: "repo", fullName: "example/repo", webUrl: "https://github.com/example/repo" },
      actionsConfig: createActionsConfig()
    });
    const user = userEvent.setup();
    render(<App />);
    await waitForRepositoryWorkspace();
    expect(await openWorkspaceView("Workflow runs", user)).toBeTruthy();
    pendingStatus.resolve({ repoPath, generation: 1, ahead: null, behind: null, files: [createStatusFile("src/later.ts", { isUnstaged: true, worktreeStatus: "M" })], operationState: null });
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    expect(await screen.findByRole("option", { name: /src\/later\.ts/ })).toBeTruthy();
    expect(screen.getByRole("tab", { name: /^Workflow runs/ })).toBeTruthy();
  });

  it("ignores an unresolved diff from Repository A after switching to Repository B", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    const pendingDiff = defer<GitFileDiff>();
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      files: [createStatusFile(
        requestedRepoPath === repoPath ? "src/a.ts" : "src/b.ts",
        { isUnstaged: true, worktreeStatus: "M" }
      )]
    }));
    vi.mocked(githead.getFileDiff).mockReturnValue(pendingDiff.promise);

    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/a\.ts/ }));
    expect(githead.getFileDiff).toHaveBeenCalledTimes(1);
    await switchToRepository(otherRepo, user);
    await screen.findByRole("option", { name: /src\/b\.ts/ });

    pendingDiff.resolve(createTextDiff("src/a.ts", "stale-a-diff"));
    await flushRendererAsync();

    expect(screen.getByRole("button", { name: "Switch repository: Other" })).toBeTruthy();
    expect(screen.queryByText(/stale-a-diff/)).toBeNull();
    expect(githead.getRepoSummary).toHaveBeenCalledTimes(2);
    expect(githead.getFileDiff).toHaveBeenCalledTimes(1);
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "diff:1" });
  });

  describe("returning to a Repository with an open file", () => {
    const otherRepo = "D:\\Work\\Other";
    const changed = (path: string) => createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" });

    /** Opens src/a.ts in the first Repository, then switches to the other one. */
    async function openFileAndLeave(user: User): Promise<void> {
      vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
      vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
      vi.mocked(githead.getRepoSummary).mockImplementation(async (path) => createSummary({
        repoPath: path,
        files: path === repoPath ? [changed("src/a.ts"), changed("src/c.ts")] : [changed("src/b.ts")]
      }));
      vi.mocked(githead.getFileDiff).mockImplementation(async ({ path, side }) => createTextDiff(path, "first-read", side));
      render(<App />);
      await user.click(await screen.findByRole("option", { name: /src\/a\.ts/ }));
      await screen.findByText(/first-read/);
      await switchToRepository(otherRepo, user);
      await screen.findByRole("option", { name: /src\/b\.ts/ });
      vi.mocked(githead.getFileDiff).mockClear();
      vi.mocked(githead.getFileDiff).mockImplementation(async ({ path, side }) => createTextDiff(path, "fresh-read", side));
    }

    it("reads the diff again once, after the status arrives", async () => {
      const user = userEvent.setup();
      await openFileAndLeave(user);
      const pendingReturn = defer<RepoSummary>();
      vi.mocked(githead.getRepoSummary).mockReturnValue(pendingReturn.promise);

      await switchToRepository(repoPath, user);
      expect(screen.queryByText(/first-read/)).toBeNull();
      expect(githead.getFileDiff).not.toHaveBeenCalled();

      pendingReturn.resolve(createSummary({ files: [changed("src/a.ts")] }));
      expect(await screen.findByText(/fresh-read/)).toBeTruthy();
      emitRepoChanged();
      await flushRendererAsync();
      expect(vi.mocked(githead.getFileDiff).mock.calls.filter(([request]) => request.requestId?.startsWith("diff:")))
        .toEqual([[expect.objectContaining({ repoPath, path: "src/a.ts", side: "unstaged" })]]);
    });

    it("reads nothing when the file is no longer changed on that side", async () => {
      const user = userEvent.setup();
      await openFileAndLeave(user);
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
        files: [createStatusFile("src/a.ts", { isStaged: true, indexStatus: "M" }), changed("src/new.ts")]
      }));

      await switchToRepository(repoPath, user);
      await screen.findByRole("option", { name: /src\/new\.ts/ });
      await flushRendererAsync();
      expect(githead.getFileDiff).not.toHaveBeenCalled();
      expect(screen.queryByText("Refresh the diff to view this file.")).toBeNull();
    });

    it("reads the remaining file of a multi-file selection when the open one is gone", async () => {
      const user = userEvent.setup();
      await openFileAndLeave(user);
      await switchToRepository(repoPath, user);
      await screen.findByText(/fresh-read/);
      fireEvent.click(screen.getByRole("option", { name: /src\/c\.ts/ }), { ctrlKey: true });
      await flushRendererAsync();
      await switchToRepository(otherRepo, user);
      await screen.findByRole("option", { name: /src\/b\.ts/ });
      vi.mocked(githead.getFileDiff).mockClear();
      vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [changed("src/a.ts")] }));

      await switchToRepository(repoPath, user);
      expect(await screen.findByText(/fresh-read/)).toBeTruthy();
      expect(vi.mocked(githead.getFileDiff).mock.calls.map(([request]) => request.path)).toEqual(["src/a.ts"]);
    });

    it("restores both the commit diff and the open file's diff when History was active", async () => {
      const user = userEvent.setup();
      vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit()]);
      vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(createCommit().hash, {
        files: [{ path: "src/commit.ts", status: "M", additions: 1, deletions: 0 }]
      }));
      vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff("src/commit.ts", "commit-read"));
      await openFileAndLeave(user);
      await switchToRepository(repoPath, user);
      await user.click(screen.getByRole("tab", { name: /^History/ }));
      await waitFor(() => expect(githead.getCommitDetails).toHaveBeenCalled());
      await switchToRepository(otherRepo, user);
      await flushRendererAsync();
      vi.mocked(githead.getFileDiff).mockClear();
      vi.mocked(githead.getCommitDetails).mockClear();
      vi.mocked(githead.getCommitFileDiff).mockClear();

      await switchToRepository(repoPath, user);
      await waitFor(() => expect(githead.getCommitFileDiff).toHaveBeenCalledWith(expect.objectContaining({ repoPath })));
      expect(githead.getCommitDetails).toHaveBeenCalledWith(expect.objectContaining({ repoPath }));
      await user.click(screen.getByRole("tab", { name: /^Changes/ }));
      expect(await screen.findByText(/fresh-read/)).toBeTruthy();
      expect(githead.getFileDiff).toHaveBeenCalledTimes(1);
    });

    it("does not read twice when the user picks a file before the status arrives", async () => {
      const user = userEvent.setup();
      await openFileAndLeave(user);
      const pendingReturn = defer<RepoSummary>();
      vi.mocked(githead.getRepoSummary).mockReturnValue(pendingReturn.promise);

      await switchToRepository(repoPath, user);
      await user.click(screen.getByRole("option", { name: /src\/c\.ts/ }));
      pendingReturn.resolve(createSummary({ files: [changed("src/a.ts"), changed("src/c.ts")] }));
      await flushRendererAsync();
      expect(vi.mocked(githead.getFileDiff).mock.calls.map(([request]) => request.path)).toEqual(["src/c.ts"]);
    });

    it("reads only for the final Repository during rapid switching", async () => {
      const user = userEvent.setup();
      await openFileAndLeave(user);
      const firstReturn = defer<RepoSummary>();
      const finalReturn = defer<RepoSummary>();
      vi.mocked(githead.getRepoSummary)
        .mockReturnValueOnce(firstReturn.promise)
        .mockResolvedValueOnce(createSummary({ repoPath: otherRepo, files: [changed("src/b.ts")] }))
        .mockReturnValueOnce(finalReturn.promise);

      await switchToRepository(repoPath, user);
      await switchToRepository(otherRepo, user);
      await switchToRepository(repoPath, user);
      firstReturn.resolve(createSummary({ files: [changed("src/a.ts")] }));
      await flushRendererAsync();
      expect(githead.getFileDiff).not.toHaveBeenCalled();

      finalReturn.resolve(createSummary({ files: [changed("src/a.ts")] }));
      expect(await screen.findByText(/fresh-read/)).toBeTruthy();
      expect(githead.getFileDiff).toHaveBeenCalledTimes(1);
    });
  });

  it("ignores stale Git identity after switching Repositories", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    const pendingIdentity = defer<GitIdentitySettings>();
    const identity = (name: string): GitIdentitySettings => ({
      scope: "repository",
      repositoryOverrideEnabled: true,
      name,
      email: `${name.toLowerCase()}@example.test`,
      repository: { name, email: `${name.toLowerCase()}@example.test` },
      global: { name: "Global", email: "global@example.test" }
    });
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));
    vi.mocked(githead.getGitIdentity).mockImplementation(async (requestedRepoPath) => {
      if (!requestedRepoPath) return identity("Empty");
      if (requestedRepoPath === repoPath) return pendingIdentity.promise;
      return identity("Repository B");
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    await switchToRepository(otherRepo, user);
    await waitFor(() => expect(githead.getGitIdentity).toHaveBeenCalledWith(otherRepo));
    pendingIdentity.resolve(identity("Stale Repository A"));
    await flushRendererAsync();

    await openSettings(user);
    await user.click(screen.getByRole("tab", { name: "Git identity" }));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Global");
  });

  it("removes a recent entry without switching repositories", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.removeRepoRecent).mockResolvedValue(repositoryRecents(repoPath));

    render(<App />);

    await waitForRepositoryWorkspace();
    vi.mocked(githead.getRepoSummary).mockClear();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    await user.click(await screen.findByRole("menuitem", { name: "Remove repository" }));

    const dialog = await screen.findByRole("dialog", { name: "Remove repository?" });
    expect(within(dialog).getByText(otherRepo)).toBeTruthy();
    expect(githead.removeRepoRecent).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Remove repository" }));

    await waitFor(() => {
      expect(githead.removeRepoRecent).toHaveBeenCalledWith(otherRepo);
    });
    await expectCurrentRepository(repoPath, user);
    expect(githead.getRepoSummary).not.toHaveBeenCalledWith(otherRepo);
  });

  it("opens repository removal from a grouped repository context menu", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([{
      id: "d:\\githead\\.git",
      kind: "git",
      anchorPath: repoPath,
      lastUsedPath: repoPath,
      recentPaths: [repoPath],
      commonDir: "D:\\Githead\\.git",
      error: "",
      worktrees: [{ path: repoPath, head: "abc", branch: "main", isMain: true, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null }]
    }]);

    render(<App />);

    await waitForRepositoryWorkspace();
    await waitFor(() => expect(githead.getRepositoryGroups).toHaveBeenCalled());
    fireEvent.contextMenu(await repositoryOption(repoPath, user));
    await user.click(await screen.findByRole("menuitem", { name: "Remove repository" }));

    const dialog = await screen.findByRole("dialog", { name: "Remove repository?" });
    expect(within(dialog).getByText(repoPath)).toBeTruthy();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(githead.removeRepoRecent).not.toHaveBeenCalled();
  });

  it("reorders repositories from the switcher row menu", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.reorderRepoRecents).mockImplementation(async (repoPaths) => repositoryRecents(...repoPaths));

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(repoPath, user));
    expect((await screen.findByRole("menuitem", { name: "Move up" })).hasAttribute("data-disabled")).toBe(true);
    await user.keyboard("{Escape}");
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    expect((await screen.findByRole("menuitem", { name: "Move down" })).hasAttribute("data-disabled")).toBe(true);
    await user.click(screen.getByRole("menuitem", { name: "Move up" }));

    await waitFor(() => {
      expect(githead.reorderRepoRecents).toHaveBeenCalledWith([
        otherRepo,
        repoPath
      ]);
    });
    // Moving keeps the switcher open on the new order.
    await waitFor(() => expect(switcherRepositoryNames()).toEqual([
      `Switch to ${otherRepo}`,
      `Switch to ${repoPath}`
    ]));
    expect(githead.getRepoSummary).not.toHaveBeenCalledWith(otherRepo);
  });

  it("rolls back repository order when reordering fails", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.reorderRepoRecents).mockRejectedValue(new Error("Unable to save order."));

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    await user.click(await screen.findByRole("menuitem", { name: "Move up" }));

    await waitFor(() => {
      expect(githead.reorderRepoRecents).toHaveBeenCalledWith([
        otherRepo,
        repoPath
      ]);
    });
    await waitFor(() => expect(switcherRepositoryNames()).toEqual([
      `Switch to ${repoPath}`,
      `Switch to ${otherRepo}`
    ]));
  });

  it("shows a recent repository in Explorer from the context menu", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    expect((await screen.findByRole("menu")).querySelector(".repo-recent-menu-path")?.textContent).toBe(otherRepo);
    await user.click(await screen.findByRole("menuitem", { name: "Show in Explorer" }));

    await waitFor(() => {
      expect(githead.showRepositoryInExplorer).toHaveBeenCalledWith(otherRepo);
    });
    expect(githead.getRepoSummary).not.toHaveBeenCalledWith(otherRepo);
  });

  it("opens a recent repository's remote in the browser from the context menu", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRemoteConfigs).mockResolvedValue([
      { name: "origin", fetchUrls: ["git@github.com:octo/other.git"], pushUrls: [], trackedBranches: [] }
    ]);

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    await user.click(await screen.findByRole("menuitem", { name: "Open remote repository" }));

    await waitFor(() => {
      expect(githead.openExternalUrl).toHaveBeenCalledWith({ url: "https://github.com/octo/other" });
    });
    expect(githead.getRemoteConfigs).toHaveBeenCalledWith(otherRepo);
  });

  it("opens repository settings and saves an AI override from the context menu", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    await user.click(await screen.findByRole("menuitem", { name: "Repository settings…" }));

    const dialog = await screen.findByRole("dialog", { name: "Repository settings" });
    await waitFor(() => expect(githead.getRepositoryAiSettings).toHaveBeenCalledWith({ repoPath: otherRepo }));
    await user.click(within(dialog).getByRole("tab", { name: "AI" }));
    await user.click(within(dialog).getByRole("checkbox", { name: /Use repository AI settings/ }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(githead.saveRepositoryAiSettings).toHaveBeenCalledWith(expect.objectContaining({
      repoPath: otherRepo,
      enabled: true,
      commitPlanGranularity: "file"
    })));
  });

  it("saves repository identity and disabled sync overrides from repository settings", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));

    render(<App />);

    await waitForRepositoryWorkspace();
    fireEvent.contextMenu(await repositoryOption(otherRepo, user));
    await user.click(await screen.findByRole("menuitem", { name: "Repository settings…" }));
    const dialog = await screen.findByRole("dialog", { name: "Repository settings" });

    await user.click(within(dialog).getByRole("checkbox", { name: /Use repository identity/ }));
    await user.type(within(dialog).getByLabelText("Name"), "Repository User");
    await user.type(within(dialog).getByLabelText("Email"), "repo@example.test");
    await user.click(within(dialog).getByRole("tab", { name: "Sync" }));
    await user.click(within(dialog).getByRole("checkbox", { name: /Use repository sync settings/ }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Automatically fetch changes" }));
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() => expect(githead.saveGitIdentity).toHaveBeenCalledWith({
      repoPath: otherRepo,
      scope: "repository",
      enabled: true,
      name: "Repository User",
      email: "repo@example.test",
      operationId: expect.any(String)
    }));
    expect(githead.saveRepositorySyncSettings).toHaveBeenCalledWith({
      repoPath: otherRepo,
      enabled: true,
      autoFetchIntervalMinutes: 0
    });
  });

  it.each(["success", "empty", "error"])("keeps an added repository visible when an older group scan finishes: %s", async (outcome) => {
    const existingRepos = [repoPath, ...Array.from({ length: 11 }, (_, index) => `D:\\Work\\Existing${index}`)];
    const addedRepo = "D:\\Work\\Added";
    const groupsFor = (paths: string[]) => paths.map((path) => ({
      id: path, kind: "git" as const, anchorPath: path, lastUsedPath: path,
      recentPaths: [path], commonDir: `${path}\\.git`, worktrees: [], error: ""
    }));
    const olderScan = defer<ReturnType<typeof groupsFor>>();
    const newerScan = defer<ReturnType<typeof groupsFor>>();
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(...existingRepos));
    vi.mocked(githead.getRepositoryGroups).mockImplementation(async (request) => groupsFor(request.repoPaths));
    vi.mocked(githead.chooseRepo).mockResolvedValue(addedRepo);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (path) => createSummary({ repoPath: path }));
    vi.mocked(githead.addRepoRecent).mockImplementation(async (request) =>
      repositoryRecents(...(request.repoPath === addedRepo ? [...existingRepos, addedRepo] : existingRepos))
    );
    render(<App />);
    await flushRendererAsync();
    await waitForRepositoryWorkspace();

    vi.mocked(githead.getRepositoryGroups).mockReturnValueOnce(olderScan.promise).mockReturnValue(newerScan.promise);
    fireEvent(window, new Event("blur"));
    fireEvent(window, new Event("focus"));
    await flushRendererAsync();
    await openAddRepository();
    fireEvent.click(screen.getByRole("button", { name: "Open local folder…" }));
    await flushRendererAsync();
    expect(await repositoryOption(addedRepo)).toBeTruthy();
    await closeQuickSwitcher();

    newerScan.resolve(groupsFor([...existingRepos, addedRepo]));
    await flushRendererAsync();
    if (outcome === "error") olderScan.reject(new Error("Group scan failed"));
    else olderScan.resolve(outcome === "empty" ? [] : groupsFor(existingRepos));
    await flushRendererAsync();
    expect(screen.getByRole("button", { name: "Switch repository: Added" })).toBeTruthy();
    expect((await repositoryOption(addedRepo)).getAttribute("aria-current")).toBe("true");
    expect(switcherRepositoryNames()).toHaveLength(13);
  });

  it("adds a ninth browsed repository to the bottom and marks it current", async () => {
    const user = userEvent.setup();
    const browsedRepo = "D:\\Work\\Browsed";
    const existingRepos = [
      repoPath,
      ...Array.from({ length: 7 }, (_value, index) => `D:\\Work\\Existing${index + 1}`)
    ];
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(...existingRepos));
    vi.mocked(githead.chooseRepo).mockResolvedValue(browsedRepo);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath
    }));
    vi.mocked(githead.addRepoRecent).mockImplementation(async (request) =>
      repositoryRecents(...(request.repoPath === repoPath ? existingRepos : [...existingRepos, request.repoPath]))
    );

    render(<App />);

    await waitForRepositoryWorkspace();
    vi.mocked(githead.addRepoRecent).mockClear();
    await openAddRepository(user);
    await user.click(screen.getByRole("button", { name: "Open local folder…" }));

    await waitFor(() => expect(screen.getByRole("button", { name: "Switch repository: Browsed" })).toBeTruthy());
    await waitFor(() => {
      expect(githead.addRepoRecent).toHaveBeenCalledWith({ repoPath: browsedRepo });
    });
    expect((await repositoryOption(browsedRepo, user)).getAttribute("aria-current")).toBe("true");
    expect(switcherRepositoryNames()).toEqual([
      ...existingRepos.map((existingRepo) => `Switch to ${existingRepo}`),
      `Switch to ${browsedRepo}`
    ]);
  });

  it("does not add an invalid browsed repository to repositories", async () => {
    const user = userEvent.setup();
    const invalidRepo = "D:\\NotARepo";
    vi.mocked(githead.chooseRepo).mockResolvedValue(invalidRepo);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({
      repoPath: requestedRepoPath,
      isValid: requestedRepoPath !== invalidRepo,
      validationErrors: requestedRepoPath === invalidRepo ? [
        "Selected folder is not a git repository."
      ] : []
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    vi.mocked(githead.addRepoRecent).mockClear();
    await openAddRepository(user);
    await user.click(screen.getByRole("button", { name: "Open local folder…" }));

    expect(await screen.findByText("Selected folder is not a git repository.")).toBeTruthy();
    expect(screen.getByText(invalidRepo)).toBeTruthy();
    expect(githead.addRepoRecent).not.toHaveBeenCalledWith(invalidRepo);
  });

  it("does not add a safe.directory exception when the prompt is canceled", async () => {
    const user = userEvent.setup();
    const blockedRepo = "D:\\Work\\Blocked";
    vi.mocked(githead.getRepoRecents).mockResolvedValue([]);
    vi.mocked(githead.chooseRepo).mockResolvedValue(blockedRepo);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSafeDirectorySummary(blockedRepo));

    render(<App />);

    await screen.findByText("Open a local folder or clone a repository to this computer.");
    await user.click(screen.getByRole("button", { name: "Open repository" }));
    await user.click(await screen.findByRole("button", { name: "Allow Git exception" }));
    expect(screen.getByRole("heading", { name: "Allow Git ownership exception?" })).toBeTruthy();

    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(githead.addSafeDirectory).not.toHaveBeenCalled();
    });
  });

  it("recovers a stale safe.directory operation from its dialog", async () => {
    const user = userEvent.setup();
    const blockedRepo = "D:\\Work\\Blocked";
    const pendingAdd = defer<GitOperationResult>();
    vi.mocked(githead.getRepoRecents).mockResolvedValue([]);
    vi.mocked(githead.chooseRepo).mockResolvedValue(blockedRepo);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSafeDirectorySummary(blockedRepo));
    vi.mocked(githead.addSafeDirectory).mockReturnValue(pendingAdd.promise);
    vi.mocked(githead.cancelGitOperation).mockResolvedValue({ accepted: false, state: "not-found" });

    render(<App />);

    await screen.findByText("Open a local folder or clone a repository to this computer.");
    await user.click(screen.getByRole("button", { name: "Open repository" }));
    await user.click(await screen.findByRole("button", { name: "Allow Git exception" }));
    await user.click(screen.getByRole("button", { name: "Allow exception" }));

    const operationId = vi.mocked(githead.addSafeDirectory).mock.calls[0]?.[0].operationId;
    expect(operationId).toEqual(expect.any(String));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId }));
    await waitFor(() => expect(screen.queryByRole("heading", { name: "Allow Git ownership exception?" })).toBeNull());

    pendingAdd.resolve(createOperationResult({ repoPath: blockedRepo }));
    await flushRendererAsync();
  });

  it("adds a safe.directory exception, refreshes, and adds the repository to recents", async () => {
    const user = userEvent.setup();
    const blockedRepo = "D:\\Work\\Blocked";
    vi.mocked(githead.getRepoRecents).mockResolvedValue([]);
    vi.mocked(githead.chooseRepo).mockResolvedValue(blockedRepo);
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSafeDirectorySummary(blockedRepo))
      .mockResolvedValueOnce(createSummary({
        repoPath: blockedRepo
      }));

    render(<App />);

    await screen.findByText("Open a local folder or clone a repository to this computer.");
    await user.click(screen.getByRole("button", { name: "Open repository" }));
    await user.click(await screen.findByRole("button", { name: "Allow Git exception" }));
    await user.click(screen.getByRole("button", { name: "Allow exception" }));

    await waitForRepositoryWorkspace();
    expect(githead.addSafeDirectory).toHaveBeenCalledWith({
      repoPath: "D:/Work/Blocked",
      operationId: expect.any(String)
    });
    expect(githead.addRepoRecent).toHaveBeenCalledWith({ repoPath: blockedRepo });
  });

  it("keeps setup visible and shows the config error when safe.directory cannot be added", async () => {
    const user = userEvent.setup();
    const blockedRepo = "D:\\Work\\Blocked";
    vi.mocked(githead.getRepoRecents).mockResolvedValue([]);
    vi.mocked(githead.chooseRepo).mockResolvedValue(blockedRepo);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSafeDirectorySummary(blockedRepo));
    vi.mocked(githead.addSafeDirectory).mockResolvedValue(createOperationResult({
      repoPath: "D:/Work/Blocked",
      exitCode: 1,
      stderr: "error: could not lock config file"
    }));

    render(<App />);

    await screen.findByText("Open a local folder or clone a repository to this computer.");
    await user.click(screen.getByRole("button", { name: "Open repository" }));
    await user.click(await screen.findByRole("button", { name: "Allow Git exception" }));
    await user.click(screen.getByRole("button", { name: "Allow exception" }));

    expect(await screen.findByText("error: could not lock config file")).toBeTruthy();
    expect(screen.getByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
    expect(githead.addRepoRecent).not.toHaveBeenCalledWith(blockedRepo);
  });
});
