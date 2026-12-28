import { describe, expect, it, vi } from "vite-plus/test";
import { PULL_REQUEST_MOVED_MESSAGE, type GitHubRepository } from "../shared/types";
import { DefaultGitHubClient, GitHubHttpError, type GitHubApiClient, type GitHubClientRequest, type GitHubClientResponse } from "./githubClient";
import { forgetUnpublishedHistoryAfterPush, GitHubService } from "./githubService";

const repository: GitHubRepository = {
  owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead"
};

describe("GitHubService", () => {
  it("pages workflow runs for analytics from the start of the previous window", async () => {
    const now = new Date(2026, 9, 8, 12).getTime();
    const run = (id: number, conclusion: string, daysAgo: number) => {
      const created = new Date(now - daysAgo * 86_400_000).toISOString();
      return { id, name: "Build", status: "completed", conclusion, run_attempt: 1, head_branch: "main", created_at: created, run_started_at: created, updated_at: new Date(Date.parse(created) + 300_000).toISOString() };
    };
    const fullPage = Array.from({ length: 100 }, (_, index) => run(index + 1, index % 4 === 0 ? "failure" : "success", 1));
    const client = new FakeClient([{ workflow_runs: fullPage }, { workflow_runs: [run(500, "success", 45), run(501, "skipped", 2)] }]);
    const result = await new GitHubService(provider(repository), client, () => now).getWorkflowAnalytics({ repoPath: "D:\\Repo", range: "d30" });

    expect(client.calls).toHaveLength(2);
    const url = new URL(`https://api.github.com${client.calls[0]!.path}`);
    expect(url.pathname).toBe("/repos/openai/githead/actions/runs");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ per_page: "100", page: "1", exclude_pull_requests: "true" });
    expect(url.searchParams.get("created")).toMatch(/^>=\d{4}-\d{2}-\d{2}$/);
    expect(new URL(`https://api.github.com${client.calls[1]!.path}`).searchParams.get("page")).toBe("2");
    expect(result).toMatchObject({ ok: true, data: { passed: 75, failed: 25, successRate: 0.75, previousSuccessRate: 1, sampled: false } });
  });

  it("discovers default and named PR templates on the default branch in GitHub precedence order", async () => {
    const file = (path: string) => ({ type: "file", name: path.split("/").at(-1), path });
    const content = (body: string) => ({ encoding: "base64", content: Buffer.from(body).toString("base64") });
    const responses: Record<string, unknown> = {
      ".github": [file(".github/PULL_REQUEST_TEMPLATE.md"), { type: "dir", name: "PULL_REQUEST_TEMPLATE", path: ".github/PULL_REQUEST_TEMPLATE" }],
      ".github/PULL_REQUEST_TEMPLATE": [file(".github/PULL_REQUEST_TEMPLATE/fix.md")],
      ".github/PULL_REQUEST_TEMPLATE.md": content("## Why\n## Verification"),
      ".github/PULL_REQUEST_TEMPLATE/fix.md": content("## Bug"),
      "": [file("pull_request_template.md")],
      "pull_request_template.md": content("Root default"),
      "docs": [file("docs/pull_request_template.md")],
      "docs/pull_request_template.md": content("Docs default")
    };
    const client = new FakeClient([], async (path) => responses[path.split("/contents/")[1]!] ?? []);
    const result = await new GitHubService(provider(repository), client).getPullRequestTemplates({ repoPath: "/repo" });
    expect(result).toMatchObject({ ok: true, data: [
      { path: ".github/PULL_REQUEST_TEMPLATE.md", body: "## Why\n## Verification", isDefault: true, repository: "openai/githead" },
      { path: ".github/PULL_REQUEST_TEMPLATE/fix.md", body: "## Bug", isDefault: false }
    ] });
    expect(client.calls.every((call) => !call.path.includes("?ref="))).toBe(true);
  });

  it("inherits a public account template only when the repository has no templates", async () => {
    const client = new FakeClient([], async (path) => {
      if (path === "/repos/openai/.github") return { private: false };
      if (path === "/repos/openai/.github/contents/.github") return [{ type: "file", name: "pull_request_template.md", path: ".github/pull_request_template.md" }];
      if (path.endsWith("/contents/.github/pull_request_template.md")) return { encoding: "base64", content: Buffer.from("Shared template").toString("base64") };
      throw new GitHubHttpError("Not Found", 404, new Headers(), {});
    });
    expect(await new GitHubService(provider(repository), client).getPullRequestTemplates({ repoPath: "/repo" }))
      .toMatchObject({ ok: true, data: [{ repository: "openai/.github", body: "Shared template" }] });
  });

  it("does not inherit private defaults or hide a template loading failure", async () => {
    const client = new FakeClient([], async (path) => path === "/repos/openai/.github" ? { private: true } : []);
    expect(await new GitHubService(provider(repository), client).getPullRequestTemplates({ repoPath: "/repo" }))
      .toMatchObject({ ok: true, data: [] });
    const failing = new FakeClient([], async () => { throw new GitHubHttpError("Unavailable", 503, new Headers(), {}); });
    expect(await new GitHubService(provider(repository), failing).getPullRequestTemplates({ repoPath: "/repo" }))
      .toMatchObject({ ok: false });
    expect(failing.calls).toHaveLength(1);
  });
  it("uses Link metadata and workflow totals for explicit pages", async () => {
    const client = new FakeClient([{ payload: { total_count: 248, workflow_runs: [] }, headers: { Link: '<https://api.github.com/repos/openai/githead/actions/runs?per_page=30&page=3>; rel="last", <https://api.github.com/repos/openai/githead/actions/runs?page=2&per_page=30>; rel="NEXT"' } }]);
    const result = await new GitHubService(provider(repository), client).getWorkflowRuns({ repoPath: "D:\\Repo", page: 1 });
    expect(result).toMatchObject({ ok: true, data: { page: 1, nextPage: 2, totalCount: 248 } });
  });

  it("uses search totals for issue pagination", async () => {
    const raw = Array.from({ length: 50 }, (_, number) => ({ number: number + 1 }));
    const result = await new GitHubService(provider(repository), new FakeClient([{ items: raw, total_count: 150 }])).getIssues({ repoPath: "D:\\Repo", page: 2 });
    expect(result).toMatchObject({ ok: true, data: { page: 2, nextPage: 3, totalCount: 150 } });
  });

  it("normalizes workflow runs and preserves the endpoint", async () => {
    const client = new FakeClient([{ workflow_runs: [{
      id: 123, name: "CI", display_title: "Release validation", run_number: 42, run_attempt: 2, status: "completed", conclusion: "success", head_branch: "main",
      event: "push", head_sha: "abcdef", html_url: "https://github.com/openai/githead/actions/runs/123",
      created_at: "created", run_started_at: "start", updated_at: "end", actor: { login: "taylor", avatar_url: "avatar", html_url: "actor-url" }, head_commit: { message: "feat: test\n\nbody" }
    }] }]);
    const result = await new GitHubService(provider(repository), client).getWorkflowRuns({ repoPath: "D:\\Repo" });
    expect(result).toEqual({ ok: true, rateLimit: null, data: { items: [{
      id: "123", name: "CI", displayTitle: "Release validation", runNumber: 42, attempt: 2, status: "completed", conclusion: "success", branch: "main",
      event: "push", actor: { login: "taylor", avatarUrl: "avatar", url: "actor-url" }, commitSha: "abcdef", commitMessage: "feat: test", url: "https://github.com/openai/githead/actions/runs/123", createdAt: "created",
      startedAt: "start", updatedAt: "end"
    }], page: 1, nextPage: null, totalCount: null } });
    expect(client.calls[0]?.path).toBe("/repos/openai/githead/actions/runs?per_page=30&page=1");
  });

  it("loads workflow run jobs and maps their steps", async () => {
    const client = new FakeClient([
      {
        id: 123, name: "CI", display_title: "Validate release", run_number: 42, run_attempt: 1,
        status: "completed", conclusion: "failure", head_branch: "release", event: "workflow_dispatch", head_sha: "abcdef",
        html_url: "run-url", created_at: "created", run_started_at: "started", updated_at: "updated",
        actor: { login: "taylor" }, head_commit: { message: "release" }
      },
      {
        total_count: 1,
        jobs: [{
          id: 91, name: "linux", status: "completed", conclusion: "failure", html_url: "job-url",
          started_at: "job-started", completed_at: "job-completed", runner_name: "runner", labels: ["ubuntu-latest"],
          steps: [{ number: 1, name: "Test", status: "completed", conclusion: "failure", started_at: "step-started", completed_at: "step-completed" }]
        }]
      }
    ]);

    const result = await new GitHubService(provider(repository), client).getWorkflowRunDetail({ repoPath: "D:\\Repo", runId: "123" });

    expect(result).toMatchObject({ ok: true, data: {
      id: "123",
      displayTitle: "Validate release",
      actor: { login: "taylor" },
      jobCount: 1,
      jobs: [{ id: "91", name: "linux", runnerName: "runner", labels: ["ubuntu-latest"], steps: [{ number: 1, name: "Test", conclusion: "failure" }] }]
    } });
    expect(client.calls.map((call) => call.path)).toEqual([
      "/repos/openai/githead/actions/runs/123",
      "/repos/openai/githead/actions/runs/123/jobs?filter=latest&per_page=100"
    ]);
  });

  it("excludes failed jobs from older executions after a successful workflow rerun", async () => {
    const previous = { id: 91, name: "linux", status: "completed", conclusion: "failure" };
    const current = { id: 92, name: "linux", status: "completed", conclusion: "success" };
    const client = new FakeClient([], async (path) => {
      if (!path.includes("/jobs?")) return { id: 123, run_attempt: 2, status: "completed", conclusion: "success" };
      const jobs = new URL(path, "https://api.github.com").searchParams.get("filter") === "latest" ? [current] : [previous, current];
      return { total_count: jobs.length, jobs };
    });

    const result = await new GitHubService(provider(repository), client).getWorkflowRunDetail({ repoPath: "D:\\Repo", runId: "123" });

    expect(result).toMatchObject({ ok: true, data: {
      attempt: 2,
      conclusion: "success",
      jobCount: 1,
      jobs: [{ id: "92", name: "linux", conclusion: "success" }]
    } });
  });

  it("merges only the requested head commit", async () => {
    const sha = "a".repeat(40);
    const client = new FakeClient([{ merged: true, message: "Pull Request successfully merged" }]);
    const service = new GitHubService(provider(repository), client);

    await expect(service.mergePullRequest({ repoPath: "D:\\Repo", number: 24, sha })).resolves.toMatchObject({ ok: true, data: { number: 24, merged: true } });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]).toMatchObject({ path: "/repos/openai/githead/pulls/24/merge", request: { method: "PUT", body: { sha, merge_method: "merge" } } });
  });

  it.each(["", "main", "abc123"])("does not merge without a full head commit (%j)", async (sha) => {
    const client = new FakeClient([]);
    const result = await new GitHubService(provider(repository), client).mergePullRequest({ repoPath: "D:\\Repo", number: 24, sha });
    expect(result).toMatchObject({ ok: false, error: { message: "The pull request's latest commit is unknown. Refresh details, then try again.", outcomeUnknown: false } });
    expect(client.calls).toHaveLength(0);
  });

  it("approves the commit that was shown, after reading the current head past the cache", async () => {
    const sha = "a".repeat(40);
    const client = new FakeClient([{ number: 24, head: { sha } }, { id: 9, html_url: "review-url" }]);
    const result = await new GitHubService(provider(repository), client).approvePullRequest({ repoPath: "D:\\Repo", number: 24, sha });

    expect(result).toMatchObject({ ok: true, data: { number: 24, message: "Pull request approved." } });
    expect(client.calls.map((call) => [call.path, call.request])).toEqual([
      ["/repos/openai/githead/pulls/24", {}],
      ["/repos/openai/githead/pulls/24/reviews", { method: "POST", body: { event: "APPROVE", commit_id: sha } }]
    ]);
  });

  it("sends no approval when the head moved after the details loaded", async () => {
    const [shown, pushed] = ["a".repeat(40), "b".repeat(40)];
    let head = shown;
    const client = new FakeClient([], async (path) => path.endsWith("/pulls/24") ? { number: 24, head: { sha: head }, base: { sha: "c".repeat(40) } } : []);
    const service = new GitHubService(provider(repository), client);
    const detail = await service.getPullRequestDetail({ repoPath: "D:\\Repo", number: 24 });
    if (!detail.ok) throw new Error(detail.error.message);
    head = pushed;

    const result = await service.approvePullRequest({ repoPath: "D:\\Repo", number: 24, sha: detail.data.sourceSha });
    expect(result).toMatchObject({ ok: false, error: { message: PULL_REQUEST_MOVED_MESSAGE, movedHeadSha: pushed, outcomeUnknown: false } });
    expect(client.calls.filter((call) => call.request?.method === "POST")).toEqual([]);
  });

  it("reports a failed head check as nothing sent", async () => {
    const client = new FakeClient([], async () => { throw new GitHubHttpError("Unavailable", 503, new Headers(), {}); });
    const result = await new GitHubService(provider(repository), client).approvePullRequest({ repoPath: "D:\\Repo", number: 24, sha: "a".repeat(40) });
    expect(result).toMatchObject({ ok: false, error: { kind: "transient", outcomeUnknown: false } });
    expect(client.calls).toHaveLength(1);
  });

  it.each(["", "main", "abc123"])("does not approve without a full head commit (%j)", async (sha) => {
    const client = new FakeClient([]);
    const result = await new GitHubService(provider(repository), client).approvePullRequest({ repoPath: "D:\\Repo", number: 24, sha });
    expect(result).toMatchObject({ ok: false, error: { message: "The pull request's latest commit is unknown. Refresh details, then try again.", outcomeUnknown: false } });
    expect(client.calls).toHaveLength(0);
  });

  it("uses supported workflow mutation endpoints and invalidates repository data", async () => {
    const client = new FakeClient([null, null]);
    const service = new GitHubService(provider(repository), client);

    await expect(service.rerunWorkflowRun({ repoPath: "D:\\Repo", runId: "123" })).resolves.toMatchObject({ ok: true, data: { runId: "123", message: "Workflow re-run requested." } });
    await expect(service.cancelWorkflowRun({ repoPath: "D:\\Repo", runId: "123" })).resolves.toMatchObject({ ok: true, data: { runId: "123", message: "Workflow cancellation requested." } });
    expect(client.calls.map((call) => [call.path, call.request?.method])).toEqual([
      ["/repos/openai/githead/actions/runs/123/rerun", "POST"],
      ["/repos/openai/githead/actions/runs/123/cancel", "POST"]
    ]);
    expect(client.invalidated).toEqual([repository, repository]);
  });

  it("rejects invalid workflow run IDs before transport", async () => {
    const client = new FakeClient([]);
    const result = await new GitHubService(provider(repository), client).getWorkflowRunDetail({ repoPath: "D:\\Repo", runId: "run-1" });
    expect(result).toMatchObject({ ok: false, error: { message: "GitHub workflow run ID must be a positive integer." } });
    expect(client.calls).toHaveLength(0);
  });

  it("normalizes issues and excludes pull requests", async () => {
    const client = new FakeClient([{ items: [
      { number: 7, title: "Issue", state: "open", user: { login: "taylor" }, labels: [{ name: "bug" }], comments: 3, updated_at: "now", html_url: "issue-url" },
      { number: 8, title: "PR", pull_request: {} }
    ], total_count: 1 }]);
    const result = await new GitHubService(provider(repository), client).getIssues({ repoPath: "D:\\Repo" });
    expect(result).toEqual({ ok: true, rateLimit: null, data: { items: [{
      number: 7, title: "Issue", state: "open", authorLogin: "taylor", labels: ["bug"], comments: 3, updatedAt: "now", url: "issue-url"
    }], page: 1, nextPage: null, totalCount: 1 } });
  });

  it("loads and parses repository issue templates and chooser configuration", async () => {
    const encode = (value: string): string => Buffer.from(value).toString("base64");
    const client = new FakeClient([
      [
        { name: "config.yml", path: ".github/ISSUE_TEMPLATE/config.yml", type: "file" },
        { name: "bug.yml", path: ".github/ISSUE_TEMPLATE/bug.yml", type: "file" },
        { name: "feature.md", path: ".github/ISSUE_TEMPLATE/feature.md", type: "file" },
        { name: "README.txt", path: ".github/ISSUE_TEMPLATE/README.txt", type: "file" }
      ],
      { encoding: "base64", content: encode("blank_issues_enabled: false\n") },
      { encoding: "base64", content: encode("name: Bug report\ndescription: Report a bug\nbody:\n  - type: input\n    id: version\n    attributes:\n      label: Version\n") },
      { encoding: "base64", content: encode("---\nname: Feature request\nabout: Suggest a feature\n---\nDescribe it.\n") }
    ]);

    const result = await new GitHubService(provider(repository), client).getIssueTemplates({ repoPath: "D:\\Repo" });

    expect(result).toMatchObject({ ok: true, data: {
      blankIssuesEnabled: false,
      templates: [
        { filename: "bug.yml", kind: "form", name: "Bug report" },
        { filename: "feature.md", kind: "markdown", name: "Feature request", body: "Describe it.\n" }
      ]
    } });
    expect(client.calls.map((call) => call.path)).toEqual([
      "/repos/openai/githead/contents/.github/ISSUE_TEMPLATE",
      "/repos/openai/githead/contents/.github/ISSUE_TEMPLATE/config.yml",
      "/repos/openai/githead/contents/.github/ISSUE_TEMPLATE/bug.yml",
      "/repos/openai/githead/contents/.github/ISSUE_TEMPLATE/feature.md"
    ]);
  });

  it("falls back to blank issue creation when a repository has no template directory", async () => {
    const client = new FakeClient([], async () => {
      throw new GitHubHttpError("Not Found", 404, new Headers(), {});
    });
    await expect(new GitHubService(provider(repository), client).getIssueTemplates({ repoPath: "D:\\Repo" })).resolves.toEqual({
      ok: true,
      rateLimit: null,
      data: { templates: [], blankIssuesEnabled: true, contactLinks: [] }
    });
  });

  it("normalizes pull requests and sums comment counts", async () => {
    const client = new FakeClient([[{ number: 11, title: "PR", state: "open", user: { login: "taylor" }, head: { ref: "feature", repo: { full_name: "openai/githead" } }, base: { ref: "main" }, labels: ["ui"], comments: 2, review_comments: 5, draft: true, updated_at: "now", html_url: "pr-url" }]]);
    const result = await new GitHubService(provider(repository), client).getPullRequests({ repoPath: "D:\\Repo" });
    expect(result).toEqual({ ok: true, rateLimit: null, data: { items: [{ number: 11, title: "PR", state: "open", authorLogin: "taylor", sourceBranch: "feature", sourceRepositoryFullName: "openai/githead", targetBranch: "main", labels: ["ui"], comments: 7, draft: true, updatedAt: "now", url: "pr-url" }], page: 1, nextPage: null, totalCount: null } });
  });

  it("passes on list descriptions, except long ones and ones GitHub did not send", async () => {
    const row = (number: number, extra: object) => ({ number, title: "PR", user: { login: "taylor", avatar_url: "avatar", html_url: "author-url" }, created_at: "then", ...extra });
    const client = new FakeClient([[row(1, { body: "Why" }), row(2, { body: null }), row(3, { body: "x".repeat(20_001) }), row(4, {})]]);
    const result = await new GitHubService(provider(repository), client).getPullRequests({ repoPath: "/repo" });
    const author = { login: "taylor", avatarUrl: "avatar", url: "author-url" };
    expect(result.ok && result.data.items.map((item) => item.preview)).toEqual([
      { author, body: "Why", createdAt: "then" },
      { author, body: "", createdAt: "then" },
      undefined,
      undefined
    ]);
    expect(client.calls).toHaveLength(1);
  });

  describe("images", () => {
    const url = "https://github.com/user-attachments/assets/00000000-0000-4000-8000-000000000001";
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

    it("downloads a private attachment through the signed URL that GitHub renders", async () => {
      const client = new FakeClient(['<p><img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x&amp;v=1" alt=""></p>']);
      client.downloadSignedUrl.mockResolvedValue(png);
      const result = await new GitHubService(provider(repository), client).getImage({ repoPath: "/repo", url });
      expect(result).toMatchObject({ ok: true, data: { mimeType: "image/png", byteLength: 8 } });
      expect(client.calls[0]).toMatchObject({ path: "/markdown", request: { method: "POST", body: { text: `![](${url})`, context: repository.fullName } } });
      expect(client.downloadSignedUrl.mock.calls[0]?.[0]).toBe("https://private-user-images.githubusercontent.com/1/a.png?jwt=x&v=1");
    });

    it("downloads a file committed to a private repository through its signed URL", async () => {
      const client = new FakeClient([{ download_url: "https://raw.githubusercontent.com/o/r/abc/a%20b/c.png?token=x" }]);
      client.downloadSignedUrl.mockResolvedValue(png);
      const result = await new GitHubService(provider(repository), client).getImage({ repoPath: "/repo", url: "https://github.com/o/r/blob/abc/a%20b/c.png?raw=true" });
      expect(result).toMatchObject({ ok: true, data: { mimeType: "image/png" } });
      expect(client.calls[0]).toMatchObject({ path: "/repos/o/r/contents/a%20b/c.png?ref=abc", repository: { fullName: "o/r" } });
    });

    it("rejects other URLs, unsigned results and files that are not images", async () => {
      const client = new FakeClient([
        `<img src="${url}">`,
        '<img src="https://private-user-images.githubusercontent.com/1/a.png?jwt=x">'
      ]);
      client.downloadSignedUrl.mockResolvedValue(new Uint8Array([1, 2, 3]));
      const service = new GitHubService(provider(repository), client);
      expect(await service.getImage({ repoPath: "/repo", url: "https://example.test/a.png" })).toMatchObject({ ok: false });
      expect(client.calls).toHaveLength(0);
      expect(await service.getImage({ repoPath: "/repo", url })).toMatchObject({ ok: false, error: { message: "GitHub did not share this image with the connected account." } });
      expect(client.downloadSignedUrl).not.toHaveBeenCalled();
      expect(await service.getImage({ repoPath: "/repo", url })).toMatchObject({ ok: false, error: { message: "The file does not contain a supported image." } });
    });
  });

  it("maps pull request detail resources into the dedicated model", async () => {
    const client = new FakeClient([
      {
        number: 24, title: "Review console", state: "open", body: "Description", user: { login: "taylor", avatar_url: "avatar", html_url: "author-url" },
        created_at: "created", updated_at: "updated", html_url: "pr-url", draft: false, merged_at: null, mergeable: true, mergeable_state: "clean", commits: 2,
        additions: 18, deletions: 7,
        head: { ref: "feature/review", sha: "a".repeat(40), repo: { full_name: "fork/githead" } },
        base: { ref: "main", sha: "b".repeat(40), repo: { full_name: "openai/githead" } },
        requested_reviewers: [{ login: "neon" }]
      },
      [{ id: 1, user: { login: "alex" }, body: "Looks useful", created_at: "2026-01-01", html_url: "comment-url" }],
      [{ id: 2, user: { login: "neon" }, body: "Nit", created_at: "2026-01-02", path: "src/App.tsx", line: 12, side: "RIGHT", diff_hunk: "@@" }],
      [{ id: 3, user: { login: "neon" }, state: "APPROVED", submitted_at: "2026-01-03", html_url: "review-url" }],
      [{ filename: "src/App.tsx", previous_filename: "src/Old.tsx", status: "renamed", additions: 8, deletions: 3, patch: "@@", blob_url: "blob-url" }],
      [{ sha: "c".repeat(40), html_url: "commit-url", commit: { message: "feat: review console\n\nbody", author: { name: "Taylor", date: "2026-01-01" } } }],
      { check_runs: [{ id: 9, name: "CI", status: "completed", conclusion: "success", details_url: "check-url" }] },
      { status: "ahead", ahead_by: 3, behind_by: 1 }
    ]);

    const result = await new GitHubService(provider(repository), client).getPullRequestDetail({ repoPath: "D:\\Repo", number: 24 });

    expect(result).toMatchObject({ ok: true, data: {
      number: 24,
      title: "Review console",
      displayState: "open",
      sourceBranch: "feature/review",
      targetBranch: "main",
      mergeStatus: "ready",
      canMerge: true,
      reviewStatus: "approved",
      commitCount: 2,
      additions: 18,
      deletions: 7,
      branchRelationship: "ahead",
      aheadBy: 3,
      behindBy: 1,
      comments: [{ kind: "issue", author: { login: "alex" } }, { kind: "review", path: "src/App.tsx", line: 12 }],
      reviews: [{ state: "approved", author: { login: "neon" } }],
      files: [{ path: "src/App.tsx", previousPath: "src/Old.tsx", status: "renamed", additions: 8, deletions: 3, patch: "@@" }],
      checks: [{ name: "CI", status: "completed", conclusion: "success", detailsUrl: "check-url" }],
      commits: [{ shortSha: "ccccccc", message: "feat: review console", author: "Taylor" }]
    } });
    expect(client.calls.slice(0, 6).map((call) => call.path)).toEqual([
      "/repos/openai/githead/pulls/24",
      "/repos/openai/githead/issues/24/comments?per_page=100",
      "/repos/openai/githead/pulls/24/comments?per_page=100",
      "/repos/openai/githead/pulls/24/reviews?per_page=100",
      "/repos/openai/githead/pulls/24/files?per_page=100",
      "/repos/openai/githead/pulls/24/commits?per_page=100"
    ]);
  });

  it.each([
    { name: "one commit", status: "ahead", aheadBy: 1, behindBy: 0 },
    { name: "diverged", status: "diverged", aheadBy: 60, behindBy: 4 },
    { name: "behind with no commits", status: "behind", aheadBy: 0, behindBy: 7 }
  ])("reads the branch relationship without downloading file patches: $name", async ({ status, aheadBy, behindBy }) => {
    const base = "b".repeat(40);
    const head = "a".repeat(40);
    const comparePath = `/repos/openai/githead/compare/${base}...${head}`;
    // Larger than the client's response cache limit, as in a pull request with hundreds of files.
    const files = [{ filename: "src/large.ts", patch: "x".repeat(1_100_000) }];
    const requests: Array<{ url: URL; status: number }> = [];
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      let payload: unknown = [];
      if (url.pathname.endsWith("/pulls/24")) payload = { number: 24, state: "open", head: { sha: head }, base: { sha: base } };
      if (url.pathname.endsWith("/check-runs")) payload = { check_runs: [] };
      if (url.pathname === comparePath) {
        // GitHub pages the commits and includes the files on the first page only.
        const page = Number(url.searchParams.get("page") ?? 1);
        const perPage = Number(url.searchParams.get("per_page") ?? 250);
        const commits = Array.from({ length: aheadBy }, (_, index) => ({ sha: String(index) })).slice((page - 1) * perPage, page * perPage);
        payload = { status, ahead_by: aheadBy, behind_by: behindBy, total_commits: aheadBy, commits, ...(page === 1 ? { files } : {}) };
      }
      const etag = `"${url.pathname}${url.search}"`;
      const unchanged = new Headers(init?.headers).get("If-None-Match") === etag;
      requests.push({ url, status: unchanged ? 304 : 200 });
      return unchanged ? new Response(null, { status: 304 }) : Response.json(payload, { headers: { ETag: etag } });
    });
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GITHUB_TOKEN: "token" } });
    const service = new GitHubService(provider(repository), client);
    const expected = { ok: true, data: { branchRelationship: status, aheadBy, behindBy } };

    expect(await service.getPullRequestDetail({ repoPath: "/repo", number: 24 })).toMatchObject(expected);
    const compare = requests.filter(({ url }) => url.pathname === comparePath);
    expect(compare).toHaveLength(1);
    expect(Object.fromEntries(compare[0]!.url.searchParams)).toEqual({ per_page: "1", page: "2" });

    // The refresh must revalidate every resource instead of downloading it again.
    requests.length = 0;
    expect(await service.getPullRequestDetail({ repoPath: "/repo", number: 24 })).toMatchObject(expected);
    expect(requests).toHaveLength(8);
    expect(requests.filter((request) => request.status !== 304)).toEqual([]);
  });

  it.each([
    { decision: "APPROVED", reviewStatus: "approved", canMerge: true },
    { decision: "CHANGES_REQUESTED", reviewStatus: "changesRequested", canMerge: false },
    { decision: "DISMISSED", reviewStatus: "none", canMerge: true }
  ])("keeps the $decision review decision after later comments", async ({ decision, reviewStatus, canMerge }) => {
    const client = new FakeClient([
      { number: 24, state: "open", mergeable: true, mergeable_state: "clean" },
      [],
      [],
      [
        { id: 1, user: { login: "neon" }, state: "APPROVED", submitted_at: "2026-01-01" },
        { id: 2, user: { login: "NEON" }, state: decision, submitted_at: "2026-01-02" },
        { id: 3, user: { login: "neon" }, state: "COMMENTED", submitted_at: "2026-01-03" }
      ],
      [],
      []
    ]);

    const result = await new GitHubService(provider(repository), client).getPullRequestDetail({ repoPath: "D:\\Repo", number: 24 });

    expect(result).toMatchObject({ ok: true, data: { reviewStatus, canMerge } });
  });

  describe("pull request lists longer than one page", () => {
    const head = "a".repeat(40);
    const entries = (count: number, map: (index: number) => object = () => ({})) => Array.from({ length: count }, (_, index) => ({ id: index + 1, ...map(index) }));
    const checkRuns = (count: number, lastConclusion = "success") => entries(count, (index) => ({ name: `build ${index + 1}`, status: "completed", conclusion: index === count - 1 ? lastConclusion : "success" }));
    const load = async (lists: { comments?: object[]; reviews?: object[]; files?: object[]; commits?: object[]; checks?: object[] }, failPath?: RegExp) => {
      const pages = (path: string, items: object[]) => {
        const params = new URL(path, "https://api.github.com").searchParams;
        const page = Number(params.get("page") ?? 1);
        const last = Math.ceil(items.length / 100);
        return { items: items.slice((page - 1) * 100, page * 100), headers: page < last ? { Link: `<https://api.github.com/x?per_page=100&page=${page + 1}>; rel="next", <https://api.github.com/x?per_page=100&page=${last}>; rel="last"` } : {} };
      };
      const client = new FakeClient([], async (path) => {
        if (failPath?.test(path)) throw new Error("GitHub returned 502.");
        if (path.endsWith("/pulls/24")) return { number: 24, state: "open", mergeable: true, mergeable_state: "clean", head: { sha: head }, comments: lists.comments?.length ?? 0, review_comments: 0, commits: lists.commits?.length ?? 0, changed_files: lists.files?.length ?? 0 };
        if (path.includes("/check-runs")) {
          const { items, headers } = pages(path, lists.checks ?? []);
          return { payload: { total_count: lists.checks?.length ?? 0, check_runs: items }, headers };
        }
        const items = path.includes("/issues/24/comments") ? lists.comments : path.includes("/reviews") ? lists.reviews : path.includes("/files") ? lists.files : path.includes("/commits?") ? lists.commits : [];
        const result = pages(path, items ?? []);
        return { payload: result.items, headers: result.headers };
      });
      const result = await new GitHubService(provider(repository), client).getPullRequestDetail({ repoPath: "/repo", number: 24 });
      if (!result.ok) throw new Error(result.error.message);
      return { data: result.data, paths: client.calls.map((call) => call.path) };
    };

    it("is not ready when the 101st check failed", async () => {
      const { data, paths } = await load({ checks: checkRuns(101, "failure") });
      expect(data).toMatchObject({ mergeStatus: "blocked", canMerge: false });
      expect(data.checks).toHaveLength(101);
      expect(data.checks[100]).toMatchObject({ name: "build 101", conclusion: "failure" });
      expect(data.incompleteLists).toBeUndefined();
      expect(paths.filter((path) => path.includes("/check-runs"))).toHaveLength(2);
    });

    it("is ready when every check on every page passed", async () => {
      expect((await load({ checks: checkRuns(250) })).data).toMatchObject({ mergeStatus: "ready", canMerge: true });
    });

    it("is not ready when a page of checks fails to load", async () => {
      const { data } = await load({ checks: checkRuns(101) }, /check-runs.*&page=2/);
      expect(data).toMatchObject({ mergeStatus: "blocked", canMerge: false, incompleteLists: { checks: 101 } });
      expect(data.checks).toHaveLength(100);
    });

    it("loads at most ten pages of checks and is not ready beyond them", async () => {
      const { data, paths } = await load({ checks: checkRuns(1_001) });
      expect(data).toMatchObject({ mergeStatus: "blocked", canMerge: false, incompleteLists: { checks: 1_001 } });
      expect(paths.filter((path) => path.includes("/check-runs"))).toHaveLength(10);
    });

    it("counts requested changes after the first 100 reviews", async () => {
      const reviews = entries(101, (index) => ({ user: { login: "neon" }, state: index === 100 ? "CHANGES_REQUESTED" : "COMMENTED", submitted_at: new Date(index * 1_000).toISOString() }));
      expect((await load({ reviews })).data).toMatchObject({ reviewStatus: "changesRequested", canMerge: false });
      expect((await load({ reviews }, /reviews.*&page=2/)).data).toMatchObject({ canMerge: false, incompleteLists: { reviews: null } });
    });

    it("reports the full length of lists that are cut off, without more requests", async () => {
      const { data, paths } = await load({ comments: entries(180), files: entries(3_000), commits: entries(240), checks: checkRuns(1) });
      expect(data.files).toHaveLength(100);
      expect(data.incompleteLists).toEqual({ comments: 180, files: 3_000, commits: 240 });
      expect(data.canMerge).toBe(true);
      expect(paths).toHaveLength(7);
    });

    it("sends no extra requests when every list fits on one page", async () => {
      const { data, paths } = await load({ comments: entries(100), reviews: entries(100), files: entries(100), commits: entries(100), checks: checkRuns(100) });
      expect(data.incompleteLists).toBeUndefined();
      expect(data.canMerge).toBe(true);
      expect(paths).toHaveLength(7);
    });
  });

  it("maps issue detail metadata and linked pull requests", async () => {
    const client = new FakeClient([
      {
        number: 12, title: "Issue detail", state: "open", body: "Issue body", user: { login: "taylor" }, created_at: "created", updated_at: "updated", html_url: "issue-url",
        assignees: [{ login: "alex" }], labels: [{ name: "bug", color: "ff0000" }], milestone: { number: 2, title: "Next", html_url: "milestone-url" }
      },
      [{ id: 1, user: { login: "alex" }, body: "Comment", created_at: "later" }],
      [{ source: { issue: { number: 31, title: "Fix issue", state: "open", html_url: "pr-url", pull_request: {} } } }]
    ]);

    const result = await new GitHubService(provider(repository), client).getIssueDetail({ repoPath: "D:\\Repo", number: 12 });

    expect(result).toMatchObject({ ok: true, data: {
      number: 12,
      body: "Issue body",
      assignees: [{ login: "alex" }],
      labels: [{ name: "bug", color: "ff0000" }],
      milestone: { number: 2, title: "Next" },
      comments: [{ body: "Comment", author: { login: "alex" } }],
      linkedPullRequests: [{ number: 31, title: "Fix issue", state: "open", url: "pr-url" }]
    } });
  });

  it("loads both open counts concurrently", async () => {
    const gates: Array<(payload: unknown) => void> = [];
    const client = new FakeClient([], () => new Promise((resolve) => gates.push(resolve)));
    const pending = new GitHubService(provider(repository), client).getOpenCounts({ repoPath: "D:\\Repo" });
    await vi.waitFor(() => expect(client.calls).toHaveLength(2));
    gates[0]?.({ total_count: 7 }); gates[1]?.({ total_count: 13 });
    await expect(pending).resolves.toEqual({ ok: true, rateLimit: null, data: { issues: 7, pullRequests: 13 } });
  });

  it("reuses exact complete-list counts and fetches only a missing kind", async () => {
    const client = new FakeClient([{ items: [{ number: 1 }], total_count: 1 }, { total_count: 9 }]);
    const service = new GitHubService(provider(repository), client);
    await service.getIssues({ repoPath: "D:\\Repo" });
    const result = await service.getOpenCounts({ repoPath: "D:\\Repo" });
    expect(result).toEqual({ ok: true, rateLimit: null, data: { issues: 1, pullRequests: 9 } });
    expect(client.calls.filter((call) => call.path.startsWith("/search"))).toHaveLength(2);
    expect(client.calls.at(-1)?.path).toContain("is%3Apr");
  });

  it.each([
    { search: "regression" },
    { author: "octocat" },
    { assignee: "octocat" },
    { label: "bug" },
    { unassigned: true }
  ])("does not use a filtered issue total for the repository count: %j", async (filter) => {
    const client = new FakeClient([{ items: [{ number: 1 }], total_count: 1 }, { total_count: 7 }, { total_count: 9 }]);
    const service = new GitHubService(provider(repository), client);

    await service.getIssues({ repoPath: "D:\\Repo", query: { sort: "updated", direction: "desc", ...filter } });

    await expect(service.getOpenCounts({ repoPath: "D:\\Repo" })).resolves.toMatchObject({ ok: true, data: { issues: 7, pullRequests: 9 } });
    expect(client.calls).toHaveLength(3);
  });

  it("reuses the issue total when only ordering and blank filters change", async () => {
    const client = new FakeClient([{ items: [{ number: 1 }], total_count: 7 }, { total_count: 9 }]);
    const service = new GitHubService(provider(repository), client);

    await service.getIssues({ repoPath: "D:\\Repo", query: { sort: "created", direction: "asc", search: " ", label: " " } });

    await expect(service.getOpenCounts({ repoPath: "D:\\Repo" })).resolves.toMatchObject({ ok: true, data: { issues: 7, pullRequests: 9 } });
    expect(client.calls).toHaveLength(2);
  });

  it("expires observed counts and isolates repositories", async () => {
    let now = 0;
    const other = { ...repository, owner: "other", fullName: "other/githead" };
    const repositoryProvider = { getGitHubRepository: vi.fn(async (path: string) => path.includes("Other") ? other : repository) };
    const client = new FakeClient([[], { total_count: 2 }, { total_count: 3 }, { total_count: 4 }, { total_count: 5 }]);
    const service = new GitHubService(repositoryProvider, client, () => now);
    await service.getPullRequests({ repoPath: "D:\\Repo" });
    await service.getOpenCounts({ repoPath: "D:\\Other" });
    now = 31_000;
    await service.getOpenCounts({ repoPath: "D:\\Repo" });
    expect(client.calls.filter((call) => call.path.startsWith("/search"))).toHaveLength(4);
  });

  it("preserves pull request payload and invalidates repository knowledge", async () => {
    const client = new FakeClient([[], { number: 12, title: "New PR", html_url: "pr-url", draft: true }, { total_count: 8 }, { total_count: 1 }]);
    const service = new GitHubService(provider(repository), client);
    const controller = new AbortController();
    await service.getPullRequests({ repoPath: "D:\\Repo" });
    const result = await service.createPullRequest(
      { repoPath: "D:\\Repo", title: "New PR", body: "body", baseBranch: "main", headBranch: "feature", draft: true },
      controller.signal
    );
    expect(result).toEqual({ ok: true, rateLimit: null, data: { number: 12, title: "New PR", url: "pr-url", draft: true } });
    expect(client.calls[1]?.request).toMatchObject({
      method: "POST",
      body: { title: "New PR", head: "feature", base: "main", body: "body", draft: true },
      signal: controller.signal
    });
    expect(client.invalidated).toEqual([repository]);
    await service.getOpenCounts({ repoPath: "D:\\Repo" });
    expect(client.calls.filter((call) => call.path.startsWith("/search"))).toHaveLength(2);
  });

  it("creates an issue and invalidates cached issue counts", async () => {
    const client = new FakeClient([
      { items: [], total_count: 0 },
      { number: 44, title: "New issue", html_url: "issue-url" },
      { total_count: 1 },
      { total_count: 3 }
    ]);
    const service = new GitHubService(provider(repository), client);
    const controller = new AbortController();
    await service.getIssues({ repoPath: "D:\\Repo" });

    const result = await service.createIssue(
      { repoPath: "D:\\Repo", title: "  New issue  ", body: "Steps to reproduce", labels: ["bug"], assignees: ["octocat"] },
      controller.signal
    );

    expect(result).toEqual({ ok: true, rateLimit: null, data: { number: 44, title: "New issue", url: "issue-url" } });
    expect(client.calls[1]).toMatchObject({
      path: "/repos/openai/githead/issues",
      request: {
        method: "POST",
        body: { title: "New issue", body: "Steps to reproduce", labels: ["bug"], assignees: ["octocat"] },
        signal: controller.signal
      }
    });
    expect(client.invalidated).toEqual([repository]);

    await service.getOpenCounts({ repoPath: "D:\\Repo" });
    expect(client.calls.filter((call) => call.path.startsWith("/search"))).toHaveLength(3);
  });

  it.each(["pull request", "issue"])("does not restore an outdated count from a list read that began before a new %s", async (kind) => {
    let finishList!: (payload: unknown) => void;
    const client = new FakeClient([], (path, request) => {
      if (request?.method === "POST") return { number: 12, title: "New", html_url: "url" };
      if (path.endsWith("per_page=1")) return { total_count: 5 };
      return new Promise((resolve) => { finishList = resolve; });
    });
    const service = new GitHubService(provider(repository), client);
    const repoPath = "D:\\Repo";
    const list = kind === "issue" ? service.getIssues({ repoPath }) : service.getPullRequests({ repoPath });
    await vi.waitFor(() => expect(client.calls).toHaveLength(1));
    if (kind === "issue") await service.createIssue({ repoPath, title: "New", body: "" });
    else await service.createPullRequest({ repoPath, title: "New", body: "", baseBranch: "main", headBranch: "feature", draft: false });
    finishList(kind === "issue" ? { items: [], total_count: 4 } : []);
    await list;

    await expect(service.getOpenCounts({ repoPath })).resolves.toMatchObject({ ok: true, data: { issues: 5, pullRequests: 5 } });
  });

  it("does not show a count that was read with another GitHub account", async () => {
    const client = new FakeClient([[], { total_count: 7 }, { total_count: 9 }]);
    const service = new GitHubService(provider(repository), client);
    await service.getPullRequests({ repoPath: "D:\\Repo" });
    client.generation += 1;
    await expect(service.getOpenCounts({ repoPath: "D:\\Repo" })).resolves.toMatchObject({ ok: true, data: { issues: 7, pullRequests: 9 } });
  });

  it("rejects an empty issue title before transport", async () => {
    const client = new FakeClient([]);
    const result = await new GitHubService(provider(repository), client).createIssue({ repoPath: "D:\\Repo", title: "   ", body: "body" });
    expect(result).toMatchObject({ ok: false, error: { kind: "unexpected", message: "Issue title is required.", outcomeUnknown: false } });
    expect(client.calls).toHaveLength(0);
  });

  it("marks a 201 issue response without an issue number as outcome unknown", async () => {
    const client = new FakeClient([{
      payload: { title: "New issue", html_url: "issue-url" },
      headers: {},
      status: 201
    }]);

    const result = await new GitHubService(provider(repository), client).createIssue({ repoPath: "D:\\Repo", title: "New issue", body: "body" });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "unexpected",
        outcomeUnknown: true,
        retryable: false
      }
    });
  });

  it("marks a malformed 201 pull-request response body as outcome unknown", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("not json", {
      status: 201,
      headers: { "Content-Type": "application/json" }
    }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    const result = await new GitHubService(provider(repository), client).createPullRequest({
      repoPath: "D:\\Repo",
      title: "New PR",
      body: "body",
      baseBranch: "main",
      headBranch: "feature",
      draft: false
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "unexpected",
        message: "GitHub returned invalid JSON with status 201.",
        outcomeUnknown: true,
        retryable: false
      }
    });
  });

  it("marks a 201 pull-request response without a PR number as outcome unknown", async () => {
    const client = new FakeClient([{
      payload: { title: "New PR", html_url: "pr-url" },
      headers: {},
      status: 201
    }]);
    const result = await new GitHubService(provider(repository), client).createPullRequest({
      repoPath: "D:\\Repo",
      title: "New PR",
      body: "body",
      baseBranch: "main",
      headBranch: "feature",
      draft: false
    });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "unexpected",
        outcomeUnknown: true,
        retryable: false
      }
    });
  });

  it("does not POST after cancellation during repository discovery and preserves mutation outcome semantics", async () => {
    let finishRepositoryLookup!: (value: GitHubRepository | null) => void;
    const repositoryProvider = {
      getGitHubRepository: vi.fn(() => new Promise<GitHubRepository | null>((resolve) => {
        finishRepositoryLookup = resolve;
      }))
    };
    const client = new FakeClient([{ number: 12 }]);
    const service = new GitHubService(repositoryProvider, client);
    const controller = new AbortController();
    const pending = service.createPullRequest(
      { repoPath: "D:\\Repo", title: "New PR", body: "body", baseBranch: "main", headBranch: "feature", draft: false },
      controller.signal
    );

    controller.abort(new DOMException("Operation was cancelled.", "AbortError"));
    finishRepositoryLookup(repository);

    await expect(pending).resolves.toMatchObject({
      ok: false,
      error: {
        kind: "cancelled",
        outcomeUnknown: true,
        retryable: false
      }
    });
    expect(client.calls).toHaveLength(0);
  });

  it("classifies transport errors without changing IPC-facing shapes", async () => {
    const client = new FakeClient([], async () => { throw new Error("GitHub rejected the request with status 403."); });
    const result = await new GitHubService(provider(repository), client).getIssues({ repoPath: "D:\\Repo" });
    expect(result).toMatchObject({ ok: false, error: { kind: "authorization", source: "combined", retryable: false } });
  });

  it("preserves rate-limit reset metadata and accepted permissions", async () => {
    const resetAtSeconds = 2_000_000_000;
    const client = new FakeClient([], async () => {
      throw new GitHubHttpError("API rate limit exceeded.", 403, new Headers({
        "x-ratelimit-limit": "5000",
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(resetAtSeconds),
        "x-ratelimit-resource": "core",
        "x-accepted-github-permissions": "issues=read"
      }), {});
    });

    const result = await new GitHubService(provider(repository), client).getIssues({ repoPath: "D:\\Repo" });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "rateLimited",
        retryable: true,
        retryAfterAt: new Date(resetAtSeconds * 1_000).toISOString(),
        rateLimit: { limit: 5000, remaining: 0, resource: "core" }
      }
    });
  });

  it("reports the GitHub App permission required by an authorization failure", async () => {
    const client = new FakeClient([], async () => {
      throw new GitHubHttpError("Resource not accessible by integration.", 403, new Headers({
        "x-accepted-github-permissions": "issues=read; pull_requests=write"
      }), {});
    });

    const result = await new GitHubService(provider(repository), client).getIssues({ repoPath: "D:\\Repo" });

    expect(result).toMatchObject({
      ok: false,
      error: {
        kind: "authorization",
        missingPermission: "issues=read; pull_requests=write",
        message: expect.stringContaining("Required GitHub App permission")
      }
    });
  });

  it("fails before transport for unsupported origins", async () => {
    const client = new FakeClient([]);
    const result = await new GitHubService(provider(null), client).getIssues({ repoPath: "D:\\Repo" });
    expect(result).toMatchObject({ ok: false, error: { kind: "unexpected", message: "Selected repository does not have a supported GitHub origin." } });
    expect(client.calls).toHaveLength(0);
  });

  it("enriches full SHAs in bounded batches and preserves fork PR identity", async () => {
    const shas = Array.from({ length: 21 }, (_, index) => index.toString(16).padStart(40, "0"));
    const head = shas[0]!;
    const commit = (sha: string, state: string | null = "SUCCESS") => ({
      oid: sha, statusCheckRollup: state ? { state } : null,
      associatedPullRequests: { nodes: sha === head ? [
        { number: 7, title: "Fork", state: "OPEN", isDraft: false, url: "fork-pr", headRefName: "feature", headRefOid: head,
          baseRepository: { nameWithOwner: "openai/githead" }, headRepository: { nameWithOwner: "fork/githead" } },
        { number: 8, title: "Origin", state: "OPEN", isDraft: true, url: "origin-pr", headRefName: "feature", headRefOid: head,
          baseRepository: { nameWithOwner: "openai/githead" }, headRepository: { nameWithOwner: "openai/githead" } }
      ] : [] }
    });
    const client = new FakeClient([
      { data: { repository: Object.fromEntries(shas.slice(0, 20).map((sha, index) => [`commit${index}`, commit(sha, index === 1 ? "FAILURE" : "SUCCESS")])) } },
      { data: { repository: { commit0: commit(shas[20]!, null) } } }
    ]);
    const result = await new GitHubService(provider(repository), client).getHistoryInsights({
      repoPath: "D:\\Repo", currentBranch: "feature", headSha: head, commitShas: [...shas, head]
    });
    expect(client.calls).toHaveLength(2);
    expect(client.calls.every((call) => call.path === "/graphql" && call.request?.method === "POST")).toBe(true);
    expect(result).toMatchObject({ ok: true, data: {
      currentBranchPullRequests: [{ number: 8, headRepositoryFullName: "openai/githead", draft: true }], unavailableCommitShas: []
    } });
    expect(result.ok && result.data.commits).toHaveLength(21);
    expect(result.ok && result.data.commits[0]).toMatchObject({ commitSha: head, checkState: "success" });
    expect(result.ok && result.data.commits[1]).toMatchObject({ commitSha: shas[1], checkState: "failure" });
  });

  it.each([
    { state: "SUCCESS", contexts: { totalCount: 2, checkRunCountsByState: [{ state: "SUCCESS", count: 1 }], statusContextCountsByState: [{ state: "SUCCESS", count: 1 }] }, expected: { passed: 2, total: 2 } },
    { state: "FAILURE", contexts: { totalCount: 3, checkRunCountsByState: [{ state: "SUCCESS", count: 1 }, { state: "FAILURE", count: 1 }], statusContextCountsByState: [{ state: "PENDING", count: 1 }] }, expected: { passed: 1, total: 3 } },
    { state: "PENDING", contexts: { totalCount: 102, checkRunCountsByState: [{ state: "SUCCESS", count: 100 }, { state: "IN_PROGRESS", count: 1 }, { state: "SKIPPED", count: 1 }], statusContextCountsByState: [] }, expected: { passed: 100, total: 102 } },
    { state: "SUCCESS", contexts: { totalCount: 0, checkRunCountsByState: [], statusContextCountsByState: [] }, expected: { passed: 0, total: 0 } },
    { state: "SUCCESS", contexts: null, expected: null },
    { state: "SUCCESS", contexts: { totalCount: 2, checkRunCountsByState: null, statusContextCountsByState: [] }, expected: null },
    { state: "SUCCESS", contexts: { totalCount: 2, checkRunCountsByState: [{ state: "SUCCESS", count: 1 }], statusContextCountsByState: [] }, expected: null }
  ])("reads complete check counts from the rollup: $state $expected", async ({ state, contexts, expected }) => {
    const sha = "a".repeat(40);
    const client = new FakeClient([{ data: { repository: { commit0: { oid: sha, statusCheckRollup: { state, contexts } } } } }]);
    const result = await new GitHubService(provider(repository), client).getHistoryInsights({ repoPath: "D:\\Repo", currentBranch: "main", headSha: sha, commitShas: [sha] });
    expect(result).toMatchObject({ ok: true, data: { commits: [{ checkCounts: expected }] } });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.request?.body).toEqual(expect.objectContaining({ query: expect.stringContaining("checkRunCountsByState { state count }") }));
  });

  it("returns missing commit objects as unavailable without REST fan-out", async () => {
    const sha = "a".repeat(40);
    const client = new FakeClient([{ data: { repository: { commit0: null } } }]);
    const result = await new GitHubService(provider(repository), client).getHistoryInsights({ repoPath: "D:\\Repo", currentBranch: "main", headSha: sha, commitShas: [sha] });
    expect(result).toMatchObject({ ok: true, data: { commits: [], unavailableCommitShas: [sha], currentBranchPullRequests: [] } });
    expect(client.calls).toHaveLength(1);
  });
});

