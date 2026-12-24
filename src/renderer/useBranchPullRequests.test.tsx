// @vitest-environment jsdom
import { renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitHubBranchPullRequests, GitHubBranchPullRequestsRequest, GitHubOperationResult, RepoSummary } from "../shared/types";
import { buildBranchItems } from "./branchOptions";
import type { QuickSwitcherItem } from "./quickSwitcherItems";
import { useBranchPullRequests } from "./useBranchPullRequests";

type Result = GitHubOperationResult<GitHubBranchPullRequests[]>;

const summary = {
  isValid: true, remotes: [], remoteBranches: [], defaultRemoteBranch: null,
  githubRepository: { owner: "acme", name: "app", fullName: "acme/app", webUrl: "" }
} as unknown as RepoSummary;

function rows(...names: string[]): QuickSwitcherItem[] {
  return buildBranchItems({
    repoPath: "/r", currentBranch: null, branches: [],
    remoteBranches: names.map((branch) => ({ name: `origin/${branch}`, remote: "origin", branch }))
  }).map((item) => ({ kind: "branch", payload: { item, choice: null } }) as unknown as QuickSwitcherItem);
}

const answer = (branches: string[]): Result => ({ ok: true, rateLimit: null, data: branches.map((branch) => ({ branch, pullRequests: [{
  number: 1, title: "", state: "open", draft: false, url: "", baseRepositoryFullName: "acme/app",
  headRepositoryFullName: "acme/app", headBranch: branch, headSha: ""
}] })) });

function install(load: (request: GitHubBranchPullRequestsRequest) => Promise<Result>) {
  const bridge = { getGitHubBranchPullRequests: vi.fn(load), cancelGitHubRequest: vi.fn(async () => undefined) };
  Object.defineProperty(window, "githead", { configurable: true, value: bridge });
  return bridge;
}

afterEach(() => { Reflect.deleteProperty(window, "githead"); });

describe("useBranchPullRequests", () => {
  const props = (items: QuickSwitcherItem[], enabled = true) => ({ repoPath: "/r", summary, items, enabled });

  it("requests each branch once and in chunks", async () => {
    const bridge = install(async ({ branches }) => answer(branches));
    const names = Array.from({ length: 70 }, (_, index) => `b${index}`);
    const { result, rerender } = renderHook(useBranchPullRequests, { initialProps: props(rows(...names)) });
    await waitFor(() => expect(result.current.size).toBe(70));
    expect(bridge.getGitHubBranchPullRequests.mock.calls.map(([request]) => request.branches.length)).toEqual([60, 10]);

    rerender(props(rows("b1", "new")));
    await waitFor(() => expect([...result.current.keys()]).toEqual(["remote:origin/b1", "remote:origin/new"]));
    expect(bridge.getGitHubBranchPullRequests.mock.lastCall?.[0].branches).toEqual(["new"]);
  });

  it("retries failed branches when the list changes", async () => {
    let fail = true;
    install(async ({ branches }) => {
      if (fail) throw new Error("offline");
      return answer(branches);
    });
    const { result, rerender } = renderHook(useBranchPullRequests, { initialProps: props(rows("a")) });
    await waitFor(() => expect(window.githead.getGitHubBranchPullRequests).toHaveBeenCalledTimes(1));
    fail = false;
    rerender(props(rows("a", "b")));
    await waitFor(() => expect(result.current.size).toBe(2));
  });

  it("cancels the running request on close and makes none while disabled", async () => {
    const bridge = install(() => new Promise(() => undefined));
    const { rerender, unmount } = renderHook(useBranchPullRequests, { initialProps: props(rows("a"), false) });
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(bridge.getGitHubBranchPullRequests).not.toHaveBeenCalled();
    rerender(props(rows("a")));
    await waitFor(() => expect(bridge.getGitHubBranchPullRequests).toHaveBeenCalledTimes(1));
    unmount();
    expect(bridge.cancelGitHubRequest).toHaveBeenCalledWith({ requestId: bridge.getGitHubBranchPullRequests.mock.calls[0]![0].requestId });
  });
});
