import {
  ArrowUpDown,
  Check,
  ChevronRight,
  Cloud,
  EyeOff,
  Folder,
  FolderGit2,
  FolderOpen,
  GitBranch,
  GitFork,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Info,
  ListChecks,
  Navigation,
  Play,
  Plus,
  RefreshCw,
  Search,
  Settings,
  SlidersHorizontal,
  Tag,
  TriangleAlert,
  type LucideIcon
} from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type ReactElement, type ReactNode } from "react";
import type { GitHubPullRequestAssociation } from "../shared/types";
import { getPullRequestVisualState, type PullRequestVisualState } from "./branchPullRequests";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { TooltipTarget } from "@/components/ui/tooltip";
import {
  filterBranchSwitcherSections,
  filterQuickSwitcherItems,
  getBranchSectionCounts,
  hasAnyBranchSwitcherMatch,
  type BranchSwitcherScope,
  type BranchSwitcherSort,
  type QuickSwitcherItem,
  type QuickSwitcherMode,
  type QuickSwitcherSection
} from "./quickSwitcherItems";
import { formatCompactRelativeUnix, formatShortElapsedMs } from "./relativeTime";
import { RecentRepositoryVcsIcon, RepoSyncStatusChips, SyncCountChips } from "./SyncCountChip";
import { WORKSPACE_VIEW_ICONS } from "./workspaceViews";

/** Marks the switcher's dialog so global shortcuts can tell it apart from other dialogs. */
export const QUICK_SWITCHER_ATTRIBUTE = "data-quick-switcher";

const PLACEHOLDERS: Readonly<Record<QuickSwitcherMode, string>> = {
  all: "Switch repository, branch or view…",
  branches: "Branches",
  upstream: "Change upstream"
};

export interface QuickSwitcherBranchFetchControl {
  canFetch: boolean;
  fetching: boolean;
  disabled: boolean;
  disabledReason?: string | undefined;
  lastFetchedAt: number | null;
  onFetch: () => void;
}

export interface QuickSwitcherProps {
  mode: QuickSwitcherMode;
  /** Unfiltered sections for the mode; the switcher filters them by the query. */
  sections: readonly QuickSwitcherSection[];
  query: string;
  onQueryChange: (query: string) => void;
  onSelect: (item: QuickSwitcherItem) => void;
  onClose: () => void;
  onModeChange: (mode: QuickSwitcherMode) => void;
  /** Opens a pull request from its reference on a branch row. The switcher stays open. */
  onOpenExternalUrl: (url: string) => void;
  /** Wraps a row in a context menu. Return the row unchanged for items without one. */
  renderItemContextMenu?: ((item: QuickSwitcherItem, row: ReactElement) => ReactNode) | undefined;
  /** Shown as an alert in upstream mode only. */
  upstreamError?: string | undefined;
  /** Recently visited local branch names for the open repository, most recent first. */
  recentBranches?: readonly string[] | undefined;
  /** Inline fetch control shown in branch mode when the repository supports fetching. */
  branchFetch?: QuickSwitcherBranchFetchControl | undefined;
  /** Pull requests to show on branch rows in branch mode, keyed by BranchItem value, most relevant first. */
  branchPullRequests?: ReadonlyMap<string, readonly GitHubPullRequestAssociation[]> | undefined;
  /** Reports the rendered items, so the caller can load details for those rows only. */
  onVisibleItemsChange?: ((items: readonly QuickSwitcherItem[]) => void) | undefined;
  /**
   * Moves focus after the switcher closed and dropped it. Returns whether it placed focus; otherwise focus returns to
   * the control that had it when the switcher opened.
   */
  restoreFocus?: (() => boolean) | undefined;
}

/**
 * The command palette that switches repositories, branches and views. It is presentational: the caller builds the
 * sections, owns the query and mode, and dispatches the chosen item. Mount it only while it is open.
 */
