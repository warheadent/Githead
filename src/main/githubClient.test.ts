import { describe, expect, it, vi } from "vite-plus/test";
import type { GitHubRepository } from "../shared/types";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "./processRunner";
import { DefaultGitHubClient } from "./githubClient";

const repository: GitHubRepository = {
  owner: "openai", name: "githead", fullName: "openai/githead", webUrl: "https://github.com/openai/githead"
};

describe("DefaultGitHubClient", () => {
  it("returns rendered text without parsing it as JSON", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("<p>Hi</p>"));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GH_TOKEN: "secret" } });
    await expect(client.requestJson(repository, "/markdown", { method: "POST", body: {}, responseType: "text" })).resolves.toMatchObject({ payload: "<p>Hi</p>" });
  });

  it("downloads signed URLs without credentials and stops above the size limit", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => new Response(new Uint8Array([1, 2, 3])));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GH_TOKEN: "secret" } });
    await expect(client.downloadSignedUrl("https://images.test/a", 3)).resolves.toEqual(new Uint8Array([1, 2, 3]));
    expect(authHeader(fetchImpl)).toBeNull();
    await expect(client.downloadSignedUrl("https://images.test/a", 2)).rejects.toThrow("larger than");
    fetchImpl.mockResolvedValueOnce(new Response("no", { status: 403 }));
    await expect(client.downloadSignedUrl("https://images.test/a", 3)).rejects.toThrow("status 403");
  });

  it("isolates cancellation for simultaneous requests to the same repository list", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockImplementationOnce(async () => new Promise<Response>(() => undefined))
      .mockResolvedValueOnce(jsonResponse({ items: ["new"] }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    const firstController = new AbortController();
    const secondController = new AbortController();
    const first = client.requestJson(repository, "/user/repos", { signal: firstController.signal }).catch((error: unknown) => error);
    const second = client.requestJson(repository, "/user/repos", { signal: secondController.signal });
    await expect(second).resolves.toMatchObject({ payload: { items: ["new"] } });
    firstController.abort();
    expect(await first).toBeInstanceOf(Error);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("does not restore old credentials when reconnecting during auth discovery", async () => {
    let resolveOld!: (value: string) => void;
    const oldToken = new Promise<string>((resolve) => { resolveOld = resolve; });
    const provider = { getToken: vi.fn().mockReturnValueOnce(oldToken).mockResolvedValue("new-token") };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ login: "new-user" }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, appTokenProvider: provider });
    const first = client.getConnectionStatus();
    client.resetAuthentication();
    await client.getConnectionStatus();
    resolveOld("old-token");
    await first;
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe("Bearer new-token");
  });

  it("does not give old credentials to a request that joined a discovery before reconnecting", async () => {
    let resolveOld!: (value: string) => void;
    const oldToken = new Promise<string>((resolve) => { resolveOld = resolve; });
    const provider = { getToken: vi.fn().mockReturnValueOnce(oldToken).mockResolvedValue("new-token") };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
      const login = new Headers(init?.headers).get("authorization") === "Bearer new-token" ? "new-user" : "old-user";
      return jsonResponse({ login }, { headers: { ETag: login } });
    });
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, appTokenProvider: provider });
    const viewer = { cache: { mode: "conditional" as const, maxAgeMs: 60_000 } };
    const starter = client.requestJson(repository, "/starter");
    const joiner = client.requestJson(repository, "/user", viewer);
    client.resetAuthentication();
    resolveOld("old-token");

    await starter;
    await expect(joiner).resolves.toMatchObject({ payload: { login: "new-user" } });
    await expect(client.requestJson(repository, "/user", viewer)).resolves.toMatchObject({ payload: { login: "new-user" } });
    for (const [, init] of fetchImpl.mock.calls) expect(new Headers(init?.headers).get("authorization")).toBe("Bearer new-token");
  });

  it("asks for a new token once when the connection check finds the old one expired", async () => {
    const provider = { getToken: vi.fn().mockResolvedValueOnce("expired").mockResolvedValue("refreshed") };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url, init) =>
      new Headers(init?.headers).get("authorization") === "Bearer refreshed"
        ? jsonResponse({ login: "octocat" })
        : jsonResponse({ message: "Bad credentials" }, { status: 401 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, appTokenProvider: provider });
    const generation = client.cacheGeneration();

    await expect(client.getConnectionStatus()).resolves.toMatchObject({ state: "authenticated", accountLogin: "octocat", failure: null });
    expect(client.cacheGeneration()).toBe(generation + 1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await client.getConnectionStatus();
    expect(provider.getToken).toHaveBeenCalledTimes(2);
  });

  it("reports a rejected connection after one retry", async () => {
    const provider = { getToken: vi.fn(async () => "revoked") };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ message: "Bad credentials" }, { status: 401 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, appTokenProvider: provider });

    await expect(client.getConnectionStatus(repository)).resolves.toMatchObject({
      state: "unauthorized",
      failure: { kind: "authentication", message: "Bad credentials" }
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("reports the active GitHub App account and repository access", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ login: "octocat" }))
      .mockResolvedValueOnce(jsonResponse({ full_name: repository.fullName }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, {
      env: {},
      appTokenProvider: { getToken: async () => "app-token" }
    });

    await expect(client.getConnectionStatus(repository)).resolves.toMatchObject({
      state: "authenticated",
      source: "githubApp",
      accountLogin: "octocat",
      repositoryAccess: "granted"
    });
    expect(authHeader(fetchImpl, 0)).toBe("Bearer app-token");
  });

  it("reports missing installation access for the detected repository", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ login: "octocat" }))
      .mockResolvedValueOnce(jsonResponse({ message: "Not Found" }, { status: 404 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, {
      env: {},
      appTokenProvider: { getToken: async () => "app-token" }
    });

    await expect(client.getConnectionStatus(repository)).resolves.toMatchObject({
      state: "unauthorized",
      accountLogin: "octocat",
      repositoryAccess: "missing",
      failure: { kind: "authorization" }
    });
  });

  it.each(["headers", "body"])("times out a connection check stalled while reading %s", async (stage) => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => stage === "headers"
        ? new Promise<Response>(() => undefined)
        : Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          start(stream) { stream.enqueue(new TextEncoder().encode('{"login":')); },
          cancel
        }))));
      const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GITHUB_TOKEN: "token" }, requestTimeoutMs: 10 });
      const settled = vi.fn();
      void client.getConnectionStatus(repository).then(settled);

      await vi.advanceTimersByTimeAsync(11);

      expect(settled).toHaveBeenCalledWith(expect.objectContaining({
        state: "offline",
        failure: expect.objectContaining({ kind: "transient", retryable: true, message: "GitHub REST request timed out." })
      }));
      expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
      if (stage === "body") expect(cancel).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports malformed connection responses as retryable failures", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response("upstream unavailable", { status: 502 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GITHUB_TOKEN: "token" } });

    await expect(client.getConnectionStatus(repository)).resolves.toMatchObject({
      state: "offline",
      failure: { kind: "transient", retryable: true }
    });
  });

  it("rejects absolute and protocol-relative request paths", async () => {
    const client = new DefaultGitHubClient(vi.fn<typeof fetch>(), undefined, { env: {} });
    await expect(client.requestJson(repository, "https://example.com/token-leak")).rejects.toThrow("relative path");
    await expect(client.requestJson(repository, "//example.com/token-leak")).rejects.toThrow("relative path");
  });

  it("prefers GITHUB_TOKEN and does not invoke the CLI", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({ ok: true }));
    const runner = new FakeRunner([]);
    const client = new DefaultGitHubClient(fetchImpl, runner, { env: { GITHUB_TOKEN: "github-sentinel", GH_TOKEN: "gh-sentinel" } });
    await client.requestJson(repository, "/repos/openai/githead");
    expect(authHeader(fetchImpl)).toBe("Bearer github-sentinel");
    expect(runner.calls).toHaveLength(0);
  });

  it("uses GH_TOKEN when GITHUB_TOKEN is empty", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({}));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GITHUB_TOKEN: " ", GH_TOKEN: "gh-sentinel" } });
    await client.requestJson(repository, "/rate_limit");
    expect(authHeader(fetchImpl)).toBe("Bearer gh-sentinel");
  });

  it("deduplicates concurrent CLI credential discovery and reuses its decision", async () => {
    let resolveToken!: (result: ProcessResult) => void;
    const runner = new FakeRunner([new Promise((resolve) => { resolveToken = resolve; })]);
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({}));
    const client = new DefaultGitHubClient(fetchImpl, runner, { env: {} });
    const first = client.requestJson(repository, "/one");
    const second = client.requestJson(repository, "/two");
    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    resolveToken(ok("cli-sentinel\n"));
    await Promise.all([first, second]);
    await client.requestJson(repository, "/three");
    expect(runner.calls).toEqual([{ command: "gh", args: ["auth", "token", "--hostname", "github.com"], options: { timeoutMs: 5_000 } }]);
    expect(authHeader(fetchImpl, 0)).toBe("Bearer cli-sentinel");
  });

  for (const [name, result] of [
    ["missing", failed("not found", "spawnFailed")],
    ["failed", failed("not logged in", "exited")],
    ["timed out", failed("timeout", "timedOut")],
    ["empty", ok("  ")]
  ] as const) it(`falls back to anonymous access when CLI lookup is ${name}`, async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse({}));
    const client = new DefaultGitHubClient(fetchImpl, new FakeRunner([result]), { env: {} });
    await client.requestJson(repository, "/repos/openai/githead");
    expect(authHeader(fetchImpl)).toBeNull();
  });

  it("refreshes authentication once for GET after 401", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ ok: true }));
    const runner = new FakeRunner([ok("old-token"), ok("new-token")]);
    const client = new DefaultGitHubClient(fetchImpl, runner, { env: {} });
    await expect(client.requestJson<{ ok: boolean }>(repository, "/user")).resolves.toMatchObject({ payload: { ok: true } });
    expect(runner.calls).toHaveLength(2);
    expect(authHeader(fetchImpl, 1)).toBe("Bearer new-token");
  });

  it("does not retry POST or invalidate authentication for 403", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ message: "Bad credentials" }, { status: 401 }))
      .mockResolvedValueOnce(jsonResponse({ message: "Rate limited" }, { status: 403 }));
    const runner = new FakeRunner([ok("secret"), ok("second")]);
    const client = new DefaultGitHubClient(fetchImpl, runner, { env: {} });
    await expect(client.requestJson(repository, "/pulls", { method: "POST", body: {} })).rejects.toThrow("Bad credentials");
    await expect(client.requestJson(repository, "/rate_limit")).rejects.toThrow("Rate limited");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(runner.calls).toHaveLength(2);
  });

  it("deduplicates identical GETs and cleans up after success and failure", async () => {
    let resolve!: (response: Response) => void;
    const fetchImpl = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise((done) => { resolve = done; }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    const first = client.requestJson(repository, "/same");
    const second = client.requestJson(repository, "/same");
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    resolve(jsonResponse({ value: 1 }));
    expect(await first).toEqual(await second);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    fetchImpl.mockRejectedValueOnce(new Error("network failed"));
    await expect(client.requestJson(repository, "/failure")).rejects.toThrow("network failed");
    fetchImpl.mockResolvedValueOnce(jsonResponse({ value: 2 }));
    await client.requestJson(repository, "/failure");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("never coalesces POST requests", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ number: 1 }, { status: 201 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    await Promise.all([
      client.requestJson(repository, "/pulls", { method: "POST", body: { title: "one" } }),
      client.requestJson(repository, "/pulls", { method: "POST", body: { title: "one" } })
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("accepts an empty successful POST response but still rejects an empty GET response", async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 201 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });

    await expect(client.requestJson(repository, "/actions/runs/1/rerun", { method: "POST" })).resolves.toMatchObject({ payload: null, status: 201 });
    await expect(client.requestJson(repository, "/actions/runs/1")).rejects.toThrow("invalid JSON");
  });

  it("does not fetch when the request signal is already aborted", async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    const controller = new AbortController();
    const reason = new DOMException("Operation was cancelled.", "AbortError");
    controller.abort(reason);

    await expect(client.requestJson(repository, "/pulls", {
      method: "POST",
      body: {},
      signal: controller.signal
    })).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not fetch when cancellation arrives during deferred authentication", async () => {
    let resolveToken!: (result: ProcessResult) => void;
    const runner = new FakeRunner([new Promise((resolve) => { resolveToken = resolve; })]);
    const fetchImpl = vi.fn<typeof fetch>();
    const client = new DefaultGitHubClient(fetchImpl, runner, { env: {} });
    const controller = new AbortController();
    const reason = new DOMException("Operation was cancelled.", "AbortError");
    const pending = client.requestJson(repository, "/pulls", {
      method: "POST",
      body: {},
      signal: controller.signal
    });

    await vi.waitFor(() => expect(runner.calls).toHaveLength(1));
    controller.abort(reason);
    resolveToken(ok("token"));

    await expect(pending).rejects.toBe(reason);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps external cancellation active until a deferred response body is consumed", async () => {
    const controller = new AbortController();
    const reason = new DOMException("Operation was cancelled.", "AbortError");
    let cancelledWith: unknown;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode('{"ok":'));
      },
      cancel(cancelReason) {
        cancelledWith = cancelReason;
      }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(response);
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });

    const pending = client.requestJson(repository, "/deferred", { signal: controller.signal });
    await vi.waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(1));
    controller.abort(reason);

    await expect(pending).rejects.toBe(reason);
    await vi.waitFor(() => expect(cancelledWith).toBe(reason));
  });

  it("reuses fresh entries and conditionally revalidates stale ETags", async () => {
    let now = 100;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ value: 1 }, { headers: { ETag: "v1" } }))
      .mockResolvedValueOnce(new Response(null, { status: 304 }))
      .mockResolvedValueOnce(jsonResponse({ value: 2 }, { headers: { ETag: "v2" } }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, now: () => now });
    const policy = { cache: { mode: "conditional" as const, maxAgeMs: 30 } };
    await client.requestJson(repository, "/cached", policy);
    now = 110;
    await expect(client.requestJson(repository, "/cached", policy)).resolves.toMatchObject({ payload: { value: 1 }, source: "fresh-cache" });
    now = 200;
    await expect(client.requestJson(repository, "/cached", policy)).resolves.toMatchObject({ payload: { value: 1 }, source: "not-modified" });
    expect(requestHeaders(fetchImpl, 1).get("if-none-match")).toBe("v1");
    now = 300;
    await expect(client.requestJson(repository, "/cached", policy)).resolves.toMatchObject({ payload: { value: 2 } });
    expect(requestHeaders(fetchImpl, 2).get("if-none-match")).toBe("v1");
  });

  it("evicts least recently used entries and invalidates one repository", async () => {
    const other = { ...repository, owner: "other", fullName: "other/githead" };
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(async (_url) => jsonResponse({}, { headers: { ETag: String(fetchImpl.mock.calls.length) } }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {}, maxCacheEntries: 2 });
    const conditional = { cache: { mode: "conditional" as const, maxAgeMs: 1_000 } };
    await client.requestJson(repository, "/one", conditional);
    await client.requestJson(repository, "/two", conditional);
    await client.requestJson(repository, "/one", conditional);
    await client.requestJson(other, "/three", conditional);
    await client.requestJson(repository, "/two", conditional);
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    client.invalidateRepository(repository);
    await client.requestJson(other, "/three", conditional);
    await client.requestJson(repository, "/one", conditional);
    expect(fetchImpl).toHaveBeenCalledTimes(5);
  });

  it.each(["a first read", "a revalidation"])("does not cache the response of %s that began before an invalidation", async (kind) => {
    const gates: Array<(response: Response) => void> = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation(() => new Promise((resolve) => { gates.push(resolve); }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: {} });
    const read = (maxAgeMs = 0) => client.requestJson<{ total_count: number }>(repository, "/search/issues", { cache: { mode: "conditional", maxAgeMs } });
    if (kind === "a revalidation") {
      const first = read();
      await vi.waitFor(() => expect(gates).toHaveLength(1));
      gates.shift()?.(jsonResponse({ total_count: 1 }, { headers: { ETag: "old" } }));
      await first;
    }
    const outdated = read();
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    client.invalidateRepository(repository);
    gates.shift()?.(kind === "a revalidation"
      ? new Response(null, { status: 304 })
      : jsonResponse({ total_count: 1 }, { headers: { ETag: "old" } }));
    await expect(outdated).resolves.toMatchObject({ payload: { total_count: 1 } });

    const current = read(60_000);
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates.shift()?.(jsonResponse({ total_count: 2 }));
    await expect(current).resolves.toMatchObject({ payload: { total_count: 2 }, source: "network" });
    expect(requestHeaders(fetchImpl, fetchImpl.mock.calls.length - 1).get("if-none-match")).toBeNull();
  });

  it("does not cache malformed responses and never exposes a token in API errors", async () => {
    const token = "VERY-SECRET-SENTINEL";
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response("not json", { status: 200 }))
      .mockResolvedValueOnce(jsonResponse({ message: `Denied ${token}` }, { status: 403 }));
    const client = new DefaultGitHubClient(fetchImpl, undefined, { env: { GITHUB_TOKEN: token } });
    await expect(client.requestJson(repository, "/bad", { cache: { mode: "conditional" } })).rejects.toThrow("invalid JSON");
    let message = "";
    try { await client.requestJson(repository, "/bad", { cache: { mode: "conditional" } }); } catch (error) { message = String(error); }
    expect(message).not.toContain(token);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

interface RunnerCall { command: string; args: string[]; options?: ProcessRunOptions }
class FakeRunner implements ProcessRunner {
  readonly calls: RunnerCall[] = [];
  constructor(private readonly results: Array<ProcessResult | Promise<ProcessResult>>) {}
  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ command, args, ...(options ? { options } : {}) });
    const result = this.results.shift();
    if (!result) throw new Error("No fake result queued.");
    return result;
  }
}

function ok(stdout = ""): ProcessResult { return { exitCode: 0, stdout, stderr: "", terminationReason: "exited" }; }
function failed(error: string, terminationReason: NonNullable<ProcessResult["terminationReason"]>): ProcessResult {
  return { exitCode: 1, stdout: "", stderr: error, terminationReason };
}
function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    ...(init.statusText === undefined ? {} : { statusText: init.statusText }),
    headers: { "Content-Type": "application/json", ...init.headers }
  });
}
function requestHeaders(fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>, call = 0): Headers {
  return new Headers(fetchImpl.mock.calls[call]?.[1]?.headers);
}
function authHeader(fetchImpl: ReturnType<typeof vi.fn<typeof fetch>>, call = 0): string | null {
  return requestHeaders(fetchImpl, call).get("authorization");
}
