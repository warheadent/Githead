// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitBranch, GitOutputEvent, GitRemoteBranch, GitWorktree, GitWorktreeRemovalCheck, RepositoryGroup } from "../shared/types";
import { NO_CANCELLATION } from "./rendererOperation";
import { WorktreeCreateDialog, WorktreeRemoveDialog } from "./WorktreeDialogs";

const target: GitWorktree = {
  path: "C:\\repo-feature",
  head: null,
  branch: "feature",
  isMain: false,
  isBare: false,
  isDetached: false,
  locked: false,
  lockReason: null,
  prunable: false,
  prunableReason: null
};

const dirtyCheck: GitWorktreeRemovalCheck = {
  repoPath: "C:\\repo",
  worktreePath: target.path,
  canRemove: false,
  canForceRemove: true,
  isClean: false,
  reason: "Worktree has uncommitted or untracked files."
};

const group: RepositoryGroup = {
  id: "repo",
  kind: "git",
  anchorPath: "C:\\repo",
  lastUsedPath: "C:\\repo",
  recentPaths: ["C:\\repo"],
  commonDir: "C:\\repo\\.git",
  worktrees: [{ ...target, path: "C:\\repo", branch: "main", isMain: true }],
  error: ""
};

const idle = { creating: false, blocked: false, cancellation: NO_CANCELLATION };

afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("WorktreeRemoveDialog", () => {
  it("enables force removal three seconds after a dirty-worktree dialog opens", () => {
    vi.useFakeTimers();
    const onRemove = vi.fn();
    render(<WorktreeRemoveDialog removal={{ status: "decided", target, check: dirtyCheck }} removing={false} blocked={false} onClose={vi.fn()} onRemove={onRemove} />);

    const removeButton = screen.getByRole("button", { name: "Remove worktree (3)" }) as HTMLButtonElement;
    expect(removeButton.disabled).toBe(true);
    expect(screen.queryByText(/available after 3 seconds/i)).toBeNull();

    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByRole("button", { name: "Remove worktree (2)" })).toBe(removeButton);
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByRole("button", { name: "Remove worktree (1)" })).toBe(removeButton);
    act(() => vi.advanceTimersByTime(999));
    expect(removeButton.disabled).toBe(true);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("button", { name: "Remove worktree" })).toBe(removeButton);
    expect(removeButton.disabled).toBe(false);
    fireEvent.click(removeButton);
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("does not unlock non-forceable removal failures", () => {
    vi.useFakeTimers();
    render(<WorktreeRemoveDialog removal={{ status: "decided", target, check: { ...dirtyCheck, canForceRemove: false, reason: "Worktree is locked." } }} removing={false} blocked={false} onClose={vi.fn()} onRemove={vi.fn()} />);
    const removeButton = screen.getByRole("button", { name: "Remove worktree" }) as HTMLButtonElement;

    act(() => vi.advanceTimersByTime(3_000));
    expect(removeButton.disabled).toBe(true);
  });

  it("keeps cancellation available while removal remains disabled", () => {
    const onClose = vi.fn();
    const onRemove = vi.fn();
    render(<WorktreeRemoveDialog removal={{ status: "decided", target, check: { ...dirtyCheck, canRemove: true } }} removing blocked onClose={onClose} onRemove={onRemove} />);

    const cancel = screen.getByRole("button", { name: "Cancel operation" }) as HTMLButtonElement;
    const remove = screen.getByRole("button", { name: "Remove worktree (3)" }) as HTMLButtonElement;
    expect(cancel.disabled).toBe(false);
    expect(remove.disabled).toBe(true);
    fireEvent.click(remove);
    fireEvent.click(cancel);

    expect(onRemove).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("closes instead of cancelling while an unrelated operation runs", () => {
    const onRemove = vi.fn();
    render(<WorktreeRemoveDialog removal={{ status: "decided", target, check: { ...dirtyCheck, canRemove: true, reason: "" } }} removing={false} blocked onClose={vi.fn()} onRemove={onRemove} />);

    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Cancel operation" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Remove worktree/ }));
    expect(onRemove).not.toHaveBeenCalled();
  });
});

describe("WorktreeCreateDialog", () => {
  it("shows the latest progress and offers cancellation while it creates the worktree", () => {
    let emit!: (event: GitOutputEvent) => void;
    const unsubscribe = vi.fn();
    vi.stubGlobal("githead", { onGitOutput: (listener: typeof emit) => { emit = listener; return unsubscribe; } });
    const onOpenChange = vi.fn();
    const props = { ...idle, open: true, group, branches: [], remoteBranches: [], creating: true, blocked: true, onOpenChange, onChooseParent: vi.fn(), onCreate: vi.fn() };
    const { rerender, unmount } = render(<WorktreeCreateDialog {...props} />);
    const output = { runId: "run", action: "worktree-add", stream: "stderr" as const, repoPath: group.anchorPath, timestamp: "now" };
    act(() => emit({ ...output, text: "Updating files: 1% (1/100)\rUpdating files: 6" }));
    act(() => emit({ ...output, text: "5% (65/100)\r" }));
    expect(screen.getByRole("status").textContent).toContain("Updating files: 65% (65/100)");
    expect(screen.getByRole("status").textContent).not.toContain("1%");
    act(() => emit({ ...output, repoPath: "C:\\other", text: "unrelated" }));
    expect(screen.getByRole("status").textContent).not.toContain("unrelated");
    fireEvent.click(screen.getByRole("button", { name: "Cancel operation" }));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    rerender(<WorktreeCreateDialog {...props} cancellation={{ cancelStatus: "canceling", cancelError: "" }} />);
    expect(screen.getByRole("status").textContent).toContain("Waiting for Git to stop");
    expect((screen.getByRole("button", { name: "Cancelling..." }) as HTMLButtonElement).disabled).toBe(true);
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });

  it("stays editable while an unrelated operation runs", () => {
    render(<WorktreeCreateDialog {...idle} open blocked group={group} branches={[]} remoteBranches={[]} onOpenChange={vi.fn()} onChooseParent={vi.fn()} onCreate={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });

    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
    expect((screen.getByLabelText("Branch") as HTMLInputElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Create worktree" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("names a cancelled creation by its result", async () => {
    const onCreate = vi.fn().mockResolvedValue({ status: "cancelled", message: "Check the destination before retrying." });
    render(<WorktreeCreateDialog {...idle} open group={group} branches={[]} remoteBranches={[]} onOpenChange={vi.fn()} onChooseParent={vi.fn()} onCreate={onCreate} />);
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });
    fireEvent.click(screen.getByRole("button", { name: "Create worktree" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Worktree creation cancelled");
  });

  it("preserves the selected branch label when a refresh marks it in use", () => {
    const branch = { name: "feature", current: false, upstream: null };
    const props = { ...idle, open: true, group, branches: [branch], remoteBranches: [], onOpenChange: vi.fn(), onChooseParent: vi.fn(), onCreate: vi.fn() };
    const { rerender } = render(<WorktreeCreateDialog {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Existing branch" }));
    expect(screen.getByRole("button", { name: "Select worktree branch" }).textContent).toContain("feature");
    rerender(<WorktreeCreateDialog {...props} branches={[{ ...branch, worktreePath: target.path }]} />);
    expect(screen.getByRole("button", { name: "Select worktree branch" }).textContent).toContain("feature");
  });

  it("keeps a long checkout failure in collapsed details and permits retry", async () => {
    const failure = "Preparing worktree\n" + "Updating files: 65% (650/1000)\r".repeat(1000) + "fatal: disk full";
    const onCreate = vi.fn().mockResolvedValue({ status: "failed", message: failure });
    render(<WorktreeCreateDialog {...idle} open group={group} branches={[]} remoteBranches={[]} onOpenChange={vi.fn()} onChooseParent={vi.fn()} onCreate={onCreate} />);
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });
    fireEvent.click(screen.getByRole("button", { name: "Create worktree" }));
    const alert = await screen.findByRole("alert");
    expect(alert.querySelectorAll("p")[1]?.textContent).toBe("fatal: disk full");
    expect(alert.querySelector("details")?.open).toBe(false);
    expect(alert.querySelector("pre")!.textContent!.length).toBeLessThanOrEqual(16_384);
    expect((screen.getByLabelText("Branch") as HTMLInputElement).value).toBe("feature/test");
    expect((screen.getByRole("button", { name: "Create worktree" }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("restores the form after a rejected request", async () => {
    render(<WorktreeCreateDialog {...idle} open group={group} branches={[]} remoteBranches={[]} onOpenChange={vi.fn()} onChooseParent={vi.fn()} onCreate={vi.fn().mockRejectedValue(new Error("Connection lost"))} />);
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });
    fireEvent.click(screen.getByRole("button", { name: "Create worktree" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Connection lost");
    expect((screen.getByRole("button", { name: "Create worktree" }) as HTMLButtonElement).disabled).toBe(false);
  });
});

describe("WorktreeCreateDialog references", () => {
  const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // jsdom has no layout: give the virtual option list a viewport to fill.
    Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 240 });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
    else Reflect.deleteProperty(HTMLElement.prototype, "clientHeight");
  });

  const local = (name: string): GitBranch => ({ name, current: false, upstream: null });
  const remote = (name: string): GitRemoteBranch => ({ name, remote: "origin", branch: name.replace(/^origin\//, "") });
  const baseProps = (): ComponentProps<typeof WorktreeCreateDialog> => ({
    ...idle, open: true, group, branches: [], remoteBranches: [],
    onOpenChange: vi.fn(), onChooseParent: vi.fn(), onCreate: vi.fn()
  });

  /** Makes branches that count how often any of their names is read. */
  function countNameReads<T extends { name: string }>(items: T[]): { items: T[]; reads: () => number; reset: () => void } {
    let reads = 0;
    return {
      items: items.map((item) => Object.defineProperty({ ...item }, "name", { enumerable: true, get: () => { reads += 1; return item.name; } })),
      reads: () => reads,
      reset: () => { reads = 0; }
    };
  }

  /** Reports the enter and exit animations that jsdom cannot, so a closing dialog stays mounted. */
  function stubDialogAnimations(): void {
    const getComputedStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
      const styles = getComputedStyle(element, pseudo);
      if (!element.getAttribute("data-slot")?.startsWith("dialog-")) return styles;
      // Computed styles are live, so the animation name must follow the current state.
      return new Proxy(styles, {
        get: (target, key) => {
          if (key === "animationName") return element.getAttribute("data-state") === "open" ? "enter" : "exit";
          const value: unknown = Reflect.get(target, key, target);
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
    });
  }

  const startPoint = (): HTMLElement => screen.getByRole("button", { name: "Select worktree start point", hidden: true });

  it("does no per-branch work while closed, in either branch mode", () => {
    const locals = countNameReads([local("main"), local("feature")]);
    const remotes = countNameReads([remote("origin/main"), remote("origin/feature")]);
    const props = { ...baseProps(), branches: locals.items, remoteBranches: remotes.items };
    const { rerender } = render(<WorktreeCreateDialog {...props} open={false} />);
    // A repository refresh hands the closed dialog new arrays.
    rerender(<WorktreeCreateDialog {...props} open={false} branches={[...locals.items]} remoteBranches={[...remotes.items]} />);
    expect(locals.reads() + remotes.reads()).toBe(0);

    rerender(<WorktreeCreateDialog {...props} />);
    expect(remotes.reads()).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Existing branch" }));
    rerender(<WorktreeCreateDialog {...props} open={false} />);
    locals.reset();
    remotes.reset();
    rerender(<WorktreeCreateDialog {...props} open={false} branches={[...locals.items]} remoteBranches={[...remotes.items]} />);
    expect(locals.reads() + remotes.reads()).toBe(0);
  });

  it("reads each reference a fixed number of times when opened and none when typing", () => {
    const count = 400;
    const locals = countNameReads(Array.from({ length: count }, (_, index) => local(`branch-${index}`)));
    const remotes = countNameReads(Array.from({ length: count }, (_, index) => remote(`origin/branch-${index}`)));
    render(<WorktreeCreateDialog {...baseProps()} branches={locals.items} remoteBranches={remotes.items} />);
    expect(locals.reads()).toBeLessThanOrEqual(count * 4);
    expect(remotes.reads()).toBeLessThanOrEqual(count * 4);

    locals.reset();
    remotes.reset();
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });
    expect(locals.reads() + remotes.reads()).toBe(0);
  });

  it("lists HEAD, local, then remote references once each and marks remote names", () => {
    render(<WorktreeCreateDialog {...baseProps()}
      branches={[local("zeta"), local("origin/shared"), local("alpha")]}
      remoteBranches={[remote("origin/zeta"), remote("origin/shared"), remote("origin/alpha")]}
    />);
    fireEvent.click(startPoint());
    const options = screen.getAllByRole("option");
    expect(options.map((option) => option.textContent)).toEqual(["HEAD", "zeta", "origin/shared", "alpha", "origin/zeta", "origin/alpha"]);
    // A name that is both local and remote keeps the remote icon.
    expect(options.map((option) => Boolean(option.querySelector(".lucide-download")))).toEqual([false, false, true, false, true, true]);
  });

  it("keeps the selected start point and its options while the dialog animates closed", () => {
    stubDialogAnimations();
    const props = { ...baseProps(), branches: [local("main")], remoteBranches: [remote("origin/main")] };
    const { rerender } = render(<WorktreeCreateDialog {...props} />);
    fireEvent.click(startPoint());
    fireEvent.click(screen.getByRole("option", { name: "origin/main" }));
    fireEvent.click(startPoint());
    expect(screen.getAllByRole("option", { hidden: true })).toHaveLength(3);

    rerender(<WorktreeCreateDialog {...props} open={false} />);
    expect(document.querySelector("[data-slot=dialog-content]")?.getAttribute("data-state")).toBe("closed");
    expect(startPoint().textContent).toBe("origin/main");
    expect(screen.getAllByRole("option", { hidden: true }).map((option) => option.textContent)).toEqual(["HEAD", "main", "origin/main"]);
  });

  it("tracks a remote start point when creating the worktree", async () => {
    const onCreate = vi.fn().mockResolvedValue({ status: "created" });
    render(<WorktreeCreateDialog {...baseProps()} branches={[local("main")]} remoteBranches={[remote("origin/main")]} onCreate={onCreate} />);
    fireEvent.click(startPoint());
    fireEvent.click(screen.getByRole("option", { name: "origin/main" }));
    fireEvent.change(screen.getByLabelText("Branch"), { target: { value: "feature/test" } });
    fireEvent.click(screen.getByRole("button", { name: "Create worktree" }));
    await vi.waitFor(() => expect(onCreate).toHaveBeenCalledWith(expect.objectContaining({ startPoint: "origin/main", track: true })));
  });
});
