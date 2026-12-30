import type {
  AppUpdateState,
  GitActionsConfig,
  GitConfiguredAction,
  GitHubPullRequestAssociation,
  GitWorktree,
  RepoSummary,
  RepoSyncStatus,
  RepositoryGroup,
  VcsKind
} from "../shared/types";
import { getRepositoryWebUrl } from "../shared/remoteWebUrl";
import { isWorktreeMissing } from "../shared/worktree";
import type { ActivityLogAttention } from "./activityLogStore";
import { getAppUpdateButtonLabel, resolveAppUpdateAction, type AppUpdateAction } from "./AppUpdateControl";
import {
  REPOSITORY_UNAVAILABLE_REASON,
  buildBranchItems,
  buildUpstreamItems,
  getOperationBlockedReason,
  getUpstreamDisabledReason,
  resolveBranchChoice,
  type BranchChoice,
  type BranchItem
} from "./branchOptions";
import { buildConfiguredActionMenu, type ConfiguredActionMenuEntry } from "./configuredActionMenu";
import {
  formatCommitCountLabel,
  formatPullRequestAssociationState,
  getPushRemotes,
  shouldShowCreatePullRequest
} from "./remoteActions";
import {
  organizeRepositories,
  repositoryLabels,
  repositoryName,
  repositoryPreference,
  type RepositoryOrganization,
  type RepositoryProject
} from "./repositoryOrganization";
import { rankMatches, scoreReferenceMatch } from "./referenceMatch";
import { getRepoPathKey } from "./repositorySnapshotCache";
import { formatRepoSyncStatusDescription } from "./SyncCountChip";
import type { WorkspaceView } from "./useWorkspaceNavigation";
import { WORKSPACE_VIEW_LABELS, type GuestView } from "./workspaceViews";

/** 'all' opens from Ctrl+K, ⋯ and the repository name; 'branches' from the branch pill; 'upstream' from "Change upstream…". */
export type QuickSwitcherMode = "all" | "branches" | "upstream";

export type QuickSwitcherSectionId =
  | "repositories"
  | "branches-recent"
  | "branches-local"
  | "branches-remote"
  | "branch-actions"
  | "upstream"
  | "remotes"
  | "repository-actions"
  | "go-to"
  | "commands";

export type BranchSwitcherScope = "all" | "local" | "remote";
export type BranchSwitcherSort = "recent" | "name";

/**
 * Most rows a branch section renders before it reports the rest as "N more". The command palette caps its local and
 * remote branch sections with and without a query, ranking matches first while searching. The branch pill caps
 * remote branches, and local branches while searching, and offers Show all.
 */
export const BRANCH_ROW_LIMIT = 100;
/** Minimum number of local branches before branch mode separates a top Recent group. */
export const RECENT_BRANCH_GROUP_THRESHOLD = 6;
/** Maximum branches shown in the top Recent group (including the current branch). */
export const RECENT_BRANCH_GROUP_LIMIT = 4;
/** Remote branches previewed above the full local list in 'all' scope when local branches are numerous. */
export const ALL_SCOPE_REMOTE_PREVIEW_LIMIT = 4;

export type BranchAction =
  | "new-branch"
  | "merge"
  | "rebase"
  | "checkout-tag"
  | "add-worktree"
  | "manage-branches"
  | "change-upstream";

export interface RepositoryRowPayload {
  /** The workspace path to open: the group's last-used worktree, the worktree or the saved repository. */
  path: string;
  /** The path the row's context menu acts on: the group anchor, the worktree or the saved repository. */
  menuPath: string;
  group: RepositoryGroup | null;
  worktree: GitWorktree | null;
  displayName: string;
  /** Parent folders that tell repositories with the same name apart (from repositoryLabels). */
  labelDetail: string;
  syncStatus: RepoSyncStatus | null;
  vcsKind: VcsKind | null;
  hidden: boolean;
  /** The id of the repository group this repository is filed in, or an empty string. */
  projectId: string;
  /** The repository group's name, shown on the row while a query hides the group headings. */
  groupTag: string;
}

/** The heading of a repository group in the switcher. Choosing it collapses or expands the group. */
export interface RepositoryGroupHeadingPayload {
  projectId: string;
  collapsed: boolean;
  count: number;
  /** Commits ahead and behind summed over the group's repositories and worktrees, shown while the group is collapsed. */
  ahead: number;
  behind: number;
}

export interface RepositoryRepairPayload extends RepositoryRowPayload {
  /**
   * The saved repository to repair or remove: the group anchor or the saved repository, never a linked worktree.
   * Saved repositories are keyed by their anchor, so the repair must target it.
   */
  path: string;
  /** Why Githead cannot open the repository. */
  reason: string;
}

/** The payload each item kind carries for the switcher to dispatch. */
export interface QuickSwitcherPayloads {
  repository: RepositoryRowPayload;
  repair: RepositoryRepairPayload;
  "repository-group": RepositoryGroupHeadingPayload;
  "add-repository": null;
  "toggle-hidden-repositories": { showHidden: boolean };
  "organize-repositories": null;
  branch: { item: BranchItem; choice: BranchChoice | null };
  "branch-action": { action: BranchAction; initialName?: string | undefined };
  upstream: { upstream: string | null };
  "open-remote": { url: string | null };
  "manage-remotes": null;
  remote: { name: string };
  "repository-action": { action: GitConfiguredAction };
  notice: null;
  view: { view: GuestView };
  settings: "about" | null;
  "open-pull-request": { pullRequest: GitHubPullRequestAssociation };
  "create-pull-request": null;
  "repository-settings": { path: string };
  "app-update": { action: Exclude<AppUpdateAction, "none"> };
  "performance-diagnostics": null;
  navigate: { direction: "back" | "forward" };
  "manage-repository-actions": null;
  "push-to-branch": null;
}

export type QuickSwitcherItemKind = keyof QuickSwitcherPayloads;

interface QuickSwitcherItemFields {
  /** Unique across all sections. */
  id: string;
  section: QuickSwitcherSectionId;
  /** The option's accessible name. It contains the visible title. */
  label: string;
  /** The visible primary text. */
  title: string;
  /** Secondary text after the title, such as a path, an upstream or a command. */
  detail?: string | undefined;
  /** A short right-aligned hint, such as "current", "Run" or a count. */
  meta?: string | undefined;
  /** A keyboard shortcut hint, such as "Ctrl B". */
  kbd?: string | undefined;
  disabled?: boolean | undefined;
  disabledReason?: string | undefined;
  /** Marks the open repository, worktree, branch or view (aria-current). */
  current?: boolean | undefined;
  /** Marks the chosen value of a picker, such as the current upstream. */
  selected?: boolean | undefined;
  /** 1 for worktree rows nested under their repository. */
  depth?: number | undefined;
  /** Extra search terms. */
  keywords: string[];
}

export type QuickSwitcherItem = {
  [K in QuickSwitcherItemKind]: QuickSwitcherItemFields & { kind: K; payload: QuickSwitcherPayloads[K] };
}[QuickSwitcherItemKind];