export function QuickSwitcher({
  mode,
  sections,
  query,
  onQueryChange,
  onSelect,
  onClose,
  onModeChange,
  onOpenExternalUrl,
  renderItemContextMenu,
  upstreamError,
  recentBranches,
  branchFetch,
  branchPullRequests,
  onVisibleItemsChange,
  restoreFocus
}: QuickSwitcherProps): ReactNode {
  const id = useId();
  const listId = `${id}-list`;
  const truncationId = `${id}-truncation`;
  const inputRef = useRef<HTMLInputElement>(null);
  // The control that had focus when the switcher opened, such as the header's branch pill. Mode changes keep it.
  const [opener] = useState(() => {
    const focused = document.activeElement;
    return focused instanceof HTMLElement && focused !== document.body ? focused : null;
  });
  const [activeId, setActiveId] = useState<string | null>(null);
  const [branchScope, setBranchScope] = useState<BranchSwitcherScope>("all");
  const [branchSort, setBranchSort] = useState<BranchSwitcherSort>("recent");
  const [showAllRemote, setShowAllRemote] = useState(false);
  const [showAllLocal, setShowAllLocal] = useState(false);

  useEffect(() => {
    setBranchScope("all");
    setShowAllRemote(false);
    setShowAllLocal(false);
    setActiveId(null);
  }, [mode]);

  const branchMode = mode === "branches";
  const branchCounts = useMemo(() => getBranchSectionCounts(sections), [sections]);
  const showRemoteScope = branchCounts.remote > 0 || Boolean(branchFetch?.canFetch);
  const effectiveBranchScope: BranchSwitcherScope = branchScope === "remote" && !showRemoteScope ? "all" : branchScope;

  const queryTokens = useMemo(
    () => query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean),
    [query]
  );

  const visibleSections = useMemo(
    () => branchMode
      ? filterBranchSwitcherSections(sections, query, {
          scope: effectiveBranchScope,
          sort: branchSort,
          recentBranches,
          showAllRemote,
          showAllLocal
        })
      : filterQuickSwitcherItems(sections, query),
    [branchMode, branchSort, effectiveBranchScope, query, recentBranches, sections, showAllLocal, showAllRemote]
  );
  const items = useMemo(() => visibleSections.flatMap((section) => section.items), [visibleSections]);
  useEffect(() => onVisibleItemsChange?.(items), [items, onVisibleItemsChange]);
  const optionIds = useMemo(() => new Map(items.map((item, index) => [item.id, `${listId}-option-${index}`])), [items, listId]);
  const searching = queryTokens.length > 0;
  const activeIndex = resolveActiveIndex(items, activeId, mode, searching);
  const activeItem = activeIndex >= 0 ? items[activeIndex] ?? null : null;
  const activeOptionId = activeItem ? optionIds.get(activeItem.id) : undefined;

  const branchActionItems = useMemo(() => {
    if (!branchMode) return { newBranch: null, manageBranches: null };
    const actionsSection = sections.find((section) => section.id === "branch-actions");
    const newBranch = actionsSection?.items.find((item) => item.kind === "branch-action" && item.payload.action === "new-branch") ?? null;
    const manageBranches = actionsSection?.items.find((item) => item.kind === "branch-action" && item.payload.action === "manage-branches") ?? null;
    return { newBranch, manageBranches };
  }, [branchMode, sections]);

  // Screen readers get the "N more" hints through the search field's description, outside the listbox. It is not a
  // live region: it changes on most keystrokes and would be announced twice alongside the description.
  const truncationSummary = useMemo(
    () => visibleSections
      .filter((section) => section.omittedCount && !section.omittedInPreview)
      .map((section) => describeOmittedBranches(section, searching))
      .join(" "),
    [searching, visibleSections]
  );

  const hasAllScopeMatches = useMemo(() => {
    if (!branchMode || !searching || effectiveBranchScope === "all" || items.length > 0) return false;
    return hasAnyBranchSwitcherMatch(sections, query);
  }, [branchMode, effectiveBranchScope, items.length, query, searching, sections]);

  useEffect(() => {
    if (!activeOptionId) return;
    document.getElementById(activeOptionId)?.scrollIntoView?.({ block: "nearest" });
  }, [activeOptionId]);

  const choose = (item: QuickSwitcherItem | null): void => {
    if (!item || item.disabled) return;
    onSelect(item);
  };

  const move = (target: number): void => {
    const item = items[Math.max(0, Math.min(items.length - 1, target))];
    if (item) setActiveId(item.id);
  };

  const selectScope = (nextScope: BranchSwitcherScope): void => {
    setBranchScope(nextScope);
    setShowAllRemote(false);
    setShowAllLocal(false);
    setActiveId(null);
    inputRef.current?.focus();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab" && branchMode) {
      event.preventDefault();
      const scopes: BranchSwitcherScope[] = showRemoteScope ? ["all", "local", "remote"] : ["all", "local"];
      const currentIdx = scopes.indexOf(effectiveBranchScope);
      const delta = event.shiftKey ? -1 : 1;
      const nextScope = scopes[(currentIdx + delta + scopes.length) % scopes.length] ?? "all";
      setBranchScope(nextScope);
      setShowAllRemote(false);
      setShowAllLocal(false);
      setActiveId(null);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (!items.length) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      move((Math.max(0, activeIndex) + delta + items.length) % items.length);
    } else if (event.key === "Home" || event.key === "End") {
      // Home and End move the caret while the query has text, like any search field.
      if (searching) return;
      event.preventDefault();
      move(event.key === "Home" ? 0 : items.length - 1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(activeItem);
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      openActiveContextMenu();
    }
  };

  const openActiveContextMenu = (): void => {
    const row = activeOptionId ? document.getElementById(activeOptionId) : null;
    if (!row) return;
    const bounds = row.getBoundingClientRect();
    row.dispatchEvent(new MouseEvent("contextmenu", {
      bubbles: true,
      cancelable: true,
      clientX: bounds.left + Math.min(32, bounds.width / 2),
      clientY: bounds.bottom
    }));
  };

  const fetchedLabel = branchFetch?.lastFetchedAt ? formatShortElapsedMs(branchFetch.lastFetchedAt) : "";
  const createBranchFromQuery = (): void => {
    const newBranch = branchActionItems.newBranch;
    if (!newBranch || newBranch.disabled || newBranch.kind !== "branch-action") return;
    onSelect({
      ...newBranch,
      payload: { action: "new-branch", initialName: query.trim() }
    });
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent
        {...{ [QUICK_SWITCHER_ATTRIBUTE]: "" }}
        className="quick-switcher"
        showCloseButton={false}
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          // The switcher has no trigger, so Radix would leave focus on the document body.
          event.preventDefault();
          // A dialog or view opened from the switcher may already hold focus; only recover focus that was dropped.
          const focused = document.activeElement;
          if (focused && focused !== document.body && focused.isConnected) return;
          if (restoreFocus?.()) return;
          if (!opener?.isConnected) return;
          // Focusing a tab selects it, so an opener tab that is no longer selected hands focus to the selected tab.
          if (opener.getAttribute("role") === "tab" && opener.getAttribute("aria-selected") !== "true") {
            opener.closest('[role="tablist"]')?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
            return;
          }
          opener.focus();
        }}
        onEscapeKeyDown={(event) => {
          if (mode === "upstream") {
            event.preventDefault();
            onModeChange("branches");
          }
        }}
      >
        <DialogTitle className="sr-only">Quick switcher</DialogTitle>
        <div className="quick-switcher-search">
          <Search aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label={PLACEHOLDERS[mode]}
            aria-autocomplete="list"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={activeOptionId}
            aria-describedby={truncationSummary ? truncationId : undefined}
            placeholder={PLACEHOLDERS[mode]}
            value={query}
            autoComplete="off"
            spellCheck={false}
            onChange={(event) => {
              onQueryChange(event.currentTarget.value);
              setShowAllRemote(false);
              setShowAllLocal(false);
              setActiveId(null);
            }}
            onKeyDown={handleKeyDown}
          />
          <button type="button" className="quick-switcher-kbd" aria-label="Close quick switcher" onClick={onClose}>
            <kbd>Esc</kbd>
          </button>
        </div>
        {branchMode ? (
          <div className="quick-switcher-toolbar" role="toolbar" aria-label="Branch filters">
            <div className="quick-switcher-scope-group">
              <button
                type="button"
                className="quick-switcher-scope-btn"
                aria-pressed={effectiveBranchScope === "all"}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectScope("all")}
              >
                <span>All</span>
                <span className="quick-switcher-scope-count">{branchCounts.total}</span>
              </button>
              <button
                type="button"
                className="quick-switcher-scope-btn"
                aria-pressed={effectiveBranchScope === "local"}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectScope("local")}
              >
                <span>Local</span>
                <span className="quick-switcher-scope-count">{branchCounts.local}</span>
              </button>
              {showRemoteScope ? (
                <button
                  type="button"
                  className="quick-switcher-scope-btn"
                  aria-pressed={effectiveBranchScope === "remote"}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => selectScope("remote")}
                >
                  <span>Remote</span>
                  <span className="quick-switcher-scope-count">{branchCounts.remote}</span>
                </button>
              ) : null}
            </div>
            <div className="quick-switcher-toolbar-actions">
              <button
                type="button"
                className="quick-switcher-tool-btn"
                aria-label={branchSort === "recent" ? "Sort branches alphabetically" : "Sort branches by recent activity"}
                title={branchSort === "recent" ? "Sorted by recent activity. Click to sort A–Z." : "Sorted A–Z. Click to sort by recent activity."}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setBranchSort((current) => current === "recent" ? "name" : "recent");
                  setActiveId(null);
                  inputRef.current?.focus();
                }}
              >
                <ArrowUpDown aria-hidden="true" />
                <span>{branchSort === "recent" ? "Recent" : "A–Z"}</span>
              </button>
              {branchFetch?.canFetch ? (
                <button
                  type="button"
                  className="quick-switcher-tool-btn"
                  data-fetching={branchFetch.fetching ? "true" : undefined}
                  disabled={branchFetch.disabled || branchFetch.fetching}
                  title={branchFetch.disabledReason ?? (fetchedLabel ? `Last fetched ${fetchedLabel}` : "Fetch remote branches")}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    branchFetch.onFetch();
                    inputRef.current?.focus();
                  }}
                >
                  <RefreshCw className={branchFetch.fetching ? "quick-switcher-spin" : undefined} aria-hidden="true" />
                  <span>{branchFetch.fetching ? "Fetching…" : fetchedLabel ? `Fetch · ${fetchedLabel}` : "Fetch"}</span>
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
        {mode === "upstream" && upstreamError ? <p className="quick-switcher-error" role="alert">{upstreamError}</p> : null}
        <div id={listId} className="quick-switcher-list" role="listbox" aria-label="Quick switcher results">
          {visibleSections.map((section) => {
            const labelId = `${id}-section-${section.key}`;
            // A collapsible repository group starts with its own heading row.
            const headingItem = section.items[0]?.kind === "repository-group";
            return (
              <div
                key={section.key}
                className="quick-switcher-section"
                role="group"
                {...(headingItem ? { "aria-label": section.label } : { "aria-labelledby": labelId })}
              >
                {headingItem ? null : (
                  <div className="quick-switcher-section-header">
                    <div id={labelId} className="quick-switcher-section-label">{section.label}</div>
                    {section.note ? <span className="quick-switcher-section-note" aria-hidden="true">{section.note}</span> : null}
                  </div>
                )}
                {section.items.map((item) => {
                  const row = renderOption({
                    id: optionIds.get(item.id) ?? item.id,
                    item,
                    active: item.id === activeItem?.id,
                    queryTokens,
                    pullRequests: branchMode && item.kind === "branch" ? branchPullRequests?.get(item.payload.item.value) : undefined,
                    onActivate: () => setActiveId(item.id),
                    onChoose: () => choose(item),
                    onOpenExternalUrl
                  });
                  return <Fragment key={item.id}>{renderItemContextMenu ? renderItemContextMenu(item, row) : row}</Fragment>;
                })}
                {section.omittedCount ? (
                  section.omittedInPreview ? (
                    <div className="quick-switcher-more" role="none">
                      <button
                        type="button"
                        className="quick-switcher-more-btn"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => selectScope("remote")}
                      >
                        Show all {branchCounts.remote} remote branches →
                      </button>
                    </div>
                  ) : (
                    <div className="quick-switcher-more" role="none">
                      <span aria-hidden="true">{describeOmittedBranches(section, searching)}</span>
                      {branchMode ? (
                        <button
                          type="button"
                          className="quick-switcher-more-btn"
                          onMouseDown={(event) => event.preventDefault()}
                          onClick={() => {
                            if (section.id === "branches-local") setShowAllLocal(true);
                            else setShowAllRemote(true);
                            inputRef.current?.focus();
                          }}
                        >
                          Show all
                        </button>
                      ) : null}
                    </div>
                  )
                ) : null}
              </div>
            );
          })}
          {items.length === 0 ? (
            <div className="quick-switcher-empty" role="none">
              <p>
                {searching
                  ? effectiveBranchScope !== "all" && branchMode
                    ? `No matching ${effectiveBranchScope} branches.`
                    : "No matches."
                  : effectiveBranchScope === "remote" && branchMode
                    ? "No unchecked-out remote branches."
                    : "Nothing to show."}
              </p>
              {branchMode ? (
                <div className="quick-switcher-empty-actions">
                  {hasAllScopeMatches ? (
                    <button
                      type="button"
                      className="quick-switcher-empty-btn"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => selectScope("all")}
                    >
                      Search all branches
                    </button>
                  ) : null}
                  {searching && branchActionItems.newBranch && !branchActionItems.newBranch.disabled ? (
                    <button
                      type="button"
                      className="quick-switcher-empty-btn"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={createBranchFromQuery}
                    >
                      <Plus aria-hidden="true" />
                      <span>Create branch “{query.trim()}”…</span>
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </div>
        <p id={truncationId} className="sr-only">{truncationSummary}</p>
        {branchMode && (branchActionItems.newBranch || branchActionItems.manageBranches) ? (
          <div className="quick-switcher-footer">
            <div className="quick-switcher-footer-actions">
              {branchActionItems.newBranch ? (
                <button
                  type="button"
                  className="quick-switcher-footer-btn"
                  disabled={branchActionItems.newBranch.disabled}
                  title={branchActionItems.newBranch.disabledReason}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(branchActionItems.newBranch)}
                >
                  <Plus aria-hidden="true" />
                  <span>New branch</span>
                </button>
              ) : null}
              {branchActionItems.manageBranches ? (
                <button
                  type="button"
                  className="quick-switcher-footer-btn"
                  disabled={branchActionItems.manageBranches.disabled}
                  title={branchActionItems.manageBranches.disabledReason}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => choose(branchActionItems.manageBranches)}
                >
                  <SlidersHorizontal aria-hidden="true" />
                  <span>Manage…</span>
                </button>
              ) : null}
            </div>
            <div className="quick-switcher-footer-hints" aria-hidden="true">
              <span><kbd>Tab</kbd> scope</span>
              <span><kbd>↵</kbd> switch</span>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

/** The "N more" hint for a capped branch section. */
function describeOmittedBranches(section: QuickSwitcherSection, searching: boolean): string {
  const count = section.omittedCount ?? 0;
  const kind = section.id === "branches-local" ? "local" : "remote";
  const noun = count === 1 ? "branch" : "branches";
  return searching
    ? `${count} more matching ${kind} ${noun}. Refine your search.`
    : `${count} more ${kind} ${noun}. Type to search.`;
}

/** Builds a row as a plain element so a context menu trigger can merge its props into it. */
function renderOption({ id, item, active, queryTokens, pullRequests, onActivate, onChoose, onOpenExternalUrl }: {
  id: string;
  item: QuickSwitcherItem;
  active: boolean;
  queryTokens: readonly string[];
  pullRequests: readonly GitHubPullRequestAssociation[] | undefined;
  onActivate: () => void;
  onChoose: () => void;
  onOpenExternalUrl: (url: string) => void;
}): ReactElement {
  if (item.kind === "repository-group") {
    const { collapsed, count, ahead, behind } = item.payload;
    return (
      <div
        id={id}
        role="option"
        aria-label={item.label}
        aria-selected={active}
        data-kind={item.kind}
        data-collapsed={collapsed ? "true" : undefined}
        className="quick-switcher-option quick-switcher-group-heading"
        onMouseMove={() => { if (!active) onActivate(); }}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onChoose}
      >
        <ChevronRight className="quick-switcher-group-chevron" aria-hidden="true" />
        <span className="quick-switcher-group-name">{item.title}</span>
        <span className="quick-switcher-group-count">{count}</span>
        {collapsed ? <SyncCountChips ahead={ahead} behind={behind} /> : null}
      </div>
    );
  }
  const Icon = getItemIcon(item);
  const repository = item.kind === "repository" || item.kind === "repair" ? item.payload : null;
  const branch = item.kind === "branch" ? item.payload.item : null;
  const kbd = item.kbd ? formatKbd(item.kbd) : null;
  const showReason = active && item.disabled && item.disabledReason;
  const lastCommitAt = branch
    ? (branch.kind === "local" ? branch.branch.lastCommitAt : branch.remoteBranch.lastCommitAt)
    : undefined;
  const branchAge = lastCommitAt ? formatCompactRelativeUnix(lastCommitAt) : "";
  const isRemoteBranch = branch?.kind === "remote";
  const isCurrentBranch = Boolean(branch && item.current);
  const groupTag = repository && !repository.worktree ? repository.groupTag : "";
  const label = groupTag ? `${item.label}, in ${groupTag}` : item.label;

  return (
    <div
      id={id}
      role="option"
      aria-label={pullRequests?.length ? `${label}, ${pullRequests.map(describePullRequest).join(", ")}` : label}
      aria-selected={active}
      aria-disabled={item.disabled ? "true" : undefined}
      aria-current={item.current || item.selected ? "true" : undefined}
      aria-keyshortcuts={item.kbd ? toAriaKeyShortcuts(item.kbd) : undefined}
      data-depth={item.depth ?? 0}
      data-kind={item.kind}
      data-remote-branch={isRemoteBranch ? "true" : undefined}
      className="quick-switcher-option"
      title={item.disabled ? item.disabledReason : undefined}
      onMouseMove={() => { if (!active) onActivate(); }}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onChoose}
    >
      <span className="quick-switcher-option-icon" aria-hidden="true">
        {repository?.vcsKind && item.kind === "repository" && !repository.worktree
          ? <RecentRepositoryVcsIcon kind={repository.vcsKind} />
          : <Icon />}
      </span>
      <span className="quick-switcher-option-copy">
        <span className="quick-switcher-option-title">
          {branch ? renderBranchTitle(item.title, queryTokens) : item.title}
        </span>
        {repository?.labelDetail && !repository.worktree ? <span className="quick-switcher-option-label-detail">{repository.labelDetail}</span> : null}
        {item.detail ? (
          isCurrentBranch || isRemoteBranch ? (
            <span className={`quick-switcher-option-chip ${isCurrentBranch ? "quick-switcher-option-chip-current" : "quick-switcher-option-chip-remote"}`}>
              {item.detail}
            </span>
          ) : (
            <span className="quick-switcher-option-detail">{item.detail}</span>
          )
        ) : null}
        {repository?.hidden ? <EyeOff className="quick-switcher-option-hidden" aria-hidden="true" /> : null}
      </span>
      {groupTag ? <span className="quick-switcher-option-meta quick-switcher-option-group">{groupTag}</span> : null}
      {repository ? <RepoSyncStatusChips status={repository.syncStatus} /> : null}
      {showReason ? <span className="quick-switcher-option-reason">{item.disabledReason}</span> : null}
      {item.meta && !showReason ? <span className="quick-switcher-option-meta">{item.meta}</span> : null}
      {pullRequests?.length && !showReason ? renderPullRequestChip(pullRequests, onOpenExternalUrl) : null}
      {branchAge && !showReason ? <span className="quick-switcher-option-age" aria-hidden="true">{branchAge}</span> : null}
      {item.selected ? <Check className="quick-switcher-option-check" aria-hidden="true" /> : null}
      {kbd ? <kbd className="quick-switcher-option-kbd" aria-hidden="true">{kbd}</kbd> : null}
    </div>
  );
}

const PULL_REQUEST_ICONS: Readonly<Record<PullRequestVisualState, LucideIcon>> = {
  open: GitPullRequest,
  draft: GitPullRequestDraft,
  merged: GitMerge,
  closed: GitPullRequestClosed
};

function describePullRequest(pullRequest: GitHubPullRequestAssociation): string {
  return `pull request #${pullRequest.number} ${getPullRequestVisualState(pullRequest)}`;
}

/** Opens the pull request without choosing the branch row, which also receives clicks from the portaled tooltip. */
function PullRequestLink({ url, onOpenExternalUrl, ...props }: Omit<ComponentProps<"a">, "href" | "onClick" | "tabIndex"> & {
  url: string;
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  return (
    <a
      {...props}
      href={url}
      tabIndex={-1}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpenExternalUrl(url);
      }}
    />
  );
}

/** Links the most relevant pull request and counts the others. The tooltip links all of them with their titles. */
function renderPullRequestChip(pullRequests: readonly GitHubPullRequestAssociation[], onOpenExternalUrl: (url: string) => void): ReactNode {
  const [pullRequest] = pullRequests;
  if (!pullRequest) return null;
  const state = getPullRequestVisualState(pullRequest);
  const Icon = PULL_REQUEST_ICONS[state];
  return (
    <TooltipTarget content={<PullRequestTooltip pullRequests={pullRequests} onOpenExternalUrl={onOpenExternalUrl} />}>
      <span className="quick-switcher-option-pr" aria-hidden="true">
        <PullRequestLink className="quick-switcher-pr-state" data-pr-state={state} url={pullRequest.url} onOpenExternalUrl={onOpenExternalUrl}><Icon />#{pullRequest.number}</PullRequestLink>
        {pullRequests.length > 1 ? <span className="quick-switcher-option-pr-more">+{pullRequests.length - 1}</span> : null}
      </span>
    </TooltipTarget>
  );
}

function PullRequestTooltip({ pullRequests, onOpenExternalUrl }: {
  pullRequests: readonly GitHubPullRequestAssociation[];
  onOpenExternalUrl: (url: string) => void;
}): ReactNode {
  return (
    <span className="quick-switcher-pr-tooltip">
      {pullRequests.map((pullRequest) => {
        const state = getPullRequestVisualState(pullRequest);
        const Icon = PULL_REQUEST_ICONS[state];
        return (
          <PullRequestLink key={pullRequest.number} className="quick-switcher-pr-tooltip-row" url={pullRequest.url} onOpenExternalUrl={onOpenExternalUrl}>
            <span className="quick-switcher-pr-state" data-pr-state={state}><Icon aria-hidden="true" />#{pullRequest.number}</span>
            <span>{pullRequest.title} <span className="quick-switcher-pr-tooltip-state">{state}</span></span>
          </PullRequestLink>
        );
      })}
    </span>
  );
}

function renderBranchTitle(title: string, queryTokens: readonly string[]): ReactNode {
  const slashIndex = title.lastIndexOf("/");
  if (slashIndex > 0 && slashIndex < title.length - 1) {
    const prefix = title.slice(0, slashIndex + 1);
    const leaf = title.slice(slashIndex + 1);
    return (
      <>
        <span className="quick-switcher-branch-prefix">{highlightMatches(prefix, queryTokens)}</span>
        {highlightMatches(leaf, queryTokens)}
      </>
    );
  }
  return highlightMatches(title, queryTokens);
}

function highlightMatches(text: string, tokens: readonly string[]): ReactNode {
  if (!tokens.length || !text) return text;
  const escaped = tokens
    .map((token) => token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .filter(Boolean);
  if (!escaped.length) return text;
  const pattern = new RegExp(`(${escaped.join("|")})`, "ig");
  const parts = text.split(pattern);
  if (parts.length === 1) return text;
  return parts.map((part, index) => (
    index % 2 === 1
      ? <mark key={index} className="quick-switcher-match">{part}</mark>
      : <Fragment key={index}>{part}</Fragment>
  ));
}

/**
 * The active row keeps its id across data refreshes. Without one, the switcher starts on the chosen upstream, on the
 * current branch in branch mode, or on the first row.
 */
function resolveActiveIndex(items: readonly QuickSwitcherItem[], activeId: string | null, mode: QuickSwitcherMode, searching: boolean): number {
  if (!items.length) return -1;
  if (activeId !== null) {
    const index = items.findIndex((item) => item.id === activeId);
    if (index >= 0) return index;
  }
  if (!searching) {
    const selected = items.findIndex((item) => item.selected);
    if (selected >= 0) return selected;
    if (mode === "branches") {
      const current = items.findIndex((item) => item.current && item.kind === "branch");
      if (current >= 0) return current;
    }
    // Enter right after opening must not collapse or expand a leading group, so start on a repository.
    if (items[0]?.kind === "repository-group") {
      const repository = items.findIndex((item) => item.kind === "repository" || item.kind === "repair");
      return repository >= 0 ? repository : Math.max(0, items.findIndex((item) => item.kind !== "repository-group"));
    }
  }
  return 0;
}

const BRANCH_ACTION_ICONS: Readonly<Record<string, LucideIcon>> = {
  "new-branch": Plus,
  merge: GitMerge,
  rebase: GitFork,
  "checkout-tag": Tag,
  "add-worktree": FolderGit2,
  "manage-branches": SlidersHorizontal,
  "change-upstream": Cloud
};

function getItemIcon(item: QuickSwitcherItem): LucideIcon {
  switch (item.kind) {
    case "repository":
      return item.payload.worktree ? GitBranch : Folder;
    case "repair":
      return TriangleAlert;
    case "add-repository":
      return Plus;
    case "toggle-hidden-repositories":
      return EyeOff;
    case "organize-repositories":
      return ListChecks;
    case "branch":
      return item.payload.item.icon === "remote" ? Cloud : item.payload.item.icon === "worktree" ? FolderOpen : GitBranch;
    case "branch-action":
      return BRANCH_ACTION_ICONS[item.payload.action] ?? GitBranch;
    case "upstream":
      return item.payload.upstream ? GitBranch : Cloud;
    case "open-remote":
    case "manage-remotes":
    case "remote":
      return Cloud;
    case "repository-action":
      return Play;
    case "notice":
      return Info;
    case "view":
      return WORKSPACE_VIEW_ICONS[item.payload.view];
    case "settings":
    case "repository-settings":
      return Settings;
    case "navigate":
      return Navigation;
    default:
      return SlidersHorizontal;
  }
}

const IS_MAC = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);

function formatKbd(kbd: string): string {
  return IS_MAC ? kbd.replace(/^Ctrl /, "⌘ ").replace(/^Alt /, "⌥ ") : kbd;
}

const ARIA_KEY_NAMES: Readonly<Record<string, string>> = { Ctrl: "Control", "←": "ArrowLeft", "→": "ArrowRight" };

/** "Ctrl B" → "Control+B"; "Alt ←" → "Alt+ArrowLeft". */
export function toAriaKeyShortcuts(kbd: string): string {
  return kbd.split(" ").filter(Boolean).map((part) => ARIA_KEY_NAMES[part] ?? part).join("+");
}
