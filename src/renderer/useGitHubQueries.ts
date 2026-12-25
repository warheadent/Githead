import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { GitHubFailure, GitHubIssue, GitHubIssueDetail, GitHubIssueQuery, GitHubOpenCounts, GitHubPage, GitHubPullRequest, GitHubPullRequestDetail, GitHubPullRequestQuery, GitHubViewer, GitHubWorkflowRun, GitHubWorkflowRunDetail, GitHubWorkflowRunQuery } from "../shared/types";
import { createGitHubQueryStore, getGitHubQueryKey, isSameData, type GitHubQueryDescriptor, type GitHubQueryParams, type GitHubQuerySnapshot, type GitHubRepositoryScope, type GitHubResource } from "./githubQueryStore";
import { useGitHubAutoRefresh } from "./useGitHubAutoRefresh";
import { useRelativeDate } from "./useRelativeDate";

const GITHUB_LIST_REFRESH_INTERVAL_MS = 30_000;
const MAX_GITHUB_LIST_REFRESH_INTERVAL_MS = 60_000;
const GITHUB_DETAIL_REFRESH_INTERVAL_MS = 30_000;
const ACTIVE_WORKFLOW_REFRESH_INTERVAL_MS = 5_000;

type ResourceData = {
  workflowRuns: GitHubPage<GitHubWorkflowRun>;
  workflowRunDetail: GitHubWorkflowRunDetail;
  openCounts: GitHubOpenCounts;
  pullRequests: GitHubPage<GitHubPullRequest>;
  issues: GitHubPage<GitHubIssue>;
  viewer: GitHubViewer;
  pullRequestDetail: GitHubPullRequestDetail;
  issueDetail: GitHubIssueDetail;
};
const fallbackErrors: Record<GitHubResource, string> = {
  workflowRuns: "Unable to load workflow runs.", workflowRunDetail: "Unable to load workflow run details.", openCounts: "Unable to load GitHub counts.",
  pullRequests: "Unable to load pull requests.", issues: "Unable to load issues.", viewer: "Unable to identify the GitHub viewer.",
  pullRequestDetail: "Unable to load pull request details.", issueDetail: "Unable to load issue details."
};
class GitHubQueryError extends Error {
  constructor(readonly failure: GitHubFailure, fallback: string) {
    super(failure.kind === "cancelled" ? "" : failure.message || fallback);
    this.name = "GitHubQueryError";
  }
}
async function unwrap<T>(promise: Promise<{ ok: true; data: T } | { ok: false; error: GitHubFailure }>, fallback: string): Promise<T> {
  const result = await promise;
  if (result.ok) return result.data;
  throw new GitHubQueryError(result.error, fallback);
}

export const gitHubQueryStore = createGitHubQueryStore({
  cancel: (requestId) => window.githead.cancelGitHubRequest({ requestId }),
  staleTimes: {
    openCounts: GITHUB_LIST_REFRESH_INTERVAL_MS,
    pullRequestDetail: GITHUB_DETAIL_REFRESH_INTERVAL_MS,
    issueDetail: GITHUB_DETAIL_REFRESH_INTERVAL_MS,
    workflowRunDetail: ACTIVE_WORKFLOW_REFRESH_INTERVAL_MS
  },
  loaders: {
    workflowRuns: (descriptor, requestId) => unwrap(window.githead.getGitHubWorkflowRuns({ repoPath: descriptor.repository.repoPath, requestId, page: Number(descriptor.params.page ?? 1), query: descriptor.params.query as GitHubWorkflowRunQuery | undefined }), fallbackErrors.workflowRuns),
    workflowRunDetail: (descriptor, requestId) => unwrap(window.githead.getGitHubWorkflowRunDetail({ repoPath: descriptor.repository.repoPath, requestId, runId: String(descriptor.params.runId) }), fallbackErrors.workflowRunDetail),
    openCounts: (descriptor, requestId) => unwrap(window.githead.getGitHubOpenCounts({ repoPath: descriptor.repository.repoPath, requestId }), fallbackErrors.openCounts),
    pullRequests: (descriptor, requestId) => unwrap(window.githead.getGitHubPullRequests({ repoPath: descriptor.repository.repoPath, requestId, page: Number(descriptor.params.page ?? 1), query: descriptor.params.query as GitHubPullRequestQuery | undefined }), fallbackErrors.pullRequests),
    issues: (descriptor, requestId) => unwrap(window.githead.getGitHubIssues({ repoPath: descriptor.repository.repoPath, requestId, page: Number(descriptor.params.page ?? 1), query: descriptor.params.query as GitHubIssueQuery | undefined }), fallbackErrors.issues),
    viewer: (descriptor, requestId) => unwrap(window.githead.getGitHubViewer({ repoPath: descriptor.repository.repoPath, requestId }), fallbackErrors.viewer),
    pullRequestDetail: (descriptor, requestId) => unwrap(window.githead.getGitHubPullRequestDetail({ repoPath: descriptor.repository.repoPath, requestId, number: Number(descriptor.params.number) }), fallbackErrors.pullRequestDetail),
    issueDetail: (descriptor, requestId) => unwrap(window.githead.getGitHubIssueDetail({ repoPath: descriptor.repository.repoPath, requestId, number: Number(descriptor.params.number) }), fallbackErrors.issueDetail)
  }
});

