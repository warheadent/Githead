// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GitRepositoryOperationKind, GitRepositoryOperationState } from "../shared/types";
import { GitOperationRecoveryBanner } from "./GitOperationRecoveryBanner";

afterEach(() => {
  document.body.innerHTML = "";
});

describe("GitOperationRecoveryBanner", () => {
  it.each([
    ["merge", "Merging into feature/recovery", false],
    ["rebase", "Rebasing feature/recovery", true],
    ["cherry-pick", "Cherry-picking onto feature/recovery", true],
    ["revert", "Reverting on feature/recovery", true]
  ] as const)("names the operation and the next step for %s", (kind, heading, supportsSkip) => {
    renderBanner(createOperationState(kind));

    const banner = screen.getByRole("region", { name: /recovery guide/ });
    expect(screen.getByRole("heading", { name: heading })).toBeTruthy();
    expect(banner.textContent).toContain("Resolve and stage conflicted file.ts to continue.");
    expect(screen.getByRole("button", { name: "Resolve conflict" })).toHaveProperty("disabled", false);
    expect(screen.queryByRole("button", { name: `Continue ${kind}` })).toBeNull();
    expect(Boolean(screen.queryByRole("button", { name: "Skip commit…" }))).toBe(supportsSkip);
    expect(screen.getByRole("button", { name: `Abort ${kind}…` })).toHaveProperty("disabled", false);
    expect(Boolean(screen.queryByText("Commit 2 of 4"))).toBe(kind === "rebase");
  });

  it("counts the remaining files and names the next one", () => {
    const state = createOperationState("merge");
    state.conflictedPaths = ["src/a.ts", "src/b.ts", "src/c.ts"];
    renderBanner(state);

    expect(screen.getByRole("region").textContent).toContain("Resolve and stage 3 files. Next: a.ts");
    expect(screen.getByText("a.ts").title).toBe("src/a.ts\nsrc/b.ts\nsrc/c.ts");
  });

  it("replaces Resolve with Continue when every conflict is staged", () => {
    const onAction = vi.fn();
    const state = createOperationState("merge");
    state.phase = "ready-to-continue";
    state.hasConflicts = false;
    state.conflictedPaths = [];
    state.actions.continue = { supported: true, enabled: true, disabledReason: null, requiresConfirmation: false };
    renderBanner(state, { onAction });

    expect(screen.getByRole("region").getAttribute("data-tone")).toBe("success");
    expect(screen.getByText("No conflicts left.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Resolve conflict" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Continue merge" }));
    expect(onAction).toHaveBeenCalledWith("continue");
  });

  it("collapses to a pill and reopens, and keeps keyboard focus on the toggle", () => {
    renderBanner(createOperationState("merge"));

    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));
    expect(screen.queryByRole("button", { name: "Resolve conflict" })).toBeNull();
    const pill = screen.getByRole("button", { name: /Merging into feature\/recovery.*1 conflict/ });
    expect(document.activeElement).toBe(pill);

    fireEvent.click(pill);
    expect(screen.getByRole("button", { name: "Resolve conflict" })).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Collapse" }));
  });

  it("reopens a collapsed popout when an action fails", () => {
    const props = { busy: false, cancellable: false, onAction: vi.fn(), onOpenConflict: vi.fn(), onOpenConflictFile: vi.fn(), onCancel: vi.fn() };
    const state = createOperationState("merge");
    const { rerender } = render(<GitOperationRecoveryBanner {...props} state={state} error="" />, { wrapper: TooltipProvider });
    fireEvent.click(screen.getByRole("button", { name: "Collapse" }));

    rerender(<GitOperationRecoveryBanner {...props} state={state} error="Merge failed." />);

    expect(screen.getByRole("alert").textContent).toBe("Merge failed.");
  });

  it("opens a conflicted file through the existing diff workflow", () => {
    const onOpenConflict = vi.fn();
    renderBanner(createOperationState("merge"), { onOpenConflict });

    fireEvent.click(screen.getByRole("button", { name: "Resolve conflict" }));

    expect(onOpenConflict).toHaveBeenCalledWith("src/conflicted file.ts");
  });

  it("opens a conflicted file in the user's editor from the guide", () => {
    const onOpenConflictFile = vi.fn();
    renderBanner(createOperationState("merge"), { onOpenConflictFile });

    fireEvent.click(screen.getByRole("button", { name: "Open file" }));

    expect(onOpenConflictFile).toHaveBeenCalledWith("src/conflicted file.ts");
  });

  it("confirms Abort when conflict-resolution work may be discarded", () => {
    const onAction = vi.fn();
    renderBanner(createOperationState("merge"), { onAction });

    fireEvent.click(screen.getByRole("button", { name: "Abort merge…" }));
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(screen.getByText(/discard conflict-resolution work/)).toBeTruthy();
    expect(onAction).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Abort operation" }));
    expect(onAction).toHaveBeenCalledWith("abort");
  });

  it("confirms Skip and exposes cancellation while a recovery command runs", () => {
    const onAction = vi.fn();
    const onCancel = vi.fn();
    const { rerender } = renderBanner(createOperationState("rebase"), { onAction, onCancel });

    fireEvent.click(screen.getByRole("button", { name: "Skip commit…" }));
    fireEvent.click(screen.getByRole("button", { name: "Skip commit" }));
    expect(onAction).toHaveBeenCalledWith("skip");

    rerender(
      <GitOperationRecoveryBanner
        state={createOperationState("rebase")}
        busy
        cancellable
        error=""
        onAction={onAction}
        onOpenConflict={vi.fn()}
        onOpenConflictFile={vi.fn()}
        onCancel={onCancel}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel command" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("keeps a detected operation visible with an inline action failure", () => {
    renderBanner(createOperationState("revert"), { error: "Revert failed; the operation is still active." });

    expect(screen.getByText("Reverting on feature/recovery")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("still active");
    expect(screen.getByRole("region").getAttribute("data-tone")).toBe("danger");
  });

  it("offers Skip, Keep empty commit, and Abort for an empty cherry-pick", () => {
    const onAction = vi.fn();
    const state = createOperationState("cherry-pick");
    state.phase = "empty-commit";
    state.hasConflicts = false;
    state.conflictedPaths = [];
    state.actions.continue.enabled = false;
    state.actions.continue.disabledReason = "Choose an empty result.";
    state.actions["keep-empty"] = {
      supported: true,
      enabled: true,
      disabledReason: null,
      requiresConfirmation: true
    };
    state.summary = "Cherry-pick paused because the selected changes already exist.";
    renderBanner(state, { onAction });

    expect(screen.getByText(/This commit adds no changes/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Skip commit…" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Abort cherry-pick…" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep empty commit…" }));
    expect(screen.getByText(/original message but no file changes/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Keep empty commit" }));
    expect(onAction).toHaveBeenCalledWith("keep-empty");
  });
});

function renderBanner(
  state: GitRepositoryOperationState,
  overrides: Partial<Parameters<typeof GitOperationRecoveryBanner>[0]> = {}
) {
  return render(
    <GitOperationRecoveryBanner
      state={state}
      busy={false}
      cancellable={false}
      error=""
      onAction={vi.fn()}
      onOpenConflict={vi.fn()}
      onOpenConflictFile={vi.fn()}
      onCancel={vi.fn()}
      {...overrides}
    />,
    { wrapper: TooltipProvider }
  );
}

function createOperationState(kind: GitRepositoryOperationKind): GitRepositoryOperationState {
  const skipSupported = kind !== "merge";
  return {
    stateId: `${kind}-state`,
    kind,
    phase: "conflicts",
    backend: kind === "rebase" ? "merge" : null,
    hasConflicts: true,
    conflictedPaths: ["src/conflicted file.ts"],
    sequence: kind === "rebase" ? { current: 2, total: 4 } : null,
    originalBranch: "feature/recovery",
    currentBranch: kind === "rebase" ? null : "main",
    actions: {
      continue: {
        supported: true,
        enabled: false,
        disabledReason: "Resolve and stage all conflicted files before continuing.",
        requiresConfirmation: false
      },
      skip: {
        supported: skipSupported,
        enabled: skipSupported,
        disabledReason: skipSupported ? null : "Git does not support skipping a merge.",
        requiresConfirmation: skipSupported
      },
      "keep-empty": {
        supported: kind === "cherry-pick",
        enabled: false,
        disabledReason: kind === "cherry-pick" ? "The current cherry-pick is not empty." : "Not supported.",
        requiresConfirmation: false
      },
      abort: {
        supported: true,
        enabled: true,
        disabledReason: null,
        requiresConfirmation: true
      }
    },
    summary: `A ${kind} is paused because one file still has unresolved conflicts.`
  };
}
