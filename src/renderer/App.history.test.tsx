// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createCommit,
  createCommitDetails,
  createOperationResult,
  createStatusFile,
  createSummary,
  createTextDiff,
  defer,
  emitRepoChanged,
  flushRendererAsync,
  getStatusTone,
  githead,
  openAddRepository,
  openWorkspaceView,
  repoPath,
  repositoryRecents,
  switchToRepository,
  waitForRepositoryWorkspace,
  windowStateCallback,
  type AppSettings,
  type GitCommitGraphRow,
  type GitheadApi,
  type GitOperationResult,
  type RepoSummary,
  type RepositoryRecent
} from "./AppTestHarness";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildCommitGraphLayout, COMMIT_GRAPH_PADDING_X, COMMIT_GRAPH_ROW_HEIGHT } from "./commitGraph";
import { HISTORY_GROUPING_STORAGE_KEY } from "./historyGrouping";
import { HISTORY_FOLD_MERGES_STORAGE_KEY } from "./historyMerges";
import { HISTORY_ROW_HEIGHT_STORAGE_KEY, HISTORY_ROW_HEIGHTS } from "./historyRowHeight";
import * as columnLayoutModule from "./columnLayout";
import * as useGitHubHistoryInsightsModule from "./useGitHubHistoryInsights";
import * as useRepositoryAnalyticsModule from "./useRepositoryAnalytics";
import { App } from "./App";

