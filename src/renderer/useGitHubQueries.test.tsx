// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { useEffect } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { createIssue, createPullRequest, createPullRequestDetail, createWorkflowRun, createWorkflowRunDetail, defer, githead, repoPath } from "./AppTestHarness";
import { gitHubQueryStore, runGitHubChange, useGitHubDetail, useGitHubQueries, useGitHubWorkflowRunDetail } from "./useGitHubQueries";

const repository = { repoPath, githubFullName: "openai/githead" };

describe("returning to a GitHub list", () => {
  const lists = [
    { resource: "pullRequests", result: "pullRequests", query: "pullRequests", method: "getGitHubPullRequests", item: (id: number) => createPullRequest({ number: id }) },
    { resource: "issues", result: "issues", query: "issues", method: "getGitHubIssues", item: (id: number) => createIssue({ number: id }) },
    { resource: "workflowRuns", result: "workflows", query: "workflows", method: "getGitHubWorkflowRuns", item: (id: number) => createWorkflowRun({ id: String(id) }) }
  ] as const;
  const page = (items: unknown[], nextPage: number | null = null, totalCount = items.length): never =>
    ({ ok: true, data: { items, page: 1, nextPage, totalCount }, rateLimit: null }) as never;
  /** Shows one list the way App does: it asks for the list whenever `ensure` changes. */
  function renderList(list: (typeof lists)[number]) {
    return renderHook(({ scope, filter }: { scope: typeof repository | null; filter: string }) => {
      const github = useGitHubQueries(scope, { [list.query]: { label: filter || undefined } });
      useEffect(() => { void github.ensure(list.resource); }, [github.ensure]);
      return github[list.result];
    }, { initialProps: { scope: repository as typeof repository | null, filter: "" } });
  }

  it.each(lists)("shows known $resource while the same request runs, and only for the same repository and filter", async (list) => {
    const read = vi.mocked(githead[list.method]);
    const other = { repoPath: `${repoPath}-other`, githubFullName: "openai/other" };
    read.mockResolvedValueOnce(page([list.item(1)], 2, 60));
    const { result, rerender } = renderList(list);
    await act(async () => undefined);
    expect(result.current).toMatchObject({ status: "success", data: [list.item(1)] });

    read.mockResolvedValueOnce(page([list.item(2)]));
    rerender({ scope: repository, filter: "bug" });
    expect(result.current).toMatchObject({ status: "loading", data: undefined, totalCount: null });
    await act(async () => undefined);
    read.mockResolvedValueOnce(page([list.item(3)]));
    rerender({ scope: other, filter: "" });
    expect(result.current).toMatchObject({ status: "loading", data: undefined });
    await act(async () => undefined);
    expect(read).toHaveBeenCalledTimes(3);

    const pending = defer<never>();
    read.mockReturnValueOnce(pending.promise);
    rerender({ scope: repository, filter: "" });
    expect(result.current).toMatchObject({ status: "refreshing", data: [list.item(1)], isStale: true, nextPage: 2, totalCount: 60 });
    await act(async () => pending.resolve(page([list.item(4), list.item(1)], 2, 61)));
    expect(result.current).toMatchObject({ status: "success", data: [list.item(4), list.item(1)], isStale: false, nextPage: 2, totalCount: 61 });
    expect(read).toHaveBeenCalledTimes(4);

    read.mockRejectedValueOnce(new Error("Offline"));
    rerender({ scope: repository, filter: "bug" });
    await act(async () => undefined);
    expect(result.current).toMatchObject({ status: "error", error: "Offline", data: [list.item(2)], isStale: true });
    expect(read).toHaveBeenCalledTimes(5);
  });

  it("does not show a list again after a GitHub change, even when its answer was still on the way", async () => {
    const [list] = lists;
    const read = vi.mocked(githead.getGitHubPullRequests);
    read.mockResolvedValueOnce(page([list.item(1)]));
    const { result, rerender } = renderList(list);
    await act(async () => undefined);
    const early = defer<never>();
    read.mockReturnValueOnce(early.promise);
    rerender({ scope: repository, filter: "bug" });
    read.mockResolvedValue(page([]));
    rerender({ scope: repository, filter: "other" });

    await act(() => expect(runGitHubChange(Promise.reject(new Error("Unknown outcome")))).rejects.toThrow("Unknown outcome"));
    await act(async () => early.resolve(page([list.item(2)])));
    read.mockReturnValue(new Promise<never>(() => undefined));

    for (const filter of ["", "bug"]) {
      rerender({ scope: repository, filter });
      expect(result.current).toMatchObject({ status: "loading", data: undefined });
    }
  });

  it("does not show a list again after the account changes", async () => {
    const [list] = lists;
    vi.mocked(githead.getGitHubPullRequests).mockResolvedValue(page([list.item(1)]));
    const { result, rerender } = renderList(list);
    await act(async () => undefined);
    rerender({ scope: null, filter: "" });
    expect(result.current.data).toBeUndefined();

    gitHubQueryStore.clear();
    rerender({ scope: repository, filter: "" });

    expect(result.current).toMatchObject({ status: "loading", data: undefined });
  });
});