export interface QuickSwitcherSection {
  id: QuickSwitcherSectionId;
  /** Unique key; equals the id except for upstream groups, keyed by remote, and repository groups, keyed by group. */
  key: string;
  /** The visible section heading. */
  label: string;
  /** Optional subtle right-aligned note on the section heading. */
  note?: string | undefined;
  items: QuickSwitcherItem[];
  /** Rows left out until the user types a query or switches scope (remote branches only). */
  omittedCount?: number;
  /** When true, omitted remote rows can be revealed by switching to the Remote scope. */
  omittedInPreview?: boolean;
}

export interface RepositoryItemsInput {
  /** The open repository or worktree path, or an empty string. */
  repoPath: string;
  /** Saved repositories in their saved order. */
  repoRecents: readonly string[];
  repositoryGroups: readonly RepositoryGroup[];
  organization: RepositoryOrganization;
  repoSyncStatuses: Readonly<Record<string, RepoSyncStatus>>;
  showHidden: boolean;
  /** True while the query is not empty. Hidden repositories are then searchable. */
  searching: boolean;
  /** True while an operation runs. Pass isOperationRunning only; an unfinished merge or rebase comes from the summary. */
  running: boolean;
  /** The open repository's summary. Its unfinished merge, rebase, cherry-pick or revert blocks switching. */
  summary: Pick<RepoSummary, "operationState"> | null;
}

export interface BranchSectionInput {
  repoPath: string;
  /** Tells which worktrees lost their folder. */
  repositoryGroups?: readonly RepositoryGroup[];
  summary: RepoSummary | null;
  /** True while an operation runs. An unfinished merge or rebase comes from summary.operationState. */
  running: boolean;
  /** Recently visited branch names for this repository, most recent first. */
  recentBranches?: readonly string[] | undefined;
}

export interface GoToInput {
  summary: RepoSummary | null;
  stashCount: number;
  /** The compact open pull request count (formatCompactCount), or null while unknown. */
  pullRequestCount: string | null;
  /** The compact open issue count (formatCompactCount), or null while unknown. */
  issueCount: string | null;
  /** The activity log attention, already "none" while the activity log is open. */
  activityAttention: ActivityLogAttention;
  activeView: WorkspaceView;
}

export interface CommandInput {
  repoPath: string;
  summary: RepoSummary | null;
  /** True while an operation runs. An unfinished merge or rebase comes from summary.operationState. */
  running: boolean;
  branchPullRequests: readonly GitHubPullRequestAssociation[];
  hasPullRequestData: boolean;
  appUpdate: AppUpdateState;
  canGoBack: boolean;
  canGoForward: boolean;
}

export type QuickSwitcherInput = RepositoryItemsInput & BranchSectionInput & GoToInput & CommandInput;

const ADD_REPOSITORY_KBD = "Ctrl O";
const NEW_BRANCH_KBD = "Ctrl B";
const SETTINGS_KBD = "Ctrl ,";
const GO_BACK_KBD = "Alt ←";
const GO_FORWARD_KBD = "Alt →";

/**
 * Builds the repository rows as one flat list: saved repositories with pinned ones first. A
 * repository with more than one worktree lists its worktrees under it. Rows of unavailable repositories repair them.
 */
export function buildRepositoryItems({
  repoPath,
  repoRecents,
  repositoryGroups,
  organization,
  repoSyncStatuses,
  showHidden,
  searching,
  running,
  summary
}: RepositoryItemsInput): QuickSwitcherItem[] {
  const paths = [...repoRecents];
  const sections = organizeRepositories(paths, [...repositoryGroups], organization, "", showHidden || searching, repoPath);
  const pinnedPaths = sections.find((section) => section.id === "pinned")?.paths ?? [];
  const pinnedKeys = new Set(pinnedPaths.map(getRepoPathKey));
  const visibleKeys = new Set(sections.flatMap((section) => section.paths).map(getRepoPathKey));
  const orderedPaths = [
    ...pinnedPaths,
    ...paths.filter((path) => visibleKeys.has(getRepoPathKey(path)) && !pinnedKeys.has(getRepoPathKey(path)))
  ];
  const labels = repositoryLabels(paths, organization);
  const groupsByPath = new Map(repositoryGroups.map((group) => [getRepoPathKey(group.anchorPath), group]));
  const blockedReason = getOperationBlockedReason({ running, operationState: summary?.operationState ?? null }) ?? undefined;
  const blocked = blockedReason !== undefined;
  const items: QuickSwitcherItem[] = [];
  const projectNames = new Map(organization.projects.map((project) => [project.id, project.name]));

  for (const path of orderedPaths) {
    const key = getRepoPathKey(path);
    const preference = repositoryPreference(organization, path);
    const label = labels.get(key);
    const group = groupsByPath.get(key) ?? null;
    const anchorPath = group?.anchorPath ?? path;
    const syncStatus = repoSyncStatuses[getRepoPathKey(anchorPath)] ?? null;
    const projectName = projectNames.get(preference.projectId) ?? "";
    const groupTag = searching ? projectName : "";
    const base: RepositoryRowPayload = {
      path: group?.lastUsedPath ?? path,
      menuPath: anchorPath,
      group,
      worktree: null,
      displayName: label?.name ?? repositoryName(anchorPath),
      labelDetail: label?.detail ?? "",
      syncStatus,
      vcsKind: group?.kind ?? (syncStatus?.isValid ? syncStatus.kind : null),
      hidden: preference.hidden,
      projectId: projectName ? preference.projectId : "",
      groupTag
    };
    const keywords = [
      anchorPath,
      base.displayName,
      preference.alias,
      base.labelDetail,
      projectName,
      ...(group?.worktrees.flatMap((worktree) => [worktree.path, worktree.branch ?? ""]) ?? [])
    ].filter(Boolean);
    const unavailableReason = group
      ? (syncStatus?.isValid === false ? syncStatus.error : "") || group.error
      : syncStatus?.isValid === false ? syncStatus.error : "";

    if (unavailableReason) {
      items.push({
        id: `repair:${key}`,
        section: "repositories",
        kind: "repair",
        label: `Repair repository location for ${anchorPath}`,
        title: base.displayName,
        detail: anchorPath,
        meta: "Unavailable",
        current: Boolean(repoPath) && (isSamePath(base.path, repoPath) || isSamePath(anchorPath, repoPath)),
        disabled: blocked,
        disabledReason: blockedReason,
        keywords: [...keywords, unavailableReason],
        payload: { ...base, path: anchorPath, reason: unavailableReason }
      });
    } else {
      const navigationWorktree = group?.worktrees.find((worktree) => isSamePath(worktree.path, group.lastUsedPath));
      const navigationUnavailable = Boolean(navigationWorktree && (navigationWorktree.isBare || isWorktreeMissing(navigationWorktree)));
      const current = Boolean(repoPath) && isSamePath(base.path, repoPath);
      const syncDescription = formatRepoSyncStatusDescription(syncStatus);
      items.push({
        id: `repository:${key}`,
        section: "repositories",
        kind: "repository",
        label: syncDescription ? `Switch to ${anchorPath}, ${syncDescription}` : `Switch to ${anchorPath}`,
        title: base.displayName,
        detail: anchorPath,
        meta: current ? "current" : undefined,
        current,
        disabled: blocked || navigationUnavailable,
        disabledReason: blockedReason ?? (navigationUnavailable ? "The last used worktree is unavailable." : undefined),
        keywords,
        payload: base
      });
    }

    if (group && group.worktrees.length > 1) {
      for (const worktree of group.worktrees) {
        items.push(buildWorktreeItem(worktree, base, repoPath, repoSyncStatuses, blockedReason));
      }
    }
  }

  const hiddenCount = paths.filter((path) => repositoryPreference(organization, path).hidden).length;
  items.push({
    id: "repositories:add",
    section: "repositories",
    kind: "add-repository",
    label: "Add or clone repository…",
    title: "Add or clone repository…",
    kbd: ADD_REPOSITORY_KBD,
    disabled: blocked,
    disabledReason: blockedReason,
    keywords: ["open", "clone", "new", "folder"],
    payload: null
  });
  if (hiddenCount > 0) {
    const title = showHidden ? "Hide hidden repositories" : `Show hidden repositories (${hiddenCount})`;
    items.push({
      id: "repositories:toggle-hidden",
      section: "repositories",
      kind: "toggle-hidden-repositories",
      label: title,
      title,
      keywords: ["hidden", "inactive"],
      payload: { showHidden: !showHidden }
    });
  }
  items.push({
    id: "repositories:organize",
    section: "repositories",
    kind: "organize-repositories",
    label: "Organize repositories…",
    title: "Organize repositories…",
    keywords: ["groups", "projects", "pin", "rename", "alias", "hide"],
    payload: null
  });
  return items;
}

