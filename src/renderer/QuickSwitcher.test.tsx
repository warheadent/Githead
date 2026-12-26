// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { gitCapabilities, type AppUpdateState, type RepoSummary } from "../shared/types";
import { QuickSwitcher, toAriaKeyShortcuts, type QuickSwitcherBranchFetchControl } from "./QuickSwitcher";
import {
  BRANCH_ROW_LIMIT,
  buildQuickSwitcherSections,
  type QuickSwitcherInput,
  type QuickSwitcherItem,
  type QuickSwitcherMode
} from "./quickSwitcherItems";
import { normalizeRepositoryOrganization } from "./repositoryOrganization";

const repoPath = "D:\\Githead";
const other = "D:\\Work\\Other";

function createSummary(overrides: Partial<RepoSummary> = {}): RepoSummary {
  return {
    repoPath,
    kind: "git",
    capabilities: gitCapabilities(),
    isValid: true,
    branch: "main",
    currentTag: null,
    upstream: "origin/main",
    branches: [
      { name: "main", current: true, upstream: "origin/main" },
      { name: "feature/nav", current: false, upstream: null }
    ],
    hasHead: true,
    remotes: [
      { name: "origin", url: "https://github.com/acme/githead.git", direction: "fetch" },
      { name: "origin", url: "https://github.com/acme/githead.git", direction: "push" }
    ],
    remoteBranches: [
      { name: "origin/main", remote: "origin", branch: "main" },
      { name: "origin/release", remote: "origin", branch: "release" }
    ],
    defaultRemoteBranch: { name: "origin/main", remote: "origin", branch: "main" },
    commitsAheadOfDefaultBranch: 0,
    githubRepository: null,
    ahead: null,
    behind: null,
    files: [],
    operationState: null,
    validationErrors: [],
    safeDirectory: null,
    actionsConfig: {
      hasGitheadDir: true,
      actions: [{ name: "Test", command: "npm test", description: "", shell: "powershell" }],
      error: "",
      shared: { exists: true, actions: [], error: "", writable: true, blockedReason: "", target: "shared", fileName: "actions.json" },
      local: { exists: true, actions: [], error: "", writable: true, blockedReason: "", target: "local", fileName: "actions.local.json" }
    },
    ...overrides
  };
}

const idleUpdate: AppUpdateState = {
  enabled: false,
  status: "disabled",
  currentVersion: "1.0.0",
  availableVersion: null,
  downloadedVersion: null,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  releaseNotes: null,
  errorContext: null,
  canRetry: false
};

function createInput(overrides: Partial<QuickSwitcherInput> = {}): QuickSwitcherInput {
  return {
    repoPath,
    repoRecents: [repoPath, other],
    repositoryGroups: [],
    organization: normalizeRepositoryOrganization({}),
    repoSyncStatuses: {},
    showHidden: false,
    searching: false,
    running: false,
    summary: createSummary(),
    stashCount: 0,
    pullRequestCount: null,
    issueCount: null,
    activityAttention: "none",
    activeView: "status",
    branchPullRequests: [],
    hasPullRequestData: false,
    appUpdate: idleUpdate,
    canGoBack: false,
    canGoForward: false,
    ...overrides
  };
}

interface HarnessProps {
  mode?: QuickSwitcherMode;
  input?: QuickSwitcherInput;
  upstreamError?: string;
  recentBranches?: readonly string[];
  branchFetch?: QuickSwitcherBranchFetchControl;
  renderItemContextMenu?: (item: QuickSwitcherItem, row: ReactElement) => ReactNode;
}

function renderSwitcher({ mode: initialMode = "all", input = createInput(), upstreamError, recentBranches, branchFetch, renderItemContextMenu }: HarnessProps = {}) {
  const onSelect = vi.fn<(item: QuickSwitcherItem) => void>();
  const onClose = vi.fn<() => void>();
  const onModeChange = vi.fn<(mode: QuickSwitcherMode) => void>();

  function Harness(): ReactNode {
    const [mode, setMode] = useState<QuickSwitcherMode>(initialMode);
    const [query, setQuery] = useState("");
    return (
      <QuickSwitcher
        onOpenExternalUrl={vi.fn()}
        mode={mode}
        sections={buildQuickSwitcherSections(mode, { ...input, searching: query.trim().length > 0 })}
        query={query}
        onQueryChange={setQuery}
        onSelect={onSelect}
        onClose={onClose}
        onModeChange={(next) => {
          onModeChange(next);
          setQuery("");
          setMode(next);
        }}
        renderItemContextMenu={renderItemContextMenu}
        recentBranches={recentBranches}
        branchFetch={branchFetch}
        upstreamError={upstreamError}
      />
    );
  }

  render(<TooltipProvider><Harness /></TooltipProvider>);
  return { onSelect, onClose, onModeChange };
}