describe("GitHubService branch pull requests", () => {
  const node = (number: number, state = "OPEN") => ({
    number, title: `PR ${number}`, state, isDraft: false, url: `https://github.com/openai/githead/pull/${number}`,
    headRefName: "feat/a", headRefOid: "a".repeat(40),
    baseRepository: { nameWithOwner: "openai/githead" }, headRepository: { nameWithOwner: "openai/githead" }
  });
  const payload = (repositoryData: Record<string, unknown>, errors?: unknown[]) => ({ data: { repository: repositoryData }, ...(errors ? { errors } : {}) });

  it("passes branch names as variables and merges open pull requests missing from the recent page", async () => {
    const client = new FakeClient([payload({ open0: { nodes: [node(2)] }, recent0: { nodes: [node(3, "CLOSED"), node(1, "MERGED")] }, open1: { nodes: [] }, recent1: { nodes: [] } })]);
    const result = await new GitHubService(provider(repository), client).getBranchPullRequests({ repoPath: "/repo", branches: ["feat/a", 'b"){x', "feat/a"] });
    expect(result).toMatchObject({ ok: true, data: [
      { branch: "feat/a", pullRequests: [{ number: 3, state: "closed" }, { number: 2, state: "open" }, { number: 1, state: "merged" }] },
      { branch: 'b"){x', pullRequests: [] }
    ] });
    expect(client.calls).toHaveLength(1);
    expect(client.calls[0]?.request?.body).toMatchObject({
      query: expect.not.stringContaining("{x"), variables: { branch0: "feat/a", branch1: 'b"){x' }
    });
  });

  it("batches branches and rejects oversized requests", async () => {
    const names = Array.from({ length: 45 }, (_, index) => `b${index}`);
    const empty = payload(Object.fromEntries(Array.from({ length: 20 }, (_, index) => [[`open${index}`, { nodes: [] }], [`recent${index}`, { nodes: [] }]]).flat()));
    const client = new FakeClient([empty, empty, empty]);
    const service = new GitHubService(provider(repository), client);
    const result = await service.getBranchPullRequests({ repoPath: "/repo", branches: names });
    expect(result.ok && result.data.map((entry) => entry.branch)).toEqual(names);
    expect(client.calls).toHaveLength(3);
    expect(await service.getBranchPullRequests({ repoPath: "/repo", branches: [...names, ...names.map((name) => `x${name}`)] })).toMatchObject({ ok: false });
  });

  it("caches for a minute, per account, and leaves failed branches unknown", async () => {
    let now = 1_000;
    const both = payload({ open0: { nodes: [node(1)] }, recent0: { nodes: [node(1)] }, open1: null, recent1: { nodes: [] } }, [{ message: "timeout" }]);
    const one = payload({ open0: { nodes: [] }, recent0: { nodes: [node(3)] } });
    const client = new FakeClient([both, one, one, one]);
    const service = new GitHubService(provider(repository), client, () => now);
    const first = await service.getBranchPullRequests({ repoPath: "/repo", branches: ["a", "b"] });
    expect(first.ok && first.data.map((entry) => entry.branch)).toEqual(["a"]);
    await service.getBranchPullRequests({ repoPath: "/repo", branches: ["a", "b"] });
    expect(client.calls[1]?.request?.body).toMatchObject({ variables: { branch0: "b" } });
    now += 61_000;
    await service.getBranchPullRequests({ repoPath: "/repo", branches: ["a"] });
    expect(client.calls).toHaveLength(3);
    client.generation += 1;
    await service.getBranchPullRequests({ repoPath: "/repo", branches: ["a"] });
    expect(client.calls).toHaveLength(4);
  });
});

