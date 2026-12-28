import { Effect } from "effect";
import { GITHUB_BRANCH_PULL_REQUESTS_MAX_BRANCHES, PULL_REQUEST_MOVED_MESSAGE } from "../shared/types";
import type {
  CreateIssueRequest,
  CreateIssueResult,
  CreatePullRequestRequest,
  CreatePullRequestResult,
  GitHubIssue,
  GitHubIssueDetail,
  GitHubIssueDetailRequest,
  GitHubImageRequest,
  GitHubIssueTemplates,
  GitHubItemCommentRequest,
  GitHubIssuesRequest,
  GitHubBranchPullRequests,
  GitHubBranchPullRequestsRequest,
  GitHubHistoryInsights,
  GitHubHistoryInsightsRequest,
  GitHubCommitAssociation,
  GitHubPullRequestAssociation,
  GitHubCheckState,
  GitHubMutationResult,
  GitHubOpenCounts,
  GitHubPullRequest,
  GitHubPullRequestTemplate,
  GitHubPullRequestDetail,
  GitHubPullRequestDetailRequest,
  GitHubPullRequestList,
  GitHubPullRequestPreview,
  GitHubPullRequestMergeRequest,
  GitHubPullRequestReviewRequest,
  GitHubPullRequestsRequest,
  GitHubFailure,
  GitHubOperationResult,
  GitHubPage,
  GitHubRepository,
  GitHubRepositoryRequest,
  GitHubWorkflowJob,
  GitHubWorkflowRun,
  GitHubWorkflowRunDetail,
  GitHubWorkflowRunMutationResult,
  GitHubWorkflowRunRequest,
  GitHubWorkflowRunsRequest,
  GitHubWorkflowAnalytics,
  GitHubWorkflowAnalyticsRequest,
  GitHubViewer,
  GitImageVersion
} from "../shared/types";
import { GitHubAuthTimeoutError, GitHubHttpError, GitHubResponseBodyError, normalizeRepository, type GitHubApiClient, type GitHubClientResponse } from "./githubClient";
import { reportGitHubFailure } from "./githubOperationReporter";
import { emptyGitHubIssueTemplates, parseGitHubIssueTemplate, parseGitHubIssueTemplateConfig } from "./githubIssueTemplates";
import { buildIssueSearchPath, buildPullRequestSearchPath, buildWorkflowRunsPath, hasIssueSearchFilters, hasPullRequestSearchFilters } from "./githubQuery";
import { runEffect, tryPromise } from "../shared/effectRuntime";
import { isGitHubAttachmentUrl, parseGitHubFileUrl } from "../shared/markdownLinks";
import { detectImageMime, IMAGE_PREVIEW_LIMIT } from "./imageDiff";
import { mapWithConcurrency } from "./asyncMap";
import { GitHubHistoryInsightsCache, HISTORY_INSIGHTS_VOLATILE_TTL_MS } from "./githubHistoryInsightsCache";
import { GitHubBranchPullRequestsCache } from "./githubBranchPullRequestsCache";
import { buildWorkflowAnalytics, workflowAnalyticsWindow } from "./githubWorkflowAnalytics";

const WORKFLOW_RUN_LIMIT = 30;
const WORKFLOW_ANALYTICS_PAGE_SIZE = 100;
/** Caps API use for analytics at ten requests per refresh. */
const WORKFLOW_ANALYTICS_MAX_PAGES = 10;
const ISSUE_LIMIT = 50;
const PULL_REQUEST_LIMIT = 50;
const DETAIL_PAGE_SIZE = 100;
/** Merge readiness needs every check and review. Caps each list at 1,000 entries; a longer list is not ready. */
const DETAIL_MAX_PAGES = 10;
const DETAIL_MAX_CONCURRENT_PAGES = 3;
const OBSERVED_COUNT_MAX_AGE_MS = 30_000;
const HISTORY_INSIGHTS_BATCH_SIZE = 20;
/**
 * GitHub asks integrations to limit concurrent requests to avoid secondary rate limits; a few
 * overlapping batches cut cold History loads by about that factor without fanning out further.
 */
const HISTORY_INSIGHTS_MAX_CONCURRENT_BATCHES = 3;
const BRANCH_PULL_REQUESTS_BATCH_SIZE = 20;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;

interface GitHubRepositoryProvider {
  getGitHubRepository(repoPath: string): Promise<GitHubRepository | null>;
}

class GitHubMutationResponseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubMutationResponseError";
  }
}

interface GitHubApiErrorResponse {
  message?: string;
  errors?: Array<string | {
    message?: string;
  }>;
}

interface GitHubApiWorkflowRunsResponse extends GitHubApiErrorResponse {
  workflow_runs?: GitHubApiWorkflowRun[];
  total_count?: number;
}

interface GitHubApiWorkflowRun {
  id?: number | string;
  name?: string | null;
  display_title?: string | null;
  run_number?: number | null;
  run_attempt?: number | null;
  status?: string | null;
  conclusion?: string | null;
  head_branch?: string | null;
  event?: string | null;
  head_sha?: string | null;
  html_url?: string | null;
  created_at?: string | null;
  run_started_at?: string | null;
  updated_at?: string | null;
  actor?: unknown;
  head_commit?: {
    message?: string | null;
  } | null;
}

interface GitHubApiWorkflowJobsResponse extends GitHubApiErrorResponse {
  total_count?: number;
  jobs?: unknown[];
}

interface GitHubApiIssue {
  number?: number;
  title?: string | null;
  state?: string | null;
  user?: {
    login?: string | null;
  } | null;
  labels?: Array<string | {
    name?: string | null;
  }>;
  comments?: number | null;
  updated_at?: string | null;
  html_url?: string | null;
  pull_request?: unknown;
}

interface GitHubApiPullRequestsResponse extends Array<GitHubApiPullRequest> {}

interface GitHubApiSearchResponse extends GitHubApiErrorResponse {
  total_count?: number | null;
  items?: GitHubApiIssue[];
}

interface GitHubApiViewer { login?: string | null }

interface GitHubApiContentEntry {
  name?: string;
  path?: string;
  type?: string;
  encoding?: string;
  content?: string;
}

interface GitHubApiPullRequest {
  number?: number;
  title?: string | null;
  state?: string | null;
  user?: {
    login?: string | null;
  } | null;
  head?: {
    ref?: string | null;
    sha?: string | null;
    repo?: { full_name?: string | null } | null;
  } | null;
  base?: {
    ref?: string | null;
    sha?: string | null;
    repo?: { full_name?: string | null } | null;
  } | null;
  labels?: Array<string | {
    name?: string | null;
  }>;
  comments?: number | null;
  review_comments?: number | null;
  draft?: boolean | null;
  body?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  merged_at?: string | null;
  mergeable?: boolean | null;
  mergeable_state?: string | null;
  commits?: number | null;
  changed_files?: number | null;
  additions?: number | null;
  deletions?: number | null;
  requested_reviewers?: unknown[];
  html_url?: string | null;
}

interface GitHubGraphQlResponse {
  data?: { repository?: Record<string, unknown> | null } | null;
  errors?: Array<{ message?: string }>;
}

/** Rows with a longer description leave it out, so that loaded lists stay small. It then appears with the details. */
const PREVIEW_BODY_MAX_LENGTH = 20_000;

export class GitHubService {
  private readonly observedOpenCounts = new Map<string, Partial<Record<GitHubOpenKind, ObservedOpenCount>>>();
  private readonly historyInsightsCache: GitHubHistoryInsightsCache;
  private readonly branchPullRequestsCache: GitHubBranchPullRequestsCache;
  /** History insight reads still running; a read started before a push may cache pre-push "unknown" results. */
  private activeHistoryInsightReads = 0;

  constructor(
    private readonly repositoryProvider: GitHubRepositoryProvider,
    private readonly client: GitHubApiClient,
    private readonly now: () => number = Date.now
  ) {
    this.historyInsightsCache = new GitHubHistoryInsightsCache(() => client.cacheGeneration(), now);
    this.branchPullRequestsCache = new GitHubBranchPullRequestsCache(() => client.cacheGeneration(), now);
  }

