import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { SecretStorage } from "./aiSettingsService";
import { GITHUB_APP_CLIENT_ID, GitHubAuthService } from "./githubAuthService";
import { DefaultGitHubClient } from "./githubClient";
import { classifyError } from "./githubService";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("GitHubAuthService", () => {
  it("keeps the device code in main while completing the flow", async () => {
    const directory = await temporaryDirectory();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({
        device_code: "device-secret",
        user_code: "ABCD-1234",
        verification_uri: "https://github.com/login/device",
        expires_in: 900,
        interval: 5
      }))
      .mockResolvedValueOnce(jsonResponse({
        access_token: "access-secret",
        expires_in: 28_800,
        refresh_token: "refresh-secret",
        refresh_token_expires_in: 15_897_600
      }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl, () => 1_000);

    const flow = await service.beginDeviceFlow(1);
    expect(flow).toMatchObject({ userCode: "ABCD-1234", intervalSeconds: 5 });
    expect(flow).not.toHaveProperty("deviceCode");
    expect(JSON.stringify(flow)).not.toContain("device-secret");
    expect(await service.pollDeviceFlow(1, flow.flowId)).toMatchObject({ state: "connected" });
    expect(await service.getToken()).toBe("access-secret");

    const stored = await fs.readFile(path.join(directory, "github-auth.json"), "utf8");
    expect(stored).not.toContain("access-secret");
    expect(stored).not.toContain("refresh-secret");
    expect(new URLSearchParams(String(fetchImpl.mock.calls[0]?.[1]?.body)).get("client_id")).toBe(GITHUB_APP_CLIENT_ID);
    expect(new URLSearchParams(String(fetchImpl.mock.calls[1]?.[1]?.body)).get("device_code")).toBe("device-secret");
  });

  it("refreshes an expired device-flow token without a client secret", async () => {
    const directory = await temporaryDirectory();
    let now = 1_000;
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ device_code: "device", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 1 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "old", expires_in: 1, refresh_token: "refresh", refresh_token_expires_in: 10_000 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "new", expires_in: 28_800, refresh_token: "next-refresh", refresh_token_expires_in: 10_000 }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl, () => now);
    const flow = await service.beginDeviceFlow(1);
    await service.pollDeviceFlow(1, flow.flowId);
    now = 20_000;

    expect(await service.getToken()).toBe("new");
    const refreshBody = new URLSearchParams(String(fetchImpl.mock.calls[2]?.[1]?.body));
    expect(refreshBody.get("grant_type")).toBe("refresh_token");
    expect(refreshBody.get("refresh_token")).toBe("refresh");
    expect(refreshBody.has("client_secret")).toBe(false);
  });

  it("removes the stored GitHub App credential on disconnect", async () => {
    const directory = await temporaryDirectory();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ device_code: "device", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "access" }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl);
    const flow = await service.beginDeviceFlow(1);
    await service.pollDeviceFlow(1, flow.flowId);

    await service.disconnect();

    expect(await service.getToken()).toBeNull();
    await expect(fs.stat(path.join(directory, "github-auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects a flow from another renderer without sending its device code", async () => {
    const directory = await temporaryDirectory();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ device_code: "device-secret", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl);
    const flow = await service.beginDeviceFlow(1);

    await expect(service.pollDeviceFlow(2, flow.flowId)).resolves.toMatchObject({ state: "error", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("removes a device flow after a terminal response", async () => {
    const directory = await temporaryDirectory();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ device_code: "device-secret", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ error: "access_denied" }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl);
    const flow = await service.beginDeviceFlow(1);

    await expect(service.pollDeviceFlow(1, flow.flowId)).resolves.toMatchObject({ state: "error", retryable: false });
    await expect(service.pollDeviceFlow(1, flow.flowId)).resolves.toMatchObject({ state: "error", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("removes device flows when their renderer is destroyed", async () => {
    const directory = await temporaryDirectory();
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(jsonResponse({ device_code: "device-secret", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }));
    const service = new GitHubAuthService(directory, fakeSecretStorage, fetchImpl);
    const flow = await service.beginDeviceFlow(1);

    service.cancelDeviceFlowsForOwner(1);

    await expect(service.pollDeviceFlow(1, flow.flowId)).resolves.toMatchObject({ state: "error", retryable: true });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});

describe("GitHubAuthService when GitHub is slow or silent", () => {
  const rotated = { access_token: "new", expires_in: 28_800, refresh_token: "next-refresh", refresh_token_expires_in: 10_000 };

  beforeEach(() => { vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }); });
  afterEach(() => { vi.useRealTimers(); });

  it.each(["headers", "body"])("gives a retryable error after 10 seconds when the %s never arrive", async (stage) => {
    const { service, fetchImpl, stored } = await expiredCredential();
    fetchImpl.mockImplementation(async () => stage === "headers"
      ? new Promise<Response>(() => undefined)
      : new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{"access')); } })));
    const settled = track(service.getToken());
    await until(() => fetchImpl.mock.calls.length === 1);

    await vi.advanceTimersByTimeAsync(9_999);
    expect(settled.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = await settled.promise;
    expect(classifyError(error, "rest", false)).toMatchObject({ kind: "timeout", retryable: true });
    expect(await stored()).toContain(encoded("old"));
  });

  it("saves a refresh that answers after its callers gave up, without sending a second one", async () => {
    const { service, fetchImpl, stored } = await expiredCredential();
    const answer = deferred<Response>();
    fetchImpl.mockReturnValue(answer.promise);
    const first = [track(service.getToken()), track(service.getToken())];
    await until(() => fetchImpl.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(10_000);
    for (const caller of first) expect(await caller.promise).toBeInstanceOf(Error);

    const second = service.getToken();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    answer.resolve(jsonResponse(rotated));

    expect(await second).toBe("new");
    expect(await service.getToken()).toBe("new");
    expect(await stored()).toContain(encoded("next-refresh"));
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("aborts a silent refresh after 60 seconds so that the next call can try again", async () => {
    const { service, fetchImpl } = await expiredCredential();
    fetchImpl.mockReturnValueOnce(new Promise(() => undefined)).mockResolvedValueOnce(jsonResponse(rotated));
    const first = track(service.getToken());
    await until(() => fetchImpl.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(await first.promise).toBeInstanceOf(Error);
    expect(fetchImpl.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(await service.getToken()).toBe("new");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a dropped connection", () => Promise.reject(new TypeError("fetch failed"))],
    ["a server error", async () => jsonResponse({}, { status: 503 })]
  ])("keeps the credential and retries after %s", async (_name, fail) => {
    const { service, fetchImpl, stored } = await expiredCredential();
    fetchImpl.mockImplementationOnce(fail).mockResolvedValueOnce(jsonResponse(rotated));

    await expect(service.getToken()).rejects.toThrow();
    expect(await stored()).toContain(encoded("old"));
    expect(await service.getToken()).toBe("new");
  });

  it("does not restore a credential removed while its refresh was pending", async () => {
    const { service, fetchImpl, directory } = await expiredCredential();
    const answer = deferred<Response>();
    fetchImpl.mockReturnValue(answer.promise);
    const pending = service.getToken();
    await until(() => fetchImpl.mock.calls.length === 1);

    await service.disconnect();
    answer.resolve(jsonResponse(rotated));

    expect(await pending).toBeNull();
    expect(await service.getToken()).toBeNull();
    await expect(fs.stat(path.join(directory, "github-auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not restore a credential removed while its refresh was being written", async () => {
    const { service, fetchImpl, directory } = await expiredCredential();
    fetchImpl.mockResolvedValue(jsonResponse(rotated));
    const writeFile = fs.writeFile;
    const written = deferred<void>();
    const write = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (...args) => {
      await written.promise;
      return writeFile(...args);
    });
    try {
      const pending = service.getToken();
      await until(() => write.mock.calls.length === 1);
      const disconnected = service.disconnect();
      written.resolve();
      await disconnected;

      expect(await pending).toBeNull();
      expect(await service.getToken()).toBeNull();
      await expect(fs.stat(path.join(directory, "github-auth.json"))).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      write.mockRestore();
    }
  });

  it("keeps a newly connected account when the previous account's refresh answers late", async () => {
    const { service, fetchImpl, stored } = await expiredCredential();
    const answer = deferred<Response>();
    fetchImpl.mockReturnValueOnce(answer.promise)
      .mockResolvedValueOnce(jsonResponse({ device_code: "device", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }))
      .mockResolvedValueOnce(jsonResponse({ access_token: "other-account", expires_in: 28_800 }));
    const pending = service.getToken();
    await until(() => fetchImpl.mock.calls.length === 1);
    const flow = await service.beginDeviceFlow(1);
    await service.pollDeviceFlow(1, flow.flowId);
    answer.resolve(jsonResponse(rotated));

    expect(await pending).toBe("other-account");
    expect(await service.getToken()).toBe("other-account");
    expect(await stored()).toContain(encoded("other-account"));
  });

  it("stops waiting for a device code after 10 seconds but gives a device token 60", async () => {
    const { service, fetchImpl } = await expiredCredential();
    fetchImpl.mockReturnValueOnce(new Promise(() => undefined));
    const begin = track(service.beginDeviceFlow(1));
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await begin.promise).toMatchObject({ message: expect.stringContaining("timed out") });

    fetchImpl.mockResolvedValueOnce(jsonResponse({ device_code: "device", user_code: "CODE", verification_uri: "https://github.com/login/device", expires_in: 900 }));
    const flow = await service.beginDeviceFlow(1);
    fetchImpl.mockReturnValueOnce(new Promise(() => undefined));
    const poll = track(service.pollDeviceFlow(1, flow.flowId));
    await vi.advanceTimersByTimeAsync(59_999);
    expect(poll.done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await poll.promise).toMatchObject({ message: expect.stringContaining("timed out") });
  });

  it("lets one GitHub request cancel while the refresh carries on for the others", async () => {
    const { service, fetchImpl } = await expiredCredential();
    const answer = deferred<Response>();
    fetchImpl.mockReturnValue(answer.promise);
    const api = vi.fn<typeof fetch>().mockImplementation(async () => jsonResponse({ ok: true }));
    const runner = { run: vi.fn() };
    const client = new DefaultGitHubClient(api, runner, { env: {}, appTokenProvider: service });
    const repository = { owner: "o", name: "r", fullName: "o/r", webUrl: "https://github.com/o/r" };
    const controller = new AbortController();
    const cancelled = track(client.requestJson(repository, "/a", { signal: controller.signal }));
    const status = track(client.getConnectionStatus(null, controller.signal));
    const other = client.requestJson(repository, "/b");
    await until(() => fetchImpl.mock.calls.length === 1);

    controller.abort();
    expect(await cancelled.promise).toMatchObject({ name: "AbortError" });
    expect(await status.promise).toMatchObject({ name: "AbortError" });
    answer.resolve(jsonResponse(rotated));

    await expect(other).resolves.toMatchObject({ payload: { ok: true } });
    expect(new Headers(api.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer new");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("does not fall back to another identity when the refresh times out", async () => {
    const { service, fetchImpl } = await expiredCredential();
    fetchImpl.mockReturnValue(new Promise(() => undefined));
    const api = vi.fn<typeof fetch>();
    const runner = { run: vi.fn() };
    const client = new DefaultGitHubClient(api, runner, { env: {}, appTokenProvider: service });
    const status = track(client.getConnectionStatus());
    await until(() => fetchImpl.mock.calls.length === 1);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(await status.promise).toMatchObject({ message: expect.stringContaining("timed out") });
    expect(runner.run).not.toHaveBeenCalled();
    expect(api).not.toHaveBeenCalled();
  });
});

async function expiredCredential() {
  const directory = await temporaryDirectory();
  const file = path.join(directory, "github-auth.json");
  await fs.writeFile(file, JSON.stringify({
    version: 1,
    encryptedAccessToken: encoded("old"),
    accessTokenExpiresAt: new Date(0).toISOString(),
    encryptedRefreshToken: encoded("refresh"),
    refreshTokenExpiresAt: null
  }));
  const fetchImpl = vi.fn<typeof fetch>();
  return { directory, fetchImpl, stored: () => fs.readFile(file, "utf8"), service: new GitHubAuthService(directory, fakeSecretStorage, fetchImpl) };
}

function encoded(value: string): string {
  return Buffer.from(`encrypted:${value}`, "utf8").toString("base64");
}

/** Resolves to the value or the error, so a rejection is never unhandled while timers advance. */
function track<T>(operation: Promise<T>): { done: boolean; promise: Promise<unknown> } {
  const tracked = { done: false, promise: operation.catch((error: unknown) => error) as Promise<unknown> };
  void tracked.promise.then(() => { tracked.done = true; });
  return tracked;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}

/** Waits for real file access, which fake timers do not advance. */
async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

const fakeSecretStorage: SecretStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (value) => Buffer.from(`encrypted:${value}`, "utf8"),
  decryptString: (value) => value.toString("utf8").replace(/^encrypted:/, "")
};

async function temporaryDirectory(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-github-auth-"));
  temporaryDirectories.push(directory);
  return directory;
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "Content-Type": "application/json", ...init.headers }
  });
}