/** Runs a GitHub change. Its outcome can be unknown, so no list read before it finished is shown again later. */
export async function runGitHubChange<T>(change: Promise<T>): Promise<T> {
  try {
    return await change;
  } finally {
    // Every repository, because another clone can show the same pull requests, issues and runs.
    for (const resource of ["workflowRuns", "pullRequests", "issues"] as const) gitHubQueryStore.invalidate({ resource });
  }
}

const workflowRunKey = (item: GitHubWorkflowRun): string => item.id;
const pullRequestKey = (item: GitHubPullRequest): number => item.number;
const issueKey = (item: GitHubIssue): number => item.number;

const EMPTY: GitHubQuerySnapshot<never> = Object.freeze({ status: "idle", data: undefined, error: "", failure: null, updatedAt: null, isStale: true });
function descriptor(repository: GitHubRepositoryScope | null, resource: GitHubResource, params: GitHubQueryParams = {}): GitHubQueryDescriptor | null {
  return repository ? { repository, resource, params } : null;
}
function useSnapshot<T>(value: GitHubQueryDescriptor | null): GitHubQuerySnapshot<T> {
  // Clearing drops the entries, so listen to the new one afterwards.
  const clearCount = gitHubQueryStore.getClearCount();
  const subscribe = useCallback((listener: () => void) => value ? gitHubQueryStore.subscribe(value, listener) : () => undefined, [value, clearCount]);
  const getSnapshot = useCallback(() => value ? gitHubQueryStore.getSnapshot<T>(value) : EMPTY, [value]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export type GitHubDetailSelection =
  | { itemType: "pullRequest"; number: number }
  | { itemType: "issue"; number: number };

export function getGitHubDetailDescriptor(
  repository: GitHubRepositoryScope,
  selection: GitHubDetailSelection
): GitHubQueryDescriptor {
  return {
    repository,
    resource: selection.itemType === "pullRequest" ? "pullRequestDetail" : "issueDetail",
    params: { itemType: selection.itemType, number: selection.number }
  };
}

export function useGitHubDetail<T extends GitHubPullRequestDetail | GitHubIssueDetail>(
  repository: GitHubRepositoryScope | null,
  selection: GitHubDetailSelection | null,
  autoRefresh = false
): GitHubQuerySnapshot<T> & { refresh: () => Promise<void> } {
  const stableRepository = useMemo(() => repository ? { repoPath: repository.repoPath, githubFullName: repository.githubFullName } : null,
    [repository?.repoPath, repository?.githubFullName]);
  const value = useMemo(() => stableRepository && selection ? getGitHubDetailDescriptor(stableRepository, selection) : null,
    [stableRepository, selection?.itemType, selection?.number]);
  const key = value ? getGitHubQueryKey(value) : "";
  const snapshot = useSnapshot<T>(value);

  useEffect(() => {
    if (!value) return;
    void gitHubQueryStore.ensure<T>(value).catch(() => undefined);
    return () => gitHubQueryStore.cancel(value);
  }, [key]);

  const refresh = useCallback(async () => {
    if (!value) return;
    await gitHubQueryStore.refresh<T>(value);
  }, [key]);
  const poll = useCallback(async () => { if (value) await gitHubQueryStore.refresh<T>(value, true); }, [key]);
  // The details show how long ago the item changed, and a quiet poll does not render them.
  useRelativeDate(snapshot.data?.updatedAt ?? "");

  useGitHubAutoRefresh({
    enabled: autoRefresh && Boolean(value),
    intervalMs: GITHUB_DETAIL_REFRESH_INTERVAL_MS,
    refreshing: snapshot.status === "loading" || snapshot.status === "refreshing",
    refresh: poll
  });

  return { ...snapshot, refresh };
}

export function useGitHubWorkflowRunDetail(
  repository: GitHubRepositoryScope | null,
  runId: string | null,
  autoRefresh = false
): GitHubQuerySnapshot<GitHubWorkflowRunDetail> & { refresh: () => Promise<void> } {
  const stableRepository = useMemo(() => repository ? { repoPath: repository.repoPath, githubFullName: repository.githubFullName } : null,
    [repository?.repoPath, repository?.githubFullName]);
  const value = useMemo(() => stableRepository && runId ? {
    repository: stableRepository,
    resource: "workflowRunDetail" as const,
    params: { runId }
  } : null, [stableRepository, runId]);
  const key = value ? getGitHubQueryKey(value) : "";
  const snapshot = useSnapshot<GitHubWorkflowRunDetail>(value);

  useEffect(() => {
    if (!value) return;
    void gitHubQueryStore.ensure<GitHubWorkflowRunDetail>(value).catch(() => undefined);
    return () => gitHubQueryStore.cancel(value);
  }, [key]);

  const refresh = useCallback(async () => {
    if (!value) return;
    await gitHubQueryStore.refresh<GitHubWorkflowRunDetail>(value);
  }, [key]);
  const poll = useCallback(async () => { if (value) await gitHubQueryStore.refresh<GitHubWorkflowRunDetail>(value, true); }, [key]);
  useRelativeDate(snapshot.data?.updatedAt ?? "");

  useGitHubAutoRefresh({
    enabled: autoRefresh && Boolean(value),
    intervalMs: snapshot.data?.status === "completed"
      ? GITHUB_DETAIL_REFRESH_INTERVAL_MS
      : ACTIVE_WORKFLOW_REFRESH_INTERVAL_MS,
    refreshing: snapshot.status === "loading" || snapshot.status === "refreshing",
    refresh: poll
  });

  return { ...snapshot, refresh };
}

export function useGitHubQueries(
  repository: GitHubRepositoryScope | null,
  queries?: { workflows?: GitHubWorkflowRunQuery; pullRequests?: GitHubPullRequestQuery; issues?: GitHubIssueQuery },
  activeResource: PagedResource | null = null
) {
  const stableRepository = useMemo(() => repository ? { repoPath: repository.repoPath, githubFullName: repository.githubFullName } : null,
    [repository?.repoPath, repository?.githubFullName]);
  // An account change must reach the screen at once, whatever else renders.
  useSyncExternalStore(gitHubQueryStore.onClear, gitHubQueryStore.getClearCount);
  const descriptors = useMemo(() => ({ openCounts: descriptor(stableRepository, "openCounts"), viewer: descriptor(stableRepository, "viewer") }), [stableRepository]);
  const workflows = usePagedQuery<GitHubWorkflowRun>(stableRepository, "workflowRuns", workflowRunKey, queries?.workflows);
  const counts = useSnapshot<ResourceData["openCounts"]>(descriptors.openCounts);
  const viewer = useSnapshot<ResourceData["viewer"]>(descriptors.viewer);
  const pullRequests = usePagedQuery<GitHubPullRequest>(stableRepository, "pullRequests", pullRequestKey, queries?.pullRequests);
  const issues = usePagedQuery<GitHubIssue>(stableRepository, "issues", issueKey, queries?.issues);
  const ensure = useCallback(<R extends GitHubResource>(resource: R, params: GitHubQueryParams = {}) => {
    if (!stableRepository) return Promise.resolve(undefined);
    if (resource === "workflowRuns") return workflows.ensure() as Promise<ResourceData[R] | undefined>;
    if (resource === "pullRequests") return pullRequests.ensure() as Promise<ResourceData[R] | undefined>;
    if (resource === "issues") return issues.ensure() as Promise<ResourceData[R] | undefined>;
    return gitHubQueryStore.ensure<ResourceData[R]>({ repository: stableRepository, resource, params });
  }, [stableRepository, workflows.ensure, pullRequests.ensure, issues.ensure]);
  const refresh = useCallback(<R extends GitHubResource>(resource: R, params: GitHubQueryParams = {}) => {
    if (!stableRepository) return Promise.resolve(undefined);
    if (resource === "workflowRuns") return workflows.refresh() as Promise<ResourceData[R] | undefined>;
    if (resource === "pullRequests") return pullRequests.refresh() as Promise<ResourceData[R] | undefined>;
    if (resource === "issues") return issues.refresh() as Promise<ResourceData[R] | undefined>;
    return gitHubQueryStore.refresh<ResourceData[R]>({ repository: stableRepository, resource, params });
  }, [stableRepository, workflows.refresh, pullRequests.refresh, issues.refresh]);
  const invalidate = useCallback((resource?: GitHubResource, params?: GitHubQueryParams) => {
    if (stableRepository) gitHubQueryStore.invalidate({ repository: stableRepository, ...(resource ? { resource } : {}), ...(params ? { params } : {}) });
  }, [stableRepository]);
  const activeQuery = activeResource ? { workflowRuns: workflows, pullRequests, issues }[activeResource] : null;
  const autoRefresh = useCallback(async () => {
    if (!stableRepository || !activeQuery) return;
    const openCounts = { repository: stableRepository, resource: "openCounts" as const, params: {} };
    await Promise.allSettled([
      activeQuery.poll(),
      gitHubQueryStore.refresh<ResourceData["openCounts"]>(openCounts, true)
    ]);
  }, [activeQuery?.poll, stableRepository]);
  useGitHubAutoRefresh({
    enabled: Boolean(stableRepository && activeQuery),
    intervalMs: activeQuery?.status === "error" || counts.status === "error"
      ? MAX_GITHUB_LIST_REFRESH_INTERVAL_MS
      : GITHUB_LIST_REFRESH_INTERVAL_MS,
    refreshing: activeQuery?.status === "loading" || activeQuery?.status === "refreshing",
    refresh: autoRefresh
  });
  return { workflows, counts, pullRequests, issues, viewer, ensure, refresh, invalidate,
    loadMore: (resource: "workflowRuns" | "pullRequests" | "issues") => ({ workflowRuns: workflows, pullRequests, issues }[resource].loadMore()) };
}

type PagedResource = "workflowRuns" | "pullRequests" | "issues";
interface PagedSnapshot<T> extends GitHubQuerySnapshot<T[]> {
  nextPage: number | null;
  totalCount: number | null;
  loadingMore: boolean;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  poll: () => Promise<void>;
  ensure: () => Promise<void>;
}
type PagedState<T> = GitHubQuerySnapshot<T[]> & Pick<PagedSnapshot<T>, "nextPage" | "totalCount" | "loadingMore">;

function usePagedQuery<T>(repository: GitHubRepositoryScope | null, resource: PagedResource, keyOf: (item: T) => string | number, query?: GitHubWorkflowRunQuery | GitHubPullRequestQuery | GitHubIssueQuery): PagedSnapshot<T> {
  const [snapshot, setSnapshot] = useState<PagedState<T>>({ status: "idle", data: undefined, error: "", failure: null, updatedAt: null, isStale: true, nextPage: null, totalCount: null, loadingMore: false });
  const generation = useRef(0);
  const busy = useRef(false);
  const polling = useRef(false);
  const shown = useRef(snapshot);
  shown.current = snapshot;
  const lastLoadedPage = useRef(1);
  const canonicalQuery = canonicalPageQuery(resource, query);
  const queryKey = JSON.stringify(canonicalQuery);
  const repositoryKey = repository ? `${repository.repoPath}\0${repository.githubFullName}\0${gitHubQueryStore.getClearCount()}\0${queryKey}` : "";
  const pageDescriptor = useCallback((page: number): GitHubQueryDescriptor | null => repository ? {
    repository,
    resource,
    params: { page, ...(Object.keys(canonicalQuery).length ? { query: canonicalQuery } : {}) }
  } : null, [repositoryKey, resource, queryKey]);
  useEffect(() => {
    generation.current += 1;
    busy.current = false;
    lastLoadedPage.current = 1;
    // Show page 1 of a list seen earlier until the usual request replaces it. A failed read or a change made
    // in Githead marks the entry stale, and then the list starts empty.
    const first = pageDescriptor(1);
    const stored = first ? gitHubQueryStore.getSnapshot<GitHubPage<T>>(first) : null;
    const known = stored && !stored.isStale && stored.data?.items.length ? stored.data : null;
    setSnapshot({ status: "idle", data: known?.items, error: "", failure: null, updatedAt: known ? stored!.updatedAt : null, isStale: true, nextPage: known?.nextPage ?? null, totalCount: known?.totalCount ?? null, loadingMore: false });
    return () => { generation.current += 1; };
  }, [repositoryKey]);

  const request = useCallback(async (page: number, replace: boolean, background = false) => {
    const value = pageDescriptor(page);
    // A quiet poll leaves the buttons enabled, so what the user asks for replaces it.
    if (!value || (busy.current && (background || !polling.current))) return;
    busy.current = true;
    polling.current = background;
    const requestGeneration = ++generation.current;
    const lastPage = replace ? lastLoadedPage.current : page;
    // A poll over good rows says nothing until it has a different result or a failure.
    const quiet = background && shown.current.status === "success";
    if (!quiet) setSnapshot((current) => ({ ...current, status: current.data === undefined ? "loading" : "refreshing", loadingMore: !replace, error: "", failure: null }));
    try {
      let result = await gitHubQueryStore.refresh<GitHubPage<T>>(value, background);
      if (generation.current !== requestGeneration) return;
      const totalCount = result.totalCount;
      const items = [...result.items];
      while (result.nextPage !== null && result.nextPage > result.page && result.nextPage <= lastPage) {
        const nextValue = pageDescriptor(result.nextPage);
        if (!nextValue) return;
        result = await gitHubQueryStore.refresh<GitHubPage<T>>(nextValue, background);
        if (generation.current !== requestGeneration) return;
        items.push(...result.items);
      }
      lastLoadedPage.current = result.page;
      const known = shown.current;
      const merged = mergeItems(replace ? [] : known.data ?? [], items, keyOf);
      const same = isSameData(known.data, merged);
      if (quiet && same && known.nextPage === result.nextPage && known.totalCount === totalCount) return;
      setSnapshot({ status: "success", data: same ? known.data : merged, error: "", failure: null, updatedAt: Date.now(), isStale: false, nextPage: result.nextPage, totalCount, loadingMore: false });
    } catch (error) {
      if (generation.current !== requestGeneration) return;
      setSnapshot((current) => ({
        ...current,
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        failure: error instanceof GitHubQueryError ? error.failure : null,
        isStale: true,
        loadingMore: false
      }));
    } finally {
      if (generation.current === requestGeneration) busy.current = false;
    }
  }, [pageDescriptor, keyOf]);
  const loadMore = useCallback(async () => { if (snapshot.nextPage !== null) await request(snapshot.nextPage, false); }, [request, snapshot.nextPage]);
  const refresh = useCallback(() => request(1, true), [request]);
  const poll = useCallback(() => request(1, true, true), [request]);
  // Nothing has been requested for this repository and query yet, even if known rows are shown.
  const idle = snapshot.status === "idle";
  const ensure = useCallback(async () => {
    const value = pageDescriptor(1);
    if (value && (idle || snapshot.data === undefined || gitHubQueryStore.getSnapshot(value).isStale)) await request(1, true);
  }, [pageDescriptor, request, idle, snapshot.data]);
  return { ...snapshot, loadMore, refresh, poll, ensure };
}

function canonicalPageQuery(resource: PagedResource, query: GitHubWorkflowRunQuery | GitHubPullRequestQuery | GitHubIssueQuery | undefined): Record<string, unknown> {
  if (!query) return {};
  const entries = Object.entries(query).filter(([, value]) => value !== undefined && value !== "");
  return Object.fromEntries(entries.filter(([key, value]) => {
    if (resource === "workflowRuns") return !(key === "sortDirection" && value === "desc");
    return !((key === "sort" && value === "updated") || (key === "direction" && value === "desc"));
  }).sort(([a], [b]) => a.localeCompare(b)));
}

function mergeItems<T>(existing: T[], incoming: T[], keyOf: (item: T) => string | number): T[] {
  const positions = new Map(existing.map((item, index) => [keyOf(item), index]));
  const merged = [...existing];
  for (const item of incoming) {
    const index = positions.get(keyOf(item));
    if (index === undefined) { positions.set(keyOf(item), merged.length); merged.push(item); }
    else merged[index] = item;
  }
  return merged;
}