/**
 * The saved repository that holds the open workspace: the repository itself or the anchor of its worktree group. A
 * repository with an external Git directory is anchored there, so its own folder is only among the recent paths.
 */
function isOpenRepository(path: string, group: RepositoryGroup | null, repoPath: string): boolean {
  return Boolean(repoPath) && (
    isSamePath(path, repoPath) || Boolean(group?.worktrees.some((worktree) => isSamePath(worktree.path, repoPath)))
      || Boolean(group?.recentPaths.some((recent) => isSamePath(recent, repoPath)))
  );
}

/** The repository group that the open repository, or the repository of the open worktree, is filed in. */
export function findOpenRepositoryProject({
  repoPath,
  repoRecents,
  repositoryGroups,
  organization
}: Pick<RepositoryItemsInput, "repoPath" | "repoRecents" | "repositoryGroups" | "organization">): RepositoryProject | null {
  if (!repoPath || !organization.projects.length) return null;
  const group = repositoryGroups.find((candidate) => isOpenRepository(candidate.anchorPath, candidate, repoPath));
  // A removed repository can stay open and in the last scan, but it is no longer in a group.
  const anchorPath = group?.anchorPath ?? repoPath;
  const path = repoRecents.find((candidate) => isSamePath(candidate, anchorPath));
  if (!path) return null;
  const { projectId } = repositoryPreference(organization, path);
  return organization.projects.find((project) => project.id === projectId) ?? null;
}

export type RepositoryRowItem = Extract<QuickSwitcherItem, { kind: "repository" | "repair" }>;

function isRepositoryRow(item: QuickSwitcherItem): item is RepositoryRowItem {
  return item.kind === "repository" || item.kind === "repair";
}

export interface OpenRepositoryGroup {
  name: string;
  /** The group's repositories, pinned ones included, without their worktrees. */
  items: RepositoryRowItem[];
  /** Another listed repository has commits to pull, as of its last fetch. Matches the counts on the rows. */
  hasIncoming: boolean;
}

/** Describes the open repository's group for the header, or returns null when the repository is not in a group. */
export function buildOpenRepositoryGroup(input: Omit<RepositoryItemsInput, "searching" | "showHidden">): OpenRepositoryGroup | null {
  const project = findOpenRepositoryProject(input);
  if (!project) return null;
  const items = buildRepositoryItems({ ...input, searching: false, showHidden: false })
    .filter(isRepositoryRow)
    .filter((item) => !item.payload.worktree && item.payload.projectId === project.id);
  return {
    name: project.name,
    items,
    hasIncoming: items.some(({ kind, payload }) =>
      kind === "repository" && Boolean(payload.syncStatus?.isValid && payload.syncStatus.behind > 0)
        && !isOpenRepository(payload.menuPath, payload.group, input.repoPath))
  };
}

/**
 * Splits the repository rows into Pinned, the open repository's group, the other groups in their saved order and
 * Ungrouped, followed by the commands that manage repositories. Without groups, or while searching, all rows stay in
 * one Repositories section. The open repository's group is always expanded, so its heading is not a toggle.
 */
function buildRepositorySections(input: RepositoryItemsInput): QuickSwitcherSection[] {
  const items = buildRepositoryItems(input);
  const { organization, searching } = input;
  const section = (key: string, label: string, sectionItems: QuickSwitcherItem[], note?: string): QuickSwitcherSection => ({
    id: "repositories",
    key,
    label,
    items: sectionItems,
    ...(note ? { note } : {})
  });
  if (searching || !organization.projects.length) return [section("repositories", "Repositories", items)];

  const pinned: RepositoryRowItem[] = [];
  const ungrouped: RepositoryRowItem[] = [];
  const byProject = new Map<string, RepositoryRowItem[]>(organization.projects.map((project) => [project.id, []]));
  const commands: QuickSwitcherItem[] = [];
  for (const item of items) {
    if (!isRepositoryRow(item)) {
      commands.push(item);
      continue;
    }
    // Worktree rows carry their own menu path, so the group anchor decides where they go.
    const anchorPath = item.payload.group?.anchorPath ?? item.payload.menuPath;
    if (repositoryPreference(organization, anchorPath).pinned) pinned.push(item);
    else (byProject.get(item.payload.projectId) ?? ungrouped).push(item);
  }

  const openProject = findOpenRepositoryProject(input);
  const projects = openProject
    ? [openProject, ...organization.projects.filter((project) => project.id !== openProject.id)]
    : organization.projects;
  return [
    section("repositories:pinned", "Pinned", pinned),
    ...projects.map((project) => {
      const rows = byProject.get(project.id) ?? [];
      const key = `repositories:group:${project.id}`;
      if (!rows.length || project === openProject) return section(key, project.name, rows, "Current group");
      const heading = buildRepositoryGroupHeading(project, rows);
      return section(key, project.name, project.collapsed ? [heading] : [heading, ...rows]);
    }),
    section("repositories:ungrouped", "Ungrouped", ungrouped),
    section("repositories:manage", "Manage repositories", commands)
  ];
}

function buildRepositoryGroupHeading(project: RepositoryProject, rows: readonly RepositoryRowItem[]): QuickSwitcherItem {
  const count = rows.filter((row) => !row.payload.worktree).length;
  // A repository row and its main worktree row share a path and a status, so each path counts once.
  const statuses = [...new Map(rows.map(({ payload }) => [getRepoPathKey(payload.menuPath), payload.syncStatus])).values()];
  const sum = (key: "ahead" | "behind"): number =>
    statuses.reduce((total, status) => total + (status?.isValid ? status[key] : 0), 0);
  const ahead = sum("ahead");
  const behind = sum("behind");
  const label = [
    `${project.collapsed ? "Expand" : "Collapse"} ${project.name}`,
    `${count} ${count === 1 ? "repository" : "repositories"}`,
    project.collapsed && ahead ? formatCommitCountLabel(ahead, "ahead") : "",
    project.collapsed && behind ? formatCommitCountLabel(behind, "behind") : ""
  ].filter(Boolean).join(", ");
  return {
    id: `repository-group:${project.id}`,
    section: "repositories",
    kind: "repository-group",
    label,
    title: project.name,
    keywords: [],
    payload: { projectId: project.id, collapsed: project.collapsed, count, ahead, behind }
  };
}

