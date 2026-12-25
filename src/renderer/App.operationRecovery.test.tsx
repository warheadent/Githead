// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  createOperationResult,
  createRepositoryOperationState,
  createStatusFile,
  createSummary,
  createTextDiff,
  emitRepoChanged,
  githead,
  repoPath,
  waitForRepositoryWorkspace
} from "./AppTestHarness";
import { App } from "./App";

describe("App repository operation recovery", { timeout: 10_000 }, () => {
  it.each([
    // Loading does not depend on the kind; cherry-pick uses a separate label branch.
    // GitOperationRecoveryBanner.test.tsx covers each kind's heading.
    ["merge", "Merging into feature/recovery"],
    ["cherry-pick", "Cherry-picking onto feature/recovery"]
  ] as const)("restores a pre-existing %s operation during repository load", async (kind, heading) => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      operationState: createRepositoryOperationState(kind)
    }));

    render(<App />);

    expect(await screen.findByText(heading)).toBeTruthy();
    expect(screen.getByText(/recovery required/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Commit staged files" })).toBeNull();
  });

  it("sends a state-bound Continue request and hides recovery only after a confirmed fresh read", async () => {
    const operationState = createRepositoryOperationState("merge", {
      hasConflicts: false,
      conflictedPaths: [],
      phase: "ready-to-continue",
      stateId: "merge-ready",
      actions: {
        ...createRepositoryOperationState("merge", { hasConflicts: false }).actions,
        abort: {
          supported: true,
          enabled: true,
          disabledReason: null,
          requiresConfirmation: false
        }
      }
    });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ operationState }))
      .mockResolvedValue(createSummary({ operationState: null }));
    vi.mocked(githead.resolveRepositoryOperation).mockResolvedValue({
      ...createOperationResult(),
      outcome: "completed",
      state: null
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue merge" }));

    await waitFor(() => expect(githead.resolveRepositoryOperation).toHaveBeenCalledWith({
      repoPath,
      expectedKind: "merge",
      expectedStateId: "merge-ready",
      action: "continue",
      operationId: expect.any(String)
    }));
    await waitFor(() => expect(screen.queryByText("Merging into feature/recovery")).toBeNull());
  });

  it("keeps recovery visible and adopts fresh state after stale-action rejection", async () => {
    const initial = createRepositoryOperationState("revert", {
      hasConflicts: false,
      conflictedPaths: [],
      phase: "ready-to-continue",
      stateId: "revert-before"
    });
    const fresh = createRepositoryOperationState("revert", { stateId: "revert-after" });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ operationState: initial }))
      .mockResolvedValue(createSummary({ operationState: fresh }));
    vi.mocked(githead.resolveRepositoryOperation).mockResolvedValue({
      ...createOperationResult({ exitCode: 1, stderr: "Repository operation state changed. Refresh and try again." }),
      outcome: "stale",
      state: fresh
    });

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Continue revert" }));

    expect((await screen.findByRole("alert")).textContent).toContain("state changed");
    expect(screen.getByText("Reverting on feature/recovery")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue revert" })).toBeNull();
    expect(screen.getByRole("button", { name: "Resolve conflict" })).toHaveProperty("disabled", false);
  });

  it("opens a focused conflict resolver and saves an explicitly chosen result", async () => {
    const conflictedFile = createStatusFile("conflict.txt", {
      indexStatus: "U",
      worktreeStatus: "U",
      isStaged: true,
      isUnstaged: true,
      isConflicted: true
    });
    const conflicted = createRepositoryOperationState("merge");
    const ready = createRepositoryOperationState("merge", {
      hasConflicts: false,
      conflictedPaths: [],
      phase: "ready-to-continue",
      stateId: "merge-staged"
    });
    vi.mocked(githead.getRepoSummary)
      .mockResolvedValueOnce(createSummary({ files: [conflictedFile], operationState: conflicted }))
      .mockResolvedValue(createSummary({
        files: [createStatusFile("conflict.txt", { indexStatus: "M", isStaged: true })],
        operationState: ready
      }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff("conflict.txt", "resolved"));
    vi.mocked(githead.getConflictResolution).mockResolvedValue({
      outcome: "ready",
      path: "conflict.txt",
      state: conflicted,
      baseText: "base\n",
      currentText: "current\n",
      incomingText: "incoming\n",
      workingText: "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
      workingHash: "working-hash",
      message: "Choose a result."
    });
    vi.mocked(githead.saveConflictResolution).mockResolvedValue({
      ...createOperationResult(),
      outcome: "staged",
      state: ready
    });

    render(<App />);
    await waitForRepositoryWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Resolve conflict" }));
    expect(await screen.findByRole("dialog", { name: "Resolve conflict.txt" })).toBeTruthy();
    await waitFor(() => expect(githead.getConflictResolution).toHaveBeenCalledWith(expect.objectContaining({
      repoPath,
      path: "conflict.txt",
      expectedKind: "merge",
      expectedStateId: conflicted.stateId,
      requestId: expect.any(String)
    })));
    expect(screen.getByRole("region", { name: "Current branch" }).textContent).toContain("current");
    expect(screen.getByRole("region", { name: "Incoming branch" }).textContent).toContain("incoming");
    expect(screen.getByRole("button", { name: "Save and stage" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Use current" }));
    expect(screen.getByRole("button", { name: "Save and stage" })).toHaveProperty("disabled", false);
    fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
    await waitFor(() => expect(githead.saveConflictResolution).toHaveBeenCalledWith({
      repoPath,
      path: "conflict.txt",
      expectedKind: "merge",
      expectedStateId: conflicted.stateId,
      expectedWorkingHash: "working-hash",
      resolvedText: "current\n",
      operationId: expect.any(String)
    }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Resolve conflict.txt" })).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Continue merge" })).toHaveProperty("disabled", false));
  });

  it("opens a conflicted file in the configured editor from the recovery guide", async () => {
    const conflictedFile = createStatusFile("conflict.txt", {
      indexStatus: "U",
      worktreeStatus: "U",
      isStaged: true,
      isUnstaged: true,
      isConflicted: true
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [conflictedFile],
      operationState: createRepositoryOperationState("merge")
    }));

    render(<App />);
    fireEvent.click(await screen.findByRole("button", { name: "Open file" }));

    await waitFor(() => expect(githead.openFile).toHaveBeenCalledWith({
      repoPath,
      path: "conflict.txt"
    }));
  });

  it("does not hide a detected operation when an unrelated status refresh fails", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      operationState: createRepositoryOperationState("cherry-pick")
    }));

    render(<App />);
    expect(await screen.findByText("Cherry-picking onto feature/recovery")).toBeTruthy();
    vi.mocked(githead.getRepoStatus).mockRejectedValueOnce(new Error("status unavailable"));
    emitRepoChanged();

    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalledTimes(2));
    expect(screen.getByText("Cherry-picking onto feature/recovery")).toBeTruthy();
  });

  it("limits file actions to inspection and staging while recovery is active", async () => {
    const conflictedFile = createStatusFile("conflict.txt", {
      indexStatus: "U",
      worktreeStatus: "U",
      isStaged: true,
      isUnstaged: true,
      isConflicted: true
    });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      files: [conflictedFile],
      operationState: createRepositoryOperationState("merge")
    }));

    render(<App />);
    const unstagedFiles = await screen.findByRole("listbox", { name: "Unstaged files" });
    fireEvent.contextMenu(within(unstagedFiles).getByRole("option", { name: /conflict\.txt/ }));

    expect((await screen.findByRole("menuitem", { name: "Stage 1 file" })).getAttribute("data-disabled")).toBeNull();
    expect(screen.getByRole("menuitem", { name: /^Stash \d+ files?…$/ }).getAttribute("data-disabled")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Delete 1 file" }).getAttribute("data-disabled")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Discard changes…" }).getAttribute("data-disabled")).not.toBeNull();
    expect(screen.getByRole("menuitem", { name: "Add to ignore" }).getAttribute("data-disabled")).not.toBeNull();
  });
});