describe("GitHub query polling", () => {
  it("refreshes all loaded pull request pages and replaces the list only after they finish", async () => {
    vi.useFakeTimers();
    const first = createPullRequest({ number: 1 });
    const second = createPullRequest({ number: 2 });
    const created = createPullRequest({ number: 3 });
    const updated = createPullRequest({ number: 2, title: "Updated pull request" });
    const pending = defer<Awaited<ReturnType<typeof githead.getGitHubPullRequests>>>();
    vi.mocked(githead.getGitHubPullRequests)
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 3 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: 3, totalCount: 3 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [created], page: 1, nextPage: 2, totalCount: 4 }, rateLimit: null })
      .mockReturnValueOnce(pending.promise);
    const { result } = renderHook(() => useGitHubQueries(repository, undefined, "pullRequests"));
    await act(() => result.current.ensure("pullRequests"));
    await act(() => result.current.loadMore("pullRequests"));

    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(vi.mocked(githead.getGitHubPullRequests).mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1, 2]);
    expect(result.current.pullRequests).toMatchObject({ status: "success", data: [first, second], nextPage: 3, totalCount: 3 });

    await act(async () => { pending.resolve({ ok: true, data: { items: [created, updated], page: 2, nextPage: 3, totalCount: 4 }, rateLimit: null }); });

    expect(result.current.pullRequests).toMatchObject({ status: "success", data: [created, updated], nextPage: 3, totalCount: 4 });
  });

  it("keeps later workflow pages during polling and updates their run status", async () => {
    vi.useFakeTimers();
    const first = createWorkflowRun({ id: "1" });
    const second = createWorkflowRun({ id: "2", status: "in_progress", conclusion: null });
    const completed = createWorkflowRun({ id: "2", status: "completed", conclusion: "success" });
    vi.mocked(githead.getGitHubWorkflowRuns)
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [completed], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null });
    const { result } = renderHook(() => useGitHubQueries(repository, undefined, "workflowRuns"));
    await act(() => result.current.ensure("workflowRuns"));
    await act(() => result.current.loadMore("workflowRuns"));

    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(result.current.workflows).toMatchObject({ status: "success", data: [first, completed], nextPage: null, totalCount: 2 });
    expect(vi.mocked(githead.getGitHubWorkflowRuns).mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1, 2]);
  });

  it("retains every loaded page after a partial refresh failure and retries the full range", async () => {
    const first = createPullRequest({ number: 1 });
    const second = createPullRequest({ number: 2 });
    const updated = createPullRequest({ number: 1, title: "Updated pull request" });
    vi.mocked(githead.getGitHubPullRequests)
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [updated], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockRejectedValueOnce(new Error("Offline"))
      .mockResolvedValueOnce({ ok: true, data: { items: [updated], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null });
    const { result } = renderHook(() => useGitHubQueries(repository));
    await act(() => result.current.ensure("pullRequests"));
    await act(() => result.current.loadMore("pullRequests"));

    await act(() => result.current.refresh("pullRequests"));

    expect(result.current.pullRequests).toMatchObject({ status: "error", error: "Offline", data: [first, second], nextPage: null, totalCount: 2 });

    await act(() => result.current.refresh("pullRequests"));

    expect(result.current.pullRequests).toMatchObject({ status: "success", data: [updated, second], nextPage: null });
    expect(vi.mocked(githead.getGitHubPullRequests).mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1, 2, 1, 2]);
  });

  it("stops refreshing issue pages when the result has shrunk", async () => {
    const first = createIssue({ number: 1 });
    const second = createIssue({ number: 2 });
    vi.mocked(githead.getGitHubIssues)
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null })
      .mockResolvedValue({ ok: true, data: { items: [first], page: 1, nextPage: null, totalCount: 1 }, rateLimit: null });
    const { result } = renderHook(() => useGitHubQueries(repository));
    await act(() => result.current.ensure("issues"));
    await act(() => result.current.loadMore("issues"));

    await act(() => result.current.refresh("issues"));

    expect(result.current.issues).toMatchObject({ status: "success", data: [first], nextPage: null, totalCount: 1 });
    expect(vi.mocked(githead.getGitHubIssues).mock.calls.map(([request]) => request.page)).toEqual([1, 2, 1]);
  });

  it("stops an old page refresh and resets the loaded range when the filter changes", async () => {
    const first = createPullRequest({ number: 1 });
    const second = createPullRequest({ number: 2 });
    const matching = createPullRequest({ number: 3 });
    const pending = defer<Awaited<ReturnType<typeof githead.getGitHubPullRequests>>>();
    vi.mocked(githead.getGitHubPullRequests)
      .mockResolvedValueOnce({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null })
      .mockResolvedValueOnce({ ok: true, data: { items: [second], page: 2, nextPage: null, totalCount: 2 }, rateLimit: null })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ok: true, data: { items: [matching], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null });
    const { result, rerender } = renderHook(({ search }) => useGitHubQueries(repository, { pullRequests: { search, sort: "updated", direction: "desc" } }), {
      initialProps: { search: "" }
    });
    await act(() => result.current.ensure("pullRequests"));
    await act(() => result.current.loadMore("pullRequests"));
    let refresh: Promise<unknown> = Promise.resolve();
    act(() => { refresh = result.current.refresh("pullRequests"); });

    rerender({ search: "matching" });
    await act(() => result.current.ensure("pullRequests"));
    await act(async () => {
      pending.resolve({ ok: true, data: { items: [first], page: 1, nextPage: 2, totalCount: 2 }, rateLimit: null });
      await refresh;
    });

    expect(result.current.pullRequests).toMatchObject({ status: "success", data: [matching], nextPage: 2 });
    expect(vi.mocked(githead.getGitHubPullRequests).mock.calls.map(([request]) => [request.page, request.query?.search])).toEqual([
      [1, undefined], [2, undefined], [1, undefined], [1, "matching"]
    ]);
  });

  it("reloads old open counts when they are requested again", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getGitHubOpenCounts)
      .mockResolvedValueOnce({ ok: true, data: { pullRequests: 1, issues: 2 }, rateLimit: null })
      .mockResolvedValue({ ok: true, data: { pullRequests: 3, issues: 4 }, rateLimit: null });
    const { result } = renderHook(() => useGitHubQueries(repository));
    await act(() => result.current.ensure("openCounts"));
    await act(() => result.current.ensure("openCounts"));
    expect(githead.getGitHubOpenCounts).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(30_001));
    await act(() => result.current.ensure("openCounts"));

    expect(githead.getGitHubOpenCounts).toHaveBeenCalledTimes(2);
    expect(result.current.counts.data).toEqual({ pullRequests: 3, issues: 4 });
  });

  it("reloads a populated list when it is invalidated before ensure", async () => {
    const original = createPullRequest({ title: "Original pull request" });
    const created = createPullRequest({ number: 2, title: "New pull request" });
    vi.mocked(githead.getGitHubPullRequests)
      .mockResolvedValueOnce({ ok: true, data: { items: [original], page: 1, nextPage: null, totalCount: 1 }, rateLimit: null })
      .mockResolvedValue({ ok: true, data: { items: [created, original], page: 1, nextPage: null, totalCount: 2 }, rateLimit: null });
    const { result } = renderHook(() => useGitHubQueries(repository));

    await act(() => result.current.ensure("pullRequests"));
    await act(() => result.current.ensure("pullRequests"));
    expect(githead.getGitHubPullRequests).toHaveBeenCalledTimes(1);

    act(() => result.current.invalidate("pullRequests"));
    await act(() => result.current.ensure("pullRequests"));

    expect(githead.getGitHubPullRequests).toHaveBeenCalledTimes(2);
    expect(result.current.pullRequests.data).toEqual([created, original]);
    expect(result.current.pullRequests.totalCount).toBe(2);
  });

  it("reuses recent details and refreshes old details while keeping cached data visible", async () => {
    vi.useFakeTimers();
    const original = createPullRequestDetail({ title: "Original title" });
    const updated = createPullRequestDetail({ title: "Updated title" });
    const pending = defer<Awaited<ReturnType<typeof githead.getGitHubPullRequestDetail>>>();
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: original, rateLimit: null })
      .mockReturnValueOnce(pending.promise);
    const initialProps: { number: number | null } = { number: 1 };
    const { result, rerender } = renderHook(({ number }: { number: number | null }) => useGitHubDetail(
      repository,
      number === null ? null : { itemType: "pullRequest", number }
    ), { initialProps });
    await act(async () => { await Promise.resolve(); });

    rerender({ number: null });
    await act(() => vi.advanceTimersByTimeAsync(1_000));
    rerender({ number: 1 });
    expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(1);
    expect(result.current.data).toEqual(original);

    rerender({ number: null });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    rerender({ number: 1 });

    expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ status: "refreshing", data: original });

    await act(async () => { pending.resolve({ ok: true, data: updated, rateLimit: null }); });
    expect(result.current).toMatchObject({ status: "success", data: updated });
  });

  it("refreshes cached workflow details when reopened after the active workflow cadence", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getGitHubWorkflowRunDetail)
      .mockResolvedValueOnce({ ok: true, data: createWorkflowRunDetail({ status: "in_progress", conclusion: null }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createWorkflowRunDetail({ status: "completed", conclusion: "success" }), rateLimit: null });
    const initialProps: { runId: string | null } = { runId: "1" };
    const { result, rerender } = renderHook(({ runId }: { runId: string | null }) => useGitHubWorkflowRunDetail(repository, runId), {
      initialProps
    });
    await act(async () => { await Promise.resolve(); });
    rerender({ runId: null });
    await act(() => vi.advanceTimersByTimeAsync(5_001));

    rerender({ runId: "1" });
    await act(async () => { await Promise.resolve(); });

    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(2);
    expect(result.current.data?.status).toBe("completed");
  });

  it("refreshes the active list and open counts while it is viewed", async () => {
    vi.useFakeTimers();
    renderHook(() => useGitHubQueries(repository, undefined, "workflowRuns"));

    await act(() => vi.advanceTimersByTimeAsync(30_000));

    expect(githead.getGitHubWorkflowRuns).toHaveBeenCalledTimes(1);
    expect(githead.getGitHubOpenCounts).toHaveBeenCalledTimes(1);
  });

  it("renders nothing for a poll without news, and renders new data, failures and user refreshes", async () => {
    vi.useFakeTimers();
    const list = vi.mocked(githead.getGitHubPullRequests);
    const details = vi.mocked(githead.getGitHubPullRequestDetail);
    const answers = (title: string, body = "Description"): void => {
      const preview = { author: { login: "taylor", avatarUrl: "", url: "" }, body, createdAt: "" };
      // Every answer is a new object, as it is after IPC.
      list.mockImplementation(async () => ({ ok: true, data: { items: [createPullRequest({ title, preview: structuredClone(preview) })], page: 1, nextPage: null, totalCount: 1 }, rateLimit: null }));
      details.mockImplementation(async () => ({ ok: true, data: createPullRequestDetail({ title, updatedAt: "2020-01-01T00:00:00Z" }), rateLimit: null }));
    };
    answers("Old");
    vi.mocked(githead.getGitHubOpenCounts).mockImplementation(async () => ({ ok: true, data: { pullRequests: 1, issues: 2 }, rateLimit: null }));
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return { github: useGitHubQueries(repository, undefined, "pullRequests"), detail: useGitHubDetail(repository, { itemType: "pullRequest", number: 1 }, true) };
    });
    await act(async () => { await Promise.all([result.current.github.ensure("pullRequests"), result.current.github.ensure("openCounts")]); });
    const { github, detail } = result.current;
    const [settled, requests] = [renders, list.mock.calls.length];

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(list).toHaveBeenCalledTimes(requests + 2);
    expect(renders).toBe(settled);

    // The user refreshes while a poll is still waiting.
    list.mockReturnValueOnce(new Promise(() => undefined));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    act(() => { void result.current.github.refresh("pullRequests"); });
    expect(result.current.github.pullRequests).toMatchObject({ status: "refreshing", loadingMore: false });
    await act(async () => undefined);
    expect(result.current.github.pullRequests.status).toBe("success");
    expect(result.current.github.pullRequests.data).toBe(github.pullRequests.data);
    expect(result.current.detail.data).toBe(detail.data);

    answers("New");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(result.current.github.pullRequests.data).toMatchObject([{ title: "New" }]);
    expect(result.current.detail.data).toMatchObject({ title: "New" });

    answers("New", "Edited description");
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(result.current.github.pullRequests.data).toMatchObject([{ title: "New", preview: { body: "Edited description" } }]);

    list.mockRejectedValueOnce(new Error("Offline"));
    details.mockRejectedValueOnce(new Error("Offline"));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(result.current).toMatchObject({ github: { pullRequests: { status: "error", error: "Offline" } }, detail: { status: "error", error: "Offline" } });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(result.current).toMatchObject({ github: { pullRequests: { status: "success", error: "" } }, detail: { status: "success", error: "" } });
  });

  it("polls active workflow details quickly, then slows after completion", async () => {
    vi.useFakeTimers();
    vi.mocked(githead.getGitHubWorkflowRunDetail)
      .mockResolvedValueOnce({ ok: true, data: createWorkflowRunDetail({ status: "in_progress", conclusion: null }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createWorkflowRunDetail({ status: "completed", conclusion: "success" }), rateLimit: null });
    renderHook(() => useGitHubWorkflowRunDetail(repository, "1", true));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(1);

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(2);

    await act(() => vi.advanceTimersByTimeAsync(29_999));
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(3);
  });
});