function searchField(): HTMLElement {
  return screen.getByRole("combobox");
}

function activeOption(): HTMLElement {
  const id = searchField().getAttribute("aria-activedescendant");
  const option = id ? document.getElementById(id) : null;
  if (!option) throw new Error("No active option.");
  return option;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class ResizeObserverMock {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
  HTMLElement.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("QuickSwitcher pull requests", () => {
  const pullRequest = (number: number, state: string, draft = false) => ({
    number, title: `PR ${number}`, state, draft, url: `https://github.com/acme/githead/pull/${number}`,
    baseRepositoryFullName: "acme/githead", headRepositoryFullName: "acme/githead", headBranch: "release", headSha: ""
  });

  it.each([
    ["open", false, "open"], ["open", true, "draft"], ["merged", false, "merged"], ["closed", true, "closed"]
  ])("shows a %s pull request (draft: %s) as %s", async (state, draft, expected) => {
    const sections = buildQuickSwitcherSections("branches", createInput());
    render(<TooltipProvider><QuickSwitcher mode="branches" sections={sections} query="" onQueryChange={vi.fn()} onSelect={vi.fn()} onClose={vi.fn()}
      onModeChange={vi.fn()} onOpenExternalUrl={vi.fn()} branchPullRequests={new Map([["remote:origin/release", [pullRequest(7, state, draft), pullRequest(5, "closed")]]])} /></TooltipProvider>);
    const row = screen.getByRole("option", { name: new RegExp(`pull request #7 ${expected}, pull request #5 closed$`) });
    const chip = row.querySelector(".quick-switcher-option-pr");
    expect(chip?.querySelector("[data-pr-state]")?.getAttribute("data-pr-state")).toBe(expected);
    expect(chip?.textContent).toBe("#7+1");
    expect(document.querySelectorAll(".quick-switcher-option-pr")).toHaveLength(1);
    fireEvent.pointerMove(chip!);
    expect((await screen.findByRole("tooltip")).textContent).toBe(`#7PR 7 ${expected}#5PR 5 closed`);
  });

  it("opens a pull request from the row and from the tooltip without choosing the branch or closing", async () => {
    const onOpenExternalUrl = vi.fn();
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<TooltipProvider><QuickSwitcher mode="branches" sections={buildQuickSwitcherSections("branches", createInput())} query="" onQueryChange={vi.fn()}
      onSelect={onSelect} onClose={onClose} onModeChange={vi.fn()} onOpenExternalUrl={onOpenExternalUrl}
      branchPullRequests={new Map([["remote:origin/release", [pullRequest(7, "open"), pullRequest(5, "closed")]]])} /></TooltipProvider>);
    const user = userEvent.setup();
    const chip = document.querySelector(".quick-switcher-option-pr")!;

    await user.click(chip.querySelector("a")!);
    expect(onOpenExternalUrl).toHaveBeenLastCalledWith("https://github.com/acme/githead/pull/7");

    await user.hover(screen.getByRole("combobox"));
    await user.hover(chip);
    await screen.findByRole("tooltip");
    await user.click(document.querySelectorAll('[data-slot="tooltip-content"] > .quick-switcher-pr-tooltip > a')[1]!);
    expect(onOpenExternalUrl).toHaveBeenLastCalledWith("https://github.com/acme/githead/pull/5");
    expect(onOpenExternalUrl).toHaveBeenCalledTimes(2);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe("QuickSwitcher", () => {
  it("names the dialog, the search field and the one results listbox, and labels each section group", () => {
    renderSwitcher();

    const dialog = screen.getByRole("dialog", { name: "Quick switcher" });
    const field = within(dialog).getByRole("combobox", { name: "Switch repository, branch or view…" });
    expect(field.getAttribute("placeholder")).toBe("Switch repository, branch or view…");
    expect(document.activeElement).toBe(field);
    const listboxes = within(dialog).getAllByRole("listbox");
    expect(listboxes).toHaveLength(1);
    expect(listboxes[0]?.getAttribute("aria-label")).toBe("Quick switcher results");
    expect(field.getAttribute("aria-controls")).toBe(listboxes[0]?.id);
    expect(within(dialog).queryByRole("listbox", { name: "Repositories" })).toBeNull();

    const repositories = within(dialog).getByRole("group", { name: "Repositories" });
    expect(within(repositories).getByRole("option", { name: `Switch to ${other}` })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Branches" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "Go to" })).toBeTruthy();
    expect(within(within(dialog).getByRole("group", { name: "Repository actions" })).getByRole("option", { name: "Test" })).toBeTruthy();
    expect(within(dialog).getByRole("button", { name: "Close quick switcher" })).toBeTruthy();
  });

  it("marks the open repository and branch as current and blocked rows as disabled", () => {
    renderSwitcher({ input: createInput({ running: true }) });

    const current = screen.getByRole("option", { name: `Switch to ${repoPath}` });
    expect(current.getAttribute("aria-current")).toBe("true");
    expect(current.getAttribute("aria-disabled")).toBe("true");
    expect(screen.getByRole("option", { name: `Switch to ${other}` }).getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("option", { name: "main, current" }).getAttribute("aria-current")).toBe("true");
    expect(screen.getByRole("option", { name: "Settings" }).getAttribute("aria-disabled")).toBeNull();
  });

  it("moves the active row with the arrow, Home and End keys and runs it with Enter", () => {
    const { onSelect } = renderSwitcher();
    const field = searchField();

    const first = activeOption();
    expect(first.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(field, { key: "ArrowDown" });
    const second = activeOption();
    expect(second).not.toBe(first);
    expect(second.getAttribute("aria-label")).toBe(`Switch to ${other}`);
    expect(second.getAttribute("aria-selected")).toBe("true");
    expect(first.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(field, { key: "Enter" });
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect.mock.calls[0]?.[0]).toMatchObject({ kind: "repository", payload: { path: other } });

    fireEvent.keyDown(field, { key: "End" });
    const options = screen.getAllByRole("option");
    expect(activeOption()).toBe(options.at(-1));
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(activeOption()).toBe(options[0]);
    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(activeOption()).toBe(options.at(-1));
    fireEvent.keyDown(field, { key: "Home" });
    expect(activeOption()).toBe(options[0]);
  });

  it("does not run a disabled row", () => {
    const { onSelect } = renderSwitcher({ input: createInput({ running: true }) });

    fireEvent.keyDown(searchField(), { key: "ArrowDown" });
    expect(activeOption().getAttribute("aria-disabled")).toBe("true");
    fireEvent.keyDown(searchField(), { key: "Enter" });
    fireEvent.click(activeOption());
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("filters rows as the user types and runs a clicked row", () => {
    const { onSelect } = renderSwitcher();

    fireEvent.change(searchField(), { target: { value: "feature" } });
    expect(screen.queryByRole("group", { name: "Repositories" })).toBeNull();
    const option = screen.getByRole("option", { name: "feature/nav" });
    expect(activeOption()).toBe(option);

    fireEvent.click(option);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "branch", title: "feature/nav" }));
  });

  it("puts keyboard shortcut hints on the option without changing its name", () => {
    renderSwitcher();

    const settings = screen.getByRole("option", { name: "Settings" });
    expect(settings.getAttribute("aria-keyshortcuts")).toBe("Control+,");
    expect(settings.querySelector("kbd")?.getAttribute("aria-hidden")).toBe("true");
    expect(toAriaKeyShortcuts("Alt ←")).toBe("Alt+ArrowLeft");
  });

  it("opens the active row's context menu with Shift+F10 and the context menu key", async () => {
    renderSwitcher({
      renderItemContextMenu: (item, row) => item.kind === "repository" ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>{row}</ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem>Rename {item.title}</ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>
      ) : row
    });

    fireEvent.keyDown(searchField(), { key: "ArrowDown" });
    fireEvent.keyDown(searchField(), { key: "F10", shiftKey: true });
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitem", { name: "Rename Other" })).toBeTruthy();

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.keyDown(searchField(), { key: "ContextMenu" });
    expect(await screen.findByRole("menu")).toBeTruthy();
  });

  it("returns to branch mode when Escape is pressed in upstream mode and closes otherwise", () => {
    const { onClose, onModeChange } = renderSwitcher({ mode: "upstream" });

    expect(screen.getByRole("option", { name: "origin/main, current" }).getAttribute("aria-current")).toBe("true");
    fireEvent.keyDown(searchField(), { key: "Escape" });
    expect(onModeChange).toHaveBeenCalledWith("branches");
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole("combobox", { name: "Branches" })).toBeTruthy();

    fireEvent.keyDown(searchField(), { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the upstream error only in upstream mode", () => {
    renderSwitcher({ mode: "upstream", upstreamError: "Unable to change upstream." });
    expect(screen.getByRole("alert").textContent).toBe("Unable to change upstream.");
    cleanup();

    renderSwitcher({ mode: "branches", upstreamError: "Unable to change upstream." });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("cycles branch scopes with Tab, toggles sort, and triggers inline Fetch without closing", () => {
    const onFetch = vi.fn();
    const { onClose } = renderSwitcher({
      mode: "branches",
      input: createInput({
        summary: createSummary({
          branches: [
            { name: "main", current: true, upstream: "origin/main", lastCommitAt: 1_700_000_500 },
            { name: "feat/zeta", current: false, upstream: null, lastCommitAt: 1_700_000_400 },
            { name: "feat/alpha", current: false, upstream: null, lastCommitAt: 1_700_000_100 }
          ],
          remoteBranches: [
            { name: "origin/main", remote: "origin", branch: "main", lastCommitAt: 1_700_000_500 },
            { name: "origin/release/next", remote: "origin", branch: "release/next", lastCommitAt: 1_700_000_450 }
          ]
        })
      }),
      branchFetch: {
        canFetch: true,
        fetching: false,
        disabled: false,
        lastFetchedAt: null,
        onFetch
      }
    });

    const toolbar = screen.getByRole("toolbar", { name: "Branch filters" });
    expect(within(toolbar).getByRole("button", { name: /All/ }).getAttribute("aria-pressed")).toBe("true");

    // Recent sort puts feat/zeta ahead of feat/alpha.
    const localOptionsRecent = within(screen.getByRole("group", { name: "Local" })).getAllByRole("option");
    expect(localOptionsRecent.map((el) => el.getAttribute("aria-label"))).toEqual([
      "main, current",
      "feat/zeta",
      "feat/alpha"
    ]);

    // Toggle sort to A-Z.
    fireEvent.click(within(toolbar).getByRole("button", { name: "Sort branches alphabetically" }));
    const localOptionsAlpha = within(screen.getByRole("group", { name: "Local" })).getAllByRole("option");
    expect(localOptionsAlpha.map((el) => el.getAttribute("aria-label"))).toEqual([
      "main, current",
      "feat/alpha",
      "feat/zeta"
    ]);

    // Tab cycles All -> Local -> Remote.
    fireEvent.keyDown(searchField(), { key: "Tab" });
    expect(within(toolbar).getByRole("button", { name: /Local/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("group", { name: "Remote" })).toBeNull();

    fireEvent.keyDown(searchField(), { key: "Tab" });
    expect(within(toolbar).getByRole("button", { name: /Remote/ }).getAttribute("aria-pressed")).toBe("true");
    expect(screen.queryByRole("group", { name: "Local" })).toBeNull();
    expect(screen.getByRole("option", { name: "release/next, origin" })).toBeTruthy();

    // Fetch triggers callback and keeps dialog open.
    fireEvent.click(within(toolbar).getByRole("button", { name: "Fetch" }));
    expect(onFetch).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("offers cross-scope search and Create branch fallback on empty branch search, plus footer actions", () => {
    const { onSelect } = renderSwitcher({ mode: "branches" });

    // Switch to Local scope and search for a remote branch name.
    fireEvent.click(screen.getByRole("button", { name: /Local/ }));
    fireEvent.change(searchField(), { target: { value: "release" } });
    expect(screen.getByText("No matching local branches.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Search all branches" }));
    expect(screen.getByRole("option", { name: "release, origin" })).toBeTruthy();

    // Search for a nonexistent branch name -> Create branch fallback.
    fireEvent.change(searchField(), { target: { value: "feat/new-idea" } });
    fireEvent.click(screen.getByRole("button", { name: /Create branch “feat\/new-idea”…/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      kind: "branch-action",
      payload: { action: "new-branch", initialName: "feat/new-idea" }
    }));

    // Footer Manage button dispatches manage-branches.
    fireEvent.click(screen.getByRole("button", { name: "Manage…" }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({
      kind: "branch-action",
      payload: { action: "manage-branches" }
    }));
  });

  it("caps massive single-character search matches and lets the user expand them with Show all", () => {
    const remoteBranches = Array.from({ length: BRANCH_ROW_LIMIT + 15 }, (_, index) => ({
      name: `origin/feat/topic-${index}`,
      remote: "origin",
      branch: `feat/topic-${index}`
    }));
    renderSwitcher({
      mode: "branches",
      input: createInput({ summary: createSummary({ remoteBranches }) })
    });

    fireEvent.change(searchField(), { target: { value: "t" } });
    const remoteGroup = screen.getByRole("group", { name: "Remote" });
    expect(within(remoteGroup).getAllByRole("option")).toHaveLength(BRANCH_ROW_LIMIT);
    expect(within(remoteGroup).getByText("15 more matching remote branches. Refine your search.")).toBeTruthy();

    fireEvent.click(within(remoteGroup).getByRole("button", { name: "Show all" }));
    expect(within(remoteGroup).getAllByRole("option")).toHaveLength(BRANCH_ROW_LIMIT + 15);
  });

  it("renders a bounded, ranked branch list in the command palette and keeps the exact match first", () => {
    const remoteBranches = [
      ...Array.from({ length: BRANCH_ROW_LIMIT + 40 }, (_, index) => ({
        name: `origin/feat/topic-${index}`,
        remote: "origin",
        branch: `feat/topic-${index}`
      })),
      { name: "origin/feat", remote: "origin", branch: "feat" }
    ];
    const { onSelect } = renderSwitcher({ input: createInput({ summary: createSummary({ remoteBranches }) }) });

    fireEvent.change(searchField(), { target: { value: "feat" } });
    const remoteGroup = screen.getByRole("group", { name: "Remote branches" });
    const rows = within(remoteGroup).getAllByRole("option");
    expect(rows).toHaveLength(BRANCH_ROW_LIMIT);
    expect(rows[0]?.getAttribute("aria-label")).toMatch(/^feat, /);
    expect(within(remoteGroup).getByText("41 more matching remote branches. Refine your search.")).toBeTruthy();
    // The palette has no Show all; refining the query is the way to reach omitted rows.
    expect(within(remoteGroup).queryByRole("button", { name: "Show all" })).toBeNull();

    // Keyboard navigation moves through the bounded list and wraps at its end.
    const first = screen.getAllByRole("option")[0]!;
    expect(searchField().getAttribute("aria-activedescendant")).toBe(first.id);
    fireEvent.keyDown(searchField(), { key: "ArrowUp" });
    expect(searchField().getAttribute("aria-activedescendant")).toBe(screen.getAllByRole("option").at(-1)?.id);

    // The visual hint is hidden from the accessibility tree; the search field describes the truncation instead.
    const describedBy = searchField().getAttribute("aria-describedby");
    const description = describedBy ? document.getElementById(describedBy) : null;
    expect(description?.textContent).toBe("41 more matching remote branches. Refine your search.");
    expect(screen.getByRole("listbox").contains(description)).toBe(false);
    // A description only, not a live region, so it is not announced twice per keystroke.
    expect(description?.getAttribute("role")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();

    fireEvent.change(searchField(), { target: { value: "topic-139" } });
    fireEvent.keyDown(searchField(), { key: "Enter" });
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ kind: "branch", title: "feat/topic-139" }));
    expect(searchField().getAttribute("aria-describedby")).toBeNull();
  });

  it("bounds local branches in the command palette before the user types", () => {
    const branches = [
      { name: "main", current: true, upstream: "origin/main" },
      ...Array.from({ length: BRANCH_ROW_LIMIT + 5 }, (_, index) => ({ name: `topic-${index}`, current: false, upstream: null }))
    ];
    renderSwitcher({ input: createInput({ summary: createSummary({ branches }) }) });

    const localGroup = screen.getByRole("group", { name: "Branches" });
    expect(within(localGroup).getAllByRole("option")).toHaveLength(BRANCH_ROW_LIMIT);
    expect(within(localGroup).getByText("6 more local branches. Type to search.")).toBeTruthy();
    expect(document.getElementById(searchField().getAttribute("aria-describedby") ?? "")?.textContent).toBe("6 more local branches. Type to search.");
  });
});
