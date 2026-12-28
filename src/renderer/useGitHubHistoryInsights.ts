import { Effect } from "effect";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitHubHistoryInsights, GitHubPullRequestAssociation } from "../shared/types";
import { forkEffect, tryPromise } from "../shared/effectRuntime";

interface GitHubHistoryScope {
  repoPath: string;
  githubFullName: string;
  currentBranch: string | null;
  headSha: string | null;
  commitShas: string[];
  /**
   * Changes when the branch's commits are published (upstream and ahead count), so commits that
   * GitHub did not know before a push are looked up again.
   */
  publishRevision?: string;
  enabled: boolean;
}

const EMPTY_INSIGHTS: GitHubHistoryInsights = { currentBranchPullRequests: [], commits: [], unavailableCommitShas: [] };
const NO_PULL_REQUESTS: GitHubPullRequestAssociation[] = [];

/** `key` names one request: the scope key followed by the commits it asked for. */
type InsightsRequest =
  | { kind: "idle" }
  | { kind: "loading"; key: string }
  | { kind: "failed"; scopeKey: string; error: string };

interface InsightsState {
  /** The last answer. It stays while more rows load in the same scope. */
  result: { key: string; scopeKey: string; data: GitHubHistoryInsights } | null;
  request: InsightsRequest;
}

const INITIAL_STATE: InsightsState = { result: null, request: { kind: "idle" } };

/**
 * Prefix of the effect key for results that hold the current branch's pull requests. A branch keeps
 * its pull requests across new commits; a detached HEAD only matches the same commit.
 */
function branchPullRequestKeyPrefix(scope: GitHubHistoryScope): string | null {
  if (!scope.repoPath || !scope.githubFullName) return null;
  if (scope.currentBranch) return `${scope.repoPath}\0${scope.githubFullName}\0${scope.currentBranch}\0`;
  return scope.headSha ? `${scope.repoPath}\0${scope.githubFullName}\0\0${scope.headSha}\0` : null;
}

export function useGitHubHistoryInsights(scope: GitHubHistoryScope) {
  const shasKey = useMemo(() => [...new Set(scope.commitShas)].sort().join(","), [scope.commitShas]);
  const [generation, setGeneration] = useState(0);
  const [state, setState] = useState(INITIAL_STATE);
  const scopeKey = scope.repoPath && scope.githubFullName
    ? `${scope.repoPath}\0${scope.githubFullName}\0${scope.currentBranch ?? ""}\0${scope.headSha ?? ""}\0`
    : "";
  const requestGeneration = useRef(0);
  const retry = useCallback(() => setGeneration((value) => value + 1), []);

  useEffect(() => {
    if (!scope.enabled || !scopeKey || !shasKey || typeof window.githead.getGitHubHistoryInsights !== "function") return;
    const key = `${scopeKey}${shasKey}`;
    const currentGeneration = ++requestGeneration.current;
    const requestId = `history-insights:${currentGeneration}:${Date.now()}`;
    // Loading more rows keeps the badges already shown; the main process serves them from its
    // per-commit cache and fetches only the new rows.
    setState((current) => ({
      result: current.result?.scopeKey === scopeKey ? current.result : null,
      request: { kind: "loading", key }
    }));
    const program = tryPromise(() => window.githead.getGitHubHistoryInsights({
      repoPath: scope.repoPath, requestId, currentBranch: scope.currentBranch,
      headSha: scope.headSha, commitShas: shasKey.split(",")
    })).pipe(Effect.onInterrupt(() =>
      typeof window.githead.cancelGitHubRequest === "function"
        ? Effect.promise(() => window.githead.cancelGitHubRequest({ requestId }).catch(() => undefined))
        : Effect.succeed(undefined)
    ));
    const running = forkEffect(program);
    void running.promise.then((result) => {
      if (requestGeneration.current !== currentGeneration) return;
      if (result.ok) setState({ result: { key, scopeKey, data: result.data }, request: { kind: "idle" } });
      else if (result.error.kind === "cancelled") setState((current) => ({ ...current, request: { kind: "idle" } }));
      else setState({ result: null, request: { kind: "failed", scopeKey, error: result.error.message } });
    }).catch((error: unknown) => {
      if (requestGeneration.current === currentGeneration) {
        setState({ result: null, request: { kind: "failed", scopeKey, error: error instanceof Error ? error.message : "GitHub history enrichment is unavailable." } });
      }
    });
    return () => {
      requestGeneration.current += 1;
      running.interrupt();
      // Nothing else ends the loading state when the scope is disabled instead of replaced.
      setState((current) => current.request.kind === "loading" ? { ...current, request: { kind: "idle" } } : current);
    };
  }, [generation, scope.currentBranch, scope.enabled, scope.githubFullName, scope.headSha, scope.publishRevision, scope.repoPath, scopeKey, shasKey]);

  // Insights refresh only while History is open, so the last state can belong to another repository or
  // branch. Everything is exposed only for the current scope.
  const { result, request } = state;
  const answered = result !== null && (request.kind !== "loading" || request.key === result.key);
  const data = result && result.scopeKey === scopeKey ? result.data : EMPTY_INSIGHTS;
  const loaded = answered && result.scopeKey === scopeKey;
  const loading = request.kind === "loading" && scopeKey !== "" && request.key.startsWith(scopeKey);
  const error = request.kind === "failed" && request.scopeKey === scopeKey ? request.error : "";
  const branchKeyPrefix = branchPullRequestKeyPrefix(scope);
  const branchPullRequestsLoaded = answered && branchKeyPrefix !== null && result.scopeKey.startsWith(branchKeyPrefix);
  const currentBranchPullRequests = branchPullRequestsLoaded ? result.data.currentBranchPullRequests : NO_PULL_REQUESTS;

  return useMemo(
    () => ({ data, loading, loaded, error, retry, currentBranchPullRequests, branchPullRequestsLoaded }),
    [branchPullRequestsLoaded, currentBranchPullRequests, data, error, loaded, loading, retry]
  );
}
