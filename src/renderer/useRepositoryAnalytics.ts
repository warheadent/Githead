import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GitHubFailure,
  GitHubWorkflowAnalytics,
  GitHubWorkflowAnalyticsRange,
  RepositoryAnalytics,
  RepositoryAnalyticsProgress
} from "../shared/types";
import { getRepoPathKey } from "./repositorySnapshotCache";
import { useLatestState } from "./useLatestState";

export interface RepositoryAnalyticsState {
  data: RepositoryAnalytics | null;
  loading: boolean;
  error: string;
  progress: RepositoryAnalyticsProgress | null;
}

/** The failure of one input. Another `excludePaths` value has not been tried yet. */
interface AnalyticsFailure {
  error: string;
  excludePaths: boolean;
}

type AnalyticsRequest =
  | { kind: "idle"; failure: AnalyticsFailure | null }
  /** A check of loaded data. Nothing on screen changes until it reports progress. */
  | { kind: "background"; id: string; failure: AnalyticsFailure | null }
  | { kind: "foreground"; id: string; progress: RepositoryAnalyticsProgress | null };

interface AnalyticsLoad {
  data: RepositoryAnalytics | null;
  /** The inputs may have changed since the last request started. */
  stale: boolean;
  request: AnalyticsRequest;
}

const INITIAL_LOAD: AnalyticsLoad = { data: null, stale: false, request: { kind: "idle", failure: null } };
/** Ref updates arrive in bursts during fetch and pull; wait for them to settle. */
const STALE_RELOAD_DELAY_MS = 750;

function isSamePath(a: string, b: string): boolean {
  return getRepoPathKey(a) === getRepoPathKey(b);
}

/**
 * Loads repository analytics while the view is active. Results stay on screen
 * while a refresh runs. Commits, branch changes, and fetches mark the data
 * stale. Background checks keep charts settled until an input changes.
 */