describe("GitHubService history insights cache", () => {
  const sha = (index: number) => index.toString(16).padStart(40, "0");
  const range = (count: number, offset = 1) => Array.from({ length: count }, (_, index) => sha(index + offset));
  const request = (commitShas: string[], headSha = commitShas[0]!) => ({ repoPath: "D:\\Repo", currentBranch: "main", headSha, commitShas });

  it("fetches only missing commits and serves revisits from the cache", async () => {
    const client = new GraphQlCommitClient();
    const service = new GitHubService(provider(repository), client);

    const first = await service.getHistoryInsights(request(range(40)));
    expect(client.requestedShas()).toHaveLength(40);
    expect(first.ok && first.data.commits).toHaveLength(40);

    client.calls.length = 0;
    const more = await service.getHistoryInsights(request(range(60)));
    expect(client.requestedShas()).toEqual(range(20, 41));
    expect(more.ok && more.data.commits.map((commit) => commit.commitSha)).toEqual(range(60));

    client.calls.length = 0;
    const revisit = await service.getHistoryInsights(request(range(60)));
    expect(client.calls).toHaveLength(0);
    expect(revisit).toEqual(more);

    const withNewHead = await service.getHistoryInsights(request([sha(0), ...range(60)]));
    expect(client.requestedShas()).toEqual([sha(0)]);
    expect(withNewHead).toMatchObject({ ok: true, data: { currentBranchPullRequests: [{ number: 1, headSha: sha(0) }] } });
  });

  it("runs at most three batches at once", async () => {
    const client = new GraphQlCommitClient();
    const releases: Array<() => void> = [];
    client.gate = () => new Promise<void>((resolve) => releases.push(resolve));
    const pending = new GitHubService(provider(repository), client).getHistoryInsights(request(range(200)));
    await vi.waitFor(() => expect(client.inFlight).toBe(3));
    while (client.calls.length < 10 || releases.length) {
      expect(client.inFlight).toBeLessThanOrEqual(3);
      releases.shift()?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    const result = await pending;
    expect(client.calls).toHaveLength(10);
    expect(client.maxInFlight).toBe(3);
    expect(result.ok && result.data.commits).toHaveLength(200);
  });

  it("expires volatile commits after a minute and settled commits after ten minutes", async () => {
    let now = 1_000_000;
    const client = new GraphQlCommitClient();
    client.shape = (oid) => oid === sha(2)
      ? { prState: "OPEN", checks: "SUCCESS" }
      : oid === sha(3) ? { prState: "MERGED", checks: "PENDING" } : { prState: "MERGED", checks: "SUCCESS" };
    const service = new GitHubService(provider(repository), client, () => now);
    const shas = range(4);
    await service.getHistoryInsights(request(shas, sha(1)));

    now += 59_000;
    client.calls.length = 0;
    await service.getHistoryInsights(request(shas, sha(1)));
    expect(client.calls).toHaveLength(0);

    now += 2_000;
    await service.getHistoryInsights(request(shas, sha(1)));
    // HEAD, the open pull request, and the pending checks revalidate; the settled commit does not.
    expect(client.requestedShas()).toEqual([sha(1), sha(2), sha(3)]);

    now += 8 * 60_000;
    client.calls.length = 0;
    await service.getHistoryInsights(request(shas, sha(1)));
    expect(client.requestedShas()).toEqual([sha(1), sha(2), sha(3)]);

    now += 2 * 60_000;
    client.calls.length = 0;
    await service.getHistoryInsights(request(shas, sha(1)));
    expect(client.requestedShas()).toEqual(shas);
  });

  it("settles old commits without pull requests using GitHub's committer date", async () => {
    let now = Date.parse("2026-06-01T00:00:00Z");
    const client = new GraphQlCommitClient();
    client.shape = (oid) => ({ prState: null, checks: null, committedDate: oid === sha(2) ? "2026-05-31T00:00:00Z" : "2026-01-01T00:00:00Z" });
    const service = new GitHubService(provider(repository), client, () => now);
    await service.getHistoryInsights(request(range(3)));
    expect(client.calls[0]?.request?.body).toEqual(expect.objectContaining({ query: expect.stringContaining("committedDate") }));
    now += 2 * 60_000;
    client.calls.length = 0;
    await service.getHistoryInsights(request(range(3)));
    // HEAD and the day-old commit revalidate; the old commit without CI or a PR stays cached.
    expect(client.requestedShas()).toEqual([sha(1), sha(2)]);
  });

  it("resumes after a failed batch when Retry asks again", async () => {
    const client = new GraphQlCommitClient();
    // All three batches start together; the middle one is rate limited.
    client.fail = (call) => call === 1 ? new GitHubHttpError("rate limited", 403, new Headers({ "x-ratelimit-remaining": "0" }), {}) : undefined;
    const service = new GitHubService(provider(repository), client);
    const shas = range(60);
    await expect(service.getHistoryInsights(request(shas))).resolves.toMatchObject({ ok: false, error: { kind: "rateLimited" } });
    expect(client.calls).toHaveLength(3);

    client.fail = undefined;
    client.calls.length = 0;
    const retried = await service.getHistoryInsights(request(shas));
    expect(client.requestedShas()).toEqual(shas.slice(20, 40));
    expect(retried.ok && retried.data.commits).toHaveLength(60);
  });

  it("skips resolving the repository after a push when no unknown commits are cached", async () => {
    const client = new GraphQlCommitClient();
    const repositories = provider(repository);
    const service = new GitHubService(repositories, client);
    await service.getHistoryInsights(request(range(2)));
    vi.mocked(repositories.getGitHubRepository).mockClear();
    await service.forgetUnpublishedHistoryCommits("D:\\Repo");
    expect(repositories.getGitHubRepository).not.toHaveBeenCalled();
  });

  it("drops unknown results from a read that was running when the push finished", async () => {
    const client = new GraphQlCommitClient();
    client.shape = () => null;
    let release!: () => void;
    client.gate = () => new Promise<void>((resolve) => { release = resolve; });
    const service = new GitHubService(provider(repository), client);
    const prePush = service.getHistoryInsights(request(range(1)));
    await vi.waitFor(() => expect(client.calls).toHaveLength(1));
    await service.forgetUnpublishedHistoryCommits("D:\\Repo");
    release();
    await prePush;

    client.gate = undefined;
    client.shape = () => ({ prState: "MERGED", checks: "SUCCESS" });
    client.calls.length = 0;
    const afterPush = await service.getHistoryInsights(request(range(1)));
    expect(client.requestedShas()).toEqual(range(1));
    expect(afterPush.ok && afterPush.data.commits[0]?.pullRequests).toHaveLength(1);
  });

  it("keeps unknown commits cached when the repository cannot be resolved after a push", async () => {
    const client = new GraphQlCommitClient();
    client.shape = () => null;
    const repositories = provider(repository);
    const service = new GitHubService(repositories, client);
    await service.getHistoryInsights(request(range(1)));
    vi.mocked(repositories.getGitHubRepository).mockRejectedValueOnce(new Error("git failed"));
    await expect(service.forgetUnpublishedHistoryCommits("D:\\Repo")).resolves.toBeUndefined();
    client.calls.length = 0;
    await service.getHistoryInsights(request(range(1)));
    expect(client.calls).toHaveLength(0);
  });

  it("forgets unknown commits only after a successful push", async () => {
    const service = { forgetUnpublishedHistoryCommits: vi.fn(async () => undefined) };
    const failed = { exitCode: 1 };
    await expect(forgetUnpublishedHistoryAfterPush(service, "D:\\Repo", Promise.resolve(failed))).resolves.toBe(failed);
    expect(service.forgetUnpublishedHistoryCommits).not.toHaveBeenCalled();
    const pushed = { exitCode: 0 };
    await expect(forgetUnpublishedHistoryAfterPush(service, "D:\\Repo", Promise.resolve(pushed))).resolves.toBe(pushed);
    expect(service.forgetUnpublishedHistoryCommits).toHaveBeenCalledWith("D:\\Repo");
    await expect(forgetUnpublishedHistoryAfterPush(null, "D:\\Repo", Promise.resolve(pushed))).resolves.toBe(pushed);
    await expect(forgetUnpublishedHistoryAfterPush(service, "D:\\Repo", Promise.reject(new Error("aborted")))).rejects.toThrow("aborted");
    expect(service.forgetUnpublishedHistoryCommits).toHaveBeenCalledTimes(1);
  });

  it("looks up unknown commits again after Githead publishes them", async () => {
    const client = new GraphQlCommitClient();
    client.shape = (oid) => oid === sha(1) ? null : { prState: "MERGED", checks: "SUCCESS" };
    const service = new GitHubService(provider(repository), client);
    await service.getHistoryInsights(request(range(3), sha(3)));
    client.shape = () => ({ prState: "MERGED", checks: "SUCCESS" });
    await service.forgetUnpublishedHistoryCommits("D:\\Repo");
    client.calls.length = 0;
    const result = await service.getHistoryInsights(request(range(3), sha(3)));
    expect(client.requestedShas()).toEqual([sha(1)]);
    expect(result).toMatchObject({ ok: true, data: { unavailableCommitShas: [] } });
  });

  it("refetches unavailable commits after the short TTL so pushed commits gain badges", async () => {
    let now = 0;
    const client = new GraphQlCommitClient();
    client.shape = () => null;
    const service = new GitHubService(provider(repository), client, () => now);
    await expect(service.getHistoryInsights(request([sha(1)]))).resolves.toMatchObject({ ok: true, data: { unavailableCommitShas: [sha(1)] } });
    client.shape = () => ({ prState: "MERGED", checks: "SUCCESS" });
    await expect(service.getHistoryInsights(request([sha(1)]))).resolves.toMatchObject({ ok: true, data: { unavailableCommitShas: [sha(1)] } });
    now += 61_000;
    await expect(service.getHistoryInsights(request([sha(1)]))).resolves.toMatchObject({ ok: true, data: { commits: [{ commitSha: sha(1) }], unavailableCommitShas: [] } });
    expect(client.calls).toHaveLength(2);
  });

  it("isolates repositories and drops entries when the client's credentials change", async () => {
    const other: GitHubRepository = { owner: "other", name: "githead", fullName: "other/githead", webUrl: "https://github.com/other/githead" };
    let current = repository;
    const client = new GraphQlCommitClient();
    const service = new GitHubService({ getGitHubRepository: async () => current }, client);
    await service.getHistoryInsights(request(range(3)));
    current = other;
    await service.getHistoryInsights(request(range(3)));
    expect(client.calls).toHaveLength(2);
    expect(client.calls[1]?.repository).toBe(other);

    client.generation += 1;
    await service.getHistoryInsights(request(range(3)));
    expect(client.calls).toHaveLength(3);
  });

  it("ignores responses that finish after the credentials changed", async () => {
    const client = new GraphQlCommitClient();
    let release!: () => void;
    client.gate = () => new Promise<void>((resolve) => { release = resolve; });
    const service = new GitHubService(provider(repository), client);
    const stale = service.getHistoryInsights(request(range(2)));
    await vi.waitFor(() => expect(client.inFlight).toBe(1));
    client.generation += 1;
    release();
    await stale;
    client.gate = undefined;
    await service.getHistoryInsights(request(range(2)));
    expect(client.calls).toHaveLength(2);
  });

  it("keeps completed batches when a later batch fails and does not cache partial GraphQL errors", async () => {
    const client = new GraphQlCommitClient();
    client.fail = (call) => call === 2 ? new GitHubHttpError("rate limited", 403, new Headers({ "x-ratelimit-remaining": "0" }), {}) : undefined;
    const service = new GitHubService(provider(repository), client);
    const shas = range(20 * 4);
    const failed = await service.getHistoryInsights(request(shas));
    expect(failed).toMatchObject({ ok: false, error: { kind: "rateLimited" } });
    // The failure stops new batches; the batches that finished before it stay cached.

    client.fail = undefined;
    client.calls.length = 0;
    client.partialErrors = true;
    await expect(service.getHistoryInsights(request(shas))).resolves.toMatchObject({ ok: true });
    const retried = client.requestedShas();
    expect(retried).toEqual(expect.arrayContaining(shas.slice(40, 60)));
    expect(retried).not.toContain(shas[0]);
    expect(retried).not.toContain(shas[20]);
    client.calls.length = 0;
    client.partialErrors = false;
    await service.getHistoryInsights(request(shas));
    expect(client.requestedShas()).toEqual(retried);
  });

  it("does not restore commits read before a mutation invalidated the repository", async () => {
    const client = new GraphQlCommitClient();
    let release!: () => void;
    client.gate = () => new Promise<void>((resolve) => { release = resolve; });
    const service = new GitHubService(provider(repository), client);
    const inFlight = service.getHistoryInsights(request(range(2)));
    await vi.waitFor(() => expect(client.inFlight).toBe(1));
    client.gate = undefined;
    client.mutationPayload = { number: 12, title: "New PR", html_url: "pr-url", draft: false };
    await service.createPullRequest({ repoPath: "D:\\Repo", title: "New PR", body: "", baseBranch: "main", headBranch: "feature", draft: false });
    release();
    await inFlight;
    client.calls.length = 0;
    await service.getHistoryInsights(request(range(2)));
    expect(client.requestedShas()).toEqual(range(2));
  });
});

type CommitShape = { prState: string | null; checks: string | null; committedDate?: string } | null;

function graphQlVariables(request: GitHubClientRequest | undefined): Record<string, string> {
  return (request?.body as { variables?: Record<string, string> } | undefined)?.variables ?? {};
}

/** Answers History insight queries from the requested SHAs, tracking batch concurrency. */
class GraphQlCommitClient implements GitHubApiClient {
  readonly calls: Array<{ repository: GitHubRepository; path: string; request?: GitHubClientRequest }> = [];
  readonly invalidated: GitHubRepository[] = [];
  generation = 0;
  inFlight = 0;
  maxInFlight = 0;
  partialErrors = false;
  mutationPayload: unknown;
  gate: (() => Promise<void>) | undefined;
  fail: ((call: number) => Error | undefined) | undefined;
  shape: (oid: string) => CommitShape = () => ({ prState: "MERGED", checks: "SUCCESS" });

  cacheGeneration(): number { return this.generation; }
  async downloadSignedUrl(): Promise<Uint8Array> { throw new Error("Unexpected download."); }
  invalidateRepository(repo: GitHubRepository): void { this.invalidated.push(repo); }

  requestedShas(): string[] {
    return this.calls.filter((call) => call.path === "/graphql").flatMap((call) => {
      return Object.entries(graphQlVariables(call.request)).filter(([key]) => key.startsWith("sha")).map(([, value]) => value);
    }).sort();
  }

  async requestJson<T>(repo: GitHubRepository, path: string, request?: GitHubClientRequest): Promise<GitHubClientResponse<T>> {
    const call = this.calls.push({ repository: repo, path, ...(request ? { request } : {}) }) - 1;
    if (path !== "/graphql") return { payload: this.mutationPayload as T, status: 201, headers: new Headers(), source: "network" };
    this.inFlight += 1;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    try {
      await this.gate?.();
      const failure = this.fail?.(call);
      if (failure) throw failure;
      const nodes = Object.fromEntries(Object.entries(graphQlVariables(request)).filter(([key]) => key.startsWith("sha")).map(([key, oid]) => {
        const shape = this.shape(oid);
        return [`commit${key.slice(3)}`, shape && {
          oid, committedDate: shape.committedDate ?? null, statusCheckRollup: shape.checks ? { state: shape.checks } : null,
          associatedPullRequests: { nodes: shape.prState ? [{ number: Number.parseInt(oid, 16) + 1, title: "PR", state: shape.prState, isDraft: false, url: "u", headRefName: "main", headRefOid: oid }] : [] }
        }];
      }));
      const payload = { data: { repository: nodes }, ...(this.partialErrors ? { errors: [{ message: "partial" }] } : {}) };
      return { payload: payload as T, status: 200, headers: new Headers(), source: "network" };
    } finally {
      this.inFlight -= 1;
    }
  }
}

class FakeClient implements GitHubApiClient {
  readonly calls: Array<{ repository: GitHubRepository; path: string; request?: GitHubClientRequest }> = [];
  readonly invalidated: GitHubRepository[] = [];
  constructor(private readonly payloads: unknown[], private readonly handler?: (path: string, request?: GitHubClientRequest) => unknown) {}
  async requestJson<T>(repo: GitHubRepository, path: string, request?: GitHubClientRequest): Promise<GitHubClientResponse<T>> {
    this.calls.push({ repository: repo, path, ...(request ? { request } : {}) });
    const queued = this.handler ? await this.handler(path, request) : this.payloads.shift();
    if (queued === undefined) throw new Error(`No payload queued for ${path}`);
    const fixture = isFixture(queued) ? queued : { payload: queued, headers: {} };
    return { payload: fixture.payload as T, status: fixture.status ?? 200, headers: new Headers(fixture.headers), source: "network" };
  }
  readonly downloadSignedUrl = vi.fn<GitHubApiClient["downloadSignedUrl"]>();
  invalidateRepository(repo: GitHubRepository): void { this.invalidated.push(repo); }
  generation = 0;
  cacheGeneration(): number { return this.generation; }
}

function isFixture(value: unknown): value is { payload: unknown; headers: Record<string, string>; status?: number } {
  return typeof value === "object" && value !== null && "payload" in value && "headers" in value;
}

function provider(value: GitHubRepository | null): { getGitHubRepository(repoPath: string): Promise<GitHubRepository | null> } {
  return { getGitHubRepository: vi.fn(async () => value) };
}