function buildWorktreeItem(
  worktree: GitWorktree,
  groupRow: RepositoryRowPayload,
  repoPath: string,
  repoSyncStatuses: Readonly<Record<string, RepoSyncStatus>>,
  blockedReason: string | undefined
): QuickSwitcherItem {
  const current = Boolean(repoPath) && isSamePath(worktree.path, repoPath);
  const syncStatus = repoSyncStatuses[getRepoPathKey(worktree.path)] ?? null;
  const syncDescription = formatRepoSyncStatusDescription(syncStatus);
  const title = worktree.branch ?? (worktree.isDetached ? "Detached HEAD" : repositoryName(worktree.path));
  const unavailableReason = isWorktreeMissing(worktree)
    ? worktree.prunableReason || "The worktree folder is missing."
    : worktree.isBare
      ? "A bare worktree cannot be opened."
      : undefined;
  const disabledReason = blockedReason ?? unavailableReason;
  const flags = [
    current ? "current" : "",
    worktree.isMain ? "main" : "",
    worktree.locked ? "locked" : "",
    isWorktreeMissing(worktree) ? "missing" : ""
  ].filter(Boolean);
  const label = `Switch to worktree ${title} at ${worktree.path}`;
  return {
    id: `worktree:${getRepoPathKey(worktree.path)}`,
    section: "repositories",
    kind: "repository",
    label: syncDescription ? `${label}, ${syncDescription}` : label,
    title,
    detail: worktree.path,
    meta: flags.length ? flags.join(" · ") : undefined,
    current,
    depth: 1,
    disabled: disabledReason !== undefined,
    disabledReason,
    keywords: [worktree.path, worktree.branch ?? "", groupRow.displayName, "worktree"].filter(Boolean),
    payload: { ...groupRow, path: worktree.path, menuPath: worktree.path, worktree, syncStatus }
  };
}

export interface BranchSectionItems {
  "branches-local": QuickSwitcherItem[];
  "branches-remote": QuickSwitcherItem[];
  "branch-actions": QuickSwitcherItem[];
  remotes: QuickSwitcherItem[];
}

/** Builds the branch rows, the branch actions and the remote rows of the Branches content. */
export function buildBranchSectionItems({ repoPath, repositoryGroups = [], summary, running }: BranchSectionInput): BranchSectionItems {
  const result: BranchSectionItems = { "branches-local": [], "branches-remote": [], "branch-actions": [], remotes: [] };
  if (!summary) {
    return result;
  }

  const blockedReason = !summary.isValid
    ? REPOSITORY_UNAVAILABLE_REASON
    : getOperationBlockedReason({ running, operationState: summary.operationState }) ?? undefined;
  const blocked = blockedReason !== undefined;
  const ahead = summary.ahead ?? 0;
  const behind = summary.behind ?? 0;
  const knownRemotes = [...new Set(summary.remotes.map((remote) => remote.name))]
    .sort((left, right) => right.length - left.length);

  for (const item of buildBranchItems({
    repoPath,
    currentBranch: summary.branch,
    branches: summary.branches,
    remoteBranches: summary.remoteBranches,
    missingWorktreeKeys: new Set(repositoryGroups.flatMap((group) => group.worktrees)
      .filter(isWorktreeMissing)
      .map((worktree) => getRepoPathKey(worktree.path)))
  })) {
    const detail = item.kind === "local" && !item.current && !item.worktreePath
      ? compactUpstreamDetail(item.branch.name, item.branch.upstream, knownRemotes)
      : item.detail;
    const aheadLabel = item.current && ahead > 0 ? formatCommitCountLabel(ahead, "ahead") : "";
    const behindLabel = item.current && behind > 0 ? formatCommitCountLabel(behind, "behind") : "";
    const syncMeta = [aheadLabel ? `↑${ahead}` : "", behindLabel ? `↓${behind}` : ""].filter(Boolean).join(" ");
    const section = item.kind === "local" ? "branches-local" : "branches-remote";
    result[section].push({
      id: `branch:${item.value}`,
      section,
      kind: "branch",
      label: [item.label, detail, aheadLabel, behindLabel].filter(Boolean).join(", "),
      title: item.label,
      detail,
      meta: syncMeta || undefined,
      current: item.current,
      disabled: blocked,
      disabledReason: blockedReason,
      keywords: item.kind === "remote"
        ? [item.remoteBranch.name, item.remoteBranch.remote]
        : [item.branch.upstream ?? "", item.worktreePath ?? ""].filter(Boolean),
      payload: { item, choice: resolveBranchChoice(item) }
    });
  }

  const currentBranchName = summary.branch ?? "current branch";
  const branchAction = (action: BranchAction, title: string, fields: Partial<Pick<QuickSwitcherItemFields, "detail" | "kbd" | "disabled" | "disabledReason">> = {}): QuickSwitcherItem => ({
    id: `branch-action:${action}`,
    section: "branch-actions",
    kind: "branch-action",
    label: fields.detail ? `${title}, ${fields.detail}` : title,
    title,
    detail: fields.detail,
    kbd: fields.kbd,
    disabled: fields.disabled ?? blocked,
    disabledReason: fields.disabled === false ? undefined : fields.disabledReason ?? blockedReason,
    keywords: ["branch"],
    payload: { action }
  });
  const actions = result["branch-actions"];
  actions.push(branchAction("new-branch", "New branch…", { kbd: NEW_BRANCH_KBD }));
  if (summary.kind === "git") {
    actions.push(
      branchAction("merge", `Merge into ${currentBranchName}…`),
      branchAction("rebase", `Rebase ${currentBranchName} onto…`),
      branchAction("checkout-tag", "Check out tag…"),
      branchAction("add-worktree", "Add worktree…")
    );
  }
  // Branch management stays available during operations, like the sidebar's manage button.
  actions.push(branchAction("manage-branches", "Manage branches…", { disabled: false }));
  if (summary.capabilities.setUpstream ?? true) {
    const reason = getUpstreamDisabledReason({
      currentBranch: summary.branch,
      upstream: summary.upstream,
      remoteBranches: summary.remoteBranches,
      running,
      operationState: summary.operationState,
      isValid: summary.isValid
    });
    actions.push(branchAction("change-upstream", "Change upstream…", {
      detail: summary.upstream ?? "No upstream",
      disabled: reason !== null,
      disabledReason: reason ?? undefined
    }));
  }

  const remoteNames = [...new Set(summary.remotes.map((remote) => remote.name))];
  if (summary.capabilities.manageRemotes ?? false) {
    const url = getRepositoryWebUrl(summary.remotes);
    const openDisabledReason = !summary.isValid
      ? REPOSITORY_UNAVAILABLE_REASON
      : !url ? "No hosted repository URL available" : undefined;
    result.remotes.push(
      {
        id: "remote:open",
        section: "remotes",
        kind: "open-remote",
        label: "Open remote repository",
        title: "Open remote repository",
        detail: url ?? undefined,
        disabled: openDisabledReason !== undefined,
        disabledReason: openDisabledReason,
        keywords: ["browser", "web", "hosted", ...remoteNames],
        payload: { url }
      },
      {
        id: "remote:manage",
        section: "remotes",
        kind: "manage-remotes",
        label: remoteNames.length ? `Manage remotes…, ${remoteNames.join(", ")}` : "Manage remotes…",
        title: "Manage remotes…",
        detail: remoteNames.length ? remoteNames.join(", ") : undefined,
        disabled: !summary.isValid,
        disabledReason: summary.isValid ? undefined : REPOSITORY_UNAVAILABLE_REASON,
        keywords: ["remote", ...remoteNames],
        payload: null
      }
    );
  } else {
    for (const name of remoteNames) {
      result.remotes.push({
        id: `remote:${name}`,
        section: "remotes",
        kind: "remote",
        label: `Remote ${name}`,
        title: name,
        keywords: ["remote", ...summary.remotes.filter((remote) => remote.name === name).map((remote) => remote.url)],
        payload: { name }
      });
    }
  }

  return result;
}

