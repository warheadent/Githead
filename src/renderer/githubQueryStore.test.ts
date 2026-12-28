import { describe, expect, it, vi } from "vite-plus/test";
import { createGitHubQueryStore, getGitHubQueryKey, type GitHubQueryDescriptor } from "./githubQueryStore";

const repo = { repoPath: "C:\\work\\Repo", githubFullName: "Owner/Repo" };
const query = (resource: GitHubQueryDescriptor["resource"] = "issues", params = {}): GitHubQueryDescriptor => ({ repository: repo, resource, params });
function deferred<T>() { let resolve!: (value: T) => void; let reject!: (error: unknown) => void; const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; }

describe("githubQueryStore", () => {
  it("deduplicates identical requests and caches successful data", async () => {
    const pending = deferred<string[]>();
    const loader = vi.fn(() => pending.promise);
    const store = createGitHubQueryStore({ loaders: { issues: loader, workflowRuns: loader, openCounts: loader, pullRequests: loader } });
    const first = store.ensure<string[]>(query());
    const second = store.ensure<string[]>(query());
    expect(loader).toHaveBeenCalledTimes(1);
    pending.resolve(["one"]); await first; await second;
    await store.ensure(query());
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it("keeps successful data when a refresh fails", async () => {
    const loader = vi.fn().mockResolvedValueOnce(["old"]).mockRejectedValueOnce(new Error("offline"));
    const store = createGitHubQueryStore({ loaders: { issues: loader, workflowRuns: loader, openCounts: loader, pullRequests: loader } });
    await store.ensure(query()); await Promise.resolve();
    const refresh = store.refresh(query());
    expect(store.getSnapshot<string[]>(query())).toMatchObject({ status: "refreshing", data: ["old"] });
    await expect(refresh).rejects.toThrow("offline"); await Promise.resolve();
    expect(store.getSnapshot<string[]>(query())).toMatchObject({ status: "error", data: ["old"], error: "offline", isStale: true });
  });

  it("does not let a superseded response overwrite a newer refresh", async () => {
    const old = deferred<string[]>(); const fresh = deferred<string[]>();
    const loader = vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(fresh.promise);
    const store = createGitHubQueryStore({ loaders: { issues: loader, workflowRuns: loader, openCounts: loader, pullRequests: loader } });
    const first = store.ensure(query());
    const firstResult = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const second = store.refresh(query());
    fresh.resolve(["new"]); await second; await firstResult; old.resolve(["old"]); await Promise.resolve();
    expect(store.getSnapshot<string[]>(query()).data).toEqual(["new"]);
  });

  it("cancels an in-flight request when its repository is cleared", async () => {
    const pending = deferred<string[]>();
    const cancel = vi.fn().mockResolvedValue(undefined);
    const store = createGitHubQueryStore({ loaders: { issues: () => pending.promise }, cancel });
    const request = store.ensure<string[]>(query());
    const result = expect(request).rejects.toMatchObject({ name: "AbortError" });

    store.clearRepository(repo);

    await result;
    expect(cancel).toHaveBeenCalledWith("issues-1");
  });

  it("cancels the previous detail request when selection changes and ignores its stale response", async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    const cancel = vi.fn().mockResolvedValue(undefined);
    const loader = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const store = createGitHubQueryStore({ loaders: { pullRequestDetail: loader }, cancel });
    const detail = (number: number): GitHubQueryDescriptor => query("pullRequestDetail", { itemType: "pullRequest", number });
    const oldRequest = store.ensure<string[]>(detail(1));
    const oldResult = expect(oldRequest).rejects.toMatchObject({ name: "AbortError" });

    store.cancel(detail(1));
    const newRequest = store.ensure<string[]>(detail(2));
    second.resolve(["new"]);
    await newRequest;
    await oldResult;
    first.resolve(["old"]);
    await Promise.resolve();

    expect(cancel).toHaveBeenCalledWith("pullRequestDetail-1");
    expect(store.getSnapshot<string[]>(detail(1)).data).toBeUndefined();
    expect(store.getSnapshot<string[]>(detail(2)).data).toEqual(["new"]);
  });

  it("leaves the entry alone when no loader is registered", async () => {
    const store = createGitHubQueryStore({ loaders: {} });
    await expect(store.ensure(query())).rejects.toThrow("No GitHub loader is registered for issues.");
    expect(store.getSnapshot(query()).status).toBe("idle");
  });

  it("returns to the known error when a refresh of failed data is cancelled", async () => {
    const loader = vi.fn().mockResolvedValueOnce(["old"]).mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(new Promise(() => undefined));
    const store = createGitHubQueryStore({ loaders: { issues: loader } });
    await store.ensure(query());
    await expect(store.refresh(query())).rejects.toThrow("offline");
    const refresh = expect(store.refresh(query())).rejects.toMatchObject({ name: "AbortError" });
    expect(store.getSnapshot(query())).toMatchObject({ status: "refreshing", data: ["old"], error: "" });

    store.cancel(query());
    await refresh;
    expect(store.getSnapshot(query())).toMatchObject({ status: "error", data: ["old"], error: "offline", isStale: true });
  });

  it("keys repository, resource, and canonical params independently", () => {
    expect(getGitHubQueryKey(query("issues", { page: 1, filter: "open" }))).toBe(getGitHubQueryKey(query("issues", { filter: "open", page: 1 })));
    expect(getGitHubQueryKey(query("issues", { page: 1 }))).not.toBe(getGitHubQueryKey(query("issues", { page: 2 })));
    expect(getGitHubQueryKey(query("issues"))).not.toBe(getGitHubQueryKey(query("pullRequests")));
    expect(getGitHubQueryKey(query())).not.toBe(getGitHubQueryKey({ ...query(), repository: { ...repo, repoPath: "D:\\work\\Repo" } }));
  });
});
