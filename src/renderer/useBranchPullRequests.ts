import { useEffect, useMemo, useRef, useState } from "react";
import { GITHUB_BRANCH_PULL_REQUESTS_MAX_BRANCHES, type GitHubPullRequestAssociation, type RepoSummary } from "../shared/types";
import { getBranchPullRequestHead, selectBranchPullRequests, type BranchPullRequestHead } from "./branchPullRequests";
import type { QuickSwitcherItem } from "./quickSwitcherItems";

/** Lets typing settle, because each keystroke can bring new branches into the list. */
const REQUEST_DELAY_MS = 100;

interface BranchPullRequestsScope {
  repoPath: string;
  summary: RepoSummary | null;
  /** The rows to load pull requests for. Rows that are not branches are ignored. */
  items: readonly QuickSwitcherItem[];
  enabled: boolean;
}

type LoadedBranches = ReadonlyMap<string, readonly GitHubPullRequestAssociation[]>;

/** One repository's loading state. Replaced when the repository changes, so late results are dropped. */
interface Session {
  requested: Set<string>;
  queue: string[];
  loading: boolean;
  activeRequestId: string | null;
  closed: boolean;
}

const NO_BRANCHES: LoadedBranches = new Map();
let nextRequestId = 0;

/**
 * Loads the pull requests of the given branch rows, keyed by BranchItem value. Each branch loads once while the list
 * is open. Rows stay without pull requests when GitHub is unavailable, because the branch list works without them.
 */
export function useBranchPullRequests({ repoPath, summary, items, enabled }: BranchPullRequestsScope): LoadedBranches {
  const githubFullName = summary?.isValid ? summary.githubRepository?.fullName ?? "" : "";
  const active = enabled && Boolean(repoPath && githubFullName);
  const sessionRef = useRef<Session | null>(null);
  const [loaded, setLoaded] = useState<LoadedBranches>(NO_BRANCHES);

  const heads = useMemo(() => {
    const result = new Map<string, BranchPullRequestHead>();
    if (!active || !summary) return result;
    for (const item of items) {
      if (item.kind !== "branch") continue;
      const head = getBranchPullRequestHead(item.payload.item, summary);
      if (head) result.set(item.payload.item.value, head);
    }
    return result;
  }, [active, items, summary]);

  useEffect(() => {
    if (!active) return;
    const session: Session = { requested: new Set(), queue: [], loading: false, activeRequestId: null, closed: false };
    sessionRef.current = session;
    return () => {
      session.closed = true;
      sessionRef.current = null;
      setLoaded(NO_BRANCHES);
      if (session.activeRequestId) {
        void window.githead.cancelGitHubRequest({ requestId: session.activeRequestId }).catch(() => undefined);
      }
    };
  }, [active, githubFullName, repoPath]);

  useEffect(() => {
    if (heads.size === 0) return;
    const timer = setTimeout(() => {
      const session = sessionRef.current;
      if (!session) return;
      for (const { branch } of heads.values()) {
        if (session.requested.has(branch)) continue;
        session.requested.add(branch);
        session.queue.push(branch);
      }
      void loadQueue(session, repoPath, (entries) => setLoaded((current) => new Map([...current, ...entries])));
    }, REQUEST_DELAY_MS);
    return () => clearTimeout(timer);
  }, [githubFullName, heads, repoPath]);

  return useMemo(() => {
    const result = new Map<string, readonly GitHubPullRequestAssociation[]>();
    for (const [value, head] of heads) {
      const pullRequests = selectBranchPullRequests(loaded.get(head.branch) ?? [], head);
      if (pullRequests.length) result.set(value, pullRequests);
    }
    return result;
  }, [heads, loaded]);
}

/** Requests the queued branches in order, one request at a time, so the first rows fill in first. */
async function loadQueue(
  session: Session,
  repoPath: string,
  onLoaded: (entries: Array<[string, readonly GitHubPullRequestAssociation[]]>) => void
): Promise<void> {
  if (session.loading) return;
  session.loading = true;
  while (!session.closed && session.queue.length) {
    const branches = session.queue.splice(0, GITHUB_BRANCH_PULL_REQUESTS_MAX_BRANCHES);
    const requestId = `branch-pull-requests:${++nextRequestId}:${Date.now()}`;
    session.activeRequestId = requestId;
    const result = await window.githead.getGitHubBranchPullRequests({ repoPath, requestId, branches }).catch(() => null);
    session.activeRequestId = null;
    if (session.closed) return;
    if (!result?.ok) {
      // Forget these branches, so the next change to the list tries them again.
      for (const branch of [...branches, ...session.queue.splice(0)]) session.requested.delete(branch);
      break;
    }
    onLoaded(result.data.map(({ branch, pullRequests }) => [branch, pullRequests]));
  }
  session.loading = false;
}