/** Builds the upstream options shown in 'upstream' mode, grouped by remote, with "No upstream" last. */
export function buildUpstreamSections({ summary, running }: Pick<BranchSectionInput, "summary" | "running">): QuickSwitcherSection[] {
  if (!summary) {
    return [];
  }

  const disabledReason = getUpstreamDisabledReason({
    currentBranch: summary.branch,
    upstream: summary.upstream,
    remoteBranches: summary.remoteBranches,
    running,
    operationState: summary.operationState,
    isValid: summary.isValid
  }) ?? undefined;
  const sections: QuickSwitcherSection[] = [];
  for (const option of buildUpstreamItems(summary.remoteBranches, summary.upstream)) {
    const key = option.upstream === null ? "upstream-tracking" : `upstream-remote:${option.group}`;
    let section = sections.at(-1);
    if (section?.key !== key) {
      section = { id: "upstream", key, label: option.group, items: [] };
      sections.push(section);
    }
    const detail = option.upstream === null ? option.detail : undefined;
    section.items.push({
      id: option.upstream === null ? "upstream:none" : `upstream:${option.upstream}`,
      section: "upstream",
      kind: "upstream",
      label: [option.label, detail, option.selected && option.upstream ? "current" : ""].filter(Boolean).join(", "),
      title: option.label,
      detail,
      meta: option.selected && option.upstream ? "current" : undefined,
      selected: option.selected,
      disabled: disabledReason !== undefined,
      disabledReason,
      keywords: [option.detail, option.group],
      payload: { upstream: option.upstream }
    });
  }
  return sections;
}

/**
 * Builds the Repository actions section: one row per configured action, named by its group path ("A › B"). A config
 * error or an empty configuration shows one notice row.
 */
export function buildRepositoryActionItems(actionsConfig: GitActionsConfig | null | undefined, { isValid }: { isValid: boolean }): QuickSwitcherItem[] {
  if (!actionsConfig) {
    return [];
  }

  const configError = actionsConfig.error.trim();
  const disabledReason = !isValid ? REPOSITORY_UNAVAILABLE_REASON : configError || undefined;
  const items = flattenConfiguredActions(buildConfiguredActionMenu(actionsConfig.actions), []).map(({ key, path, action }): QuickSwitcherItem => {
    const title = path.join(" › ");
    return {
      id: `repository-${key}`,
      section: "repository-actions",
      kind: "repository-action",
      label: title,
      title,
      detail: action.command,
      meta: "Run",
      disabled: disabledReason !== undefined,
      disabledReason,
      keywords: [action.name, action.description, action.command].filter(Boolean),
      payload: { action }
    };
  });

  if (configError || items.length === 0) {
    const title = configError || "No configured actions";
    items.unshift({
      id: "repository-actions:notice",
      section: "repository-actions",
      kind: "notice",
      label: title,
      title,
      disabled: true,
      disabledReason: title,
      keywords: ["repository actions"],
      payload: null
    });
  }
  return items;
}

function flattenConfiguredActions(
  entries: readonly ConfiguredActionMenuEntry[],
  parents: readonly string[]
): Array<{ key: string; path: string[]; action: GitConfiguredAction }> {
  return entries.flatMap((entry) => entry.type === "group"
    ? flattenConfiguredActions(entry.entries, [...parents, entry.label])
    : [{ key: entry.key, path: [...parents, entry.label], action: entry.action }]);
}

/** Builds the Go to section: the guest views the repository supports, then Settings. */
export function buildGoToItems({ summary, stashCount, pullRequestCount, issueCount, activityAttention, activeView }: GoToInput): QuickSwitcherItem[] {
  const items: QuickSwitcherItem[] = [];
  const view = (target: GuestView, fields: { meta?: string | undefined; labelSuffix?: string | undefined; keywords: string[] }): QuickSwitcherItem => {
    const title = WORKSPACE_VIEW_LABELS[target];
    return {
      id: `go-to:${target}`,
      section: "go-to",
      kind: "view",
      label: `${title}${fields.labelSuffix ?? ""}`,
      title,
      meta: fields.meta,
      current: activeView === target,
      keywords: fields.keywords,
      payload: { view: target }
    };
  };

  if (summary?.capabilities.stashes && stashCount > 0) {
    items.push(view("stashes", { meta: String(stashCount), labelSuffix: ` ${stashCount}`, keywords: ["stash"] }));
  }
  if (summary?.githubRepository) {
    items.push(
      view("pullRequests", {
        meta: pullRequestCount ? `${pullRequestCount} open` : undefined,
        labelSuffix: pullRequestCount ? ` ${pullRequestCount} open` : undefined,
        keywords: ["pr", "github", "review"]
      }),
      view("issues", {
        meta: issueCount ?? undefined,
        labelSuffix: issueCount ? ` ${issueCount}` : undefined,
        keywords: ["github", "bugs"]
      }),
      view("workflows", { keywords: ["github", "actions", "ci", "checks"] })
    );
  }
  if (summary?.isValid && summary.capabilities.analytics) {
    items.push(view("analytics", { keywords: ["insights", "statistics", "charts"] }));
  }
  items.push(view("activity", {
    labelSuffix: activityAttention === "error"
      ? ", unread error details available"
      : activityAttention === "unread" ? ", unread output available" : undefined,
    keywords: ["output", "log", "console"]
  }));
  items.push({
    id: "go-to:settings",
    section: "go-to",
    kind: "settings",
    label: "Settings",
    title: "Settings",
    kbd: SETTINGS_KBD,
    keywords: ["preferences", "options", "theme", "font"],
    payload: null
  });
  return items;
}