  async getWorkflowRuns(request: GitHubWorkflowRunsRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubPage<GitHubWorkflowRun>>> {
    return this.read(() => this.getWorkflowRunsData(request, signal));
  }
  async getWorkflowAnalytics(request: GitHubWorkflowAnalyticsRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubWorkflowAnalytics>> {
    return this.read(() => this.getWorkflowAnalyticsData(request, signal));
  }
  async getWorkflowRunDetail(request: GitHubWorkflowRunRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubWorkflowRunDetail>> {
    return this.read(() => this.getWorkflowRunDetailData(request, signal));
  }
  async rerunWorkflowRun(request: GitHubWorkflowRunRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubWorkflowRunMutationResult>> {
    return this.mutate(() => this.mutateWorkflowRun(request, "rerun", signal));
  }
  async cancelWorkflowRun(request: GitHubWorkflowRunRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubWorkflowRunMutationResult>> {
    return this.mutate(() => this.mutateWorkflowRun(request, "cancel", signal));
  }
  async getOpenCounts(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubOpenCounts>> {
    return this.read(() => this.getOpenCountsData(request, signal));
  }
  async getViewer(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubViewer>> {
    return this.read(() => this.getViewerData(request, signal));
  }
  async getIssues(request: GitHubIssuesRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubPage<GitHubIssue>>> {
    return this.read(() => this.getIssuesData(request, signal));
  }
  async getIssueTemplates(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubIssueTemplates>> {
    return this.read(() => this.getIssueTemplatesData(request, signal));
  }
  async getPullRequestTemplates(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubPullRequestTemplate[]>> {
    return this.read(async () => {
      const repository = await this.getRepository(request.repoPath);
      const templates = await this.loadPullRequestTemplates(repository, signal);
      if (templates.length || repository.name === ".github") return templates;
      const defaults = { ...repository, name: ".github", fullName: `${repository.owner}/.github`, webUrl: `${repository.webUrl.slice(0, repository.webUrl.lastIndexOf("/"))}/.github` };
      // GitHub only inherits community files from a public .github repository.
      try {
        const { payload } = await this.client.requestJson<{ private?: boolean }>(defaults,
          `/repos/${encodePath(defaults.owner)}/.github`,
          { cache: { mode: "conditional", maxAgeMs: 60_000 }, ...(signal ? { signal } : {}) });
        if (payload.private !== false) return [];
      } catch (error) {
        if (error instanceof GitHubHttpError && error.status === 404) return [];
        throw error;
      }
      return this.loadPullRequestTemplates(defaults, signal);
    });
  }

  private async readContent(repository: GitHubRepository, path: string, signal?: AbortSignal, allowMissing = false): Promise<unknown> {
    signal?.throwIfAborted();
    try {
      // Omitting ref reads the default branch, independently of the PR base.
      const { payload } = await this.client.requestJson<unknown>(repository,
        `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/contents/${path.split("/").map(encodePath).join("/")}`,
        { cache: { mode: "conditional", maxAgeMs: 60_000 }, ...(signal ? { signal } : {}) });
      return payload;
    } catch (error) {
      if (allowMissing && error instanceof GitHubHttpError && error.status === 404) return null;
      throw error;
    }
  }

  private async loadPullRequestTemplates(repository: GitHubRepository, signal?: AbortSignal): Promise<GitHubPullRequestTemplate[]> {
    const templates: GitHubPullRequestTemplate[] = [];
    for (const directory of [".github", "", "docs"]) {
      const payload = await this.readContent(repository, directory, signal, true);
      if (payload === null) continue;
      if (!Array.isArray(payload)) throw new Error("GitHub returned an unexpected template directory response.");
      const entries = payload.filter(isRecord);
      const files = entries.filter((entry) => entry.type === "file" && typeof entry.name === "string"
        && /^pull_request_template(?:\.md|\.markdown|\.txt)?$/i.test(entry.name));
      const folder = entries.find((entry) => entry.type === "dir" && typeof entry.name === "string" && /^pull_request_template$/i.test(entry.name));
      if (folder && typeof folder.path === "string") {
        const children = await this.readContent(repository, folder.path, signal);
        if (!Array.isArray(children)) throw new Error(`Unable to read pull request template directory: ${folder.path}`);
        files.push(...children.filter(isRecord).filter((entry) => entry.type === "file"
          && typeof entry.name === "string" && /\.(md|markdown|txt)$/i.test(entry.name)));
      }
      files.sort((a, b) => String(a.path).localeCompare(String(b.path)));
      for (const entry of files) {
        if (templates.length >= 50) throw new Error("Too many pull request templates. Use GitHub to select a template.");
        if (typeof entry.path !== "string") continue;
        const isDefault = entry.path === `${directory ? `${directory}/` : ""}${String(entry.name)}`;
        if (isDefault && templates.some((template) => template.isDefault)) continue;
        const content = await this.readContent(repository, entry.path, signal);
        if (!isRecord(content) || content.encoding !== "base64" || typeof content.content !== "string") {
          throw new Error(`Unable to read pull request template: ${entry.path}`);
        }
        const body = Buffer.from(content.content.replace(/\s/g, ""), "base64").toString("utf8");
        if (body.length > 65_536) throw new Error(`Pull request template is too large: ${entry.path}`);
        templates.push({ id: `${repository.fullName}:${entry.path}`, repository: repository.fullName, path: entry.path, body, isDefault });
      }
    }
    return templates;
  }
  async getPullRequests(request: GitHubPullRequestsRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubPage<GitHubPullRequest>>> {
    return this.read(() => this.getPullRequestsData(request, signal));
  }
  async getPullRequestDetail(request: GitHubPullRequestDetailRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubPullRequestDetail>> {
    return this.read(() => this.getPullRequestDetailData(request, signal));
  }
  async getIssueDetail(request: GitHubIssueDetailRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubIssueDetail>> {
    return this.read(() => this.getIssueDetailData(request, signal));
  }
  async getImage(request: GitHubImageRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitImageVersion>> {
    return this.read(() => this.getImageData(request, signal));
  }
  async approvePullRequest(request: GitHubPullRequestReviewRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubMutationResult>> {
    // GitHub accepts a review of an older commit, so sending the commit alone does not reveal that the head has moved.
    // This is a read: when it fails, nothing was approved.
    const head = await this.read(() => this.getPullRequestHeadSha(request, signal));
    if (!head.ok) return head;
    if (head.data.toLowerCase() !== request.sha.toLowerCase()) {
      return { ok: false, error: {
        kind: "validation", message: PULL_REQUEST_MOVED_MESSAGE, movedHeadSha: head.data,
        retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null
      } };
    }
    return this.mutate(() => this.approvePullRequestData(request, signal));
  }
  async commentOnItem(request: GitHubItemCommentRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubMutationResult>> {
    return this.mutate(() => this.commentOnItemData(request, signal));
  }
  async mergePullRequest(request: GitHubPullRequestMergeRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubMutationResult>> {
    return this.mutate(() => this.mergePullRequestData(request, signal));
  }
  async getBranchPullRequests(request: GitHubBranchPullRequestsRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubBranchPullRequests[]>> {
    return this.read(() => this.getBranchPullRequestsData(request, signal));
  }
  async getHistoryInsights(request: GitHubHistoryInsightsRequest, signal?: AbortSignal): Promise<GitHubOperationResult<GitHubHistoryInsights>> {
    this.activeHistoryInsightReads += 1;
    try {
      return await this.read(() => this.getHistoryInsightsData(request, signal));
    } finally {
      this.activeHistoryInsightReads -= 1;
    }
  }
  /**
   * Drops cached "GitHub does not know this commit" results after a successful push from Githead, so
   * newly published commits gain badges on the next History refresh. Resolving the repository runs
   * Git, so this returns early when nothing unknown is cached and no read is running. A running read
   * may have asked GitHub before the push, so invalidating advances the epoch and drops its writes.
   */
  async forgetUnpublishedHistoryCommits(repoPath: string): Promise<void> {
    if (!this.historyInsightsCache.hasUnknownCommits() && this.activeHistoryInsightReads === 0) return;
    try {
      const repository = await this.repositoryProvider.getGitHubRepository(repoPath);
      if (repository) this.historyInsightsCache.invalidateUnknownCommits(normalizeRepository(repository));
    } catch {
      // Unknown commits still expire after their short TTL.
    }
  }
  async createPullRequest(request: CreatePullRequestRequest, signal?: AbortSignal): Promise<GitHubOperationResult<CreatePullRequestResult>> {
    return this.mutate(() => this.createPullRequestData(request, signal));
  }
  async createIssue(request: CreateIssueRequest, signal?: AbortSignal): Promise<GitHubOperationResult<CreateIssueResult>> {
    return this.mutate(() => this.createIssueData(request, signal));
  }

  private read<T>(operation: () => Promise<T>): Promise<GitHubOperationResult<T>> {
    return runEffect(tryPromise(operation).pipe(
      Effect.map((data): GitHubOperationResult<T> => ({ ok: true, data, rateLimit: null })),
      Effect.catch((error) => Effect.succeed<GitHubOperationResult<T>>({
        ok: false,
        error: classifyError(error, "combined", false)
      }))
    ));
  }

  private mutate<T>(operation: () => Promise<T>): Promise<GitHubOperationResult<T>> {
    return runEffect(tryPromise(operation).pipe(
      Effect.map((data): GitHubOperationResult<T> => ({ ok: true, data, rateLimit: null })),
      Effect.catch((error) => Effect.succeed<GitHubOperationResult<T>>({
        ok: false,
        error: classifyError(error, "combined", true)
      }))
    ));
  }

  private async getWorkflowRunsData(request: GitHubWorkflowRunsRequest, signal?: AbortSignal): Promise<GitHubPage<GitHubWorkflowRun>> {
    const page = resolvePage(request.page);
    const repository = await this.getRepository(request.repoPath);
    const { payload: response, headers } = await this.client.requestJson<GitHubApiWorkflowRunsResponse>(
      repository,
      buildWorkflowRunsPath(repository, { sortDirection: "desc", ...request.query }, page),
      { cache: { mode: "conditional" }, ...(signal ? { signal } : {}) }
    );

    const rawItems = response.workflow_runs ?? [];
    const items = rawItems.flatMap((run) => {
      const mapped = mapWorkflowRun(run, repository);
      return mapped ? [mapped] : [];
    });
    return { items, page, nextPage: getNextPage(headers, page, rawItems.length, WORKFLOW_RUN_LIMIT), totalCount: Number.isFinite(response.total_count) ? Number(response.total_count) : null };
  }

  /** Reads runs created since the start of the previous window, newest first, up to the page cap. */
  private async getWorkflowAnalyticsData(request: GitHubWorkflowAnalyticsRequest, signal?: AbortSignal): Promise<GitHubWorkflowAnalytics> {
    const range = request.range === "d90" ? "d90" : "d30";
    const repository = await this.getRepository(request.repoPath);
    const now = Math.floor(this.now() / 1000);
    const { previousFrom } = workflowAnalyticsWindow(range, now);
    const runs: GitHubWorkflowRun[] = [];
    let sampled = false;
    for (let page = 1; page <= WORKFLOW_ANALYTICS_MAX_PAGES; page += 1) {
      const params = new URLSearchParams({
        per_page: String(WORKFLOW_ANALYTICS_PAGE_SIZE),
        page: String(page),
        created: `>=${new Date(previousFrom * 1000).toISOString().slice(0, 10)}`,
        exclude_pull_requests: "true"
      });
      const { payload } = await this.client.requestJson<GitHubApiWorkflowRunsResponse>(
        repository,
        `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/actions/runs?${params}`,
        { cache: { mode: "conditional" }, ...(signal ? { signal } : {}) }
      );
      const rawItems = payload.workflow_runs ?? [];
      for (const run of rawItems) {
        const mapped = mapWorkflowRun(run, repository);
        if (mapped) runs.push(mapped);
      }
      if (rawItems.length < WORKFLOW_ANALYTICS_PAGE_SIZE) break;
      if (page === WORKFLOW_ANALYTICS_MAX_PAGES) sampled = true;
    }
    return buildWorkflowAnalytics(runs, range, now, sampled);
  }

  private async getWorkflowRunDetailData(request: GitHubWorkflowRunRequest, signal?: AbortSignal): Promise<GitHubWorkflowRunDetail> {
    const runId = validateWorkflowRunId(request.runId);
    const repository = await this.getRepository(request.repoPath);
    const prefix = `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/actions/runs/${runId}`;
    const readRequest = { cache: { mode: "conditional" as const }, ...(signal ? { signal } : {}) };
    const [runResponse, jobsResponse] = await Promise.all([
      this.client.requestJson<GitHubApiWorkflowRun>(repository, prefix, readRequest),
      this.client.requestJson<GitHubApiWorkflowJobsResponse>(repository, `${prefix}/jobs?filter=latest&per_page=100`, readRequest)
    ]);
    const run = mapWorkflowRun(runResponse.payload, repository);
    if (!run) throw new Error("GitHub returned an invalid workflow run detail response.");
    const jobs = asArray(jobsResponse.payload.jobs).flatMap((job) => {
      const mapped = mapWorkflowJob(job);
      return mapped ? [mapped] : [];
    });
    return {
      ...run,
      jobs,
      jobCount: Number.isFinite(jobsResponse.payload.total_count) ? Number(jobsResponse.payload.total_count) : jobs.length
    };
  }

  private async mutateWorkflowRun(
    request: GitHubWorkflowRunRequest,
    action: "rerun" | "cancel",
    signal?: AbortSignal
  ): Promise<GitHubWorkflowRunMutationResult> {
    const runId = validateWorkflowRunId(request.runId);
    const repository = await this.getRepository(request.repoPath);
    await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/actions/runs/${runId}/${action}`,
      { method: "POST", ...(signal ? { signal } : {}) }
    );
    this.invalidateRepository(repository);
    return {
      runId,
      url: `${repository.webUrl}/actions/runs/${runId}`,
      message: action === "rerun" ? "Workflow re-run requested." : "Workflow cancellation requested."
    };
  }

  private async getOpenCountsData(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubOpenCounts> {
    const repository = await this.getRepository(request.repoPath);
    const observed = this.observedOpenCounts.get(normalizeRepository(repository));
    const issues = this.isFresh(observed?.issues)
      ? Effect.succeed(observed.issues.value)
      : this.getSearchCountEffect(repository, `repo:${repository.fullName} is:open is:issue`, signal);
    const pullRequests = this.isFresh(observed?.pullRequests)
      ? Effect.succeed(observed.pullRequests.value)
      : this.getSearchCountEffect(repository, `repo:${repository.fullName} is:open is:pr`, signal);
    const [resolvedIssues, resolvedPullRequests] = await runEffect(Effect.all([
      issues,
      pullRequests
    ], { concurrency: "unbounded" }));

    return {
      issues: resolvedIssues,
      pullRequests: resolvedPullRequests
    };
  }

  private getSearchCountEffect(
    repository: GitHubRepository,
    query: string,
    signal?: AbortSignal
  ): Effect.Effect<number, unknown> {
    return tryPromise((effectSignal) => this.getSearchCount(
      repository,
      query,
      signal ? AbortSignal.any([signal, effectSignal]) : effectSignal
    ));
  }

  private async getViewerData(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubViewer> {
    const repository = await this.getRepository(request.repoPath);
    try {
      const { payload } = await this.client.requestJson<GitHubApiViewer>(repository, "/user", { cache: { mode: "conditional", maxAgeMs: 300_000 }, ...(signal ? { signal } : {}) });
      const login = payload.login?.trim() || null;
      return { login, authenticated: Boolean(login) };
    } catch (error) {
      if (error instanceof Error && /status 401|authenticate/i.test(error.message)) return { login: null, authenticated: false };
      throw error;
    }
  }

  private async getIssuesData(request: GitHubIssuesRequest, signal?: AbortSignal): Promise<GitHubPage<GitHubIssue>> {
    const page = resolvePage(request.page);
    const repository = await this.getRepository(request.repoPath);
    const query = { sort: "updated" as const, direction: "desc" as const, ...request.query };
    const { payload: response } = await this.client.requestJson<GitHubApiSearchResponse>(
      repository,
      buildIssueSearchPath(repository, query, page),
      { cache: { mode: "conditional" }, ...(signal ? { signal } : {}) }
    );

    const rawItems = response.items ?? [];
    const issues = rawItems.flatMap((issue) => {
      if (issue.pull_request || !Number.isFinite(issue.number)) {
        return [];
      }

      return [
        {
          number: Number(issue.number),
          title: normalizeText(issue.title, "(no title)"),
          state: normalizeText(issue.state, "open"),
          authorLogin: normalizeText(issue.user?.login, "-"),
          labels: normalizeLabels(issue.labels ?? []),
          comments: Number.isFinite(issue.comments) ? Number(issue.comments) : 0,
          updatedAt: normalizeText(issue.updated_at, ""),
          url: normalizeText(issue.html_url, repository.webUrl)
        }
      ];
    });
    if (page === 1 && !hasIssueSearchFilters(query) && Number.isFinite(response.total_count)) this.observeCount(repository, "issues", Number(response.total_count));
    return { items: issues, page, nextPage: page * ISSUE_LIMIT < Number(response.total_count ?? 0) ? page + 1 : null, totalCount: Number.isFinite(response.total_count) ? Number(response.total_count) : null };
  }

  private async getIssueTemplatesData(request: GitHubRepositoryRequest, signal?: AbortSignal): Promise<GitHubIssueTemplates> {
    const repository = await this.getRepository(request.repoPath);
    const directory = await this.readContent(repository, ".github/ISSUE_TEMPLATE", signal, true);
    if (directory === null) return emptyGitHubIssueTemplates();
    const entries = Array.isArray(directory) ? directory.filter(isRecord) as GitHubApiContentEntry[] : [];

    const files = entries
      .filter((entry) => entry.type === "file" && typeof entry.name === "string" && typeof entry.path === "string")
      .filter((entry) => /\.(?:md|ya?ml)$/i.test(entry.name ?? ""))
      .slice(0, 50);
    const loaded = await Promise.all(files.map(async (entry) => {
      signal?.throwIfAborted();
      const payload = await this.readContent(repository, String(entry.path), signal);
      if (!isRecord(payload) || payload.encoding !== "base64" || typeof payload.content !== "string") return null;
      return { name: String(entry.name), source: Buffer.from(payload.content.replace(/\s/g, ""), "base64").toString("utf8") };
    }));

    const configFile = loaded.find((file) => file && /^config\.ya?ml$/i.test(file.name));
    const config = configFile ? parseGitHubIssueTemplateConfig(configFile.source) : { blankIssuesEnabled: true, contactLinks: [] };
    const templates = loaded.flatMap((file) => {
      if (!file) return [];
      const template = parseGitHubIssueTemplate(file.name, file.source);
      return template ? [template] : [];
    }).sort((left, right) => left.filename.localeCompare(right.filename));
    return { templates, ...config };
  }

  private async getPullRequestsData(request: GitHubPullRequestsRequest, signal?: AbortSignal): Promise<GitHubPage<GitHubPullRequest>> {
    const page = resolvePage(request.page);
    const repository = await this.getRepository(request.repoPath);
    const query = { sort: "updated" as const, direction: "desc" as const, ...request.query };
    const search = hasPullRequestSearchFilters(query);
    const { payload: response, headers } = await this.client.requestJson<GitHubApiPullRequestsResponse | GitHubApiSearchResponse>(
      repository,
      search ? buildPullRequestSearchPath(repository, query, page) : `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/pulls?state=open&sort=updated&direction=desc&per_page=${PULL_REQUEST_LIMIT}&page=${page}`,
      { cache: { mode: "conditional" }, ...(signal ? { signal } : {}) }
    );

    const rawItems: GitHubApiPullRequest[] = search
      ? ((response as GitHubApiSearchResponse).items ?? []) as GitHubApiPullRequest[]
      : response as GitHubApiPullRequestsResponse;
    const pullRequests = rawItems.flatMap((pullRequest) => {
      if (!Number.isFinite(pullRequest.number)) {
        return [];
      }

      return [
        {
          number: Number(pullRequest.number),
          title: normalizeText(pullRequest.title, "(no title)"),
          state: normalizeText(pullRequest.state, "open"),
          authorLogin: normalizeText(pullRequest.user?.login, "-"),
          ...(pullRequest.body !== undefined && (pullRequest.body?.length ?? 0) <= PREVIEW_BODY_MAX_LENGTH ? { preview: mapPullRequestPreview(pullRequest) } : {}),
          sourceBranch: normalizeText(pullRequest.head?.ref, ""),
          sourceRepositoryFullName: normalizeText(pullRequest.head?.repo?.full_name, ""),
          targetBranch: normalizeText(pullRequest.base?.ref, ""),
          labels: normalizeLabels(pullRequest.labels ?? []),
          comments: sumCounts(pullRequest.comments, pullRequest.review_comments),
          draft: pullRequest.draft === true,
          updatedAt: normalizeText(pullRequest.updated_at, ""),
          url: normalizeText(pullRequest.html_url, repository.webUrl)
        }
      ];
    });
    if (!search && page === 1 && rawItems.length < PULL_REQUEST_LIMIT) this.observeCount(repository, "pullRequests", pullRequests.length);
    const totalCount = search && Number.isFinite((response as GitHubApiSearchResponse).total_count) ? Number((response as GitHubApiSearchResponse).total_count) : null;
    return { items: pullRequests, page, nextPage: search ? (page * PULL_REQUEST_LIMIT < (totalCount ?? 0) ? page + 1 : null) : getNextPage(headers, page, rawItems.length, PULL_REQUEST_LIMIT), totalCount };
  }

  private async getImageData(request: GitHubImageRequest, signal?: AbortSignal): Promise<GitImageVersion> {
    const signedUrl = await this.getSignedImageUrl(request, signal);
    if (!signedUrl) throw new Error("GitHub did not share this image with the connected account.");
    const data = await this.client.downloadSignedUrl(signedUrl, IMAGE_PREVIEW_LIMIT, signal);
    const mimeType = detectImageMime(data);
    if (!mimeType) throw new Error("The file does not contain a supported image.");
    return { mimeType, data, byteLength: data.byteLength };
  }

  private async getSignedImageUrl({ url, repoPath }: GitHubImageRequest, signal?: AbortSignal): Promise<string | undefined> {
    const file = parseGitHubFileUrl(url);
    if (file) {
      const { owner, name } = file;
      const fullName = `${owner}/${name}`;
      const { payload } = await this.client.requestJson<{ download_url?: string | null }>(
        { owner, name, fullName, webUrl: `https://github.com/${fullName}` },
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/${file.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(file.ref)}`,
        signal ? { signal } : {}
      );
      return payload.download_url?.startsWith("https://raw.githubusercontent.com/") ? payload.download_url : undefined;
    }
    if (!isGitHubAttachmentUrl(url)) throw new Error("Only images hosted on GitHub can be loaded.");
    const repository = await this.getRepository(repoPath);
    // The API has no attachment endpoint, but the Markdown it renders contains a short-lived signed URL for each one.
    const { payload: html } = await this.client.requestJson<string>(repository, "/markdown", {
      method: "POST",
      body: { text: `![](${url})`, mode: "gfm", context: repository.fullName },
      responseType: "text",
      ...(signal ? { signal } : {})
    });
    return /<img src="(https:\/\/private-user-images\.githubusercontent\.com\/[^"]+)"/.exec(html)?.[1]?.replaceAll("&amp;", "&");
  }

  private async getPullRequestDetailData(request: GitHubPullRequestDetailRequest, signal?: AbortSignal): Promise<GitHubPullRequestDetail> {
    const number = validateItemNumber(request.number);
    const repository = await this.getRepository(request.repoPath);
    const prefix = `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}`;
    const readRequest = { cache: { mode: "conditional" as const }, ...(signal ? { signal } : {}) };
    const pullRequestPromise = this.client.requestJson<GitHubApiPullRequest>(repository, `${prefix}/pulls/${number}`, readRequest);
    const [pullRequestResponse, issueCommentsResponse, reviewCommentsResponse, reviewsResponse, filesResponse, commitsResponse] = await Promise.all([
      pullRequestPromise,
      this.client.requestJson<unknown>(repository, `${prefix}/issues/${number}/comments?per_page=100`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/pulls/${number}/comments?per_page=100`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/pulls/${number}/reviews?per_page=100`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/pulls/${number}/files?per_page=100`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/pulls/${number}/commits?per_page=100`, readRequest)
    ]);
    const pullRequest = pullRequestResponse.payload;
    if (!Number.isFinite(pullRequest.number)) {
      throw new Error("GitHub returned an invalid pull request detail response.");
    }

    const sourceSha = normalizeText(pullRequest.head?.sha, "");
    const targetSha = normalizeText(pullRequest.base?.sha, "");
    const checksPath = `${prefix}/commits/${encodePath(sourceSha)}/check-runs?per_page=100`;
    const [checkList, reviewList, comparisonResponse] = await Promise.all([
      sourceSha
        ? this.client.requestJson<unknown>(repository, checksPath, readRequest).then((response) => this.loadRemainingPages(repository, checksPath, response, getCheckRuns, signal))
        : Promise.resolve({ items: [], total: 0 }),
      this.loadRemainingPages(repository, `${prefix}/pulls/${number}/reviews?per_page=100`, reviewsResponse, asArray, signal),
      sourceSha && targetSha
        // Only status, ahead_by and behind_by are used. GitHub sends the file patches on page 1 only.
        ? this.client.requestJson<unknown>(repository, `${prefix}/compare/${encodePath(targetSha)}...${encodePath(sourceSha)}?per_page=1&page=2`, readRequest)
        : Promise.resolve(null)
    ]);

    const comments = [
      ...asArray(issueCommentsResponse.payload).map((comment) => mapComment(comment, "issue")),
      ...asArray(reviewCommentsResponse.payload).map((comment) => mapComment(comment, "review"))
    ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const reviews = reviewList.items.map(mapReview).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    const requestedReviewers = asArray(pullRequest.requested_reviewers).map(mapUser);
    const reviewStatus = getReviewStatus(reviews, requestedReviewers.length);
    const checks = mapChecks(checkList.items);
    const displayState = pullRequest.merged_at
      ? "merged" as const
      : pullRequest.draft === true
        ? "draft" as const
        : pullRequest.state?.toLowerCase() === "closed" ? "closed" as const : "open" as const;
    const mergeable = typeof pullRequest.mergeable === "boolean" ? pullRequest.mergeable : null;
    const mergeableState = normalizeText(pullRequest.mergeable_state, "unknown").toLowerCase();
    const incompleteLists = getIncompleteLists({
      comments: [getFirstPage(issueCommentsResponse, pullRequest.comments), getFirstPage(reviewCommentsResponse, pullRequest.review_comments)],
      reviews: [reviewList],
      files: [getFirstPage(filesResponse, pullRequest.changed_files)],
      checks: [checkList],
      commits: [getFirstPage(commitsResponse, pullRequest.commits)]
    });
    const readinessKnown = incompleteLists.checks === undefined && incompleteLists.reviews === undefined;
    const mergeStatus = getMergeStatus(displayState, mergeable, mergeableState, reviewStatus, checks, readinessKnown);
    const comparison = asRecord(comparisonResponse?.payload);
    const files = asArray(filesResponse.payload).map(mapPullRequestFile);

    return {
      number,
      title: normalizeText(pullRequest.title, "(no title)"),
      displayState,
      draft: pullRequest.draft === true,
      ...mapPullRequestPreview(pullRequest),
      updatedAt: normalizeText(pullRequest.updated_at, ""),
      mergedAt: pullRequest.merged_at?.trim() || null,
      url: normalizeText(pullRequest.html_url, `${repository.webUrl}/pull/${number}`),
      sourceBranch: normalizeText(pullRequest.head?.ref, ""),
      sourceRepositoryFullName: normalizeText(pullRequest.head?.repo?.full_name, ""),
      sourceSha,
      targetBranch: normalizeText(pullRequest.base?.ref, ""),
      targetRepositoryFullName: normalizeText(pullRequest.base?.repo?.full_name, repository.fullName),
      mergeable,
      mergeableState,
      mergeStatus,
      canMerge: mergeStatus === "ready",
      reviewStatus,
      requestedReviewers,
      comments,
      reviews,
      files,
      additions: finiteNumber(pullRequest.additions, files.reduce((total, file) => total + file.additions, 0)),
      deletions: finiteNumber(pullRequest.deletions, files.reduce((total, file) => total + file.deletions, 0)),
      checks,
      commits: asArray(commitsResponse.payload).map(mapPullRequestCommit),
      commitCount: finiteNumber(pullRequest.commits, asArray(commitsResponse.payload).length),
      branchRelationship: normalizeText(stringValue(comparison?.status), "unknown"),
      aheadBy: finiteNumber(comparison?.ahead_by, 0),
      behindBy: finiteNumber(comparison?.behind_by, 0),
      ...(Object.keys(incompleteLists).length ? { incompleteLists } : {})
    };
  }

  /** Loads the pages after `first`. Pages that fail or exceed the limit leave the list shorter than its total. */
  private async loadRemainingPages(
    repository: GitHubRepository,
    path: string,
    first: GitHubClientResponse<unknown>,
    getItems: (payload: unknown) => unknown[],
    signal?: AbortSignal
  ): Promise<DetailList> {
    const firstItems = getItems(first.payload);
    let reportedTotal = getTotalCount(first.payload);
    const lastPage = Math.max(getLastPage(first.headers), Math.ceil(reportedTotal / DETAIL_PAGE_SIZE));
    if (lastPage <= 1) return { items: firstItems, total: Math.max(reportedTotal, firstItems.length) };

    const items = new Map(firstItems.map((item) => [asRecord(item)?.id, item]));
    let complete = lastPage <= DETAIL_MAX_PAGES;
    const pages = Array.from({ length: Math.min(lastPage, DETAIL_MAX_PAGES) - 1 }, (_, index) => index + 2);
    const loaded = await mapWithConcurrency(pages, DETAIL_MAX_CONCURRENT_PAGES, async (page) => {
      try {
        const response = await this.client.requestJson<unknown>(repository, `${path}&page=${page}`, { cache: { mode: "conditional" }, ...(signal ? { signal } : {}) });
        // The list can grow while its pages load.
        reportedTotal = Math.max(reportedTotal, getTotalCount(response.payload));
        if (getLastPage(response.headers) > lastPage) complete = false;
        return getItems(response.payload);
      } catch {
        signal?.throwIfAborted();
        complete = false;
        return [];
      }
    });
    // Entries can move between pages while they load, so count each one once.
    for (const item of loaded.flat()) items.set(asRecord(item)?.id, item);
    const total = reportedTotal > items.size ? reportedTotal : complete ? items.size : null;
    return { items: [...items.values()], total };
  }

  private async getIssueDetailData(request: GitHubIssueDetailRequest, signal?: AbortSignal): Promise<GitHubIssueDetail> {
    const number = validateItemNumber(request.number);
    const repository = await this.getRepository(request.repoPath);
    const prefix = `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}`;
    const readRequest = { cache: { mode: "conditional" as const }, ...(signal ? { signal } : {}) };
    const [issueResponse, commentsResponse, timelineResponse] = await Promise.all([
      this.client.requestJson<unknown>(repository, `${prefix}/issues/${number}`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/issues/${number}/comments?per_page=100`, readRequest),
      this.client.requestJson<unknown>(repository, `${prefix}/issues/${number}/timeline?per_page=100`, readRequest)
    ]);
    const issue = asRecord(issueResponse.payload);
    if (!issue || !Number.isFinite(issue.number)) {
      throw new Error("GitHub returned an invalid issue detail response.");
    }

    return {
      number,
      title: normalizeText(stringValue(issue.title), "(no title)"),
      state: normalizeText(stringValue(issue.state), "open").toLowerCase(),
      author: mapUser(issue.user),
      body: stringValue(issue.body) ?? "",
      createdAt: normalizeText(stringValue(issue.created_at), ""),
      updatedAt: normalizeText(stringValue(issue.updated_at), ""),
      closedAt: stringValue(issue.closed_at)?.trim() || null,
      url: normalizeText(stringValue(issue.html_url), `${repository.webUrl}/issues/${number}`),
      comments: asArray(commentsResponse.payload).map((comment) => mapComment(comment, "issue")),
      assignees: asArray(issue.assignees).map(mapUser),
      labels: asArray(issue.labels).flatMap(mapLabel),
      milestone: mapMilestone(issue.milestone),
      linkedPullRequests: mapLinkedPullRequests(timelineResponse.payload)
    };
  }

  /** Reads the head from GitHub without the response cache, after checking the commit that was shown. */
  private async getPullRequestHeadSha(request: GitHubPullRequestReviewRequest, signal?: AbortSignal): Promise<string> {
    const number = validateItemNumber(request.number);
    validateHeadSha(request.sha);
    const repository = await this.getRepository(request.repoPath);
    const { payload } = await this.client.requestJson<GitHubApiPullRequest>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/pulls/${number}`,
      signal ? { signal } : {}
    );
    return validateHeadSha(normalizeText(payload.head?.sha, ""));
  }

  private async approvePullRequestData(request: GitHubPullRequestReviewRequest, signal?: AbortSignal): Promise<GitHubMutationResult> {
    const number = validateItemNumber(request.number);
    const repository = await this.getRepository(request.repoPath);
    const body = request.body?.trim();
    const { payload } = await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/pulls/${number}/reviews`,
      { method: "POST", body: { event: "APPROVE", commit_id: request.sha, ...(body ? { body } : {}) }, ...(signal ? { signal } : {}) }
    );
    const response = asRecord(payload);
    if (!response || response.id === undefined) throw new GitHubMutationResponseError("GitHub returned an unexpected response while approving the pull request.");
    this.invalidateRepository(repository);
    return {
      number,
      url: normalizeText(stringValue(response.html_url), `${repository.webUrl}/pull/${number}`),
      message: "Pull request approved.",
      merged: null
    };
  }

  private async commentOnItemData(request: GitHubItemCommentRequest, signal?: AbortSignal): Promise<GitHubMutationResult> {
    const number = validateItemNumber(request.number);
    const body = request.body.trim();
    if (!body) throw new Error("Comment text is required.");
    const repository = await this.getRepository(request.repoPath);
    const { payload } = await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/issues/${number}/comments`,
      { method: "POST", body: { body }, ...(signal ? { signal } : {}) }
    );
    const response = asRecord(payload);
    if (!response || response.id === undefined) throw new GitHubMutationResponseError("GitHub returned an unexpected response while adding the comment.");
    this.invalidateRepository(repository);
    const itemPath = request.itemType === "pullRequest" ? "pull" : "issues";
    return {
      number,
      url: normalizeText(stringValue(response.html_url), `${repository.webUrl}/${itemPath}/${number}`),
      message: "Comment added.",
      merged: null
    };
  }

  private async mergePullRequestData(request: GitHubPullRequestMergeRequest, signal?: AbortSignal): Promise<GitHubMutationResult> {
    const number = validateItemNumber(request.number);
    const sha = validateHeadSha(request.sha);
    const repository = await this.getRepository(request.repoPath);
    const { payload } = await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/pulls/${number}/merge`,
      { method: "PUT", body: { sha, merge_method: request.method ?? "merge" }, ...(signal ? { signal } : {}) }
    );
    const response = asRecord(payload);
    if (!response || typeof response.merged !== "boolean") throw new GitHubMutationResponseError("GitHub returned an unexpected response while merging the pull request.");
    if (!response.merged) throw new Error(normalizeText(stringValue(response.message), "GitHub did not merge the pull request."));
    this.invalidateRepository(repository);
    this.clearObservedCount(repository, "pullRequests");
    return {
      number,
      url: `${repository.webUrl}/pull/${number}`,
      message: normalizeText(stringValue(response.message), "Pull request merged."),
      merged: true
    };
  }

  private async getBranchPullRequestsData(request: GitHubBranchPullRequestsRequest, signal?: AbortSignal): Promise<GitHubBranchPullRequests[]> {
    const branches = [...new Set(request.branches)].filter(Boolean);
    if (branches.length > GITHUB_BRANCH_PULL_REQUESTS_MAX_BRANCHES) {
      throw new Error(`Request pull requests for at most ${GITHUB_BRANCH_PULL_REQUESTS_MAX_BRANCHES} branches at a time.`);
    }
    const repository = await this.getRepository(request.repoPath);
    const cached = this.branchPullRequestsCache.begin(normalizeRepository(repository));
    const resolved = new Map<string, GitHubPullRequestAssociation[]>();
    const missing: string[] = [];
    for (const branch of branches) {
      const pullRequests = cached.get(branch);
      if (pullRequests) resolved.set(branch, pullRequests);
      else missing.push(branch);
    }

    const batches: string[][] = [];
    for (let offset = 0; offset < missing.length; offset += BRANCH_PULL_REQUESTS_BATCH_SIZE) {
      batches.push(missing.slice(offset, offset + BRANCH_PULL_REQUESTS_BATCH_SIZE));
    }
    await mapWithConcurrency(batches, HISTORY_INSIGHTS_MAX_CONCURRENT_BATCHES, async (batch) => {
      signal?.throwIfAborted();
      const { payload } = await this.client.requestJson<GitHubGraphQlResponse>(repository, "/graphql", {
        method: "POST", body: createBranchPullRequestsQuery(repository, batch), ...(signal ? { signal } : {})
      });
      const nodes = payload.data?.repository;
      if (!nodes) {
        throw new Error(payload.errors?.map((error) => error.message).filter(Boolean).join(" ") || "GitHub pull requests are unavailable.");
      }
      batch.forEach((branch, index) => {
        const open = nodes[`open${index}`];
        const recent = nodes[`recent${index}`];
        // A partial GraphQL error blanks single branches; leave those unknown instead of reporting no pull requests.
        if (!isRecord(open) || !Array.isArray(open.nodes) || !isRecord(recent) || !Array.isArray(recent.nodes)) return;
        const byNumber = new Map([...recent.nodes, ...open.nodes]
          .flatMap((node) => parsePullRequestAssociation(node, repository))
          .map((pullRequest) => [pullRequest.number, pullRequest]));
        const pullRequests = [...byNumber.values()].sort((left, right) => right.number - left.number);
        resolved.set(branch, pullRequests);
        cached.set(branch, pullRequests);
      });
    });

    return branches.flatMap((branch) => {
      const pullRequests = resolved.get(branch);
      return pullRequests ? [{ branch, pullRequests }] : [];
    });
  }

  private async getHistoryInsightsData(request: GitHubHistoryInsightsRequest, signal?: AbortSignal): Promise<GitHubHistoryInsights> {
    const repository = await this.getRepository(request.repoPath);
    const requestedShas = [...new Set(request.commitShas.map((sha) => sha.trim().toLowerCase()).filter((sha) => FULL_SHA_PATTERN.test(sha)))].sort();
    const headSha = request.headSha?.trim().toLowerCase() ?? null;
    if (headSha && FULL_SHA_PATTERN.test(headSha) && !requestedShas.includes(headSha)) requestedShas.push(headSha);
    requestedShas.sort();

    const cacheScope = this.historyInsightsCache.begin(normalizeRepository(repository));
    const resolved = new Map<string, GitHubCommitAssociation | null>();
    const missingShas: string[] = [];
    for (const sha of requestedShas) {
      // HEAD drives the current branch's pull request, so it always uses the short TTL.
      const cached = this.historyInsightsCache.get(cacheScope, sha, sha === headSha ? HISTORY_INSIGHTS_VOLATILE_TTL_MS : undefined);
      if (cached) resolved.set(sha, cached.association);
      else missingShas.push(sha);
    }

    const batches: string[][] = [];
    for (let offset = 0; offset < missingShas.length; offset += HISTORY_INSIGHTS_BATCH_SIZE) {
      batches.push(missingShas.slice(offset, offset + HISTORY_INSIGHTS_BATCH_SIZE));
    }
    await mapWithConcurrency(batches, HISTORY_INSIGHTS_MAX_CONCURRENT_BATCHES, async (batch) => {
      signal?.throwIfAborted();
      const { query, variables } = createHistoryInsightsQuery(repository, batch);
      const { payload } = await this.client.requestJson<GitHubGraphQlResponse>(repository, "/graphql", {
        method: "POST", body: { query, variables }, ...(signal ? { signal } : {})
      });
      if (payload.errors?.length && !payload.data?.repository) {
        throw new Error(payload.errors.map((error) => error.message).filter(Boolean).join(" ") || "GitHub GraphQL enrichment is unavailable.");
      }
      const nodes = payload.data?.repository;
      // Partial GraphQL errors can blank individual commits, so only clean batches are cached.
      const cacheable = !payload.errors?.length;
      for (let index = 0; index < batch.length; index += 1) {
        const sha = batch[index]!;
        const node = nodes?.[`commit${index}`];
        const association = parseCommitAssociation(sha, node, repository);
        resolved.set(sha, association);
        // Completed batches stay cached when a later batch fails, so Retry fetches only the rest.
        if (cacheable) this.historyInsightsCache.set(cacheScope, sha, association, association ? parseCommittedAt(node) : null);
      }
    });

    const commits: GitHubCommitAssociation[] = [];
    const unavailableCommitShas: string[] = [];
    for (const sha of requestedShas) {
      const association = resolved.get(sha);
      if (association) commits.push(association);
      else unavailableCommitShas.push(sha);
    }
    const headAssociation = headSha ? resolved.get(headSha) ?? undefined : undefined;
    const requested = new Set(request.commitShas.map((sha) => sha.toLowerCase()));
    return {
      commits: commits.filter((commit) => requested.has(commit.commitSha)),
      unavailableCommitShas: unavailableCommitShas.filter((sha) => requested.has(sha)),
      currentBranchPullRequests: selectCurrentBranchPullRequests(headAssociation?.pullRequests ?? [], headSha, repository)
    };
  }

  private async createPullRequestData(request: CreatePullRequestRequest, signal?: AbortSignal): Promise<CreatePullRequestResult> {
    signal?.throwIfAborted();
    const repository = await this.getRepository(request.repoPath);
    signal?.throwIfAborted();
    const { payload: response } = await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/pulls`,
      {
        method: "POST",
        body: {
          title: request.title,
          head: request.headBranch,
          base: request.baseBranch,
          body: request.body,
          draft: request.draft
        },
        ...(signal ? { signal } : {})
      }
    );
    signal?.throwIfAborted();

    if (!isRecord(response) || !Number.isFinite(response.number)) {
      throw new GitHubMutationResponseError("GitHub returned an unexpected response while creating the pull request.");
    }

    this.invalidateRepository(repository);
    this.clearObservedCount(repository, "pullRequests");
    return {
      number: Number(response.number),
      url: normalizeText(typeof response.html_url === "string" ? response.html_url : null, repository.webUrl),
      title: normalizeText(typeof response.title === "string" ? response.title : null, request.title),
      draft: response.draft === true
    };
  }

  private async createIssueData(request: CreateIssueRequest, signal?: AbortSignal): Promise<CreateIssueResult> {
    const title = request.title.trim();
    if (!title) throw new Error("Issue title is required.");
    signal?.throwIfAborted();
    const repository = await this.getRepository(request.repoPath);
    signal?.throwIfAborted();
    const { payload: response } = await this.client.requestJson<unknown>(
      repository,
      `/repos/${encodePath(repository.owner)}/${encodePath(repository.name)}/issues`,
      {
        method: "POST",
        body: {
          title,
          body: request.body,
          ...(request.labels?.length ? { labels: request.labels } : {}),
          ...(request.assignees?.length ? { assignees: request.assignees } : {})
        },
        ...(signal ? { signal } : {})
      }
    );
    signal?.throwIfAborted();

    if (!isRecord(response) || !Number.isFinite(response.number)) {
      throw new GitHubMutationResponseError("GitHub returned an unexpected response while creating the issue.");
    }

    this.invalidateRepository(repository);
    this.clearObservedCount(repository, "issues");
    return {
      number: Number(response.number),
      url: normalizeText(typeof response.html_url === "string" ? response.html_url : null, `${repository.webUrl}/issues/${Number(response.number)}`),
      title: normalizeText(typeof response.title === "string" ? response.title : null, title)
    };
  }

  private async getRepository(repoPath: string): Promise<GitHubRepository> {
    const repository = await this.repositoryProvider.getGitHubRepository(repoPath);
    if (!repository) {
      throw new Error("Selected repository does not have a supported GitHub origin.");
    }

    return repository;
  }

  private async getSearchCount(repository: GitHubRepository, query: string, signal?: AbortSignal): Promise<number> {
    const { payload: response } = await this.client.requestJson<GitHubApiSearchResponse>(
      repository,
      `/search/issues?q=${encodeURIComponent(query)}&per_page=1`,
      { cache: { mode: "conditional", maxAgeMs: OBSERVED_COUNT_MAX_AGE_MS }, ...(signal ? { signal } : {}) }
    );

    return Number.isFinite(response.total_count) ? Number(response.total_count) : 0;
  }

  /** Drops cached reads after a mutation that can change pull requests, checks, or issues. */
  private invalidateRepository(repository: GitHubRepository): void {
    this.client.invalidateRepository(repository);
    this.historyInsightsCache.invalidateRepository(normalizeRepository(repository));
    this.branchPullRequestsCache.invalidateRepository(normalizeRepository(repository));
  }

  private observeCount(repository: GitHubRepository, kind: GitHubOpenKind, value: number): void {
    const key = normalizeRepository(repository);
    const counts = this.observedOpenCounts.get(key) ?? {};
    counts[kind] = { value, observedAt: this.now() };
    this.observedOpenCounts.set(key, counts);
  }

  private clearObservedCount(repository: GitHubRepository, kind: GitHubOpenKind): void {
    const key = normalizeRepository(repository);
    const counts = this.observedOpenCounts.get(key);
    if (!counts) return;
    delete counts[kind];
    if (!counts.issues && !counts.pullRequests) this.observedOpenCounts.delete(key);
  }

  private isFresh(observed: ObservedOpenCount | undefined): observed is ObservedOpenCount {
    return observed !== undefined && this.now() - observed.observedAt <= OBSERVED_COUNT_MAX_AGE_MS;
  }
}

type GitHubOpenKind = "issues" | "pullRequests";
interface ObservedOpenCount { value: number; observedAt: number }

/**
 * Runs a push and, when it succeeds, drops cached unknown History commits before the result reaches
 * the renderer. Failed, busy, and untrusted operations published nothing.
 */
export async function forgetUnpublishedHistoryAfterPush<T extends { exitCode: number }>(
  service: Pick<GitHubService, "forgetUnpublishedHistoryCommits"> | null,
  repoPath: string,
  operation: Promise<T>
): Promise<T> {
  const result = await operation;
  if (result.exitCode === 0) await service?.forgetUnpublishedHistoryCommits(repoPath);
  return result;
}

function encodePath(value: string): string {
  return encodeURIComponent(value);
}

function resolvePage(value: number | undefined): number {
  const page = value ?? 1;
  if (!Number.isSafeInteger(page) || page < 1) {
    throw new Error("GitHub page must be a positive safe integer.");
  }
  return page;
}

function getNextPage(headers: Headers, currentPage: number, rawItemCount: number, pageSize: number): number | null {
  const link = headers.get("link");
  if (!link) return rawItemCount === pageSize ? currentPage + 1 : null;
  for (const part of link.split(",")) {
    const match = part.match(/^\s*<([^>]+)>\s*;\s*(.+)$/);
    if (!match) continue;
    const relations = [...match[2]!.matchAll(/(?:^|;)\s*rel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/gi)]
      .flatMap((relation) => (relation[1] ?? relation[2] ?? relation[3] ?? "").toLowerCase().split(/\s+/));
    if (!relations.includes("next")) continue;
    try {
      const page = Number(new URL(match[1]!, "https://api.github.com").searchParams.get("page"));
      return Number.isSafeInteger(page) && page > currentPage ? page : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * GitHub filters by head branch name but not by head repository, so forks' pull requests from a common name such as
 * "main" share the page. Each selection reads GitHub's largest page, and open pull requests have their own, so neither
 * forks nor older closed pull requests crowd out an open one.
 */
function createBranchPullRequestsQuery(repository: GitHubRepository, branches: string[]): { query: string; variables: Record<string, string> } {
  const declarations = ["$owner:String!", "$name:String!", ...branches.map((_, index) => `$branch${index}:String!`)].join(",");
  const selections = branches.map((_, index) => `
    open${index}: pullRequests(headRefName:$branch${index},states:OPEN,first:100,orderBy:{field:CREATED_AT,direction:DESC}) { ...Nodes }
    recent${index}: pullRequests(headRefName:$branch${index},first:100,orderBy:{field:CREATED_AT,direction:DESC}) { ...Nodes }`).join("\n");
  return {
    query: `query GitheadBranchPullRequests(${declarations}) { repository(owner:$owner,name:$name) { ${selections} } }
    fragment Nodes on PullRequestConnection { nodes {
      number title state isDraft url headRefName headRefOid
      baseRepository { nameWithOwner }
      headRepository { nameWithOwner }
    } }`,
    variables: Object.fromEntries([["owner", repository.owner], ["name", repository.name], ...branches.map((branch, index) => [`branch${index}`, branch])])
  };
}

function createHistoryInsightsQuery(repository: GitHubRepository, shas: string[]): { query: string; variables: Record<string, string> } {
  const declarations = ["$owner:String!", "$name:String!", ...shas.map((_, index) => `$sha${index}:GitObjectID!`)].join(",");
  const selections = shas.map((_, index) => `
    commit${index}: object(oid:$sha${index}) {
      ... on Commit {
        oid
        committedDate
        statusCheckRollup {
          state
          contexts {
            totalCount
            checkRunCountsByState { state count }
            statusContextCountsByState { state count }
          }
        }
        associatedPullRequests(first:5) { nodes {
          number title state isDraft url headRefName headRefOid
          baseRepository { nameWithOwner }
          headRepository { nameWithOwner }
        } }
      }
    }`).join("\n");
  return {
    query: `query GitheadHistoryInsights(${declarations}) { repository(owner:$owner,name:$name) { ${selections} } }`,
    variables: Object.fromEntries([["owner", repository.owner], ["name", repository.name], ...shas.map((sha, index) => [`sha${index}`, sha])])
  };
}

function parseCommitAssociation(sha: string, raw: unknown, repository: GitHubRepository): GitHubCommitAssociation | null {
  if (!isRecord(raw) || typeof raw.oid !== "string" || raw.oid.toLowerCase() !== sha) return null;
  const rollup = isRecord(raw.statusCheckRollup) ? raw.statusCheckRollup : null;
  const pullRequestConnection = isRecord(raw.associatedPullRequests) ? raw.associatedPullRequests : null;
  const nodes = Array.isArray(pullRequestConnection?.nodes) ? pullRequestConnection.nodes : [];
  return {
    commitSha: sha,
    checkState: mapCheckState(typeof rollup?.state === "string" ? rollup.state : null),
    checkCounts: parseCheckCounts(rollup?.contexts),
    pullRequests: nodes.flatMap((node) => parsePullRequestAssociation(node, repository))
  };
}

function parseCommittedAt(raw: unknown): number | null {
  if (!isRecord(raw) || typeof raw.committedDate !== "string") return null;
  const timestamp = Date.parse(raw.committedDate);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function parseCheckCounts(raw: unknown): GitHubCommitAssociation["checkCounts"] {
  if (!isRecord(raw) || typeof raw.totalCount !== "number" || !Number.isSafeInteger(raw.totalCount) || raw.totalCount < 0
    || !Array.isArray(raw.checkRunCountsByState) || !Array.isArray(raw.statusContextCountsByState)) return null;
  let passed = 0;
  let total = 0;
  for (const entry of [...raw.checkRunCountsByState, ...raw.statusContextCountsByState]) {
    if (!isRecord(entry) || typeof entry.state !== "string" || typeof entry.count !== "number"
      || !Number.isSafeInteger(entry.count) || entry.count < 0) return null;
    total += entry.count;
    if (entry.state === "SUCCESS") passed += entry.count;
  }
  return total === raw.totalCount ? { passed, total } : null;
}

function parsePullRequestAssociation(raw: unknown, repository: GitHubRepository): GitHubPullRequestAssociation[] {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.number) || Number(raw.number) <= 0 || typeof raw.url !== "string") return [];
  const base = isRecord(raw.baseRepository) && typeof raw.baseRepository.nameWithOwner === "string"
    ? raw.baseRepository.nameWithOwner : repository.fullName;
  const head = isRecord(raw.headRepository) && typeof raw.headRepository.nameWithOwner === "string"
    ? raw.headRepository.nameWithOwner : null;
  return [{
    number: Number(raw.number), title: normalizeText(typeof raw.title === "string" ? raw.title : null, "(no title)"),
    state: normalizeText(typeof raw.state === "string" ? raw.state : null, "unknown").toLowerCase(),
    draft: raw.isDraft === true, url: raw.url, baseRepositoryFullName: base,
    headRepositoryFullName: head, headBranch: typeof raw.headRefName === "string" ? raw.headRefName : "",
    headSha: typeof raw.headRefOid === "string" ? raw.headRefOid.toLowerCase() : ""
  }];
}

function mapCheckState(state: string | null): GitHubCheckState {
  switch (state?.toUpperCase()) {
    case "SUCCESS": return "success";
    case "FAILURE": case "ERROR": return "failure";
    case "PENDING": case "EXPECTED": return "pending";
    case "NEUTRAL": case "SKIPPED": case "STALE": return "neutral";
    default: return "unknown";
  }
}

function selectCurrentBranchPullRequests(
  pullRequests: GitHubPullRequestAssociation[], headSha: string | null, repository: GitHubRepository
): GitHubPullRequestAssociation[] {
  if (!headSha) return [];
  let candidates = pullRequests.filter((pullRequest) => pullRequest.headSha === headSha);
  const open = candidates.filter((pullRequest) => pullRequest.state === "open");
  if (open.length) candidates = open;
  if (candidates.length > 1) {
    const origin = candidates.filter((pullRequest) => pullRequest.headRepositoryFullName?.toLowerCase() === repository.fullName.toLowerCase());
    if (origin.length) candidates = origin;
  }
  return candidates;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function normalizeText(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  return trimmed ? trimmed : fallback;
}

function getFirstLine(value: string): string {
  return value.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
}

function mapWorkflowRun(run: GitHubApiWorkflowRun, repository: GitHubRepository): GitHubWorkflowRun | null {
  const id = run.id === undefined || run.id === null ? "" : String(run.id);
  if (!/^\d+$/.test(id)) return null;
  const name = normalizeText(run.name, "Unnamed workflow");
  const commitMessage = getFirstLine(run.head_commit?.message ?? "");
  return {
    id,
    name,
    displayTitle: normalizeText(run.display_title, commitMessage || name),
    runNumber: Number.isFinite(run.run_number) ? Number(run.run_number) : null,
    attempt: Math.max(1, finiteNumber(run.run_attempt, 1)),
    status: normalizeText(run.status, "unknown").toLowerCase(),
    conclusion: run.conclusion?.trim().toLowerCase() || null,
    branch: normalizeText(run.head_branch, "-"),
    event: normalizeText(run.event, "-"),
    actor: mapUser(run.actor),
    commitSha: normalizeText(run.head_sha, ""),
    commitMessage,
    url: normalizeText(run.html_url, `${repository.webUrl}/actions/runs/${id}`),
    createdAt: normalizeText(run.created_at, ""),
    startedAt: normalizeText(run.run_started_at, ""),
    updatedAt: normalizeText(run.updated_at, "")
  };
}

function mapWorkflowJob(value: unknown): GitHubWorkflowJob | null {
  const job = asRecord(value);
  if (!job) return null;
  const id = job?.id === undefined || job.id === null ? "" : String(job.id);
  if (!/^\d+$/.test(id)) return null;
  const steps = asArray(job?.steps).flatMap((value) => {
    const step = asRecord(value);
    const number = finiteNumber(step?.number, 0);
    if (!step || number < 1) return [];
    return [{
      number,
      name: normalizeText(stringValue(step.name), `Step ${number}`),
      status: normalizeText(stringValue(step.status), "unknown").toLowerCase(),
      conclusion: stringValue(step.conclusion)?.trim().toLowerCase() || null,
      startedAt: normalizeText(stringValue(step.started_at), ""),
      completedAt: normalizeText(stringValue(step.completed_at), "")
    }];
  });
  return {
    id,
    name: normalizeText(stringValue(job.name), "Unnamed job"),
    status: normalizeText(stringValue(job.status), "unknown").toLowerCase(),
    conclusion: stringValue(job.conclusion)?.trim().toLowerCase() || null,
    url: normalizeText(stringValue(job.html_url), ""),
    startedAt: normalizeText(stringValue(job.started_at), ""),
    completedAt: normalizeText(stringValue(job.completed_at), ""),
    runnerName: normalizeText(stringValue(job.runner_name), ""),
    labels: asArray(job.labels).flatMap((label) => typeof label === "string" && label.trim() ? [label.trim()] : []),
    steps
  };
}

function normalizeLabels(labels: Array<string | { name?: string | null }>): string[] {
  return labels.flatMap((label) => {
    if (typeof label === "string") {
      return label.trim() ? [label.trim()] : [];
    }

    const name = label.name?.trim();
    return name ? [name] : [];
  });
}

function sumCounts(...values: Array<number | null | undefined>): number {
  let total = 0;

  for (const value of values) {
    if (Number.isFinite(value)) {
      total += Number(value);
    }
  }

  return total;
}

function validateItemNumber(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error("GitHub item number must be a positive safe integer.");
  return value;
}

function validateHeadSha(value: string): string {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)) throw new Error("The pull request's latest commit is unknown. Refresh details, then try again.");
  return value;
}

function validateWorkflowRunId(value: string): string {
  const id = value.trim();
  if (!/^[1-9]\d*$/.test(id)) throw new Error("GitHub workflow run ID must be a positive integer.");
  return id;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function finiteNumber(value: unknown, fallback: number): number {
  return Number.isFinite(value) ? Number(value) : fallback;
}

function mapPullRequestPreview(pullRequest: GitHubApiPullRequest): GitHubPullRequestPreview {
  return { author: mapUser(pullRequest.user), body: pullRequest.body ?? "", createdAt: normalizeText(pullRequest.created_at, "") };
}

function mapUser(value: unknown): GitHubPullRequestDetail["author"] {
  const user = asRecord(value);
  return {
    login: normalizeText(stringValue(user?.login), "-"),
    avatarUrl: normalizeText(stringValue(user?.avatar_url), ""),
    url: normalizeText(stringValue(user?.html_url), "")
  };
}

function mapComment(value: unknown, kind: "issue" | "review"): GitHubPullRequestDetail["comments"][number] {
  const comment = asRecord(value);
  return {
    id: String(comment?.id ?? ""),
    kind,
    author: mapUser(comment?.user),
    body: stringValue(comment?.body) ?? "",
    createdAt: normalizeText(stringValue(comment?.created_at), ""),
    updatedAt: normalizeText(stringValue(comment?.updated_at), ""),
    url: normalizeText(stringValue(comment?.html_url), ""),
    path: stringValue(comment?.path)?.trim() || null,
    line: Number.isFinite(comment?.line) ? Number(comment?.line) : null,
    side: stringValue(comment?.side)?.trim() || null,
    diffHunk: stringValue(comment?.diff_hunk)?.trim() || null
  };
}

function mapReview(value: unknown): GitHubPullRequestDetail["reviews"][number] {
  const review = asRecord(value);
  return {
    id: String(review?.id ?? ""),
    author: mapUser(review?.user),
    state: normalizeText(stringValue(review?.state), "commented").toLowerCase(),
    body: stringValue(review?.body) ?? "",
    submittedAt: normalizeText(stringValue(review?.submitted_at), ""),
    url: normalizeText(stringValue(review?.html_url), "")
  };
}

function mapPullRequestFile(value: unknown): GitHubPullRequestDetail["files"][number] {
  const file = asRecord(value);
  return {
    path: normalizeText(stringValue(file?.filename), "Unknown file"),
    previousPath: stringValue(file?.previous_filename)?.trim() || null,
    status: normalizeText(stringValue(file?.status), "modified").toLowerCase(),
    additions: finiteNumber(file?.additions, 0),
    deletions: finiteNumber(file?.deletions, 0),
    patch: stringValue(file?.patch) ?? "",
    url: normalizeText(stringValue(file?.blob_url), "")
  };
}

interface DetailList {
  items: unknown[];
  /** The full length on GitHub, or null when the list is cut off and GitHub does not report it. */
  total: number | null;
}

function getCheckRuns(payload: unknown): unknown[] {
  return asArray(asRecord(payload)?.check_runs);
}

/** Only checks report their total in the list response. */
function getTotalCount(payload: unknown): number {
  return finiteNumber(asRecord(payload)?.total_count, 0);
}

function getFirstPage(response: GitHubClientResponse<unknown>, reportedTotal: unknown): DetailList {
  const items = asArray(response.payload);
  const total = finiteNumber(reportedTotal, 0);
  // A page that is not full is the whole list, even when the separately loaded total differs.
  if (items.length >= DETAIL_PAGE_SIZE && total > items.length) return { items, total };
  return { items, total: getLastPage(response.headers) > 1 ? null : items.length };
}

/** The last page GitHub links to, or the next one if it names no last page. Without links, the list is one page. */
function getLastPage(headers: Headers): number {
  const link = headers.get("link") ?? "";
  const url = (/<([^>]+)>\s*;\s*rel="last"/.exec(link) ?? /<([^>]+)>\s*;\s*rel="next"/.exec(link))?.[1];
  return url ? Number(new URL(url, "https://api.github.com").searchParams.get("page")) || 1 : 1;
}

function getIncompleteLists(lists: Record<GitHubPullRequestList, DetailList[]>): NonNullable<GitHubPullRequestDetail["incompleteLists"]> {
  return Object.fromEntries(Object.entries(lists)
    .filter(([, parts]) => parts.some(({ items, total }) => total === null || total > items.length))
    .map(([name, parts]) => [name, parts.some(({ total }) => total === null) ? null : parts.reduce((sum, { total }) => sum + (total ?? 0), 0)]));
}

function mapChecks(checkRuns: unknown[]): GitHubPullRequestDetail["checks"] {
  return checkRuns.map((entry) => {
    const check = asRecord(entry);
    return {
      id: String(check?.id ?? ""),
      name: normalizeText(stringValue(check?.name), "Unnamed check"),
      status: normalizeText(stringValue(check?.status), "unknown").toLowerCase(),
      conclusion: stringValue(check?.conclusion)?.trim().toLowerCase() || null,
      detailsUrl: normalizeText(stringValue(check?.details_url), stringValue(check?.html_url) ?? ""),
      startedAt: normalizeText(stringValue(check?.started_at), ""),
      completedAt: normalizeText(stringValue(check?.completed_at), "")
    };
  });
}

function mapPullRequestCommit(value: unknown): GitHubPullRequestDetail["commits"][number] {
  const entry = asRecord(value);
  const commit = asRecord(entry?.commit);
  const author = asRecord(commit?.author);
  const sha = normalizeText(stringValue(entry?.sha), "");
  return {
    sha,
    shortSha: sha.slice(0, 7),
    message: getFirstLine(stringValue(commit?.message) ?? ""),
    author: normalizeText(stringValue(author?.name), normalizeText(stringValue(asRecord(entry?.author)?.login), "-")),
    authoredAt: normalizeText(stringValue(author?.date), ""),
    url: normalizeText(stringValue(entry?.html_url), "")
  };
}

function mapLabel(value: unknown): GitHubIssueDetail["labels"] {
  if (typeof value === "string") return value.trim() ? [{ name: value.trim(), color: "" }] : [];
  const label = asRecord(value);
  const name = stringValue(label?.name)?.trim();
  return name ? [{ name, color: normalizeText(stringValue(label?.color), "") }] : [];
}

function mapMilestone(value: unknown): GitHubIssueDetail["milestone"] {
  const milestone = asRecord(value);
  if (!milestone || !Number.isSafeInteger(milestone.number)) return null;
  return {
    number: Number(milestone.number),
    title: normalizeText(stringValue(milestone.title), "Untitled milestone"),
    url: normalizeText(stringValue(milestone.html_url), "")
  };
}

function mapLinkedPullRequests(value: unknown): GitHubIssueDetail["linkedPullRequests"] {
  const linked = new Map<number, GitHubIssueDetail["linkedPullRequests"][number]>();
  for (const entry of asArray(value)) {
    const event = asRecord(entry);
    const source = asRecord(event?.source);
    const issue = asRecord(source?.issue);
    if (!issue || !isRecord(issue.pull_request) || !Number.isSafeInteger(issue.number)) continue;
    const number = Number(issue.number);
    linked.set(number, {
      number,
      title: normalizeText(stringValue(issue.title), `Pull request #${number}`),
      state: normalizeText(stringValue(issue.state), "unknown").toLowerCase(),
      url: normalizeText(stringValue(issue.html_url), "")
    });
  }
  return [...linked.values()];
}

function getReviewStatus(
  reviews: GitHubPullRequestDetail["reviews"],
  requestedReviewerCount: number
): GitHubPullRequestDetail["reviewStatus"] {
  const latestByReviewer = new Map<string, GitHubPullRequestDetail["reviews"][number]>();
  for (const review of reviews) {
    if (!["approved", "changes_requested", "dismissed"].includes(review.state)) continue;
    const login = review.author.login.toLowerCase();
    const previous = latestByReviewer.get(login);
    if (!previous || previous.submittedAt <= review.submittedAt) latestByReviewer.set(login, review);
  }
  const states = [...latestByReviewer.values()].map((review) => review.state);
  if (states.includes("changes_requested")) return "changesRequested";
  if (states.includes("approved")) return "approved";
  return requestedReviewerCount > 0 ? "reviewRequired" : "none";
}

function getMergeStatus(
  displayState: GitHubPullRequestDetail["displayState"],
  mergeable: boolean | null,
  mergeableState: string,
  reviewStatus: GitHubPullRequestDetail["reviewStatus"],
  checks: GitHubPullRequestDetail["checks"],
  readinessKnown: boolean
): GitHubPullRequestDetail["mergeStatus"] {
  if (displayState === "merged") return "merged";
  if (displayState === "closed") return "closed";
  if (displayState === "draft") return "draft";
  if (mergeable === null) return "checking";
  if (!mergeable || mergeableState === "dirty") return "conflicting";
  const failedCheck = checks.some((check) => check.status === "completed" && check.conclusion !== null && !["success", "neutral", "skipped"].includes(check.conclusion));
  const activeCheck = checks.some((check) => check.status !== "completed");
  if (!readinessKnown || failedCheck || activeCheck || reviewStatus === "changesRequested" || ["blocked", "behind", "draft"].includes(mergeableState)) return "blocked";
  return "ready";
}

export function classifyError(error: unknown, source: GitHubFailure["source"], mutation: boolean): GitHubFailure {
  const message = error instanceof Error ? error.message : "An unexpected GitHub error occurred.";
  const lower = message.toLowerCase();
  const httpError = error instanceof GitHubHttpError ? error : null;
  const cancelled = lower.includes("abort") || lower.includes("cancel");
  const timeout = lower.includes("timed out") || lower.includes("timeout");
  const authentication = httpError?.status === 401 || /\b401\b|authenticate|auth login|bad credentials/.test(lower);
  const rateLimited = httpError?.status === 429 || httpError?.headers.get("x-ratelimit-remaining") === "0" || /rate.?limit|\b429\b/.test(lower);
  const authorization = !authentication && (httpError?.status === 403 || /\b403\b|permission|forbidden/.test(lower));
  const notFound = httpError?.status === 404 || /\b404\b|could not find/.test(lower);
  const validation = httpError?.status === 422 || /\b422\b|validation/.test(lower);
  const offline = /enotfound|econnreset|network|fetch failed|offline/.test(lower);
  const transient = (httpError !== null && [408, 502, 503, 504].includes(httpError.status)) || /\b(408|502|503|504)\b|temporar/.test(lower);
  const responseAmbiguous = error instanceof GitHubResponseBodyError || error instanceof GitHubMutationResponseError;
  // Each mutation is a single request, so one that never got its credentials changed nothing.
  const outcomeUnknown = mutation && !(error instanceof GitHubAuthTimeoutError) && (cancelled || timeout || offline || transient || responseAmbiguous || lower.includes("outcome is unknown"));
  const kind: GitHubFailure["kind"] = cancelled ? "cancelled" : timeout ? "timeout" : rateLimited ? "rateLimited"
    : authentication ? "authentication" : authorization ? "authorization" : notFound ? "notFound"
    : validation ? "validation" : offline ? "offline" : transient ? "transient" : "unexpected";
  const failure: GitHubFailure = {
    kind,
    message: authorization && httpError?.headers.get("x-accepted-github-permissions")
      ? `${message} Required GitHub App permission: ${httpError.headers.get("x-accepted-github-permissions")}.`
      : message,
    missingPermission: authorization ? httpError?.headers.get("x-accepted-github-permissions") ?? null : null,
    retryable: !mutation && (timeout || offline || transient || rateLimited),
    retryAfterAt: getRetryAfterAt(httpError),
    outcomeUnknown,
    source,
    rateLimit: getRateLimit(httpError)
  };
  reportGitHubFailure(mutation ? "mutation" : "read", failure, { httpStatus: httpError?.status, error });
  return failure;
}

function getRateLimit(error: GitHubHttpError | null): GitHubFailure["rateLimit"] {
  if (!error) return null;
  const limit = parseHeaderNumber(error.headers.get("x-ratelimit-limit"));
  const remaining = parseHeaderNumber(error.headers.get("x-ratelimit-remaining"));
  const reset = parseHeaderNumber(error.headers.get("x-ratelimit-reset"));
  const resource = error.headers.get("x-ratelimit-resource")?.trim() || null;
  if (limit === null && remaining === null && reset === null && resource === null) return null;
  return { limit, remaining, resetAt: reset === null ? null : new Date(reset * 1_000).toISOString(), resource };
}

function getRetryAfterAt(error: GitHubHttpError | null): string | null {
  if (!error) return null;
  const value = error.headers.get("retry-after")?.trim();
  if (value) {
    const seconds = Number(value);
    if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1_000).toISOString();
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return getRateLimit(error)?.resetAt ?? null;
}

function parseHeaderNumber(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