export function useRepositoryAnalytics(repoPath: string, enabled: boolean, active: boolean, excludePaths: boolean) {
  const { state, latest, update } = useLatestState(INITIAL_LOAD);
  const counter = useRef(0);

  const cancel = useCallback(() => {
    const { request } = latest.current;
    if (request.kind === "idle") return;
    update((current) => ({ ...current, request: { kind: "idle", failure: null } }));
    void window.githead.cancelRepositoryRead({ requestId: request.id });
  }, [latest, update]);

  const load = useCallback(async (background = false): Promise<void> => {
    if (!enabled || !repoPath) return;
    const { data: known, request: previous } = latest.current;
    cancel();
    counter.current += 1;
    const id = `analytics:${counter.current}`;
    const finish = (next: (current: AnalyticsLoad) => AnalyticsLoad): void => {
      update((current) => current.request.kind !== "idle" && current.request.id === id ? next(current) : current);
    };
    update((current) => ({
      ...current,
      stale: false,
      request: background
        ? { kind: "background", id, failure: previous.kind === "foreground" ? null : previous.failure }
        : { kind: "foreground", id, progress: null }
    }));
    try {
      const data = await window.githead.getRepositoryAnalytics({
        repoPath, excludePaths, requestId: id,
        ...(background && known ? { knownInputKey: known.inputKey } : {})
      });
      finish((current) => ({ ...current, data: data ?? current.data, request: { kind: "idle", failure: null } }));
    } catch (error) {
      const failure = { error: error instanceof Error ? error.message : "Unable to analyze the repository.", excludePaths };
      finish((current) => ({ ...current, request: { kind: "idle", failure } }));
    }
  }, [cancel, enabled, excludePaths, latest, repoPath, update]);

  useEffect(() => {
    update(() => INITIAL_LOAD);
    return cancel;
  }, [cancel, repoPath, update]);

  useEffect(() => window.githead.onRepositoryAnalyticsProgress((progress) => {
    update((current) => current.request.kind !== "idle" && current.request.id === progress.requestId
      ? { ...current, request: { kind: "foreground", id: current.request.id, progress } }
      : current);
  }), [update]);

  const markStale = useCallback(() => update((current) => current.stale ? current : { ...current, stale: true }), [update]);

  useEffect(() => window.githead.onRepoChanged((event) => {
    if (event.reason !== "filesystem" && isSamePath(event.repoPath, repoPath)) markStale();
  }), [markStale, repoPath]);

  // Recheck on return and at the next local day, including mailmap/config
  // changes outside the watched working tree. No progress is shown for a hit.
  useEffect(() => {
    if (!enabled || !active) return;
    const invalidate = () => { if (latest.current.data) markStale(); };
    const onVisible = () => { if (document.visibilityState === "visible") invalidate(); };
    let timer: number;
    const scheduleDay = () => {
      const next = new Date();
      next.setHours(24, 0, 0, 0);
      timer = window.setTimeout(() => { invalidate(); scheduleDay(); }, Math.max(1, next.getTime() - Date.now()));
    };
    invalidate();
    scheduleDay();
    window.addEventListener("focus", invalidate);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", invalidate);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [active, enabled, latest, markStale, repoPath]);

  const { data, stale, request } = state;
  const pending = request.kind !== "idle";
  const failure = request.kind !== "foreground" && request.failure?.excludePaths === excludePaths ? request.failure : null;
  const needsLoad = enabled && active && !pending && !failure
    && (data === null || data.excludePaths !== excludePaths || !isSamePath(data.repoPath, repoPath));
  useEffect(() => {
    if (needsLoad) void load();
  }, [load, needsLoad]);

  useEffect(() => {
    if (!stale || !active || !enabled || pending || data === null) return;
    const timer = window.setTimeout(() => { void load(true); }, STALE_RELOAD_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [active, enabled, load, stale, data, pending]);

  const analytics: RepositoryAnalyticsState = {
    data,
    loading: request.kind === "foreground",
    error: failure?.error ?? "",
    progress: request.kind === "foreground" ? request.progress : null
  };
  return { ...analytics, refresh: load };
}

export interface WorkflowAnalyticsState {
  data: GitHubWorkflowAnalytics | null;
  range: GitHubWorkflowAnalyticsRange | null;
  loading: boolean;
  failure: GitHubFailure | null;
  loadedAt: number;
}

const initialWorkflowState: WorkflowAnalyticsState = { data: null, range: null, loading: false, failure: null, loadedAt: 0 };
/** CI data is remote and rate limited, so reopening the section reuses recent results. */
const WORKFLOW_ANALYTICS_MAX_AGE_MS = 5 * 60_000;

export function useGitHubWorkflowAnalytics(repoPath: string, enabled: boolean, active: boolean, range: GitHubWorkflowAnalyticsRange) {
  const [state, setState] = useState<WorkflowAnalyticsState>(initialWorkflowState);
  const requestRef = useRef<string | null>(null);
  const counter = useRef(0);

  const cancel = useCallback(() => {
    const current = requestRef.current;
    requestRef.current = null;
    if (current) void window.githead.cancelGitHubRequest({ requestId: current });
  }, []);

  const load = useCallback(async (): Promise<void> => {
    if (!enabled || !repoPath) return;
    cancel();
    counter.current += 1;
    const requestId = `workflow-analytics:${counter.current}`;
    requestRef.current = requestId;
    setState((current) => ({ ...current, loading: true, failure: null }));
    try {
      const result = await window.githead.getGitHubWorkflowAnalytics({ repoPath, range, requestId });
      if (requestRef.current !== requestId) return;
      requestRef.current = null;
      setState((current) => result.ok
        ? { data: result.data, range, loading: false, failure: null, loadedAt: Date.now() }
        : { ...current, range, loading: false, failure: result.error, loadedAt: Date.now() });
    } catch (error) {
      if (requestRef.current !== requestId) return;
      requestRef.current = null;
      setState((current) => ({
        ...current,
        range,
        loading: false,
        loadedAt: Date.now(),
        failure: { kind: "unexpected", message: error instanceof Error ? error.message : "Unable to load workflow runs.", retryable: true, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null }
      }));
    }
  }, [cancel, enabled, range, repoPath]);

  useEffect(() => {
    setState(initialWorkflowState);
    return cancel;
  }, [cancel, repoPath]);

  const needsLoad = enabled && active && !state.loading
    && (state.range !== range || (state.failure === null && Date.now() - state.loadedAt > WORKFLOW_ANALYTICS_MAX_AGE_MS));
  useEffect(() => {
    if (needsLoad) void load();
  }, [load, needsLoad]);

  return { ...state, refresh: load };
}