/** Builds the Commands section. */
export function buildCommandItems({
  repoPath,
  summary,
  running,
  branchPullRequests,
  hasPullRequestData,
  appUpdate,
  canGoBack,
  canGoForward
}: CommandInput): QuickSwitcherItem[] {
  const items: QuickSwitcherItem[] = [];
  const blockedReason = getOperationBlockedReason({ running, operationState: summary?.operationState ?? null }) ?? undefined;

  if (branchPullRequests.length > 0) {
    for (const pullRequest of branchPullRequests) {
      const title = `Open pull request #${pullRequest.number} · ${formatPullRequestAssociationState(pullRequest)}`;
      const repository = pullRequest.headRepositoryFullName ?? pullRequest.baseRepositoryFullName;
      items.push({
        id: `command:pull-request:${repository}#${pullRequest.number}`,
        section: "commands",
        kind: "open-pull-request",
        label: title,
        title,
        detail: pullRequest.title,
        keywords: ["pr", "github", repository, pullRequest.headBranch],
        payload: { pullRequest }
      });
    }
  } else if (shouldShowCreatePullRequest(summary, [], hasPullRequestData)) {
    items.push({
      id: "command:create-pull-request",
      section: "commands",
      kind: "create-pull-request",
      label: "Create pull request…",
      title: "Create pull request…",
      disabled: blockedReason !== undefined,
      disabledReason: blockedReason,
      keywords: ["pr", "github", "new"],
      payload: null
    });
  }

  if (repoPath) {
    items.push({
      id: "command:repository-settings",
      section: "commands",
      kind: "repository-settings",
      label: "Repository settings…",
      title: "Repository settings…",
      keywords: ["git config", "identity", "preferences"],
      payload: { path: repoPath }
    });
  }

  const updateAction = resolveAppUpdateAction(appUpdate);
  if (updateAction !== "none") {
    const title = getAppUpdateButtonLabel(appUpdate);
    const busy = appUpdate.status === "checking" || appUpdate.status === "downloading";
    const version = appUpdate.downloadedVersion ?? appUpdate.availableVersion;
    items.push({
      id: "command:app-update",
      section: "commands",
      kind: "app-update",
      label: appUpdate.message ? `${title}: ${appUpdate.message}` : title,
      title,
      detail: version ? `Version ${version}` : undefined,
      disabled: busy,
      disabledReason: busy ? title : undefined,
      keywords: ["update", "upgrade", "version", "install"],
      payload: { action: updateAction }
    });
  }

  items.push(
    {
      id: "command:release-history",
      section: "commands",
      kind: "settings",
      label: "Release history…",
      title: "Release history…",
      keywords: ["changelog", "release notes", "what's new", "version", "about"],
      payload: "about"
    },
    {
      id: "command:performance-diagnostics",
      section: "commands",
      kind: "performance-diagnostics",
      label: "Performance diagnostics…",
      title: "Performance diagnostics…",
      keywords: ["performance", "diagnostics", "slow", "profile"],
      payload: null
    },
    {
      id: "command:go-back",
      section: "commands",
      kind: "navigate",
      label: "Go back",
      title: "Go back",
      kbd: GO_BACK_KBD,
      disabled: !canGoBack,
      disabledReason: canGoBack ? undefined : "There is no previous view.",
      keywords: ["back", "previous", "navigation"],
      payload: { direction: "back" }
    },
    {
      id: "command:go-forward",
      section: "commands",
      kind: "navigate",
      label: "Go forward",
      title: "Go forward",
      kbd: GO_FORWARD_KBD,
      disabled: !canGoForward,
      disabledReason: canGoForward ? undefined : "There is no next view.",
      keywords: ["forward", "next", "navigation"],
      payload: { direction: "forward" }
    }
  );

  if (summary) {
    items.push({
      id: "command:manage-repository-actions",
      section: "commands",
      kind: "manage-repository-actions",
      label: "Manage repository actions…",
      title: "Manage repository actions…",
      disabled: !summary.isValid,
      disabledReason: summary.isValid ? undefined : REPOSITORY_UNAVAILABLE_REASON,
      keywords: ["actions", "scripts", "configure"],
      payload: null
    });
  }

  if (summary?.capabilities.pushToBranch) {
    const disabledReason = blockedReason
      ?? (!summary.branch ? "Switch to a branch before pushing." : getPushRemotes(summary).length === 0 ? "Add a remote before pushing." : undefined);
    items.push({
      id: "command:push-to-branch",
      section: "commands",
      kind: "push-to-branch",
      label: "Push to another branch…",
      title: "Push to another branch…",
      disabled: disabledReason !== undefined,
      disabledReason,
      keywords: ["push", "remote", "branch"],
      payload: null
    });
  }

  return items;
}

/** Branch section headings: the 'all' list names them in full; the branch pill's list is only about branches. */
const BRANCH_SECTION_LABELS = {
  all: { "branches-local": "Branches", "branches-remote": "Remote branches", "branch-actions": "Branch actions" },
  branches: { "branches-local": "Local", "branches-remote": "Remote", "branch-actions": "Actions" }
} as const;

/**
 * Builds the sections for a mode. 'all' lists Repositories, the Branches content, Repository actions, Go to and
 * Commands. 'branches' lists only the Branches content. 'upstream' lists only the upstream options. Empty sections
 * are left out.
 */
export function buildQuickSwitcherSections(mode: QuickSwitcherMode, input: QuickSwitcherInput): QuickSwitcherSection[] {
  if (mode === "upstream") {
    return buildUpstreamSections(input);
  }

  const branchLabels = BRANCH_SECTION_LABELS[mode];
  const branchItems = buildBranchSectionItems(input);
  const capabilities = input.summary?.capabilities;
  const section = (id: Exclude<QuickSwitcherSectionId, "upstream">, label: string, items: QuickSwitcherItem[]): QuickSwitcherSection => ({
    id,
    key: id,
    label,
    items
  });
  const branchSections = [
    section("branches-local", branchLabels["branches-local"], branchItems["branches-local"]),
    section("branches-remote", branchLabels["branches-remote"], branchItems["branches-remote"]),
    section("branch-actions", branchLabels["branch-actions"], branchItems["branch-actions"]),
    section(
      "remotes",
      capabilities?.manageRemotes || (capabilities?.multipleRemotes ?? true) ? "Remotes" : "Remote",
      branchItems.remotes
    )
  ];
  const sections = mode === "branches"
    ? branchSections
    : [
        ...buildRepositorySections(input),
        ...branchSections,
        section(
          "repository-actions",
          "Repository actions",
          buildRepositoryActionItems(input.summary?.actionsConfig, { isValid: Boolean(input.summary?.isValid) })
        ),
        section("go-to", "Go to", buildGoToItems(input)),
        section("commands", "Commands", buildCommandItems(input))
      ];
  return sections.filter((candidate) => candidate.items.length > 0);
}

export interface QuickSwitcherFilterOptions {
  /** Maximum branch rows kept per section before truncation. Defaults to BRANCH_ROW_LIMIT. */
  branchRowLimit?: number;
}

export interface BranchSwitcherFilterOptions extends QuickSwitcherFilterOptions {
  scope?: BranchSwitcherScope | undefined;
  sort?: BranchSwitcherSort | undefined;
  recentBranches?: readonly string[] | undefined;
  showAllRemote?: boolean | undefined;
  showAllLocal?: boolean | undefined;
}

