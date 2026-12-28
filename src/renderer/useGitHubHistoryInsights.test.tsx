// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitHubHistoryInsights, GitHubOperationResult } from "../shared/types";
import { useGitHubHistoryInsights } from "./useGitHubHistoryInsights";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);
const insights = (shas: string[]): GitHubHistoryInsights => ({
  currentBranchPullRequests: [],
  commits: shas.map((commitSha) => ({ commitSha, pullRequests: [], checkState: "success", checkCounts: null })),
  unavailableCommitShas: []
});

function installBridge() {
  const pending: Array<(result: GitHubOperationResult<GitHubHistoryInsights>) => void> = [];
  const getGitHubHistoryInsights = vi.fn(() => new Promise<GitHubOperationResult<GitHubHistoryInsights>>((resolve) => pending.push(resolve)));
  Object.defineProperty(window, "githead", {
    configurable: true,
    value: { getGitHubHistoryInsights, cancelGitHubRequest: vi.fn(async () => undefined) }
  });
  return { getGitHubHistoryInsights, pending };
}

afterEach(() => {
  Reflect.deleteProperty(window, "githead");
});

describe("useGitHubHistoryInsights", () => {
  const scope = (commitShas: string[], repoPath = "/repo", publishRevision = "origin/main\u00001") => ({
    repoPath, githubFullName: "openai/githead", currentBranch: "main", headSha: shaA, commitShas, publishRevision, enabled: true
  });

  it("keeps loaded badges while more rows load in the same scope", async () => {
    const bridge = installBridge();
    const { result, rerender } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    bridge.pending[0]!({ ok: true, data: insights([shaA]), rateLimit: null });
    await waitFor(() => expect(result.current.data.commits).toHaveLength(1));

    rerender(scope([shaA, shaB]));
    await waitFor(() => expect(bridge.pending).toHaveLength(2));
    expect(result.current.loading).toBe(true);
    expect(result.current.data.commits.map((commit) => commit.commitSha)).toEqual([shaA]);

    bridge.pending[1]!({ ok: true, data: insights([shaA, shaB]), rateLimit: null });
    await waitFor(() => expect(result.current.data.commits).toHaveLength(2));
  });

  it("clears badges when the repository changes", async () => {
    const bridge = installBridge();
    const { result, rerender } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    bridge.pending[0]!({ ok: true, data: insights([shaA]), rateLimit: null });
    await waitFor(() => expect(result.current.data.commits).toHaveLength(1));

    rerender(scope([shaA], "/other"));
    await waitFor(() => expect(bridge.pending).toHaveLength(2));
    expect(result.current.data.commits).toEqual([]);
  });

  it("asks again on Retry after a partial failure", async () => {
    const bridge = installBridge();
    const { result } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA, shaB]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    bridge.pending[0]!({ ok: false, error: {
      kind: "rateLimited", message: "rate limited", retryable: true, retryAfterAt: null, outcomeUnknown: false, source: "combined", rateLimit: null
    } });
    await waitFor(() => expect(result.current.error).toBe("rate limited"));

    act(() => result.current.retry());
    await waitFor(() => expect(bridge.pending).toHaveLength(2));
    bridge.pending[1]!({ ok: true, data: insights([shaA, shaB]), rateLimit: null });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    expect(result.current.error).toBe("");
  });

  it("asks again after a push without clearing loaded badges", async () => {
    const bridge = installBridge();
    const { result, rerender } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    bridge.pending[0]!({ ok: true, data: insights([shaA]), rateLimit: null });
    await waitFor(() => expect(result.current.loaded).toBe(true));

    rerender(scope([shaA], "/repo", "origin/main\u00000"));
    await waitFor(() => expect(bridge.pending).toHaveLength(2));
    expect(result.current.data.commits).toHaveLength(1);
    expect(result.current.loaded).toBe(true);
  });

  it.each(["failed", "running"])("reports nothing for a repository without GitHub after a %s request", async (request) => {
    const bridge = installBridge();
    const { result, rerender } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    if (request === "failed") {
      bridge.pending[0]!({ ok: false, error: {
        kind: "offline", message: "offline", retryable: true, retryAfterAt: null, outcomeUnknown: false, source: "combined", rateLimit: null
      } });
      await waitFor(() => expect(result.current.error).toBe("offline"));
    }

    rerender({ ...scope([shaB], ""), githubFullName: "", enabled: false });
    expect(result.current).toMatchObject({ error: "", loading: false, loaded: false });
  });

  it("stops loading when History closes during a request and keeps the badges it had", async () => {
    const bridge = installBridge();
    const { result, rerender } = renderHook((props) => useGitHubHistoryInsights(props), { initialProps: scope([shaA]) });
    await waitFor(() => expect(bridge.pending).toHaveLength(1));
    bridge.pending[0]!({ ok: true, data: insights([shaA]), rateLimit: null });
    await waitFor(() => expect(result.current.loaded).toBe(true));
    rerender(scope([shaA, shaB]));
    expect(result.current.loading).toBe(true);

    rerender({ ...scope([shaA, shaB]), enabled: false });
    expect(result.current.loading).toBe(false);
    expect(result.current.data.commits).toHaveLength(1);
  });
});