describe("App", { timeout: 10_000 }, () => {
  it("completes startup when Strict Mode replays effects", async () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>
    );

    await waitForRepositoryWorkspace();
  });

  it("shows the startup screen instead of setup while recent repositories load", async () => {
    const pendingRecents = defer<RepositoryRecent[]>();
    vi.mocked(githead.getRepoRecents).mockReturnValue(pendingRecents.promise);

    render(<App />);

    const status = screen.getByRole("status");
    expect(within(status).getByText("Opening your workspace…")).toBeTruthy();
    expect(within(status).getByText("Loading saved repositories")).toBeTruthy();
    expect(screen.queryByText("Open a local folder or clone a repository to this computer.")).toBeNull();

    pendingRecents.resolve(repositoryRecents(repoPath));
    await waitForRepositoryWorkspace();
  });

  it("keeps the startup screen visible until app settings load", async () => {
    const pendingSettings = defer<AppSettings>();
    vi.mocked(githead.getAppSettings).mockReturnValue(pendingSettings.promise);

    render(<App />);

    expect(await screen.findByText("Opening Githead…")).toBeTruthy();
    expect(screen.queryByText("Open a local folder or clone a repository to this computer.")).toBeNull();
    expect(screen.queryByRole("button", { name: /^Switch repository/ })).toBeNull();

    pendingSettings.resolve({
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
      gitBehaviors: { tagPushBehavior: "all" },
      privacy: { shareAnonymousDiagnostics: true }
    });
    await waitForRepositoryWorkspace();
  });

  it("shows a repository error when startup cannot load recents", async () => {
    vi.mocked(githead.getRepoRecents).mockRejectedValue(new Error("Recent repositories are unavailable."));

    render(<App />);

    expect(await screen.findByText("Recent repositories are unavailable.")).toBeTruthy();
    expect(screen.getByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
  });

  it("renders custom window controls on the repository setup screen", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      isValid: false,
      validationErrors: [
        "Not a git repository."
      ]
    }));

    render(<App />);

    expect(await screen.findByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
    expect(screen.getByRole("region", { name: "Welcome to Githead" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Minimize window" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Maximize window" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close window" })).toBeTruthy();
  });

  it("renders custom window controls in the repository workspace and calls window APIs", async () => {
    const user = userEvent.setup();

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("button", { name: "Minimize window" }));
    await user.click(screen.getByRole("button", { name: "Maximize window" }));
    await user.click(screen.getByRole("button", { name: "Close window" }));

    expect(githead.minimizeWindow).toHaveBeenCalledTimes(1);
    expect(githead.toggleMaximizeWindow).toHaveBeenCalledTimes(1);
    expect(githead.closeWindow).toHaveBeenCalledTimes(1);
  });

  it("dismisses a window control tooltip when its action is clicked", async () => {
    render(<App />);

    await waitForRepositoryWorkspace();
    const minimizeButton = screen.getByRole("button", { name: "Minimize window" });
    fireEvent.focus(minimizeButton);
    expect((await screen.findByRole("tooltip")).textContent).toContain("Minimize window");

    fireEvent.click(minimizeButton);

    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());
    expect(githead.minimizeWindow).toHaveBeenCalledTimes(1);
  });

  it("names the repository in the header and anchors the add repository popover to it", async () => {
    const user = userEvent.setup();

    render(<App />);

    await waitForRepositoryWorkspace();
    expect(screen.queryByRole("complementary")).toBeNull();
    const header = screen.getByRole("navigation", { name: "Workspace navigation" });
    const repositorySwitcher = within(header).getByRole("button", { name: "Switch repository: Githead" });
    expect(screen.queryByRole("heading", { name: "Githead" })).toBeNull();
    expect(screen.queryByText("Repository ready")).toBeNull();
    expect(screen.queryByText("Checking repository...")).toBeNull();

    await openAddRepository(user);
    expect(await screen.findByRole("button", { name: "Open local folder…" })).toBeTruthy();
    expect(screen.getByRole("combobox", { name: "Search repositories or paste a source" })).toBeTruthy();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Add repository" })).toBeNull());
    expect(document.activeElement).toBe(repositorySwitcher);
  });

  it("marks file status badges with semantic tones", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/added.ts", {
          indexStatus: "A",
          isStaged: true
        }),
        createStatusFile("src/modified.ts", {
          worktreeStatus: "M",
          isUnstaged: true
        }),
        createStatusFile("src/deleted.ts", {
          worktreeStatus: "D",
          isUnstaged: true
        }),
        createStatusFile("src/untracked.ts", {
          indexStatus: "?",
          worktreeStatus: "?",
          isUnstaged: true
        }),
        createStatusFile("src/conflicted.ts", {
          indexStatus: "U",
          worktreeStatus: "U",
          isStaged: true,
          isUnstaged: true,
          isConflicted: true
        })
      ]
    }));

    render(<App />);

    const stagedFiles = await screen.findByRole("listbox", { name: "Staged files" });
    const unstagedFiles = screen.getByRole("listbox", { name: "Unstaged files" });

    const expectedStatuses = [
      [within(stagedFiles).getByRole("option", { name: /src\/added\.ts/ }), "added", "A"],
      [within(unstagedFiles).getByRole("option", { name: /src\/modified\.ts/ }), "modified", "M"],
      [within(unstagedFiles).getByRole("option", { name: /src\/deleted\.ts/ }), "deleted", "D"],
      [within(unstagedFiles).getByRole("option", { name: /src\/untracked\.ts/ }), "untracked", "?"],
      [within(stagedFiles).getByRole("option", { name: /src\/conflicted\.ts/ }), "conflict", "U"]
    ] as const;

    for (const [row, tone, letter] of expectedStatuses) {
      expect(getStatusTone(row)).toBe(tone);
      expect(row.querySelector(".status-chip")?.textContent).toBe(letter);
    }
  });

  it("generates a commit plan and creates a Quick Commit for one group", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [
        createStatusFile("src/plan.ts", { worktreeStatus: "M", isUnstaged: true }),
        createStatusFile("src/plan.test.ts", { worktreeStatus: "M", isUnstaged: true })
      ]
    }));
    vi.mocked(githead.generateCommitPlan).mockResolvedValue({
      repoPath,
      exitCode: 0,
      plan: {
        granularity: "file",
        changes: [
          { id: "change-1", path: "src/plan.ts", kind: "file", label: "Whole file", fingerprint: "a".repeat(64) },
          { id: "change-2", path: "src/plan.test.ts", kind: "file", label: "Whole file", fingerprint: "b".repeat(64) }
        ],
        groups: [{
          id: "group-1",
          message: "feat(status): add commit plans",
          rationale: "Adds the plan workflow and its test.",
          changeIds: ["change-1", "change-2"]
        }],
        unassignedChangeIds: []
      },
      stderr: ""
    });

    render(<App />);

    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));
    expect(screen.queryByText("Commit message")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Generate plan" }));

    await waitFor(() => expect(githead.generateCommitPlan).toHaveBeenCalledWith({
      repoPath,
      paths: ["src/plan.test.ts", "src/plan.ts"],
      operationId: expect.any(String)
    }));
    expect(await screen.findByDisplayValue("feat(status): add commit plans")).toBeTruthy();

    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await screen.findByRole("listbox", { name: "Commit history" });
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    expect(await screen.findByDisplayValue("feat(status): add commit plans")).toBeTruthy();

    await user.click(screen.getByRole("button", { name: /^Commit(?: \d+ (?:file|change)s?)?$/ }));
    await waitFor(() => expect(githead.quickCommitFiles).toHaveBeenCalledWith({
      repoPath,
      changes: [
        { path: "src/plan.ts", kind: "file", fingerprint: "a".repeat(64) },
        { path: "src/plan.test.ts", kind: "file", fingerprint: "b".repeat(64) }
      ],
      message: "feat(status): add commit plans\n\nAdds the plan workflow and its test.",
      operationId: expect.any(String)
    }));
  });

  it("keeps a commit plan usable after a monitored no-content working-tree change", async () => {
    const user = userEvent.setup();
    const validation = defer<Awaited<ReturnType<GitheadApi["validateCommitPlan"]>>>();
    vi.mocked(githead.validateCommitPlan).mockReturnValue(validation.promise);
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/plan.ts", { worktreeStatus: "M", isUnstaged: true })]
    }));
    vi.mocked(githead.generateCommitPlan).mockResolvedValue({
      repoPath,
      exitCode: 0,
      plan: {
        granularity: "hunk",
        changes: [{ id: "change-1", path: "src/plan.ts", kind: "hunk", label: "@@ -1 +1 @@", fingerprint: "a".repeat(64) }],
        groups: [{ id: "group-1", message: "Change one hunk", rationale: "Focused change.", changeIds: ["change-1"] }],
        unassignedChangeIds: []
      },
      stderr: ""
    });

    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Commit plan view" }));
    await user.click(screen.getByRole("button", { name: "Generate plan" }));
    await screen.findByDisplayValue("Change one hunk");

    emitRepoChanged();

    await waitFor(() => expect(githead.validateCommitPlan).toHaveBeenCalledWith(expect.objectContaining({
      repoPath,
      paths: ["src/plan.ts"],
      granularity: "hunk",
      changes: [{ id: "change-1", path: "src/plan.ts", kind: "hunk", label: "@@ -1 +1 @@", fingerprint: "a".repeat(64) }]
    })));
    expect(screen.getByRole("button", { name: /^Commit(?: \d+ (?:file|change)s?)?$/ }).hasAttribute("disabled")).toBe(true);
    validation.resolve({ repoPath, valid: true, stderr: "" });
    await waitFor(() => expect(screen.getByRole("button", { name: /^Commit(?: \d+ (?:file|change)s?)?$/ }).hasAttribute("disabled")).toBe(false));
    expect(screen.queryByText("The working tree changed. Generate the commit plan again.")).toBeNull();
  });

  it("switches the maximize control to restore when the window is maximized", async () => {
    render(<App />);

    await waitForRepositoryWorkspace();
    expect(screen.getByRole("button", { name: "Maximize window" })).toBeTruthy();

    act(() => {
      windowStateCallback?.({
        isMaximized: true
      });
    });

    expect(screen.getByRole("button", { name: "Restore window" })).toBeTruthy();
  });

  it("renders repository validation failures from the initial summary", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      isValid: false,
      validationErrors: [
        "Not a git repository."
      ]
    }));

    render(<App />);

    expect(await screen.findByText("Not a git repository.")).toBeTruthy();
    expect(screen.getByText("Open a local folder or clone a repository to this computer.")).toBeTruthy();
  });

  it("does not reload commit history while the view is idle", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 201 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `Idle entry ${index}`
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    await screen.findByRole("button", { name: "Load more commits" });
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    for (let change = 0; change < 3; change += 1) {
      act(() => emitRepoChanged({ reason: "filesystem" }));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    }
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Loading commits…" })).toBeNull();
  });

  it("keeps the load-more label stable during background history refreshes", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 201 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `Refresh entry ${index}`
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    await screen.findByRole("button", { name: "Load more commits" });

    for (let refresh = 0; refresh < 2; refresh += 1) {
      const pending = defer<GitCommitGraphRow[]>();
      vi.mocked(githead.getCommitHistory).mockReturnValueOnce(pending.promise);
      act(() => emitRepoChanged({ reason: "filesystem-metadata" }));
      await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(refresh + 2));
      expect(screen.queryByRole("button", { name: "Loading commits…" })).toBeNull();
      expect(screen.getByRole("button", { name: "Load more commits" })).toBeTruthy();
      await act(async () => pending.resolve(commits));
    }
  });

  it("loads more on scroll, preserves selection, and stops at the end", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 601 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `History entry ${index}`
    }));
    vi.mocked(githead.getCommitHistory).mockImplementation(async ({ limit }) => commits.slice(0, limit));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    const selected = await screen.findByRole("option", { name: /History entry 0/ });
    expect(selected.getAttribute("aria-selected")).toBe("true");
    const list = screen.getByRole("listbox", { name: "Commit history" });
    Object.defineProperties(list, {
      clientHeight: { configurable: true, value: 280 },
      scrollHeight: { configurable: true, value: 5600 }
    });
    fireEvent.scroll(list, { target: { scrollTop: 5200 } });
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 401 })));
    await waitFor(() => expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("400"));
    expect(list.scrollTop).toBe(5200);
    await user.click(screen.getByRole("button", { name: "Load more commits" }));
    await waitFor(() => expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("601"));
    expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 801 }));
    expect(screen.queryByRole("button", { name: "Load more commits" })).toBeNull();
    fireEvent.scroll(list, { target: { scrollTop: 0 } });
    expect(screen.getByRole("option", { name: /History entry 0/ }).getAttribute("aria-selected")).toBe("true");
    await user.click(screen.getByRole("tab", { name: "Changes" }));
    await user.click(screen.getByRole("tab", { name: "History" }));
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 602 })));
  });

  it("appends later history pages and refreshes only the first page while history is unchanged", async () => {
    const user = userEvent.setup();
    let commits = Array.from({ length: 601 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `Paged entry ${index}`
    }));
    let currentToken = "tips-1";
    vi.mocked(githead.getCommitHistoryPage).mockImplementation(async ({ limit = 200, skip = 0, tipsToken }) => (
      tipsToken !== undefined && tipsToken !== currentToken
        ? { rows: [], tipsToken: currentToken, tipsChanged: true }
        : { rows: commits.slice(skip, skip + limit), tipsToken: currentToken, tipsChanged: false }
    ));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    await screen.findByRole("option", { name: /Paged entry 0/ });
    expect(githead.getCommitHistoryPage).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 201, scope: "current" }));
    expect(vi.mocked(githead.getCommitHistoryPage).mock.lastCall?.[0]).not.toHaveProperty("skip");
    const list = screen.getByRole("listbox", { name: "Commit history" });

    await user.click(screen.getByRole("button", { name: "Load more commits" }));
    await waitFor(() => expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("400"));
    expect(githead.getCommitHistoryPage).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 201, skip: 200, tipsToken: "tips-1" }));
    await user.click(screen.getByRole("button", { name: "Load more commits" }));
    await waitFor(() => expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("601"));
    expect(githead.getCommitHistoryPage).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 401, skip: 400, tipsToken: "tips-1" }));
    expect(screen.queryByRole("button", { name: "Load more commits" })).toBeNull();

    const callsBeforeRefresh = vi.mocked(githead.getCommitHistoryPage).mock.calls.length;
    act(() => emitRepoChanged({ reason: "filesystem-metadata" }));
    await waitFor(() => expect(githead.getCommitHistoryPage).toHaveBeenCalledTimes(callsBeforeRefresh + 1));
    expect(vi.mocked(githead.getCommitHistoryPage).mock.lastCall?.[0]).toMatchObject({ limit: 201, tipsToken: "tips-1" });
    expect(vi.mocked(githead.getCommitHistoryPage).mock.lastCall?.[0]).not.toHaveProperty("skip");
    await flushRendererAsync();
    expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("601");

    // Moved history falls back to rereading the whole loaded prefix.
    commits = [createCommit({ hash: "f".repeat(40), subject: "Paged new tip" }), ...commits];
    currentToken = "tips-2";
    act(() => emitRepoChanged({ reason: "filesystem-metadata" }));
    await waitFor(() => expect(githead.getCommitHistoryPage).toHaveBeenCalledTimes(callsBeforeRefresh + 3));
    expect(vi.mocked(githead.getCommitHistoryPage).mock.calls.at(-2)?.[0]).toMatchObject({ limit: 201, tipsToken: "tips-1" });
    expect(vi.mocked(githead.getCommitHistoryPage).mock.lastCall?.[0]).toMatchObject({ limit: 602 });
    expect(vi.mocked(githead.getCommitHistoryPage).mock.lastCall?.[0]).not.toHaveProperty("tipsToken");
    expect(await screen.findByRole("option", { name: /Paged new tip/ })).toBeTruthy();
    expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("601");
    expect(screen.getByRole("button", { name: "Load more commits" })).toBeTruthy();
    expect(githead.getCommitHistory).not.toHaveBeenCalled();
  });

  it("prevents duplicate loads and lets users retry without losing commits", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 201 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `Retry entry ${index}`
    }));
    const pending = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory).mockResolvedValueOnce(commits).mockReturnValueOnce(pending.promise).mockResolvedValue(commits);
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    await user.click(await screen.findByRole("button", { name: "Load more commits" }));
    expect(screen.getByRole("button", { name: "Loading commits…" }).hasAttribute("disabled")).toBe(true);
    const list = screen.getByRole("listbox", { name: "Commit history" });
    fireEvent.scroll(list, { target: { scrollTop: 1 } });
    fireEvent.scroll(list, { target: { scrollTop: 2 } });
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
    pending.reject(new Error("Connection lost"));
    const retry = await screen.findByRole("button", { name: "Retry loading commits" });
    expect(within(list).getAllByRole("option")[0]?.getAttribute("aria-setsize")).toBe("200");
    fireEvent.scroll(list, { target: { scrollTop: 3 } });
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
    await user.click(retry);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Retry loading commits" })).toBeNull());
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(3);
  });

  it("preloads the full history once and reuses it on the first tab open", async () => {
    const user = userEvent.setup();
    const history = Array.from({ length: 25 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"),
      subject: `feat: preloaded history ${index}`
    }));
    let idleCallback: IdleRequestCallback | null = null;
    vi.stubGlobal("requestIdleCallback", vi.fn((callback: IdleRequestCallback) => {
      idleCallback = callback;
      return 1;
    }));
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    vi.mocked(githead.getCommitHistory).mockResolvedValue(history);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(idleCallback).not.toBeNull());
    act(() => idleCallback?.({ didTimeout: false, timeRemaining: () => 50 }));
    await flushRendererAsync();
    expect(githead.getCommitHistory).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ limit: 201, scope: "current" }));
    expect(githead.getCommitDetails).not.toHaveBeenCalled();

    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(screen.getByRole("option", { name: /preloaded history 0/ }).getAttribute("aria-setsize")).toBe("25");
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
    expect(githead.getCommitDetails).toHaveBeenCalledWith(expect.objectContaining({ hash: history[0]!.hash }));

    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
  });

  it("finishes an in-flight preload after opening History without waiting for commit details", async () => {
    const user = userEvent.setup();
    const history = Array.from({ length: 25 }, (_, index) => createCommit({
      hash: index.toString(16).padStart(40, "0"), subject: `feat: pending history ${index}`
    }));
    const pendingHistory = defer<GitCommitGraphRow[]>();
    const pendingDetails = defer<Awaited<ReturnType<GitheadApi["getCommitDetails"]>>>();
    let idleCallback: IdleRequestCallback | null = null;
    vi.stubGlobal("requestIdleCallback", vi.fn((callback: IdleRequestCallback) => {
      idleCallback = callback;
      return 1;
    }));
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    vi.mocked(githead.getCommitHistory).mockReturnValue(pendingHistory.promise);
    vi.mocked(githead.getCommitDetails).mockReturnValue(pendingDetails.promise);
    render(<App />);
    await waitForRepositoryWorkspace();
    act(() => idleCallback?.({ didTimeout: false, timeRemaining: () => 50 }));
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    pendingHistory.resolve(history);
    expect((await screen.findByRole("option", { name: /pending history 0/ })).getAttribute("aria-setsize")).toBe("25");
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
    expect(githead.getCommitHistory).toHaveBeenCalledWith(expect.objectContaining({ limit: 201 }));
    pendingDetails.resolve(createCommitDetails(history[0]!.hash));
    await flushRendererAsync();
  });

  it.each([false, true])("invalidates an idle preload after repository metadata changes, pending=%s", async (pending) => {
    const user = userEvent.setup();
    const pendingHistory = defer<GitCommitGraphRow[]>();
    const history = [createCommit({ subject: "feat: preloaded head" })];
    let idleCallback: IdleRequestCallback | null = null;
    vi.stubGlobal("requestIdleCallback", vi.fn((callback: IdleRequestCallback) => {
      idleCallback = callback;
      return 1;
    }));
    vi.stubGlobal("cancelIdleCallback", vi.fn());
    vi.mocked(githead.getCommitHistory).mockReturnValueOnce(pendingHistory.promise)
      .mockResolvedValue([createCommit({ subject: "feat: current head" })]);
    render(<App />);
    await waitForRepositoryWorkspace();
    act(() => idleCallback?.({ didTimeout: false, timeRemaining: () => 50 }));
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(1));
    if (!pending) {
      pendingHistory.resolve(history);
      await flushRendererAsync();
    }
    emitRepoChanged({ reason: "filesystem-metadata" });
    await waitFor(() => expect(githead.getRepoIdentity).toHaveBeenCalledTimes(2));
    await flushRendererAsync();
    if (pending) {
      pendingHistory.resolve(history);
      await flushRendererAsync();
    }
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(await screen.findByRole("option", { name: /current head/ })).toBeTruthy();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
  });

  it("refreshes active history while repository sections are still pending", async () => {
    const user = userEvent.setup();
    const pendingStatus = defer<Awaited<ReturnType<GitheadApi["getRepoStatus"]>>>();
    const pendingMetadata = defer<Awaited<ReturnType<GitheadApi["getRepoMetadata"]>>>();
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(1));
    const status = await githead.getRepoStatus({ repoPath, generation: 2 });
    const metadata = await githead.getRepoMetadata({ repoPath, generation: 2 });
    vi.mocked(githead.getRepoStatus).mockReturnValue(pendingStatus.promise);
    vi.mocked(githead.getRepoMetadata).mockReturnValue(pendingMetadata.promise);
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({ subject: "feat: early history" })]);
    emitRepoChanged({ reason: "filesystem-metadata" });
    expect(await screen.findByRole("option", { name: /early history/ })).toBeTruthy();
    pendingStatus.resolve(status);
    pendingMetadata.resolve(metadata);
    await flushRendererAsync();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
  });

  it("styles conventional commit subjects in history and details while falling back to raw subjects", async () => {
    const user = userEvent.setup();
    const conventionalCommit = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat(ai): add attack pressure cooldown",
      refs: [
        {
          name: "main",
          kind: "branch"
        },
        {
          name: "v1.2.3",
          kind: "tag"
        }
      ]
    });
    const rawCommit = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "Add MeshBites Shader"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([
      conventionalCommit,
      rawCommit
    ]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash,
      hash === rawCommit.hash ? { subject: rawCommit.subject } : {}
    ));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    await waitFor(() => expect(screen.getAllByText("Feature")).toHaveLength(2));
    const historyBadge = screen.getAllByText("Feature").find((badge) => badge.closest(".history-row"));
    const detailBadge = screen.getAllByText("Feature").find((badge) => badge.closest(".commit-summary-meta"));
    expect(historyBadge?.className).toContain("commit-type-badge");
    expect(historyBadge?.className).toContain("type-feat");
    expect(detailBadge?.className).toContain("commit-type-badge");
    expect(detailBadge?.className).toContain("type-feat");
    expect(detailBadge?.closest(".commit-title")).toBeNull();
    const metadata = detailBadge?.closest(".commit-summary-meta");
    expect(metadata?.lastElementChild).toBe(detailBadge);
    expect(metadata?.querySelector(".commit-copy-hash")).toBeTruthy();
    expect(screen.queryByText("v1.2.3")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show all 2 references" }));
    expect(await screen.findByText("v1.2.3")).toBeTruthy();
    expect(screen.getByText("tag")).toBeTruthy();
    await user.keyboard("{Escape}");
    const branchRefBadge = screen.getAllByText("main").find((element) => element.closest(".ref-badge"))?.closest(".ref-badge");
    expect(branchRefBadge?.className).toContain("branch");
    expect(branchRefBadge?.querySelector("svg")).toBeNull();
    expect(screen.getByTestId("commit-graph-svg")).toBeTruthy();
    expect(screen.getAllByTestId("commit-graph-node")).toHaveLength(2);
    expect(screen.getAllByText("ai:").some((scope) => scope.closest(".commit-title"))).toBe(true);
    const detailDescription = screen.getAllByText("add attack pressure cooldown").find((element) => (
      element.className.includes("commit-title-description")
    ));
    const historyDescription = screen.getAllByText("add attack pressure cooldown").find((element) => (
      element.className.includes("history-description-text")
    ));
    expect(detailDescription).toBeTruthy();
    expect(historyDescription?.closest(".history-subject-tooltip")?.getAttribute("data-slot")).toBe("tooltip-trigger");
    expect(screen.getByText("Add MeshBites Shader")).toBeTruthy();
    await user.click(screen.getByRole("option", { name: /Add MeshBites Shader/ }));
    const detailsPanel = screen.getByRole("region", { name: "Commit details" });
    await within(detailsPanel).findByRole("heading", { name: "Add MeshBites Shader" });
    expect(detailsPanel.querySelector(".commit-type-badge")).toBeNull();
  });

  it("summarizes merge and squash merge subjects in history rows but not in details", async () => {
    const user = userEvent.setup();
    const pullRequestMerge = createCommit({
      hash: "c".repeat(40),
      subject: "Merge pull request #677 from octo/feat/ui-collection-review",
      parents: ["d".repeat(40), "e".repeat(40)]
    });
    const branchMerge = createCommit({
      hash: "d".repeat(40),
      subject: "Merge branch 'feat/ui-binding' into feat/ui-settings",
      parents: ["e".repeat(40)]
    });
    const squash = createCommit({ hash: "e".repeat(40), subject: "feat(ui): port screens to Vellum (#733)" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([pullRequestMerge, branchMerge, squash]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      subject: [pullRequestMerge, branchMerge, squash].find((commit) => commit.hash === hash)!.subject
    }));

    window.localStorage.setItem("githead.column-layout.history", JSON.stringify({ version: 2, visibility: { pullRequest: true } }));
    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));

      const pullRequestRow = await screen.findByRole("option", { name: /feat\/ui-collection-review/ });
      expect(within(pullRequestRow).getByText("Merge").className).toContain("commit-type-badge");
      expect(within(pullRequestRow).getByText("#677").className).toContain("history-subject-pr");
      expect(within(pullRequestRow).queryByText(/Merge pull request/)).toBeNull();
      const branchRow = screen.getByRole("option", { name: /feat\/ui-binding/ });
      expect(within(branchRow).getByText("feat/ui-binding", { exact: false }).className).toContain("history-description-text");
      expect(within(branchRow).getByText("→ feat/ui-settings").className).toContain("history-merge-target");
      const squashRow = screen.getByRole("option", { name: /port screens to Vellum/ });
      expect(within(squashRow).getByText("port screens to Vellum")).toBeTruthy();
      expect(within(squashRow).getByText("#733").className).toContain("history-subject-pr");

      await user.click(pullRequestRow);
      const detailsPanel = screen.getByRole("region", { name: "Commit details" });
      await within(detailsPanel).findByRole("heading", { name: "Merge pull request #677 from octo/feat/ui-collection-review" });
    } finally {
      window.localStorage.removeItem("githead.column-layout.history");
    }
  });

  it.each(["comfortable", "compact"])("shows pull requests and checks in %s rows only while their columns are checked", async (rowHeight) => {
    const user = userEvent.setup();
    const commit = createCommit({ hash: "a".repeat(40), subject: "feat: column visibility (#733)" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      githubRepository: { owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead" }
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getGitHubHistoryInsights).mockResolvedValue({
      ok: true,
      data: { currentBranchPullRequests: [], unavailableCommitShas: [], commits: [{
        commitSha: commit.hash,
        pullRequests: [{
          number: 733,
          title: "Column visibility",
          state: "closed",
          draft: false,
          url: "https://github.com/openai/githead/pull/733",
          baseRepositoryFullName: "openai/githead",
          headRepositoryFullName: "openai/githead",
          headBranch: "feat/columns",
          headSha: "b".repeat(40)
        }],
        checkState: "success",
        checkCounts: { passed: 2, total: 2 }
      }] },
      rateLimit: null
    });

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));
      const row = await screen.findByRole("option", { name: /column visibility/ });
      const toggle = async (name: string): Promise<void> => {
        await user.click(screen.getByRole("button", { name: "View options" }));
        await user.click(screen.getByRole("menuitemcheckbox", { name }));
        await user.keyboard("{Escape}");
      };
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemradio", { name: new RegExp(rowHeight, "i") }));
      await user.keyboard("{Escape}");

      // Checked columns prove that the GitHub data has arrived before the hidden state is tested.
      await toggle("Pull request");
      await toggle("Checks");
      expect(await within(row).findByRole("button", { name: "Open pull request 733" })).toBeTruthy();
      expect(within(row).getByText("2/2")).toBeTruthy();

      await toggle("Pull request");
      expect(row.textContent).not.toContain("#733");
      expect(within(row).getByText("2/2")).toBeTruthy();

      await toggle("Checks");
      expect(within(row).queryByRole("img", { name: /^Checks/ })).toBeNull();
      expect(row.textContent).toContain("column visibility");
    } finally {
      window.localStorage.removeItem("githead.column-layout.history");
      window.localStorage.removeItem(HISTORY_ROW_HEIGHT_STORAGE_KEY);
    }
  });

  it.each(["comfortable", "compact"])("hides references in %s rows and remembers the choice after upgrading a saved layout", async (rowHeight) => {
    const storageKey = "githead.column-layout.history";
    window.localStorage.setItem(storageKey, JSON.stringify({ version: 2, visibility: { references: false } }));
    window.localStorage.setItem(HISTORY_ROW_HEIGHT_STORAGE_KEY, rowHeight);
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "a".repeat(40),
      subject: "feat: labelled commit",
      refs: [{ name: "main", kind: "branch" }, { name: "v1.2.3", kind: "tag" }]
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    try {
      const { unmount } = render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));
      const row = await screen.findByRole("option", { name: /labelled commit/ });
      expect(within(row).getByText("main")).toBeTruthy();

      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemcheckbox", { name: "References" }));
      await user.keyboard("{Escape}");
      expect(row.querySelector(".history-refs")).toBeNull();

      unmount();
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));
      const reopenedRow = await screen.findByRole("option", { name: /labelled commit/ });
      expect(reopenedRow.querySelector(".history-refs")).toBeNull();
    } finally {
      window.localStorage.removeItem(storageKey);
      window.localStorage.removeItem(HISTORY_ROW_HEIGHT_STORAGE_KEY);
    }
  });

  it("reports unavailable GitHub annotations only while a column shows them", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      githubRepository: { owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead" }
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({ hash: "a".repeat(40), subject: "feat: offline commit" })]);
    vi.mocked(githead.getGitHubHistoryInsights).mockResolvedValue({
      ok: false,
      error: { kind: "offline", message: "Offline", retryable: true, retryAfterAt: null, outcomeUnknown: false, source: "combined", rateLimit: null }
    });

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));
      await screen.findByRole("option", { name: /offline commit/ });
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemcheckbox", { name: "Checks" }));
      expect(await screen.findByText("GitHub annotations unavailable.")).toBeTruthy();
      await user.click(screen.getByRole("menuitemcheckbox", { name: "Checks" }));
      await waitFor(() => expect(screen.queryByText("GitHub annotations unavailable.")).toBeNull());
    } finally {
      window.localStorage.removeItem("githead.column-layout.history");
    }
  });

  it("keeps graph geometry aligned with virtual rows while scrolling and selecting", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 80 }, (_, index) => createCommit({
      hash: `commit-${index}`,
      subject: `History row ${index}`,
      parents: [`commit-${index + 1}`]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: "History" }));
    const list = await screen.findByRole("listbox", { name: "Commit history" });
    const svg = screen.getByTestId("commit-graph-svg");
    const row = COMMIT_GRAPH_ROW_HEIGHT;
    const center = row / 2;
    const laneX = COMMIT_GRAPH_PADDING_X;
    expect(Number(svg.getAttribute("height"))).toBeLessThan(commits.length * row);

    fireEvent.scroll(list, { target: { scrollTop: row * 40 } });
    await waitFor(() => expect(svg.style.top).toBe(`${row * 34}px`));
    expect(svg.getAttribute("viewBox")?.split(" ")[1]).toBe(String(row * 34));
    const node = screen.getAllByTestId("commit-graph-node")[0]!;
    expect(node.getAttribute("cy")).toBe(String(row * 34 + center));
    expect(list.querySelector('[data-virtual-index="34"]')?.getAttribute("style")).toContain(`top: ${row * 34}px`);

    // A segment whose child is outside the mounted rows still enters the viewport.
    const incomingPaths = svg.querySelectorAll(".commit-graph-edge > path:not(.commit-graph-edge-clearance)");
    expect(Array.from(incomingPaths).some((path) => path.getAttribute("d")?.startsWith(`M ${laneX} ${row * 33 + center}`))).toBe(true);
    await user.click(screen.getByRole("option", { name: /History row 40/ }));
    expect(svg.querySelector(".commit-graph-selection")?.getAttribute("cy")).toBe(String(row * 40 + center));
    expect(screen.getByRole("option", { name: /History row 40/ }).getAttribute("aria-selected")).toBe("true");

    fireEvent.scroll(list, { target: { scrollTop: row * 79 } });
    await waitFor(() => expect(svg.querySelectorAll(".commit-graph-edge > path:not(.commit-graph-edge-clearance)").length).toBeGreaterThan(0));
    expect(Array.from(svg.querySelectorAll(".commit-graph-edge > path")).some((path) => (
      path.getAttribute("d") === `M ${laneX} ${row * 79 + center} L ${laneX} ${row * 80}`
    ))).toBe(true);
  });

  it("switches to compact rows, keeps the graph and scroll position aligned, and remembers the choice", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 80 }, (_, index) => createCommit({
      hash: `commit-${index}`,
      shortHash: `short-${index}`,
      subject: `fix(ui): history row ${index}`,
      authorDate: new Date(Date.now() - 3 * 86_400_000).toISOString(),
      parents: [`commit-${index + 1}`]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    const compactHeight = HISTORY_ROW_HEIGHTS.compact;

    try {
      const view = render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      const list = await screen.findByRole("listbox", { name: "Commit history" });
      expect(list.classList.contains("is-compact")).toBe(false);
      fireEvent.scroll(list, { target: { scrollTop: COMMIT_GRAPH_ROW_HEIGHT * 40 } });

      await user.click(screen.getByRole("button", { name: "View options" }));
      expect(screen.getByRole("menuitemradio", { name: "Comfortable" }).getAttribute("aria-checked")).toBe("true");
      await user.click(screen.getByRole("menuitemradio", { name: "Compact" }));
      await user.keyboard("{Escape}");

      expect(list.classList.contains("is-compact")).toBe(true);
      expect(list.scrollTop).toBe(compactHeight * 40);
      const row = screen.getByRole("option", { name: /history row 40/ });
      expect(row.style.top).toBe(`${compactHeight * 40}px`);
      expect(row.style.height).toBe(`${compactHeight}px`);
      expect(row.querySelector(".history-row-caption")).toBeNull();
      expect(within(row).getByText("3d")).toBeTruthy();
      // The narrow list hides these visually, but the row still names them.
      expect(within(row).getByText(commits[40]!.authorName)).toBeTruthy();
      expect(within(row).getByText("short-40")).toBeTruthy();
      const centers = screen.getAllByTestId("commit-graph-node").map((node) => Number(node.getAttribute("cy")));
      expect(centers).toContain(compactHeight * 40.5);

      view.unmount();
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      expect((await screen.findByRole("listbox", { name: "Commit history" })).classList.contains("is-compact")).toBe(true);
    } finally {
      window.localStorage.removeItem(HISTORY_ROW_HEIGHT_STORAGE_KEY);
    }
  });

  it("groups history by day in date order, folds a day, and opens it again for a selected commit", async () => {
    const user = userEvent.setup();
    const now = new Date();
    const daysAgo = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 0, 0, 1).toISOString();
    const row = (hash: string, days: number, parents: string[], subject: string) => createCommit({
      hash: hash.repeat(40), shortHash: hash.repeat(7), parents: parents.map((parent) => parent.repeat(40)), subject,
      authorDate: daysAgo(days), committerDate: daysAgo(days)
    });
    const merge = row("a", 0, ["c", "b"], "feat: merge the topic");
    const topic = row("b", 5, ["d"], "fix: topic work");
    const main = row("c", 1, ["d"], "fix: main work");
    const base = row("d", 6, [], "chore: base");
    vi.mocked(githead.getCommitHistory).mockImplementation(async ({ order }) => (
      order === "date" ? [merge, main, topic, base] : [merge, topic, main, base]
    ));
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      parents: [merge, main, topic, base].find((commit) => commit.hash === hash)!.parents
    }));
    const rowNames = () => within(screen.getByRole("tree", { name: "Commit history" })).getAllByRole("treeitem")
      .map((item) => item.querySelector(".history-group-label, .history-description-text")?.textContent);

    try {
      const view = render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("option", { name: /topic work/ });
      expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ order: "topology" }));

      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemradio", { name: "Day" }));
      await user.keyboard("{Escape}");
      await screen.findByRole("tree", { name: "Commit history" });
      expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ order: "date" }));
      const names = rowNames();
      expect(names).toHaveLength(8);
      expect(names.slice(0, 4)).toEqual(["Today", "merge the topic", "Yesterday", "main work"]);
      expect(screen.getAllByTestId("commit-graph-node")).toHaveLength(4);

      const yesterday = screen.getByRole("treeitem", { name: /^Yesterday/ });
      expect(yesterday.textContent).toContain("1 fix");
      expect(yesterday.textContent).toContain("1 commit");
      await user.click(yesterday);
      expect(yesterday.getAttribute("aria-expanded")).toBe("false");
      expect(screen.queryByRole("treeitem", { name: /main work/ })).toBeNull();
      expect(screen.getAllByTestId("commit-graph-group")).toHaveLength(1);

      // The keyboard opens and closes a focused day.
      yesterday.focus();
      await user.keyboard("{ArrowRight}");
      expect(yesterday.getAttribute("aria-expanded")).toBe("true");
      await user.keyboard("{ArrowLeft}");
      expect(yesterday.getAttribute("aria-expanded")).toBe("false");

      // A parent link in the commit card leads into the closed day.
      const details = screen.getByRole("region", { name: "Commit details" });
      await user.click(await within(details).findByRole("link", { name: "ccccccc" }));
      expect((await screen.findByRole("treeitem", { name: /main work/ })).getAttribute("aria-selected")).toBe("true");
      // Closing the day of the selected commit is still allowed.
      await user.click(screen.getByRole("treeitem", { name: /^Yesterday/ }));
      expect(screen.queryByRole("treeitem", { name: /main work/ })).toBeNull();

      view.unmount();
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("tree", { name: "Commit history" });

      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemradio", { name: "None" }));
      await user.keyboard("{Escape}");
      await screen.findByRole("listbox", { name: "Commit history" });
      expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ order: "topology" }));
      expect(screen.getAllByRole("option").map((item) => item.dataset.commitHash)).toEqual([merge, topic, main, base].map((commit) => commit.hash));
    } finally {
      window.localStorage.removeItem(HISTORY_GROUPING_STORAGE_KEY);
    }
  });

  it("groups history by release, starts older releases closed, and opens the one a commit shipped in", async () => {
    const user = userEvent.setup();
    const now = new Date();
    const row = (hash: string, parents: string[], subject: string, tag?: string) => createCommit({
      hash: hash.repeat(40), shortHash: hash.repeat(7), parents: parents.map((parent) => parent.repeat(40)), subject,
      refs: tag ? [{ name: tag, kind: "tag" }] : [],
      committerDate: new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 0, 0, 1).toISOString()
    });
    const commits = [
      row("a", ["b"], "feat: unreleased work"),
      row("b", ["c"], "chore: bump version", "v1.1.0"),
      row("c", ["d"], "fix: shipped fix"),
      row("d", [], "feat: first version", "v1.0.0")
    ];
    vi.mocked(githead.getCommitHistoryPage).mockImplementation(async () => ({ rows: commits, tipsToken: null, tipsChanged: false, hasVersionTags: true }));
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      parents: commits.find((commit) => commit.hash === hash)!.parents
    }));
    const names = () => screen.getAllByRole("treeitem").map((item) => item.querySelector(".history-group-label")?.textContent ?? item.dataset.commitHash?.[0]);

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("option", { name: /unreleased work/ });
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemradio", { name: "Release" }));
      await user.keyboard("{Escape}");
      await screen.findByRole("tree", { name: "Commit history" });
      expect(names()).toEqual(["Not released yet", "a", "v1.1.0", "v1.0.0"]);
      const release = screen.getByRole("treeitem", { name: /^v1\.1\.0/ });
      expect(release.textContent).toContain("Yesterday · 1 fix");
      expect(release.textContent).toContain("2 commits");

      // The parent link leads into a release that is still closed.
      const details = screen.getByRole("region", { name: "Commit details" });
      await user.click(await within(details).findByRole("link", { name: "bbbbbbb" }));
      expect(names()).toEqual(["Not released yet", "a", "v1.1.0", "b", "c", "v1.0.0"]);
      await user.click(screen.getByRole("treeitem", { name: /^Not released yet/ }));
      expect(names()).toEqual(["Not released yet", "v1.1.0", "b", "c", "v1.0.0"]);
    } finally {
      window.localStorage.removeItem(HISTORY_GROUPING_STORAGE_KEY);
    }
  });

  it("shows a plain list and disables release grouping without version tags", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(HISTORY_GROUPING_STORAGE_KEY, "release");
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({ subject: "feat: only commit" })]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));
    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("option", { name: /only commit/ });
      await user.click(screen.getByRole("button", { name: "View options" }));
      const release = screen.getByRole("menuitemradio", { name: /Release/ });
      expect(release.getAttribute("aria-disabled")).toBe("true");
      expect(release.textContent).toContain("No version tags");
    } finally {
      window.localStorage.removeItem(HISTORY_GROUPING_STORAGE_KEY);
    }
  });

  it("folds merged branches, opens one without selecting it, and reveals a selected commit", async () => {
    const user = userEvent.setup();
    const row = (hash: string, parents: string[], subject: string, authorName: string, refs: GitCommitGraphRow["refs"] = []) => createCommit({
      hash: hash.repeat(40), shortHash: hash.repeat(7), parents: parents.map((parent) => parent.repeat(40)), subject, authorName, refs
    });
    const commits = [
      row("a", ["d", "b"], "Merge branch 'feat/board'", "Ines", [{ name: "main", kind: "branch" }]),
      row("b", ["c"], "fix: board fix", "Mara"),
      row("c", ["e"], "feat: board page", "Tomas"),
      row("d", ["e"], "fix: direct fix", "Jo"),
      row("e", [], "chore: base", "Jo")
    ];
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      parents: commits.find((commit) => commit.hash === hash)!.parents
    }));
    const hashes = () => screen.getAllByRole("treeitem").map((item) => item.dataset.commitHash?.[0]).join("");
    const setFoldMerges = async () => {
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemcheckbox", { name: "Fold merges" }));
      await user.keyboard("{Escape}");
    };

    try {
      const view = render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      // The selected commit stays in view when folding is switched on.
      await user.click(await screen.findByRole("option", { name: /board fix/ }));
      await setFoldMerges();
      expect(hashes()).toBe("abcde");

      const merge = screen.getByRole("treeitem", { name: /feat\/board/ });
      expect(merge.getAttribute("aria-expanded")).toBe("true");
      expect(merge.textContent).toContain("2 commits");
      expect(merge.textContent).toContain("Mara, Tomas");
      await user.click(within(merge).getByRole("button", { name: "Hide 2 commits" }));
      expect(hashes()).toBe("ade");
      expect(merge.getAttribute("aria-expanded")).toBe("false");
      // The arrow leaves the selection alone.
      expect(merge.getAttribute("aria-selected")).toBe("false");
      expect(screen.getAllByTestId("commit-graph-folded-merge")).toHaveLength(1);
      expect(screen.getAllByTestId("commit-graph-node")).toHaveLength(2);

      merge.focus();
      await user.keyboard("{ArrowRight}");
      expect(hashes()).toBe("abcde");
      expect(screen.getByRole("treeitem", { name: /board fix/ }).getAttribute("aria-level")).toBe("2");
      await user.keyboard("{ArrowLeft}");
      expect(hashes()).toBe("ade");

      // Selecting the merge shows its details without opening it. Its parent link leads into the branch.
      await user.click(merge);
      expect(merge.getAttribute("aria-selected")).toBe("true");
      expect(hashes()).toBe("ade");
      const details = screen.getByRole("region", { name: "Commit details" });
      await user.click(await within(details).findByRole("link", { name: "bbbbbbb" }));
      expect(hashes()).toBe("abcde");
      expect(screen.getByRole("treeitem", { name: /board fix/ }).getAttribute("aria-selected")).toBe("true");

      view.unmount();
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("tree", { name: "Commit history" });
      expect(hashes()).toBe("ade");
      await setFoldMerges();
      expect(await screen.findAllByRole("option")).toHaveLength(5);
    } finally {
      window.localStorage.removeItem(HISTORY_FOLD_MERGES_STORAGE_KEY);
    }
  });

  it("starts a merge open when it holds the current branch", async () => {
    const user = userEvent.setup();
    window.localStorage.setItem(HISTORY_FOLD_MERGES_STORAGE_KEY, "true");
    const row = (hash: string, parents: string[], subject: string, refs: GitCommitGraphRow["refs"] = []) => createCommit({
      hash: hash.repeat(40), parents: parents.map((parent) => parent.repeat(40)), subject, refs
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([
      row("a", ["c", "b"], "Merge branch 'feat/board'", [{ name: "origin/main", kind: "remote" }]),
      row("b", ["c"], "fix: checked out here", [{ name: "main", kind: "branch" }, { name: "HEAD", kind: "head" }]),
      row("c", [], "chore: base")
    ]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      const merge = await screen.findByRole("treeitem", { name: /feat\/board/ });
      expect(screen.getByRole("treeitem", { name: /checked out here/ })).toBeTruthy();
      await user.click(within(merge).getByRole("button", { name: "Hide 1 commit" }));
      expect(screen.queryByRole("treeitem", { name: /checked out here/ })).toBeNull();
    } finally {
      window.localStorage.removeItem(HISTORY_FOLD_MERGES_STORAGE_KEY);
    }
  });

  it("keeps the last grouping choice when an earlier read finishes late", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ hash: "a".repeat(40), subject: "feat: only commit" });
    let finishDateRead: (() => void) | undefined;
    vi.mocked(githead.getCommitHistory).mockImplementation(({ order }) => order === "date"
      ? new Promise((resolve) => { finishDateRead = () => resolve([commit]); })
      : Promise.resolve([commit]));
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: "History" }));
      await screen.findByRole("option", { name: /only commit/ });
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemradio", { name: "Day" }));
      // The old rows stay on screen without headings until the new order arrives.
      expect(screen.queryByText("only commit", { selector: ".history-description-text" })).toBeTruthy();
      expect(document.querySelector(".history-group-row")).toBeNull();
      await user.click(screen.getByRole("menuitemradio", { name: "None" }));
      await act(async () => finishDateRead?.());
      expect(document.querySelector(".history-group-row")).toBeNull();
      expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ order: "topology" }));
    } finally {
      window.localStorage.removeItem(HISTORY_GROUPING_STORAGE_KEY);
    }
  });

  it("aligns the commit graph after hidden columns", async () => {
    const storageKey = "githead.column-layout.history";
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 2,
      order: ["description", "graph", "date", "author", "commit", "references", "pullRequest", "checks"],
      widths: { graph: 82, description: 360 },
      visibility: { graph: true, description: false }
    }));
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "fix: align visible history columns"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));

      expect(await screen.findByTestId("commit-graph-svg")).toBeTruthy();
      expect(screen.getByRole("region", { name: "Commit list" }).style.getPropertyValue("--history-graph-offset")).toBe("calc(12px)");
    } finally {
      window.localStorage.removeItem(storageKey);
    }
  });

  it("does not render the commit graph overlay when its column is hidden", async () => {
    const storageKey = "githead.column-layout.history";
    window.localStorage.setItem(storageKey, JSON.stringify({
      version: 2,
      order: ["graph", "description", "date", "author", "commit", "references", "pullRequest", "checks"],
      widths: { graph: 82, description: 360 },
      visibility: { graph: false, description: true }
    }));
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "d".repeat(40),
      shortHash: "ddddddd",
      subject: "fix: hide history graph"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    try {
      render(<App />);
      await waitForRepositoryWorkspace();
      await user.click(screen.getByRole("tab", { name: /^History$/ }));

      expect(await screen.findByRole("option", { name: /hide history graph/ })).toBeTruthy();
      expect(screen.queryByTestId("commit-graph-svg")).toBeNull();
    } finally {
      window.localStorage.removeItem(storageKey);
    }
  });

  it("caps a wide commit graph so the subject keeps its room", async () => {
    const user = userEvent.setup();
    // Each commit waits for a different unloaded parent, so every row opens another lane.
    const history = Array.from({ length: 16 }, (_, index) => createCommit({
      hash: `wide-${index}`.padEnd(40, "0"),
      shortHash: `wide-${index}`,
      subject: `feat: wide graph row ${index}`,
      parents: [`missing-parent-${index}`]
    }));
    const layout = buildCommitGraphLayout(history);
    expect(layout.width).toBeGreaterThan(200);
    vi.mocked(githead.getCommitHistory).mockResolvedValue(history);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(history[0]!.hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    const svg = await screen.findByTestId("commit-graph-svg");
    // Every row reserves only its own lanes, so the deepest row does not indent the rows above it.
    const rows = within(screen.getByRole("listbox", { name: "Commit history" })).getAllByRole("option");
    const cellWidths = rows.map((row) => row.querySelector<HTMLElement>(".history-graph-cell")?.style.getPropertyValue("--history-graph-width"));
    expect(cellWidths.length).toBeGreaterThan(1);
    expect(cellWidths).toEqual(layout.rowWidths.slice(0, rows.length).map((width) => `${width}px`));
    expect(layout.rowWidths[0]).toBeLessThan(layout.width);
    expect(svg.getAttribute("width")).toBe(String(layout.width));
    // A capped overlay clips the outer lanes at their real scale.
    expect(svg.getAttribute("preserveAspectRatio")).toBe("xMinYMin slice");

    // jsdom has no layout, so the cap is checked in the stylesheet: the gutter and the overlay share it.
    const styles = readFileSync(join(process.cwd(), "src/renderer/styles.css"), "utf8");
    const ruleBody = (selector: string): string => {
      const start = styles.indexOf(`\n${selector} {`);
      expect(start).toBeGreaterThanOrEqual(0);
      return styles.slice(start, styles.indexOf("}", start));
    };
    expect(ruleBody(".history-graph-cell")).toMatch(/max-width: max\(40%, 100% - var\(--history-text-min-width\)\)/);
    expect(ruleBody(".commit-graph-svg")).toMatch(/max-width: max\(\s*\(100% - var\(--history-row-padding-inline, 12px\)\) \* 0\.4,/);
  });

  it("switches between current and all commit history with an accessible scope control", async () => {
    const user = userEvent.setup();
    const currentCommit = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat: current branch commit",
      refs: [{ name: "main", kind: "branch" }]
    });
    const remoteCommit = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "feat: remote branch commit",
      refs: [{ name: "origin/feature", kind: "remote" }]
    });
    vi.mocked(githead.getCommitHistory).mockImplementation(async ({ scope }) => (
      scope === "all" ? [remoteCommit, currentCommit] : [currentCommit]
    ));
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    const scopeControl = screen.getByRole("group", { name: "Commit history scope" });
    const currentButton = within(scopeControl).getByRole("button", { name: "Current branch" });
    const allButton = within(scopeControl).getByRole("button", { name: "All branches" });
    expect(currentButton.getAttribute("aria-pressed")).toBe("true");
    expect(allButton.getAttribute("aria-pressed")).toBe("false");
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "current" })));

    await user.click(allButton);
    await screen.findByRole("option", { name: /remote branch commit/ });

    expect(currentButton.getAttribute("aria-pressed")).toBe("false");
    expect(allButton.getAttribute("aria-pressed")).toBe("true");
    expect(screen.getByText("origin/feature").closest(".ref-badge")?.className).toContain("remote");
    expect(screen.getByRole("option", { name: /current branch commit/ }).getAttribute("aria-selected")).toBe("true");
    expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "all" }));
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "commit-details:1" });
    await waitFor(() => expect(githead.getCommitDetails).toHaveBeenCalledTimes(2));
  });

  it("ignores an unresolved all-history response after switching back to current", async () => {
    const user = userEvent.setup();
    const currentCommit = createCommit({
      hash: "a".repeat(40),
      subject: "feat: stable current history",
      refs: [{ name: "main", kind: "branch" }]
    });
    const staleRemoteCommit = createCommit({
      hash: "b".repeat(40),
      subject: "feat: stale remote history",
      refs: [{ name: "origin/stale", kind: "remote" }]
    });
    const pendingAllHistory = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([currentCommit])
      .mockReturnValueOnce(pendingAllHistory.promise)
      .mockResolvedValueOnce([currentCommit]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await screen.findByRole("option", { name: /stable current history/ });

    await user.click(screen.getByRole("button", { name: "All branches" }));
    expect(await screen.findByText("Loading commit history")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Current branch" }));
    await screen.findByRole("option", { name: /stable current history/ });
    pendingAllHistory.resolve([staleRemoteCommit, currentCommit]);
    await flushRendererAsync();

    expect(screen.queryByRole("option", { name: /stale remote history/ })).toBeNull();
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "history:2" });
    expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "current" }));
  });

  it("refreshes the active all-history scope after Fetch", async () => {
    const user = userEvent.setup();
    const currentCommit = createCommit({ hash: "a".repeat(40), subject: "feat: current" });
    const firstRemoteCommit = createCommit({ hash: "b".repeat(40), subject: "feat: first remote" });
    const refreshedRemoteCommit = createCommit({ hash: "c".repeat(40), subject: "feat: refreshed remote" });
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([currentCommit])
      .mockResolvedValueOnce([firstRemoteCommit, currentCommit])
      .mockResolvedValueOnce([refreshedRemoteCommit, firstRemoteCommit, currentCommit]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await user.click(screen.getByRole("button", { name: "All branches" }));
    await screen.findByRole("option", { name: /first remote/ });
    await user.click(screen.getByRole("button", { name: "Fetch" }));

    await screen.findByRole("option", { name: /refreshed remote/ });
    expect(githead.getCommitHistory).toHaveBeenLastCalledWith(expect.objectContaining({ scope: "all" }));
  });

  it("shows passed check counts with the overall status in history", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ hash: "a".repeat(40), subject: "feat: counted checks" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      githubRepository: { owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead" }
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getGitHubHistoryInsights).mockResolvedValue({
      ok: true,
      data: { currentBranchPullRequests: [], unavailableCommitShas: [], commits: [
        { commitSha: commit.hash, pullRequests: [], checkState: "failure", checkCounts: { passed: 1, total: 2 } }
      ] },
      rateLimit: null
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    try {
      await user.click(screen.getByRole("button", { name: "View options" }));
      await user.click(screen.getByRole("menuitemcheckbox", { name: "Checks" }));
      await user.keyboard("{Escape}");
      expect(await screen.findByText("1/2")).toBeTruthy();
      expect(screen.getByRole("img", { name: "Checks failing: 1 of 2 passed" }).classList.contains("is-failure")).toBe(true);
    } finally {
      window.localStorage.removeItem("githead.column-layout.history");
    }
  });

  it("uses the decorated current branch as the GitHub head in all-history scope", async () => {
    const user = userEvent.setup();
    const currentCommit = createCommit({
      hash: "a".repeat(40),
      subject: "feat: current GitHub head",
      refs: [{ name: "main", kind: "branch" }]
    });
    const newerRemoteCommit = createCommit({
      hash: "b".repeat(40),
      subject: "feat: newer remote",
      refs: [{ name: "origin/feature", kind: "remote" }]
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      githubRepository: { owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead" }
    }));
    vi.mocked(githead.getCommitHistory).mockImplementation(async ({ scope }) => (
      scope === "all" ? [newerRemoteCommit, currentCommit] : [currentCommit]
    ));
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await user.click(screen.getByRole("button", { name: "All branches" }));

    await waitFor(() => expect(githead.getGitHubHistoryInsights).toHaveBeenLastCalledWith(expect.objectContaining({
      headSha: currentCommit.hash,
      commitShas: expect.arrayContaining([newerRemoteCommit.hash, currentCommit.hash])
    })));
  });

  it("keeps the current history and latest selection visible during a background refresh", async () => {
    const user = userEvent.setup();
    const firstCommit = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat: first commit"
    });
    const secondCommit = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "fix: selected commit"
    });
    const newHead = createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "feat: refreshed head"
    });
    const pendingHistory = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([firstCommit, secondCommit])
      .mockReturnValueOnce(pendingHistory.promise);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      files: [{ path: `${hash.slice(0, 1)}.ts`, status: "modified", additions: 1, deletions: 0 }]
    }));
    vi.mocked(githead.getCommitFileDiff).mockImplementation(async ({ hash, path, fallbackToFirstFile }) => {
      const filePath = fallbackToFirstFile ? `${hash.slice(0, 1)}.ts` : path;
      return createTextDiff(filePath, filePath);
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const secondRow = await screen.findByRole("option", { name: /selected commit/ });

    emitRepoChanged({ reason: "filesystem-metadata" });
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(2));
    await user.click(secondRow);
    await screen.findByRole("option", { name: /b\.ts/ });
    await waitFor(() => expect(githead.getCommitFileDiff).toHaveBeenCalledTimes(2));
    const detailsCallsBeforeRefreshCompletes = vi.mocked(githead.getCommitDetails).mock.calls.length;
    const diffCallsBeforeRefreshCompletes = vi.mocked(githead.getCommitFileDiff).mock.calls.length;

    expect(secondRow.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText("Loading commit history")).toBeNull();
    expect(screen.getByText("Refreshing commit history")).toBeTruthy();

    pendingHistory.resolve([newHead, firstCommit, secondCommit]);
    await screen.findByRole("option", { name: /refreshed head/ });
    await waitFor(() => expect(screen.queryByText("Refreshing commit history")).toBeNull());

    expect(screen.getByRole("option", { name: /selected commit/ }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("option", { name: /b\.ts/ })).toBeTruthy();
    expect(githead.getCommitDetails).toHaveBeenCalledTimes(detailsCallsBeforeRefreshCompletes);
    expect(githead.getCommitFileDiff).toHaveBeenCalledTimes(diffCallsBeforeRefreshCompletes);
  });

  it("refreshes cached commit history when the Commit History tab opens again", async () => {
    const user = userEvent.setup();
    const previousHead = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat: previous head"
    });
    const pushedHead = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "fix: pushed head"
    });
    const pendingRefresh = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([previousHead])
      .mockReturnValueOnce(pendingRefresh.promise);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await screen.findByRole("option", { name: /previous head/ });

    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    expect(screen.getByRole("option", { name: /previous head/ })).toBeTruthy();
    expect(screen.getByText("Refreshing commit history")).toBeTruthy();
    pendingRefresh.resolve([pushedHead, previousHead]);
    expect(await screen.findByRole("option", { name: /pushed head/ })).toBeTruthy();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(2);
  });

  it("selects and loads the refreshed head when the previous commit disappears", async () => {
    const user = userEvent.setup();
    const removedCommit = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat: removed commit"
    });
    const refreshedHead = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "fix: replacement head"
    });
    const pendingHistory = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([removedCommit])
      .mockReturnValueOnce(pendingHistory.promise);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await screen.findByRole("option", { name: /removed commit/ });

    emitRepoChanged({ reason: "filesystem-metadata" });
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(2));
    pendingHistory.resolve([refreshedHead]);

    const replacementRow = await screen.findByRole("option", { name: /replacement head/ });
    expect(replacementRow.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => expect(githead.getCommitDetails).toHaveBeenLastCalledWith({
      repoPath,
      hash: refreshedHead.hash,
      requestId: expect.any(String)
    }));
  });

  it("retains stale history after a background refresh failure", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ subject: "feat: stable stale history" });
    const pendingHistory = defer<GitCommitGraphRow[]>();
    vi.mocked(githead.getCommitHistory)
      .mockResolvedValueOnce([commit])
      .mockReturnValueOnce(pendingHistory.promise);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitRow = await screen.findByRole("option", { name: /stable stale history/ });

    emitRepoChanged({ reason: "filesystem-metadata" });
    await waitFor(() => expect(githead.getCommitHistory).toHaveBeenCalledTimes(2));
    pendingHistory.reject(new Error("history unavailable"));

    expect(await screen.findByText("Unable to load commit history: history unavailable")).toBeTruthy();
    expect(commitRow.getAttribute("aria-selected")).toBe("true");
    expect(screen.queryByText("Loading commit history")).toBeNull();
  });

  it("shows a blocking error when the initial history load fails", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getCommitHistory).mockRejectedValue(new Error("initial history unavailable"));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    expect(await screen.findByText("initial history unavailable")).toBeTruthy();
    const historyError = within(screen.getByRole("group", { name: "Commit history" }));
    expect(historyError.queryByRole("option")).toBeNull();
    expect(historyError.getByRole("button", { name: "Retry loading commit history" })).toBeTruthy();
  });

  it("renders selected commit bodies as markdown", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "feat(ui): render markdown commit body"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, {
      body: [
        "- Preserve **graph** line segments",
        "- Render `connector` rows",
        "",
        "[View details](https://example.test/commit)"
      ].join("\n")
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    expect(await screen.findByText(/Preserve/)).toBeTruthy();
    expect(screen.getByText("Preserve", { exact: false }).closest("ul")?.tagName).toBe("UL");
    expect(screen.getByText("graph").tagName).toBe("STRONG");
    expect(screen.getByText("connector").tagName).toBe("CODE");
    const link = screen.getByRole("link", { name: "View details" });
    expect(link.getAttribute("href")).toBe("https://example.test/commit");
    expect(link.getAttribute("rel")).toBe("noreferrer");
  });

  it("keeps changed files separate from long commit body scrolling", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "d".repeat(40),
      shortHash: "ddddddd",
      subject: "feat(ui): keep commit details bounded"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, {
      body: Array.from({ length: 18 }, (_, index) => `- Commit body bullet ${index + 1}`).join("\n"),
      files: [
        { path: "src/renderer/App.tsx", status: "modified", additions: 12, deletions: 4 },
        { path: "src/renderer/styles.css", status: "modified", additions: 8, deletions: 1 },
        { path: "src/renderer/App.test.tsx", status: "modified", additions: 16, deletions: 0 },
        { path: "README.md", status: "modified", additions: 1, deletions: 0 }
      ]
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    const firstBullet = await screen.findByText("Commit body bullet 1");
    const metaScroller = firstBullet.closest(".commit-meta-scroll");
    expect(metaScroller).toBeTruthy();
    expect(metaScroller?.querySelector(".commit-file-list-header")).toBeNull();

    const fileList = screen.getByRole("listbox", { name: "Changed files" });
    expect(fileList.className).toContain("commit-file-list");
    expect(within(fileList).getByRole("option", { name: /src\/renderer\/App\.tsx/ })).toBeTruthy();
    expect(within(fileList).getAllByRole("option")).toHaveLength(4);

    const fileHeader = screen.getByText("4 files").closest(".commit-file-list-header");
    expect(fileHeader).toBeTruthy();
    expect(fileHeader?.contains(fileList)).toBe(false);
    expect(fileHeader?.textContent).toContain("+37");
    expect(fileHeader?.textContent).toContain("−5");
    expect(fileHeader?.closest(".commit-meta-scroll")).toBeNull();
  });

  it("copies the full hash from the compact commit summary", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ hash: "c".repeat(40), shortHash: "ccccccc" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const copy = await screen.findByRole("button", { name: "Copy commit SHA" });
    expect(screen.queryByText("Commit details", { selector: "summary" })).toBeNull();
    await user.click(copy);
    await waitFor(() => expect(githead.copyCommitShaToClipboard).toHaveBeenCalledWith({ repoPath, hash: commit.hash }));
  });

  it("loads parent commit details when a parent hash is clicked", async () => {
    const user = userEvent.setup();
    const commitHash = "c".repeat(40);
    const parentHash = "p".repeat(40);
    const commit = createCommit({
      hash: commitHash,
      shortHash: "ccccccc",
      parents: [parentHash],
      subject: "feat(ui): link parent commits"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      parents: hash === commitHash ? [parentHash] : [],
      subject: hash === commitHash ? "feat(ui): link parent commits" : "fix(ui): parent commit"
    }));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const parentLink = await screen.findByRole("link", { name: parentHash.slice(0, 7) });

    expect(parentLink.getAttribute("data-slot")).toBe("tooltip-trigger");

    await user.click(parentLink);

    await waitFor(() => {
      expect(githead.getCommitDetails).toHaveBeenLastCalledWith({
        repoPath,
        hash: parentHash,
        requestId: expect.any(String)
      });
    });
    const parentDescription = await screen.findByText("parent commit");
    expect(parentDescription.closest(".commit-title")).toBeTruthy();
    expect(screen.getByText("Fix").closest(".commit-summary-meta")).toBeTruthy();
    expect(screen.getAllByText("ui:").some((scope) => scope.closest(".commit-title"))).toBe(true);
  });

  it("opens commit context menu on right click and copies the full SHA", async () => {
    const user = userEvent.setup();
    const firstCommit = createCommit({
      hash: "a".repeat(40),
      shortHash: "aaaaaaa",
      subject: "feat: first commit"
    });
    const secondCommit = createCommit({
      hash: "b".repeat(40),
      shortHash: "bbbbbbb",
      subject: "fix: second commit"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([
      firstCommit,
      secondCommit
    ]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const secondRow = await screen.findByRole("option", { name: /second commit/ });

    fireEvent.contextMenu(secondRow);
    await user.click(await screen.findByRole("menuitem", { name: /Copy SHA to clipboard/ }));

    expect(secondRow.getAttribute("aria-selected")).toBe("true");
    await waitFor(() => {
      expect(githead.copyCommitShaToClipboard).toHaveBeenCalledWith({
        repoPath,
        hash: secondCommit.hash
      });
    });
  });

  it("offers the row context menu actions in the commit card menu", async () => {
    const user = userEvent.setup();
    const headCommit = createCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "feat: head commit" });
    const olderCommit = createCommit({ hash: "b".repeat(40), shortHash: "bbbbbbb", subject: "fix: older commit" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([headCommit, olderCommit]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash));
    const readMenu = async (): Promise<Array<[string, string | null]>> => {
      const menu = await screen.findByRole("menu");
      return within(menu).getAllByRole("menuitem").map((item) => [item.textContent ?? "", item.getAttribute("aria-disabled")]);
    };

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    for (const commit of [headCommit, olderCommit]) {
      const row = await screen.findByRole("option", { name: new RegExp(commit.subject.split(": ")[1]!) });
      fireEvent.contextMenu(row);
      const rowItems = await readMenu();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      await waitFor(() => expect(githead.getCommitDetails).toHaveBeenLastCalledWith(expect.objectContaining({ hash: commit.hash })));

      const details = screen.getByRole("region", { name: "Commit details" });
      await user.click(await within(details).findByRole("button", { name: "Commit actions" }));
      expect(await readMenu()).toEqual(rowItems);
      await user.keyboard("{Escape}");
      await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
      expect(rowItems.some(([label]) => label === "Amend last commit…")).toBe(commit === headCommit);
    }
  });

  it("runs commit card actions for a parent commit outside the loaded history", async () => {
    const user = userEvent.setup();
    const commitHash = "c".repeat(40);
    const parentHash = "p".repeat(40);
    vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit({ hash: commitHash, parents: [parentHash], subject: "feat: child commit" })]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, {
      parents: hash === commitHash ? [parentHash] : [],
      subject: hash === commitHash ? "feat: child commit" : "fix: unloaded parent"
    }));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await user.click(await screen.findByRole("link", { name: parentHash.slice(0, 7) }));
    await screen.findByText("unloaded parent");

    await user.click(within(screen.getByRole("region", { name: "Commit details" })).getByRole("button", { name: "Commit actions" }));
    await user.click(await screen.findByRole("menuitem", { name: "Copy SHA to clipboard" }));
    await waitFor(() => expect(githead.copyCommitShaToClipboard).toHaveBeenCalledWith({ repoPath, hash: parentHash }));
  });

  it("does not lock repository actions while a clipboard request is pending", async () => {
    const user = userEvent.setup();
    const pendingCopy = defer<GitOperationResult>();
    const commit = createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "docs: copy without blocking"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));
    vi.mocked(githead.copyCommitShaToClipboard).mockReturnValueOnce(pendingCopy.promise);

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const row = await screen.findByRole("option", { name: /copy without blocking/ });
    fireEvent.contextMenu(row);
    await user.click(await screen.findByRole("menuitem", { name: /Copy SHA to clipboard/ }));
    await waitFor(() => expect(githead.copyCommitShaToClipboard).toHaveBeenCalledOnce());

    expect((screen.getByRole("button", { name: "Fetch" }) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText("Copying commit SHA")).toBeNull();

    await act(async () => {
      pendingCopy.resolve(createOperationResult({ repoPath, stdout: "Commit SHA copied to clipboard." }));
      await pendingCopy.promise;
    });
  });

  it("resets the current branch to a commit with the selected mode", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "c".repeat(40),
      shortHash: "ccccccc",
      subject: "feat: reset target"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /reset target/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Reset current branch to this commit/ }));
    await user.selectOptions(await screen.findByLabelText("Using mode"), "hard");
    await user.click(screen.getByRole("button", { name: "Reset branch" }));

    await waitFor(() => {
      expect(githead.resetBranchToCommit).toHaveBeenCalledWith({
        repoPath,
        hash: commit.hash,
        mode: "hard",
        operationId: expect.any(String)
      });
    });
  });

  it("reverses a commit only after confirmation", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "d".repeat(40),
      shortHash: "ddddddd",
      subject: "fix: reverse target"
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /reverse target/ }));
    await user.click(await screen.findByRole("menuitem", { name: /Reverse commit/ }));

    expect(githead.revertCommit).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Reverse commit" }));

    await waitFor(() => {
      expect(githead.revertCommit).toHaveBeenCalledWith({
        repoPath,
        hash: commit.hash,
        operationId: expect.any(String)
      });
    });
  });

  it("opens bounded File History and restores Commit History without refetching", async () => {
    const user = userEvent.setup();
    const commit = createCommit();
    const file = { path: "src/App.tsx", status: "M", additions: 3, deletions: 1 };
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
      wrapDiffLines: true,
      gitBehaviors: { tagPushBehavior: "all" },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, { files: [file] }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff(file.path, "history-diff"));
    vi.mocked(githead.getFileHistory).mockResolvedValue({
      repoPath,
      startHash: commit.hash,
      requestedPath: file.path,
      hasMore: true,
      entries: [{ ...commit, path: file.path, status: "M" }]
    });
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitFile = await screen.findByRole("option", { name: /src\/App\.tsx/ });
    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Log selected" }));
    expect(await screen.findByRole("region", { name: `File history for ${file.path}` })).toBeTruthy();
    expect((await screen.findByRole("button", { name: "Wrap diff lines" })).getAttribute("aria-pressed")).toBe("true");
    expect(document.querySelector(".diff-output.text")?.classList.contains("is-wrapped")).toBe(true);
    expect(screen.getByText("Showing the newest 200 changes for this file.")).toBeTruthy();
    expect(githead.getFileHistory).toHaveBeenCalledWith({ repoPath, startHash: commit.hash, path: file.path, limit: 200, requestId: expect.any(String) });
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("listbox", { name: "Commit history" })).toBeTruthy();
    expect(githead.getCommitHistory).toHaveBeenCalledTimes(1);
  });

  it("previews and runs a typed cherry-pick from the history context menu", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ subject: "pick this change" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));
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
      gitBehaviors: { tagPushBehavior: "all", allowCherryPickingContainedCommits: true },
      privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getIntegrationPreview).mockResolvedValue({
      outcome: "ready",
      message: "Review the preview.",
      preview: {
        kind: "cherry-pick",
        repoPath,
        snapshotId: "preview-1",
        currentBranch: "main",
        headOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        clean: true,
        blockingReasons: [],
        warnings: [],
        commitOids: [commit.hash],
        mergeCommitOids: [],
        alreadyContainedCommitOids: [],
        commits: [{
          oid: commit.hash,
          shortOid: commit.shortHash,
          parentOids: commit.parents,
          subject: commit.subject,
          authorName: commit.authorName,
          authorEmail: commit.authorEmail,
          authorDate: commit.authorDate,
          files: [{ path: "src/picked.ts", status: "M", additions: 2, deletions: 1 }]
        }],
        files: [{ path: "src/picked.ts", status: "M" }]
      }
    });
    vi.mocked(githead.runIntegration).mockResolvedValue({
      ...createOperationResult({ stdout: "picked" }),
      kind: "cherry-pick",
      outcome: "completed",
      message: "Cherry-picked 1 commit.",
      previousHeadOid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      headOid: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      completedCommitOids: [commit.hash],
      stoppedCommitOid: null,
      operationState: null,
      forceWithLease: null
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    expect(screen.queryByRole("button", { name: "Cherry-pick selected…" })).toBeNull();
    fireEvent.contextMenu(await screen.findByRole("option", { name: /pick this change/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Cherry-pick commit…" }));

    expect(await screen.findByRole("heading", { name: "Cherry-pick commit" })).toBeTruthy();
    expect(await screen.findByText("src/picked.ts", { exact: false })).toBeTruthy();
    await user.click(screen.getByRole("checkbox", { name: /Apply without committing/ }));
    await user.click(screen.getByRole("button", { name: "Apply changes" }));

    await waitFor(() => expect(githead.runIntegration).toHaveBeenCalledWith({
      kind: "cherry-pick",
      repoPath,
      commitOids: [commit.hash],
      noCommit: true,
      allowAlreadyContained: true,
      expectedSnapshotId: "preview-1",
      operationId: expect.any(String)
    }));
  });

  it("disables cherry-pick for commits in Current history by default", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ subject: "already on this branch" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /already on this branch/ }));

    const item = await screen.findByRole("menuitem", { name: "Cherry-pick commit…" });
    expect(item.getAttribute("aria-disabled")).toBe("true");
    expect(screen.queryByText("Already included")).toBeNull();
    fireEvent.pointerMove(item, { pointerType: "mouse" });
    await waitFor(() => expect(screen.getByRole("tooltip").textContent).toContain("This commit is already included in the current branch."));
    expect(githead.getIntegrationPreview).not.toHaveBeenCalled();
  });

  it("opens a virtualized Blame view for the selected commit file", async () => {
    const user = userEvent.setup();
    const commit = createCommit();
    const file = { path: "src/App.tsx", status: "M", additions: 1, deletions: 0 };
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, { files: [file] }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff(file.path, "diff"));
    vi.mocked(githead.getFileBlame).mockResolvedValue({
      kind: "text", repoPath, hash: commit.hash, path: file.path, byteLength: 13,
      commits: [{ hash: commit.hash, shortHash: commit.shortHash, authorName: "Taylor", authorEmail: "t@example.test", authorDate: commit.authorDate, summary: commit.subject }],
      lines: [{ finalLine: 1, originalLine: 1, commitHash: commit.hash, originalPath: file.path, text: "const a = 1;", boundary: false }]
    });
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitFile = await screen.findByRole("option", { name: /src\/App\.tsx/ });
    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Blame selected" }));
    expect(await screen.findByRole("region", { name: `Blame for ${file.path}` })).toBeTruthy();
    expect(screen.getByText("const a = 1;")).toBeTruthy();
    expect(githead.getFileBlame).toHaveBeenCalledWith({ repoPath, hash: commit.hash, path: file.path, requestId: expect.any(String) });
    expect(githead.getFileHistory).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "File history" }));
    expect(await screen.findByRole("region", { name: `File history for ${file.path}` })).toBeTruthy();
    expect(githead.getFileHistory).toHaveBeenCalledWith({ repoPath, startHash: commit.hash, path: file.path, limit: 200, requestId: expect.any(String) });
  });

  it("blames versions from the File History column and switches back without reloading", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ subject: "newer file change" });
    const older = createCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "older file change", authorName: "Mara Rivera" });
    const file = { path: "src/App.tsx", status: "M", additions: 1, deletions: 0 };
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, { files: [file] }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff(file.path, "diff"));
    vi.mocked(githead.getFileHistory).mockResolvedValue({
      repoPath,
      startHash: commit.hash,
      requestedPath: file.path,
      hasMore: false,
      entries: [{ ...commit, path: file.path, status: "M" }, { ...older, path: file.path, status: "A" }]
    });
    vi.mocked(githead.getFileBlame).mockImplementation(async ({ hash }) => ({
      kind: "text", repoPath, hash, path: file.path, byteLength: 30,
      commits: [
        { hash: commit.hash, shortHash: commit.shortHash, authorName: commit.authorName, authorEmail: commit.authorEmail, authorDate: commit.authorDate, summary: commit.subject },
        { hash: older.hash, shortHash: older.shortHash, authorName: older.authorName, authorEmail: older.authorEmail, authorDate: older.authorDate, summary: older.subject }
      ],
      lines: [
        { finalLine: 1, originalLine: 1, commitHash: commit.hash, originalPath: file.path, text: "const a = 1;", boundary: false },
        { finalLine: 2, originalLine: 2, commitHash: commit.hash, originalPath: file.path, text: "const b = 2;", boundary: false },
        { finalLine: 3, originalLine: 3, commitHash: older.hash, originalPath: file.path, text: "const c = 3;", boundary: false }
      ]
    }));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Log selected" }));
    const fileHistory = await screen.findByRole("region", { name: `File history for ${file.path}` });
    await within(fileHistory).findByText("older file change");
    await user.click(within(fileHistory).getByRole("button", { name: "Blame this version" }));

    const blame = await screen.findByRole("region", { name: `Blame for ${file.path}` });
    expect(await within(blame).findByRole("heading", { name: `Blame at ${commit.shortHash}` })).toBeTruthy();
    expect(within(blame).getByText("3 lines")).toBeTruthy();
    const blameLines = within(blame).getByRole("listbox", { name: `Blame lines for ${file.path}` });
    const lineRows = within(blameLines).getAllByRole("option");
    // A run of lines from one commit names the commit on its first line only.
    expect(lineRows.map((row) => row.classList.contains("is-run-start"))).toEqual([false, false, true]);
    expect(lineRows[0]?.querySelector(".blame-commit")?.textContent).toBe(commit.shortHash);
    expect(lineRows[1]?.querySelector(".blame-commit")).toBeNull();
    const versions = within(blame).getByRole("listbox", { name: `History for ${file.path}` });
    expect(within(versions).getByRole("option", { selected: true }).textContent).toContain("newer file change");

    await user.click(within(versions).getByRole("option", { name: /older file change/ }));
    await waitFor(() => expect(githead.getFileBlame).toHaveBeenLastCalledWith({ repoPath, hash: older.hash, path: file.path, requestId: expect.any(String) }));
    expect(await within(blame).findByRole("heading", { name: `Blame at ${older.shortHash}` })).toBeTruthy();
    expect(within(versions).getByRole("option", { selected: true }).textContent).toContain("older file change");

    await user.click(within(blame).getByRole("button", { name: "File history" }));
    expect(await screen.findByRole("region", { name: `File history for ${file.path}` })).toBeTruthy();
    expect(githead.getFileHistory).toHaveBeenCalledTimes(1);

    await user.click(within(screen.getByRole("region", { name: `File history for ${file.path}` })).getByRole("button", { name: "History" }));
    expect(await screen.findByRole("listbox", { name: "Commit history" })).toBeTruthy();
    expect(githead.getFileHistory).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a file history that leaves out the blamed version", async () => {
    const user = userEvent.setup();
    const newer = createCommit({ hash: "b".repeat(40), shortHash: "bbbbbbb", subject: "newer file change" });
    const older = createCommit({ hash: "a".repeat(40), shortHash: "aaaaaaa", subject: "older file change" });
    const file = { path: "src/App.tsx", status: "M", additions: 1, deletions: 0 };
    vi.mocked(githead.getCommitHistory).mockResolvedValue([newer, older]);
    vi.mocked(githead.getCommitDetails).mockImplementation(async ({ hash }) => createCommitDetails(hash, { files: [file] }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff(file.path, "diff"));
    vi.mocked(githead.getFileHistory).mockImplementation(async ({ startHash }) => ({
      repoPath,
      startHash,
      requestedPath: file.path,
      hasMore: false,
      entries: startHash === newer.hash
        ? [{ ...newer, path: file.path, status: "M" }, { ...older, path: file.path, status: "A" }]
        : [{ ...older, path: file.path, status: "A" }]
    }));
    vi.mocked(githead.getFileBlame).mockImplementation(async ({ hash }) => ({
      kind: "text", repoPath, hash, path: file.path, byteLength: 12,
      commits: [{ hash: older.hash, shortHash: older.shortHash, authorName: older.authorName, authorEmail: older.authorEmail, authorDate: older.authorDate, summary: older.subject }],
      lines: [{ finalLine: 1, originalLine: 1, commitHash: older.hash, originalPath: file.path, text: "const a = 1;", boundary: false }]
    }));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commits = await screen.findByRole("listbox", { name: "Commit history" });
    await user.click(within(commits).getByRole("option", { name: /older file change/ }));
    await waitFor(() => expect(githead.getCommitDetails).toHaveBeenLastCalledWith(expect.objectContaining({ hash: older.hash })));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Log selected" }));
    const fileHistory = await screen.findByRole("region", { name: `File history for ${file.path}` });
    await within(fileHistory).findByText("older file change");
    await user.click(within(fileHistory).getByRole("button", { name: "History" }));

    const commitsAgain = await screen.findByRole("listbox", { name: "Commit history" });
    await user.click(within(commitsAgain).getByRole("option", { name: /newer file change/ }));
    await waitFor(() => expect(githead.getCommitDetails).toHaveBeenLastCalledWith(expect.objectContaining({ hash: newer.hash })));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Blame selected" }));
    const blame = await screen.findByRole("region", { name: `Blame for ${file.path}` });
    expect(await within(blame).findByRole("heading", { name: `Blame at ${newer.shortHash}` })).toBeTruthy();
    expect(within(blame).queryByRole("listbox", { name: `History for ${file.path}` })).toBeNull();
    expect(githead.getFileHistory).toHaveBeenCalledTimes(1);

    await user.click(within(blame).getByRole("button", { name: "File history" }));
    expect(await screen.findByRole("region", { name: `File history for ${file.path}` })).toBeTruthy();
    expect(githead.getFileHistory).toHaveBeenCalledTimes(2);
    expect(githead.getFileHistory).toHaveBeenLastCalledWith({ repoPath, startHash: newer.hash, path: file.path, limit: 200, requestId: expect.any(String) });
  });

  it("cancels Blame and ignores its late result after switching Repositories", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Other";
    const commit = createCommit();
    const file = { path: "src/App.tsx", status: "M", additions: 1, deletions: 0 };
    const pendingBlame = defer<Awaited<ReturnType<GitheadApi["getFileBlame"]>>>();
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (requestedRepoPath) => createSummary({ repoPath: requestedRepoPath }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, { files: [file] }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff(file.path, "diff"));
    vi.mocked(githead.getFileBlame).mockReturnValue(pendingBlame.promise);
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("menuitem", { name: "Blame selected" }));
    await screen.findByText("Loading blame");
    await switchToRepository(otherRepo, user);
    pendingBlame.resolve({
      kind: "text", repoPath, hash: commit.hash, path: file.path, byteLength: 4,
      commits: [{ hash: commit.hash, shortHash: commit.shortHash, authorName: "Stale", authorEmail: "", authorDate: "", summary: "" }],
      lines: [{ finalLine: 1, originalLine: 1, commitHash: commit.hash, originalPath: file.path, text: "stale blame", boundary: false }]
    });
    await flushRendererAsync();
    expect(screen.queryByText("stale blame")).toBeNull();
    expect(githead.cancelRepositoryRead).toHaveBeenCalledWith({ requestId: "file-blame:1" });
  });

  it("runs commit file context menu open and copy actions through preload APIs", async () => {
    const user = userEvent.setup();
    const commit = createCommit();
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, {
      files: [
        {
          path: "src/App.test.tsx",
          status: "M",
          additions: 3,
          deletions: 1
        }
      ]
    }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff("src/App.test.tsx", "test"));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitFile = await screen.findByRole("option", { name: /src\/App\.test\.tsx/ });

    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Open current version" }));
    await waitFor(() => {
      expect(githead.openFile).toHaveBeenCalledWith({
        repoPath,
        path: "src/App.test.tsx"
      });
    });

    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Open selected version" }));
    await waitFor(() => {
      expect(githead.openCommitFileVersion).toHaveBeenCalledWith({
        repoPath,
        hash: commit.hash,
        path: "src/App.test.tsx",
        operationId: expect.any(String)
      });
    });

    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Copy path to clipboard" }));
    await waitFor(() => {
      expect(githead.copyPathToClipboard).toHaveBeenCalledWith({
        repoPath,
        path: "src/App.test.tsx"
      });
    });
  });

  it("confirms before resetting a commit file to the selected commit", async () => {
    const user = userEvent.setup();
    const commit = createCommit();
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, {
      files: [
        {
          path: "src/App.test.tsx",
          status: "M",
          additions: 3,
          deletions: 1
        }
      ]
    }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff("src/App.test.tsx", "test"));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitFile = await screen.findByRole("option", { name: /src\/App\.test\.tsx/ });

    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Reset to commit" }));

    expect(await screen.findByRole("dialog", { name: "Reset file contents?" })).toBeTruthy();
    expect(screen.getByDisplayValue("src/App.test.tsx")).toBeTruthy();
    expect(githead.resetFilesToCommit).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Copy paths" }));
    await waitFor(() => {
      expect(githead.copyTextToClipboard).toHaveBeenCalledWith({
        text: "src/App.test.tsx"
      });
    });

    await user.click(screen.getByRole("button", { name: "Reset files" }));
    await waitFor(() => {
      expect(githead.resetFilesToCommit).toHaveBeenCalledWith({
        repoPath,
        hash: commit.hash,
        paths: [
          "src/App.test.tsx"
        ],
        operationId: expect.any(String)
      });
    });
  });

  it("cancels commit file reset without calling the reset API", async () => {
    const user = userEvent.setup();
    const commit = createCommit();
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, {
      files: [
        {
          path: "src/App.test.tsx",
          status: "M",
          additions: 3,
          deletions: 1
        }
      ]
    }));
    vi.mocked(githead.getCommitFileDiff).mockResolvedValue(createTextDiff("src/App.test.tsx", "test"));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    const commitFile = await screen.findByRole("option", { name: /src\/App\.test\.tsx/ });

    fireEvent.contextMenu(commitFile);
    await user.click(await screen.findByRole("menuitem", { name: "Reset to commit" }));
    await screen.findByRole("dialog", { name: "Reset file contents?" });
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Reset file contents?" })).toBeNull();
    });
    expect(githead.resetFilesToCommit).not.toHaveBeenCalled();
  });

  it("creates a tag for the selected commit and validates required tag names", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "e".repeat(40),
      shortHash: "eeeeeee",
      subject: "feat: tag target"
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      remotes: [
        {
          name: "origin",
          url: "https://example.test/repo.git",
          direction: "push"
        }
      ]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /tag target/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Tag$/ }));
    await user.click(screen.getByRole("button", { name: "Create tag" }));

    expect(await screen.findByText("Enter a tag name.")).toBeTruthy();

    await user.type(screen.getByLabelText("Tag name"), "v1.2.3");
    await user.type(screen.getByLabelText(/Message/), "Release 1.2.3");
    await user.selectOptions(screen.getByLabelText("Push after creating"), "origin");
    await user.click(screen.getByRole("button", { name: "Create tag" }));

    await waitFor(() => {
      expect(githead.createTag).toHaveBeenCalledWith({
        repoPath,
        hash: commit.hash,
        tagName: "v1.2.3",
        message: "Release 1.2.3",
        lightweight: false,
        force: false,
        pushRemote: "origin",
        operationId: expect.any(String)
      });
    });
  });

  it("creates a lightweight tag and confirms moving an existing tag", async () => {
    const user = userEvent.setup();
    const commit = createCommit({ hash: "d".repeat(40), shortHash: "ddddddd", subject: "feat: lightweight tag target" });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /lightweight tag target/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Tag$/ }));
    await user.type(screen.getByLabelText("Tag name"), "latest");
    await user.click(screen.getByLabelText(/Lightweight/));
    expect(screen.queryByLabelText(/Message/)).toBeNull();
    await user.click(screen.getByLabelText(/Move an existing tag/));
    expect(screen.getByText(/different commit/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Create tag" }));

    await waitFor(() => expect(githead.createTag).toHaveBeenCalledWith({
      repoPath,
      hash: commit.hash,
      tagName: "latest",
      message: "",
      lightweight: true,
      force: true,
      pushRemote: null,
      operationId: expect.any(String)
    }));
  });

  it("renders a shared tree view and stages all eligible files in a folder", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getAppSettings).mockResolvedValue({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10, colorTheme: "githead", appearanceMode: "system", uiFont: "inter", codeFont: "system-mono", zoomFactor: 1, statusFileViewMode: "tree", wrapDiffLines: false, gitBehaviors: { tagPushBehavior: "all" }, privacy: { shareAnonymousDiagnostics: true }
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("src/App.tsx", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("src/lib/utils.ts", { isUnstaged: true, worktreeStatus: "M" }),
      createStatusFile("README.md", { isStaged: true, indexStatus: "M" })
    ] }));

    render(<App />);

    const unstagedTree = await screen.findByRole("tree", { name: "Unstaged files" });
    const srcFolder = within(unstagedTree).getByRole("treeitem", { name: /^src$/ });
    expect(srcFolder.getAttribute("aria-expanded")).toBe("true");
    expect(within(unstagedTree).queryByRole("button", { name: "Stage folder src" })).toBeNull();
    await user.pointer({ target: srcFolder, keys: "[MouseRight]" });
    await user.click(screen.getByRole("menuitem", { name: /^Stage \d+ files? in folder$/ }));
    await waitFor(() => expect(githead.stageFiles).toHaveBeenCalledWith({ repoPath, paths: ["src/App.tsx", "src/lib/utils.ts"], operationId: expect.any(String) }));
    await user.click(srcFolder);
    expect(srcFolder.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("tree", { name: "Staged files" })).toBeTruthy();
  });

  it("labels the staged and unstaged file regions", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [
      createStatusFile("staged.ts", { isStaged: true, indexStatus: "M" }),
      createStatusFile("changed.ts", { isUnstaged: true, worktreeStatus: "M" })
    ] }));
    render(<App />);

    expect(await screen.findByRole("region", { name: "Staged files" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Unstaged files" })).toBeTruthy();
  });

  it("keeps repository-wide submodule actions out of the staged file header", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("changed.ts", { isUnstaged: true, worktreeStatus: "M" })],
      submodules: [{
        path: "vendor/lib", url: "https://example.com/lib.git", recordedCommit: "abc", checkedOutCommit: "abc", initialized: true, status: "clean"
      }]
    }));

    render(<App />);

    const stagedSection = await screen.findByRole("region", { name: "Staged files" });
    expect(within(stagedSection).queryByRole("button", { name: "Submodules" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Submodules" }));
    await user.click(screen.getByRole("menuitem", { name: "Sync submodule URLs" }));
    await waitFor(() => expect(githead.syncSubmodules).toHaveBeenCalledWith({ repoPath, operationId: expect.any(String) }));
  });

  it("removes an existing tag from the selected commit", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "f".repeat(40),
      shortHash: "fffffff",
      subject: "feat: remove tag target",
      refs: [
        {
          name: "v1.2.3",
          kind: "tag"
        }
      ]
    });
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /remove tag target/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Tag$/ }));
    await user.click(screen.getByRole("tab", { name: /Remove/ }));
    await user.click(screen.getByLabelText("I understand this tag reference will be removed."));
    await user.click(screen.getByRole("button", { name: "Remove tag" }));

    await waitFor(() => {
      expect(githead.deleteTag).toHaveBeenCalledWith({
        repoPath,
        tagName: "v1.2.3",
        pushRemote: null,
        operationId: expect.any(String)
      });
    });
  });

  it("requires renewed removal confirmation after changing the remote", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "c".repeat(40), shortHash: "ccccccc", subject: "feat: protected tag removal",
      refs: [{ name: "v2.0.0", kind: "tag" }]
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      remotes: [{ name: "origin", url: "https://example.test/repo.git", direction: "push" }]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    fireEvent.contextMenu(await screen.findByRole("option", { name: /protected tag removal/ }));
    await user.click(await screen.findByRole("menuitem", { name: /^Tag$/ }));
    await user.click(screen.getByRole("tab", { name: /Remove/ }));

    const acknowledgement = screen.getByLabelText("I understand this tag reference will be removed.");
    const removeButton = screen.getByRole("button", { name: "Remove tag" });
    expect(removeButton.hasAttribute("disabled")).toBe(true);
    await user.click(acknowledgement);
    expect(removeButton.hasAttribute("disabled")).toBe(false);
    await user.selectOptions(screen.getByLabelText("Also delete from remote"), "origin");
    expect((acknowledgement as HTMLInputElement).checked).toBe(false);
    expect(removeButton.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/deletes it from origin/)).toBeTruthy();
  });

  it("wraps text diffs with one saved app preference", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/long-line.ts", { isUnstaged: true, worktreeStatus: "M" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff(file.path, "x".repeat(500)));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/long-line\.ts/ }));
    const wrapButton = await screen.findByRole("button", { name: "Wrap diff lines" });
    const output = document.querySelector<HTMLElement>(".diff-output.text");
    expect(output).toBeTruthy();
    expect(wrapButton.getAttribute("aria-pressed")).toBe("false");
    expect(output?.classList.contains("is-wrapped")).toBe(false);

    await user.click(wrapButton);
    expect(wrapButton.getAttribute("aria-pressed")).toBe("true");
    expect(output?.classList.contains("is-wrapped")).toBe(true);
    await waitFor(() => expect(githead.saveAppSettings).toHaveBeenLastCalledWith({
      visualEffects: "standard",
      reduceMotion: "system",
      autoFetchIntervalMinutes: 10,
      colorTheme: "githead",
      appearanceMode: "system",
      uiFont: "inter",
      codeFont: "system-mono",
      zoomFactor: 1,
      statusFileViewMode: "list",
      wrapDiffLines: true,
      gitBehaviors: { tagPushBehavior: "all" },
      privacy: { shareAnonymousDiagnostics: true }
    }));

    await user.click(wrapButton);
    expect(wrapButton.getAttribute("aria-pressed")).toBe("false");
    expect(output?.classList.contains("is-wrapped")).toBe(false);
    await waitFor(() => expect(githead.saveAppSettings).toHaveBeenLastCalledWith(expect.objectContaining({
      wrapDiffLines: false
    })));
  });

  it("shows a persistent Diff header status when the loaded diff changes", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/live.ts", { isUnstaged: true, worktreeStatus: "M" });
    const loadedDiff = createTextDiff(file.path, "loaded-version");
    const latestDiff = createTextDiff(file.path, "latest-version");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce(loadedDiff)
      .mockResolvedValue(latestDiff);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/live\.ts/ }));
    expect(await screen.findByText("loaded-version")).toBeTruthy();
    const hunkAction = screen.getByRole("button", { name: "Stage hunk" });
    expect(hunkAction.hasAttribute("disabled")).toBe(false);

    emitRepoChanged();

    const loadLatestButton = await screen.findByRole("button", { name: "New diff available" });
    expect(screen.getByText("Loaded diff is out of date")).toBeTruthy();
    expect(document.querySelector(".diff-output")?.classList.contains("is-changed")).toBe(true);
    expect(hunkAction.hasAttribute("disabled")).toBe(true);
    expect(vi.mocked(githead.getFileDiff).mock.calls.at(-1)?.[0].requestId).toMatch(/^diff-freshness:/);

    await user.click(loadLatestButton);

    expect(await screen.findByText("latest-version")).toBeTruthy();
    await waitFor(() => expect(screen.queryByText("Loaded diff is out of date")).toBeNull());
    expect(screen.getByRole("button", { name: "Refresh diff" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stage hunk" }).hasAttribute("disabled")).toBe(false);
  });

  it("restores diff line wrap when its preference save fails", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/failure.ts", { isUnstaged: true, worktreeStatus: "M" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff(file.path, "long-value"));
    vi.mocked(githead.saveAppSettings).mockRejectedValue(new Error("Unable to write app settings."));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/failure\.ts/ }));
    const wrapButton = await screen.findByRole("button", { name: "Wrap diff lines" });
    await user.click(wrapButton);
    await waitFor(() => expect(wrapButton.getAttribute("aria-pressed")).toBe("false"));
    expect(document.querySelector(".diff-output.text")?.classList.contains("is-wrapped")).toBe(false);
  });

  it("does not show diff line wrap for non-text diffs", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("assets/archive.bin", { isUnstaged: true, worktreeStatus: "M" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue({
      path: file.path,
      side: "unstaged",
      kind: "binary",
      text: "Binary files differ."
    });

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /assets\/archive\.bin/ }));
    expect(await screen.findByText("Binary files differ.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Wrap diff lines" })).toBeNull();
  });

  it("confirms hunk discard and reloads the remaining changes", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/App.tsx", { isUnstaged: true, worktreeStatus: "M" });
    const diff = createTextDiff(file.path, "discard-me");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValueOnce(diff).mockResolvedValue(createTextDiff(file.path, "remaining-hunk"));
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("button", { name: "Discard hunk" }));
    expect(githead.discardHunk).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(githead.discardHunk).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Discard hunk" }));
    await user.click(screen.getByRole("button", { name: "Discard changes" }));
    await waitFor(() => expect(githead.discardHunk).toHaveBeenCalledWith({
      repoPath, path: file.path, side: "unstaged", patch: `${diff.text}\n`, operationId: expect.any(String)
    }));
    expect(await screen.findByText("remaining-hunk")).toBeTruthy();
    expect(githead.stageHunk).not.toHaveBeenCalled();
  });

  it("keeps an unstaged file selected and reloads its remaining diff after staging a hunk", async () => {
    const user = userEvent.setup();
    const initialFile = createStatusFile("src/App.tsx", {
      isUnstaged: true,
      worktreeStatus: "M"
    });
    const refreshedFile = createStatusFile("src/App.tsx", {
      isStaged: true,
      isUnstaged: true,
      indexStatus: "M",
      worktreeStatus: "M"
    });
    const initialDiff = createTextDiff(initialFile.path, "first-hunk");
    const remainingDiff = createTextDiff(initialFile.path, "remaining-hunk");
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: [initialFile] }))
      .mockResolvedValue(createSummary({ files: [refreshedFile] }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce(initialDiff)
      .mockResolvedValue(remainingDiff);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("button", { name: /^Stage hunk$/ }));

    await waitFor(() => {
      expect(githead.stageHunk).toHaveBeenCalledWith({
        repoPath,
        path: "src/App.tsx",
        side: "unstaged",
        patch: `${initialDiff.text}\n`,
        operationId: expect.any(String)
      });
    });
    expect(await screen.findByText("remaining-hunk")).toBeTruthy();
    const unstagedList = screen.getByRole("listbox", { name: "Unstaged files" });
    expect(within(unstagedList).getByRole("option", { name: /src\/App\.tsx/ }).getAttribute("aria-selected")).toBe("true");
    expect(githead.getFileDiff).toHaveBeenLastCalledWith({
      repoPath,
      path: "src/App.tsx",
      side: "unstaged",
      requestId: expect.any(String)
    });
  });

  it("keeps a staged file selected and reloads its remaining diff after unstaging a hunk", async () => {
    const user = userEvent.setup();
    const initialFile = createStatusFile("src/App.tsx", {
      isStaged: true,
      indexStatus: "M"
    });
    const refreshedFile = createStatusFile("src/App.tsx", {
      isStaged: true,
      isUnstaged: true,
      indexStatus: "M",
      worktreeStatus: "M"
    });
    const initialDiff = createTextDiff(initialFile.path, "first-hunk", "staged");
    const remainingDiff = createTextDiff(initialFile.path, "remaining-hunk", "staged");
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: [initialFile] }))
      .mockResolvedValue(createSummary({ files: [refreshedFile] }));
    vi.mocked(githead.getFileDiff)
      .mockResolvedValueOnce(initialDiff)
      .mockResolvedValue(remainingDiff);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("button", { name: /^Unstage hunk$/ }));

    await waitFor(() => {
      expect(githead.unstageHunk).toHaveBeenCalledWith({
        repoPath,
        path: "src/App.tsx",
        side: "staged",
        patch: `${initialDiff.text}\n`,
        operationId: expect.any(String)
      });
    });
    expect(await screen.findByText("remaining-hunk")).toBeTruthy();
    const stagedList = screen.getByRole("listbox", { name: "Staged files" });
    expect(within(stagedList).getByRole("option", { name: /src\/App\.tsx/ }).getAttribute("aria-selected")).toBe("true");
    expect(githead.getFileDiff).toHaveBeenLastCalledWith({
      repoPath,
      path: "src/App.tsx",
      side: "staged",
      requestId: expect.any(String)
    });
  });

  it("stages one added line with a partial hunk patch", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/App.tsx", { isUnstaged: true, worktreeStatus: "M" });
    const diff = createTextDiff(file.path, "unused");
    diff.text = [
      `diff --git a/${file.path} b/${file.path}`,
      `--- a/${file.path}`,
      `+++ b/${file.path}`,
      "@@ -1,2 +1,3 @@",
      " shared",
      "-old",
      "+new",
      "+extra"
    ].join("\n");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(diff);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("button", { name: "Stage added line 2" }));

    await waitFor(() => expect(githead.stageHunk).toHaveBeenCalledWith({
      repoPath,
      path: file.path,
      side: "unstaged",
      patch: [
        `diff --git a/${file.path} b/${file.path}`,
        `--- a/${file.path}`,
        `+++ b/${file.path}`,
        "@@ -1,2 +1,3 @@",
        " shared",
        " old",
        "+new",
        ""
      ].join("\n"),
      operationId: expect.any(String)
    }));
  });

  it("unstages one deleted line with a partial hunk patch", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/App.tsx", { isStaged: true, indexStatus: "M" });
    const diff = createTextDiff(file.path, "unused", "staged");
    diff.text = [
      `diff --git a/${file.path} b/${file.path}`,
      `--- a/${file.path}`,
      `+++ b/${file.path}`,
      "@@ -1,2 +1,2 @@",
      " shared",
      "-old",
      "+new"
    ].join("\n");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(diff);

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/App\.tsx/ }));
    await user.click(await screen.findByRole("button", { name: "Unstage deleted line 2" }));

    await waitFor(() => expect(githead.unstageHunk).toHaveBeenCalledWith({
      repoPath,
      path: file.path,
      side: "staged",
      patch: [
        `diff --git a/${file.path} b/${file.path}`,
        `--- a/${file.path}`,
        `+++ b/${file.path}`,
        "@@ -1,2 +1 @@",
        " shared",
        "-old",
        ""
      ].join("\n"),
      operationId: expect.any(String)
    }));
  });

  it("keeps the current selection and diff when staging a hunk fails", async () => {
    const user = userEvent.setup();
    const file = createStatusFile("src/App.tsx", { isUnstaged: true, worktreeStatus: "M" });
    const initialDiff = createTextDiff(file.path, "unchanged-hunk");
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(initialDiff);
    vi.mocked(githead.stageHunk).mockResolvedValue({
      repoPath,
      exitCode: 1,
      stdout: "",
      stderr: "Unable to apply hunk."
    });

    render(<App />);

    const option = await screen.findByRole("option", { name: /src\/App\.tsx/ });
    await user.click(option);
    await user.click(await screen.findByRole("button", { name: /^Stage hunk$/ }));

    await waitFor(() => expect(githead.getRepoSummary).toHaveBeenCalledTimes(2));
    expect(option.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByText("unchanged-hunk")).toBeTruthy();
    expect(githead.getFileDiff).toHaveBeenCalledTimes(1);
  });

  it("does not continue a completed hunk operation into a repository selected during refresh", async () => {
    const user = userEvent.setup();
    const otherRepo = "D:\\Work\\Hunk-B";
    const file = createStatusFile("src/shared.ts", { isUnstaged: true, worktreeStatus: "M" });
    const pendingRepositoryARefresh = defer<RepoSummary>();
    const pendingRepositoryChoice = defer<string | null>();
    let blockRepositoryARefresh = false;
    vi.mocked(githead.chooseRepo).mockReturnValue(pendingRepositoryChoice.promise);
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.addRepoRecent).mockResolvedValue(repositoryRecents(repoPath, otherRepo));
    vi.mocked(githead.getRepoSummary).mockImplementation((requestedRepoPath) => {
      if (requestedRepoPath === repoPath && blockRepositoryARefresh) {
        return pendingRepositoryARefresh.promise;
      }
      return Promise.resolve(createSummary({ repoPath: requestedRepoPath, files: [file] }));
    });
    vi.mocked(githead.getFileDiff).mockImplementation(async ({ repoPath: requestedRepoPath, path, side }) => (
      createTextDiff(path, requestedRepoPath === repoPath ? "repository-a" : "repository-b", side)
    ));

    render(<App />);

    await user.click(await screen.findByRole("option", { name: /src\/shared\.ts/ }));
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.chooseRepo).toHaveBeenCalledTimes(1));
    blockRepositoryARefresh = true;
    await user.click(await screen.findByRole("button", { name: /^Stage hunk$/ }));
    await waitFor(() => expect(githead.stageHunk).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(vi.mocked(githead.getRepoSummary).mock.calls.length).toBeGreaterThan(1));

    pendingRepositoryChoice.resolve(otherRepo);
    await waitFor(() => expect(screen.getByRole("button", { name: "Switch repository: Hunk-B" })).toBeTruthy());

    pendingRepositoryARefresh.resolve(createSummary({ repoPath, files: [file] }));
    await flushRendererAsync();

    expect(vi.mocked(githead.getFileDiff).mock.calls.every(([request]) => request.repoPath === repoPath)).toBe(true);
    expect(screen.queryByText("repository-b")).toBeNull();
  });
  it("virtualizes large commit file lists while preserving selection, keyboard navigation, resize handle, and context menu", async () => {
    const user = userEvent.setup();
    const commit = createCommit({
      hash: "f".repeat(40),
      shortHash: "fffffff",
      subject: "feat(history): virtualize commit file list"
    });
    const files = Array.from({ length: 600 }, (_, index) => ({
      path: `src/pkg/file-${String(index).padStart(4, "0")}.ts`,
      status: "M",
      additions: index + 1,
      deletions: index % 5
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue([commit]);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commit.hash, { files }));

    render(<App />);

    await waitForRepositoryWorkspace();
    await user.click(screen.getByRole("tab", { name: /^History$/ }));

    expect(await screen.findByText("600 files")).toBeTruthy();
    const fileList = screen.getByRole("listbox", { name: "Changed files" });
    expect(fileList.className).toContain("commit-file-list");
    expect(fileList.getAttribute("aria-multiselectable")).toBe("false");

    const initialOptions = within(fileList).getAllByRole("option");
    expect(initialOptions.length).toBeLessThan(30);
    expect(initialOptions[0]?.getAttribute("aria-posinset")).toBe("1");
    expect(initialOptions[0]?.getAttribute("aria-setsize")).toBe("600");
    expect(fileList.querySelector<HTMLElement>(".virtual-list-spacer")?.style.height).toBe(`${600 * 32}px`);
    expect(within(fileList).queryByRole("option", { name: /file-0599\.ts/ })).toBeNull();

    // Keyboard End jumps to the last file, mounts it, and loads its diff.
    initialOptions[0]!.focus();
    fireEvent.keyDown(initialOptions[0]!, { key: "End" });
    const lastOption = await within(fileList).findByRole("option", { name: /file-0599\.ts/ });
    expect(lastOption.getAttribute("aria-selected")).toBe("true");
    expect(lastOption.getAttribute("aria-posinset")).toBe("600");
    await waitFor(() => {
      expect(githead.getCommitFileDiff).toHaveBeenLastCalledWith(expect.objectContaining({
        repoPath,
        hash: commit.hash,
        path: "src/pkg/file-0599.ts"
      }));
    });

    // Context menu actions still work on a virtualized row.
    fireEvent.contextMenu(lastOption);
    await user.click(await screen.findByRole("menuitem", { name: /Copy path to clipboard/ }));
    await waitFor(() => {
      expect(githead.copyPathToClipboard).toHaveBeenCalledWith({
        repoPath,
        path: "src/pkg/file-0599.ts"
      });
    });

    // Resize handle still controls maxHeight directly on the virtualized file list.
    vi.spyOn(fileList, "getBoundingClientRect").mockReturnValue({ height: 224 } as DOMRect);
    Object.defineProperty(fileList, "scrollHeight", { configurable: true, value: 600 * 32 });
    const resizeHandle = screen.getByRole("separator", { name: "Resize changed files" });
    fireEvent.keyDown(resizeHandle, { key: "Home" });
    expect(fileList.style.maxHeight).toBe("48px");
  });

  it("does not re-render hidden HistoryView or AnalyticsView or recompute commitShas while typing", async () => {
    const user = userEvent.setup();
    const commits = Array.from({ length: 12 }, (_, index) => createCommit({
      hash: `${index.toString(16).padStart(8, "0")}${"e".repeat(32)}`,
      shortHash: index.toString(16).padStart(7, "0"),
      subject: `feat(perf): commit ${index}`
    }));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [createStatusFile("src/staged.ts", { isStaged: true, indexStatus: "M" })]
    }));
    vi.mocked(githead.getCommitHistory).mockResolvedValue(commits);
    vi.mocked(githead.getCommitDetails).mockResolvedValue(createCommitDetails(commits[0]!.hash));

    const insightsSpy = vi.spyOn(useGitHubHistoryInsightsModule, "useGitHubHistoryInsights");
    const analyticsHookSpy = vi.spyOn(useRepositoryAnalyticsModule, "useRepositoryAnalytics");
    const historyColumnSpy = vi.spyOn(columnLayoutModule, "usePersistentColumnLayout");

    render(<App />);
    await waitForRepositoryWorkspace();

    // Visit History and Analytics so both preserveMount tabs stay mounted when hidden.
    await user.click(screen.getByRole("tab", { name: /^History$/ }));
    await screen.findByRole("option", { name: /commit 0/ });
    await openWorkspaceView("Analytics", user);
    await user.click(screen.getByRole("tab", { name: /^Changes/ }));
    const commitInput = await screen.findByLabelText("Commit message");
    const baselineCommitShas = insightsSpy.mock.calls.at(-1)?.[0].commitShas;
    expect(baselineCommitShas).toHaveLength(commits.length);

    insightsSpy.mockClear();
    analyticsHookSpy.mockClear();
    historyColumnSpy.mockClear();

    // Typing in the commit message box does not re-render root App, hidden tabs, or history insights.
    for (const nextValue of ["f", "fi", "fix", "fix:", "fix: fast typing"]) {
      fireEvent.change(commitInput, { target: { value: nextValue } });
    }
    expect(historyColumnSpy).not.toHaveBeenCalled();
    expect(analyticsHookSpy).not.toHaveBeenCalled();
    expect(insightsSpy).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /^Commit 1 file$/ }).hasAttribute("disabled")).toBe(false);

    // Typing in the QuickSwitcher also avoids re-rendering root App or hidden tabs.
    await user.click(screen.getByRole("button", { name: /^Switch repository/ }));
    const switcherInput = await screen.findByRole("combobox");
    insightsSpy.mockClear();
    analyticsHookSpy.mockClear();
    historyColumnSpy.mockClear();
    for (const query of ["m", "ma", "mai", "main"]) {
      fireEvent.change(switcherInput, { target: { value: query } });
    }
    expect(historyColumnSpy).not.toHaveBeenCalled();
    expect(analyticsHookSpy).not.toHaveBeenCalled();
    expect(insightsSpy).not.toHaveBeenCalled();

    // Even when root App re-renders (closing the switcher), commitShas keeps its reference and hidden tabs stay idle.
    fireEvent.keyDown(switcherInput, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("combobox")).toBeNull());
    expect(insightsSpy).toHaveBeenCalled();
    expect(insightsSpy.mock.calls.every(([scope]) => scope.commitShas === baselineCommitShas)).toBe(true);
    expect(historyColumnSpy).not.toHaveBeenCalled();
    expect(analyticsHookSpy).not.toHaveBeenCalled();
  });
});

it("omits graph blur filters when visual effects are off", async () => {
  const settings = await githead.getAppSettings();
  vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, visualEffects: "off" });
  vi.mocked(githead.getCommitHistory).mockResolvedValue([createCommit()]);
  const user = userEvent.setup();
  render(<App />);
  await waitForRepositoryWorkspace();
  await user.click(screen.getByRole("tab", { name: "History" }));
  const svg = await screen.findByTestId("commit-graph-svg");
  expect(svg.querySelector("filter")).toBeNull();
  expect(screen.getAllByTestId("commit-graph-node")).toHaveLength(1);
});