const searchTextCache = new WeakMap<QuickSwitcherItem, string>();
const BRANCH_TITLE_COLLATOR = new Intl.Collator(undefined);

function tokenizeQuery(query: string): string[] {
  return query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
}

function matchesTokens(item: QuickSwitcherItem, tokens: readonly string[]): boolean {
  const text = getSearchText(item);
  for (let index = 0; index < tokens.length; index += 1) {
    if (!text.includes(tokens[index]!)) return false;
  }
  return true;
}

function capItems(
  items: readonly QuickSwitcherItem[],
  limit: number,
  showAll: boolean
): { items: QuickSwitcherItem[]; omittedCount?: number } {
  if (showAll || items.length <= limit) {
    return { items: [...items] };
  }
  return {
    items: items.slice(0, limit),
    omittedCount: items.length - limit
  };
}

/**
 * Keeps the items whose label, title or keywords contain every whitespace-separated query token, ignoring case.
 * Section order is kept and empty sections are dropped. Item order is kept, except that matching branches are ranked
 * by match quality (the current branch first among equal scores, then input order). Local and remote branch sections
 * are capped at `branchRowLimit` with or without a query, after ranking, so the palette renders a bounded list while
 * exact and best matches stay visible. Capped sections report how many items they left out.
 */
export function filterQuickSwitcherItems(
  sections: readonly QuickSwitcherSection[],
  query: string,
  { branchRowLimit = BRANCH_ROW_LIMIT }: QuickSwitcherFilterOptions = {}
): QuickSwitcherSection[] {
  const tokens = tokenizeQuery(query);
  const result: QuickSwitcherSection[] = [];

  for (const section of sections) {
    if (section.id === "branches-local" || section.id === "branches-remote") {
      const items = tokens.length ? rankBranchMatches(section.items, tokens, compareCurrentFirst) : section.items;
      if (!items.length) continue;
      if (items.length <= branchRowLimit && items === section.items) {
        result.push(section);
        continue;
      }
      const capped = capItems(items, branchRowLimit, false);
      result.push({
        ...section,
        items: capped.items,
        ...(capped.omittedCount ? { omittedCount: capped.omittedCount } : {})
      });
      continue;
    }

    if (!tokens.length) {
      if (section.items.length) result.push(section);
      continue;
    }

    const items = section.items.filter((item) => matchesTokens(item, tokens));
    if (!items.length) continue;

    result.push(items.length === section.items.length ? section : { ...section, items });
  }

  return result;
}

/**
 * Returns whether any item in the given sections matches the query, without sorting or allocating.
 */
export function hasAnyBranchSwitcherMatch(
  sections: readonly QuickSwitcherSection[],
  query: string
): boolean {
  const tokens = tokenizeQuery(query);
  if (!tokens.length) return sections.some((section) => section.items.length > 0);
  for (const section of sections) {
    if (section.id === "branches-recent") continue;
    for (const item of section.items) {
      if (matchesTokens(item, tokens)) return true;
    }
  }
  return false;
}

/**
 * Filters, sorts, scopes and organizes sections for branch switcher mode.
 * - Supports 'all', 'local', and 'remote' scopes.
 * - Sorts local and remote branches by recency (MRU + lastCommitAt) or name.
 * - When local branches are numerous and not searching, surfaces a compact 'Recent' section and previews recent
 *   remote branches above the full local list so remote branches stay discoverable without scrolling past every local branch.
 */
export function filterBranchSwitcherSections(
  sections: readonly QuickSwitcherSection[],
  query: string,
  {
    scope = "all",
    sort = "recent",
    recentBranches = [],
    showAllRemote = false,
    showAllLocal = false,
    branchRowLimit = BRANCH_ROW_LIMIT
  }: BranchSwitcherFilterOptions = {}
): QuickSwitcherSection[] {
  const tokens = tokenizeQuery(query);
  const searching = tokens.length > 0;
  const mruRank = new Map(recentBranches.map((name, index) => [name, index]));

  const localSection = scope === "remote" ? null : sections.find((section) => section.id === "branches-local") ?? null;
  const remoteSection = scope === "local" ? null : sections.find((section) => section.id === "branches-remote") ?? null;

  if (scope === "local") {
    const items = localSection ? filterAndRankBranchItems(localSection.items, tokens, sort, mruRank) : [];
    if (!items.length) return [];
    if (!searching && items.length >= RECENT_BRANCH_GROUP_THRESHOLD) {
      const { recent, remaining } = splitRecentLocalBranches(items, sort, mruRank);
      const out: QuickSwitcherSection[] = [];
      if (recent.length) out.push({ id: "branches-recent", key: "branches-recent", label: "Recent", items: recent });
      if (remaining.length) {
        out.push({
          id: "branches-local",
          key: "branches-local",
          label: localSection?.label ?? "Local",
          note: `${remaining.length}`,
          items: remaining
        });
      }
      return out;
    }
    const capped = searching ? capItems(items, branchRowLimit, showAllLocal) : { items };
    return [{
      id: "branches-local",
      key: "branches-local",
      label: localSection?.label ?? "Local",
      items: capped.items,
      ...(capped.omittedCount ? { omittedCount: capped.omittedCount } : {})
    }];
  }

  if (scope === "remote") {
    const items = remoteSection ? filterAndRankBranchItems(remoteSection.items, tokens, sort, mruRank) : [];
    if (!items.length) return [];
    const capped = capItems(items, branchRowLimit, showAllRemote);
    return [{
      id: "branches-remote",
      key: "branches-remote",
      label: remoteSection?.label ?? "Remote",
      note: "Enter to checkout & track",
      items: capped.items,
      ...(capped.omittedCount ? { omittedCount: capped.omittedCount } : {})
    }];
  }

  // scope === "all"
  const actionSections = sections.filter(
    (section) => section.id !== "branches-local" && section.id !== "branches-remote" && section.id !== "branches-recent"
  );
  const filteredLocal = localSection ? filterAndRankBranchItems(localSection.items, tokens, sort, mruRank) : [];
  const filteredRemote = remoteSection ? filterAndRankBranchItems(remoteSection.items, tokens, sort, mruRank) : [];
  const filteredActions = actionSections
    .map((section) => {
      if (!searching) return section;
      const items = section.items.filter((item) => matchesTokens(item, tokens));
      return items.length ? { ...section, items } : null;
    })
    .filter((section): section is QuickSwitcherSection => section !== null && section.items.length > 0);

  if (searching) {
    const out: QuickSwitcherSection[] = [];
    if (filteredLocal.length) {
      const cappedLocal = capItems(filteredLocal, branchRowLimit, showAllLocal);
      out.push({
        id: "branches-local",
        key: "branches-local",
        label: localSection?.label ?? "Local",
        items: cappedLocal.items,
        ...(cappedLocal.omittedCount ? { omittedCount: cappedLocal.omittedCount } : {})
      });
    }
    if (filteredRemote.length) {
      const cappedRemote = capItems(filteredRemote, branchRowLimit, showAllRemote);
      out.push({
        id: "branches-remote",
        key: "branches-remote",
        label: remoteSection?.label ?? "Remote",
        items: cappedRemote.items,
        ...(cappedRemote.omittedCount ? { omittedCount: cappedRemote.omittedCount } : {})
      });
    }
    out.push(...filteredActions);
    return out;
  }

  const out: QuickSwitcherSection[] = [];
  if (filteredLocal.length >= RECENT_BRANCH_GROUP_THRESHOLD) {
    const { recent, remaining } = splitRecentLocalBranches(filteredLocal, sort, mruRank);
    if (recent.length) {
      out.push({ id: "branches-recent", key: "branches-recent", label: "Recent", items: recent });
    }
    if (filteredRemote.length) {
      const previewItems = filteredRemote.slice(0, ALL_SCOPE_REMOTE_PREVIEW_LIMIT);
      const omittedCount = filteredRemote.length - previewItems.length;
      out.push({
        id: "branches-remote",
        key: "branches-remote",
        label: remoteSection?.label ?? "Remote",
        note: "not checked out",
        items: previewItems,
        ...(omittedCount > 0 ? { omittedCount, omittedInPreview: true } : {})
      });
    }
    if (remaining.length) {
      out.push({
        id: "branches-local",
        key: "branches-local",
        label: localSection?.label ?? "Local",
        note: `${remaining.length}`,
        items: remaining
      });
    }
  } else {
    if (filteredLocal.length) {
      out.push({ id: "branches-local", key: "branches-local", label: localSection?.label ?? "Local", items: filteredLocal });
    }
    if (filteredRemote.length) {
      const cappedRemote = capItems(filteredRemote, branchRowLimit, showAllRemote);
      out.push({
        id: "branches-remote",
        key: "branches-remote",
        label: remoteSection?.label ?? "Remote",
        items: cappedRemote.items,
        ...(cappedRemote.omittedCount ? { omittedCount: cappedRemote.omittedCount } : {})
      });
    }
  }

  out.push(...filteredActions);
  return out;
}

