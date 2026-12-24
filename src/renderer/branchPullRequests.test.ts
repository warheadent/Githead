import { describe, expect, it } from "vite-plus/test";
import type { GitHubPullRequestAssociation, RepoSummary } from "../shared/types";
import { buildBranchItems } from "./branchOptions";
import { getBranchPullRequestHead, selectBranchPullRequests } from "./branchPullRequests";

const main = { name: "origin/main", remote: "origin", branch: "main" };
const summary = {
  isValid: true,
  remotes: [
    { name: "origin", url: "https://github.com/acme/app.git", direction: "fetch" },
    { name: "fork", url: "git@github.com:sam/app.git", direction: "fetch" },
    { name: "other", url: "https://example.com/app.git", direction: "fetch" }
  ],
  remoteBranches: [main],
  defaultRemoteBranch: main,
  githubRepository: { owner: "acme", name: "app", fullName: "acme/app", webUrl: "https://github.com/acme/app" }
} as unknown as RepoSummary;

function localHead(name: string, upstream: string | null) {
  const [item] = buildBranchItems({ repoPath: "/r", currentBranch: null, branches: [{ name, current: false, upstream }], remoteBranches: [] });
  return getBranchPullRequestHead(item!, summary);
}

function pullRequest(number: number, state: string, head: string | null, base = "acme/app"): GitHubPullRequestAssociation {
  return { number, title: "", state, draft: false, url: "", baseRepositoryFullName: base, headRepositoryFullName: head, headBranch: "x", headSha: "" };
}

describe("getBranchPullRequestHead", () => {
  it("resolves local branches through their upstream", () => {
    expect(localHead("fix", null)).toMatchObject({ branch: "fix", repositoryFullName: "acme/app" });
    expect(localHead("local-name", "origin/feat/x")).toMatchObject({ branch: "feat/x", repositoryFullName: "acme/app" });
    expect(localHead("pr-4", "fork/patch-1")).toMatchObject({ branch: "patch-1", repositoryFullName: "sam/app" });
    expect(localHead("x", "other/x")).toBeNull();
  });

  it("ignores a default branch upstream left over from creating the branch", () => {
    expect(localHead("fix", "origin/main")).toMatchObject({ branch: "fix" });
    expect(localHead("main", "origin/main")).toMatchObject({ branch: "main" });
  });
});

describe("selectBranchPullRequests", () => {
  const head = { branch: "x", repositoryFullName: "Acme/App", onOrigin: true };

  it("drops same-named fork branches and puts open pull requests first", () => {
    const result = selectBranchPullRequests([
      pullRequest(5, "open", "sam/app"), pullRequest(4, "merged", "acme/app"), pullRequest(3, "open", "acme/app"), pullRequest(2, "closed", null)
    ], head);
    expect(result.map((entry) => entry.number)).toEqual([3, 4]);
  });

  it("matches origin after the repository was renamed", () => {
    expect(selectBranchPullRequests([pullRequest(1, "open", "acme/new", "acme/new")], head)).toHaveLength(1);
  });
});