/** Counts local and checkoutable remote branches across the raw switcher sections. */
export function getBranchSectionCounts(sections: readonly QuickSwitcherSection[]): { local: number; remote: number; total: number } {
  const local = sections.find((section) => section.id === "branches-local")?.items.length ?? 0;
  const remote = sections.find((section) => section.id === "branches-remote")?.items.length ?? 0;
  return { local, remote, total: local + remote };
}

/** Returns a compact tracking label when the upstream matches <remote>/<branchName>, else the full upstream. */
function compactUpstreamDetail(branchName: string, upstream: string | null, knownRemotes: readonly string[]): string | undefined {
  if (!upstream) return undefined;
  const suffix = `/${branchName}`;
  if (upstream.endsWith(suffix)) {
    const candidateRemote = upstream.slice(0, upstream.length - suffix.length);
    if (candidateRemote && (knownRemotes.includes(candidateRemote) || !candidateRemote.includes("/"))) {
      return candidateRemote;
    }
  }
  return upstream;
}

function getBranchLastCommitAt(item: QuickSwitcherItem): number {
  if (item.kind !== "branch") return 0;
  return item.payload.item.kind === "local"
    ? item.payload.item.branch.lastCommitAt ?? 0
    : item.payload.item.remoteBranch.lastCommitAt ?? 0;
}

function compareBranchItems(
  left: QuickSwitcherItem,
  right: QuickSwitcherItem,
  sort: BranchSwitcherSort,
  mruRank: ReadonlyMap<string, number>
): number {
  if (left.current !== right.current) {
    return left.current ? -1 : 1;
  }
  if (sort === "recent") {
    const leftMru = mruRank.get(left.title);
    const rightMru = mruRank.get(right.title);
    if (leftMru !== undefined || rightMru !== undefined) {
      if (leftMru === undefined) return 1;
      if (rightMru === undefined) return -1;
      if (leftMru !== rightMru) return leftMru - rightMru;
    }
    const leftTime = getBranchLastCommitAt(left);
    const rightTime = getBranchLastCommitAt(right);
    if (leftTime !== rightTime) {
      return rightTime - leftTime;
    }
  }
  return BRANCH_TITLE_COLLATOR.compare(left.title, right.title);
}

function sortBranchItems(
  items: readonly QuickSwitcherItem[],
  sort: BranchSwitcherSort,
  mruRank: ReadonlyMap<string, number>
): QuickSwitcherItem[] {
  return [...items].sort((left, right) => compareBranchItems(left, right, sort, mruRank));
}

function filterAndRankBranchItems(
  items: readonly QuickSwitcherItem[],
  tokens: readonly string[],
  sort: BranchSwitcherSort,
  mruRank: ReadonlyMap<string, number>
): QuickSwitcherItem[] {
  if (!tokens.length) return sortBranchItems(items, sort, mruRank);
  return rankBranchMatches(items, tokens, (left, right) => compareBranchItems(left, right, sort, mruRank));
}

/**
 * Keeps the branch items that match every token and orders them by match quality. A remote branch scores the better
 * of its short name and its full ref name, so `origin/feat` finds `origin/feat` first. Ties use `tieBreak`, or keep
 * their input order when it is absent.
 */
function rankBranchMatches(
  items: readonly QuickSwitcherItem[],
  tokens: readonly string[],
  tieBreak?: (left: QuickSwitcherItem, right: QuickSwitcherItem) => number
): QuickSwitcherItem[] {
  const fullQuery = tokens.join(" ");
  return rankMatches(
    items,
    (item) => matchesTokens(item, tokens),
    (item) => {
      const titleScore = scoreReferenceMatch(item.title, tokens, fullQuery);
      const branch = item.kind === "branch" ? item.payload.item : null;
      return branch?.kind === "remote"
        ? Math.max(titleScore, scoreReferenceMatch(branch.remoteBranch.name, tokens, fullQuery))
        : titleScore;
    },
    tieBreak
  );
}

function compareCurrentFirst(left: QuickSwitcherItem, right: QuickSwitcherItem): number {
  return left.current === right.current ? 0 : left.current ? -1 : 1;
}

function splitRecentLocalBranches(
  sortedLocal: readonly QuickSwitcherItem[],
  sort: BranchSwitcherSort,
  mruRank: ReadonlyMap<string, number>
): { recent: QuickSwitcherItem[]; remaining: QuickSwitcherItem[] } {
  // Always rank candidates by recency even if the user switched the main list to A-Z.
  const recentCandidates = sort === "recent" ? sortedLocal : sortBranchItems(sortedLocal, "recent", mruRank);
  const recent = recentCandidates.slice(0, RECENT_BRANCH_GROUP_LIMIT);
  const recentIds = new Set(recent.map((item) => item.id));
  const remaining = sortedLocal.filter((item) => !recentIds.has(item.id));
  return { recent, remaining };
}

function getSearchText(item: QuickSwitcherItem): string {
  let text = searchTextCache.get(item);
  if (text === undefined) {
    text = [item.label, item.title, ...item.keywords].join("\n").toLocaleLowerCase();
    searchTextCache.set(item, text);
  }
  return text;
}

function isSamePath(left: string, right: string): boolean {
  return getRepoPathKey(left) === getRepoPathKey(right);
}
