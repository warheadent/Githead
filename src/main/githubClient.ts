import type { GitHubConnectionStatus, GitHubFailure, GitHubRateLimit, GitHubRepository } from "../shared/types";
import { reportGitHubFailure } from "./githubOperationReporter";
import type { ProcessRunner } from "./processRunner";

const GITHUB_API_BASE_URL = "https://api.github.com";
const GITHUB_API_VERSION = "2022-11-28";

export interface GitHubClientRequest {
  method?: "GET" | "POST" | "PUT";
  body?: unknown;
  /** "text" returns a successful response as an unparsed string. The default is "json". */
  responseType?: "json" | "text";
  cache?: {
    mode: "conditional" | "none";
    maxAgeMs?: number;
  };
  signal?: AbortSignal;
}

export interface GitHubClientResponse<T> {
  payload: T;
  status: number;
  headers: Headers;
  source: "network" | "fresh-cache" | "not-modified";
}

export interface GitHubApiClient {
  requestJson<T>(repository: GitHubRepository, path: string, request?: GitHubClientRequest): Promise<GitHubClientResponse<T>>;
  /** Downloads a pre-signed URL. Credentials are never sent, because the host is not the GitHub API. */
  downloadSignedUrl(url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array>;
  invalidateRepository(repository: GitHubRepository): void;
  /**
   * Changes whenever the active credentials change (sign-in, sign-out, account switch, or a rejected
   * token). Caches built from responses must not outlive the generation they were read under.
   */
  cacheGeneration(): number;
}

export interface GitHubClient extends GitHubApiClient {
  getConnectionStatus(repository?: GitHubRepository | null, signal?: AbortSignal): Promise<GitHubConnectionStatus>;
  resetAuthentication(): void;
}

export class GitHubResponseBodyError extends Error {
  constructor(status: number, cause?: unknown) {
    super(`GitHub returned invalid JSON with status ${status}.`, { cause });
    this.name = "GitHubResponseBodyError";
  }
}

export class GitHubHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly headers: Headers,
    readonly payload: unknown
  ) {
    super(message);
    this.name = "GitHubHttpError";
  }
}

/** The wait for credentials ran out. The request that needed them was never sent. */
export class GitHubAuthTimeoutError extends Error {
  constructor() {
    super("GitHub sign-in timed out, so nothing was sent. Check your connection, then try again.");
    this.name = "GitHubAuthTimeoutError";
  }
}

export interface GitHubAppTokenProvider {
  getToken(): Promise<string | null>;
}

type GitHubAuthStrategy =
  | { kind: "token"; source: "GITHUB_TOKEN" | "GH_TOKEN" | "githubApp" | "gh"; token: string }
  | { kind: "anonymous" };

/** Credentials and the generation they were found in. They travel together, so old credentials are never used under a new generation. */
interface GitHubAuth {
  generation: number;
  strategy: GitHubAuthStrategy;
}

interface CacheEntry {
  repository: string;
  etag: string;
  payload: unknown;
  storedAt: number;
  headers: Headers;
  size: number;
}

interface GitHubApiErrorResponse {
  message?: string;
  errors?: Array<string | { message?: string }>;
}

export interface DefaultGitHubClientOptions {
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  authTimeoutMs?: number;
  requestTimeoutMs?: number;
  mutationTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxCacheEntries?: number;
  maxCachePayloadBytes?: number;
  maxInFlightRequests?: number;
  appTokenProvider?: GitHubAppTokenProvider;
}

export class DefaultGitHubClient implements GitHubClient {
  /** The credentials of the current generation, once discovered. */
  private auth: GitHubAuth | undefined;
  private authInFlight: Promise<GitHubAuth> | undefined;
  private authGeneration = 0;
  private readonly responseCache = new Map<string, CacheEntry>();
  /** Bumped by every repository invalidation so in-flight reads cannot cache older data. */
  private readonly repositoryEpochs = new Map<string, number>();
  private readonly inFlight = new Map<string, Promise<GitHubClientResponse<unknown>>>();
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;
  private readonly authTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly mutationTimeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly maxCacheEntries: number;
  private readonly maxCachePayloadBytes: number;
  private readonly maxInFlightRequests: number;
  private readonly appTokenProvider: GitHubAppTokenProvider | undefined;

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly runner?: ProcessRunner,
    options: DefaultGitHubClientOptions = {}
  ) {
    this.env = options.env ?? process.env;
    this.now = options.now ?? Date.now;
    this.authTimeoutMs = options.authTimeoutMs ?? 5_000;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.mutationTimeoutMs = options.mutationTimeoutMs ?? 20_000;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 60_000;
    this.maxCacheEntries = options.maxCacheEntries ?? 100;
    this.maxCachePayloadBytes = options.maxCachePayloadBytes ?? 1_000_000;
    this.maxInFlightRequests = options.maxInFlightRequests ?? 100;
    this.appTokenProvider = options.appTokenProvider;
  }

  async requestJson<T>(repository: GitHubRepository, path: string, request: GitHubClientRequest = {}): Promise<GitHubClientResponse<T>> {
    request.signal?.throwIfAborted();
    validatePath(path);
    const method = request.method ?? "GET";
    if (method === "POST" && request.cache?.mode === "conditional") {
      throw new Error("GitHub POST requests cannot use response caching.");
    }

    const auth = await this.resolveAuth(request.signal);
    request.signal?.throwIfAborted();
    const key = this.createKey(auth.generation, repository, method, path);
    // A caller-owned signal must not cancel another caller's shared request,
    // or attach a fresh request to one whose previous owner already cancelled.
    if (request.signal || method !== "GET" || this.inFlight.size >= this.maxInFlightRequests) {
      return this.protectToken(this.performRequest<T>(repository, path, request, auth, false), auth.strategy);
    }

    const existing = this.inFlight.get(key);
    if (existing) return existing as Promise<GitHubClientResponse<T>>;
    const operation = this.protectToken(this.performRequest<T>(repository, path, request, auth, false), auth.strategy);
    this.inFlight.set(key, operation as Promise<GitHubClientResponse<unknown>>);
    void operation.finally(() => this.inFlight.delete(key)).catch(() => undefined);
    return operation;
  }

  async downloadSignedUrl(url: string, maxBytes: number, signal?: AbortSignal): Promise<Uint8Array> {
    const timeout = AbortSignal.timeout(this.downloadTimeoutMs);
    const response = await this.fetchImpl(url, {
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`GitHub image download failed with status ${response.status}.`);
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    // Leaving the loop early cancels the rest of the download.
    for await (const chunk of response.body) {
      size += chunk.byteLength;
      if (size > maxBytes) throw new Error("Image is larger than the 10 MiB preview limit.");
      chunks.push(chunk);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }

  invalidateRepository(repository: GitHubRepository): void {
    const normalized = normalizeRepository(repository);
    this.repositoryEpochs.set(normalized, this.repositoryEpoch(repository) + 1);
    for (const [key, entry] of this.responseCache) {
      if (entry.repository === normalized) this.responseCache.delete(key);
    }
  }

  cacheGeneration(): number {
    return this.authGeneration;
  }

  resetAuthentication(): void {
    this.auth = undefined;
    this.authInFlight = undefined;
    this.authGeneration += 1;
    this.responseCache.clear();
  }

  async getConnectionStatus(repository: GitHubRepository | null = null, signal?: AbortSignal): Promise<GitHubConnectionStatus> {
    signal?.throwIfAborted();
    return this.checkConnection(await this.resolveAuth(signal), repository, signal, false);
  }

  private async checkConnection(
    { generation, strategy: auth }: GitHubAuth,
    repository: GitHubRepository | null,
    signal: AbortSignal | undefined,
    authRetried: boolean
  ): Promise<GitHubConnectionStatus> {
    if (auth.kind === "anonymous") {
      return {
        state: "anonymous",
        source: "anonymous",
        accountLogin: null,
        repositoryAccess: "unknown",
        message: "Public repositories use anonymous GitHub access with a lower rate limit.",
        failure: null
      };
    }
    try {
      const viewer = await this.requestStatusJson<{ login?: string }>("/user", auth.token, generation, false, signal);
      const accountLogin = viewer.payload.login?.trim() || null;
      if (repository) {
        try {
          const access = await this.requestStatusJson(`/repos/${encodeURIComponent(repository.owner)}/${encodeURIComponent(repository.name)}`, auth.token, generation, true, signal);
          if (access.status === 404) {
            return {
              state: "unauthorized",
              source: normalizeAuthSource(auth.source),
              accountLogin,
              repositoryAccess: "missing",
              message: `GitHub account ${accountLogin ?? "the active account"} cannot access ${repository.fullName}.`,
              failure: connectionFailure("authorization", `GitHub access to ${repository.fullName} is not granted.`, false, access.headers)
            };
          }
        } catch (error) {
          if (isRejectedCredentials(error)) throw error;
          const failure = connectionFailureFromError(error);
          return {
            state: failure.kind === "rateLimited" ? "rateLimited" : failure.kind === "offline" || failure.kind === "transient" ? "offline" : "unauthorized",
            source: normalizeAuthSource(auth.source),
            accountLogin,
            repositoryAccess: failure.kind === "authorization" || failure.kind === "notFound" ? "missing" : "unknown",
            message: failure.message,
            failure
          };
        }
      }
      return {
        state: "authenticated",
        source: normalizeAuthSource(auth.source),
        accountLogin,
        repositoryAccess: repository ? "granted" : "unknown",
        message: accountLogin ? `Connected as ${accountLogin}.` : "GitHub authentication is active.",
        failure: null
      };
    } catch (error) {
      // The credentials may have expired since they were read, so ask for them again, once.
      if (!authRetried && isRejectedCredentials(error)) {
        return this.checkConnection(await this.resolveAuth(signal), repository, signal, true);
      }
      const failure = connectionFailureFromError(error);
      return {
        state: failure.kind === "rateLimited" ? "rateLimited" : failure.kind === "offline" || failure.kind === "transient" ? "offline" : "unauthorized",
        source: normalizeAuthSource(auth.source),
        accountLogin: null,
        repositoryAccess: "unknown",
        message: failure.message,
        failure
      };
    }
  }

  /** Discovery is shared, so a caller's signal only stops that caller from waiting. */
  private resolveAuth(signal?: AbortSignal): Promise<GitHubAuth> {
    const auth = this.resolveSharedAuth();
    return signal ? waitForAbortable(auth, signal) : auth;
  }

  private async resolveSharedAuth(): Promise<GitHubAuth> {
    while (!this.auth) {
      const inFlight = this.authInFlight ?? this.startAuthDiscovery();
      const auth = await inFlight;
      // Everyone who waited checks this: the credentials may have changed during the discovery.
      if (auth.generation === this.authGeneration) return auth;
    }
    return this.auth;
  }

  private startAuthDiscovery(): Promise<GitHubAuth> {
    const generation = this.authGeneration;
    const inFlight = this.discoverAuthStrategy().then((strategy) => {
      const auth: GitHubAuth = { generation, strategy };
      if (generation === this.authGeneration) this.auth = auth;
      return auth;
    }).finally(() => {
      if (this.authInFlight === inFlight) this.authInFlight = undefined;
    });
    this.authInFlight = inFlight;
    return inFlight;
  }

  private async protectToken<T>(operation: Promise<T>, auth: GitHubAuthStrategy): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      if (auth.kind !== "token" || !auth.token || !(error instanceof Error) || !error.message.includes(auth.token)) throw error;
      throw new Error(error.message.split(auth.token).join("[redacted]"), { cause: error });
    }
  }

  private async discoverAuthStrategy(): Promise<GitHubAuthStrategy> {
    const githubToken = this.env.GITHUB_TOKEN?.trim();
    if (githubToken) return { kind: "token", source: "GITHUB_TOKEN", token: githubToken };
    const ghToken = this.env.GH_TOKEN?.trim();
    if (ghToken) return { kind: "token", source: "GH_TOKEN", token: ghToken };
    const appToken = await this.appTokenProvider?.getToken();
    if (appToken) return { kind: "token", source: "githubApp", token: appToken };
    if (!this.runner) return { kind: "anonymous" };
    try {
      const result = await this.runner.run("gh", ["auth", "token", "--hostname", "github.com"], { timeoutMs: this.authTimeoutMs });
      const token = result.exitCode === 0 ? result.stdout.trim() : "";
      return token ? { kind: "token", source: "gh", token } : { kind: "anonymous" };
    } catch {
      return { kind: "anonymous" };
    }
  }

  private async performRequest<T>(
    repository: GitHubRepository,
    path: string,
    request: GitHubClientRequest,
    { generation, strategy: auth }: GitHubAuth,
    authRetried: boolean
  ): Promise<GitHubClientResponse<T>> {
    const method = request.method ?? "GET";
    const epoch = this.repositoryEpoch(repository);
    // False once the credentials or the repository's data changed after this read began.
    const canCache = (): boolean => generation === this.authGeneration && epoch === this.repositoryEpoch(repository);
    const cacheEnabled = method === "GET" && request.cache?.mode === "conditional";
    const key = this.createKey(generation, repository, method, path);
    const cached = cacheEnabled ? this.getCacheEntry(key) : undefined;
    const maxAgeMs = request.cache?.maxAgeMs ?? 0;
    if (cached && maxAgeMs > 0 && this.now() - cached.storedAt <= maxAgeMs) {
      return { payload: cached.payload as T, status: 200, headers: new Headers(cached.headers), source: "fresh-cache" };
    }

    const body = request.body === undefined ? undefined : JSON.stringify(request.body);
    const headers = new Headers({
      "Accept": "application/vnd.github+json",
      "User-Agent": "Githead",
      "X-GitHub-Api-Version": GITHUB_API_VERSION
    });
    if (body !== undefined) headers.set("Content-Type", "application/json");
    if (cached) headers.set("If-None-Match", cached.etag);
    if (auth.kind === "token") headers.set("Authorization", `Bearer ${auth.token}`);

    const result = await this.fetchJsonWithTimeout(`${GITHUB_API_BASE_URL}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body })
    }, request.signal, method === "POST" ? this.mutationTimeoutMs : this.requestTimeoutMs, method === "GET" && !authRetried, request.responseType);
    const { response } = result;
    request.signal?.throwIfAborted();

    if (response.status === 401) {
      this.invalidateAuthenticationGeneration(generation);
      if (method === "GET" && !authRetried) {
        const refreshed = await this.resolveAuth(request.signal);
        request.signal?.throwIfAborted();
        return this.protectToken(this.performRequest(repository, path, request, refreshed, true), refreshed.strategy);
      }
    }

    if (response.status === 304) {
      if (!cached) throw new Error("GitHub returned 304 without a cached response.");
      if (canCache()) {
        cached.storedAt = this.now();
        this.touchCacheEntry(key, cached);
      }
      return { payload: cached.payload as T, status: 304, headers: new Headers(cached.headers), source: "not-modified" };
    }

    if (!result.hasPayload) {
      throw new Error(`GitHub returned status ${response.status} without a response payload.`);
    }
    const payload = result.payload;
    request.signal?.throwIfAborted();
    if (!response.ok) throw new GitHubHttpError(
      createGitHubRequestError(repository, response.status, payload, response.headers),
      response.status,
      new Headers(response.headers),
      payload
    );

    if (cacheEnabled) {
      const etag = response.headers.get("etag");
      if (etag && canCache()) this.storeCacheEntry(key, repository, etag, payload, response.headers, bodySize(payload));
    }
    return { payload: payload as T, status: response.status, headers: new Headers(response.headers), source: "network" };
  }

  private async fetchJsonWithTimeout(
    url: string,
    init: RequestInit,
    signal: AbortSignal | undefined,
    timeoutMs: number,
    discardUnauthorizedBody: boolean,
    responseType: "json" | "text" = "json"
  ): Promise<GitHubFetchResult> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(new Error("GitHub REST request timed out.")), timeoutMs);
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    try {
      // Handle signals that were already aborted before listener registration,
      // closing the only window in which a cancelled mutation could still POST.
      if (signal?.aborted) {
        abort();
      }
      controller.signal.throwIfAborted();
      const response = await waitForAbortable(
        this.fetchImpl(url, { ...init, signal: controller.signal }),
        controller.signal
      );
      controller.signal.throwIfAborted();
      if (response.status === 304) return { response, hasPayload: false };
      if (response.status === 401 && discardUnauthorizedBody) {
        await cancelResponseBody(response, controller.signal);
        return { response, hasPayload: false };
      }
      const payload = responseType === "text" && response.ok
        ? await readResponseBody(response, controller.signal)
        : await parseJson(response, controller.signal, init.method !== undefined && init.method !== "GET");
      controller.signal.throwIfAborted();
      return { response, hasPayload: true, payload };
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abort);
    }
  }

  private invalidateAuthenticationGeneration(generation: number): void {
    if (generation === this.authGeneration) this.resetAuthentication();
  }

  private repositoryEpoch(repository: GitHubRepository): number {
    return this.repositoryEpochs.get(normalizeRepository(repository)) ?? 0;
  }

  private async requestStatusJson<T>(path: string, token: string, generation: number, allowNotFound = false, signal?: AbortSignal): Promise<{ payload: T; status: number; headers: Headers }> {
    const result = await this.fetchJsonWithTimeout(`${GITHUB_API_BASE_URL}${path}`, {
      method: "GET",
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "User-Agent": "Githead",
        "X-GitHub-Api-Version": GITHUB_API_VERSION
      }
    }, signal, this.requestTimeoutMs, false);
    const { response } = result;
    if (response.status === 401) this.invalidateAuthenticationGeneration(generation);
    if (!result.hasPayload) throw new GitHubResponseBodyError(response.status);
    const payload = result.payload as T;
    if (!response.ok && !(allowNotFound && response.status === 404)) {
      throw new GitHubHttpError(
        getStatusErrorMessage(response.status, payload),
        response.status,
        new Headers(response.headers),
        payload
      );
    }
    return { payload, status: response.status, headers: new Headers(response.headers) };
  }

  private createKey(generation: number, repository: GitHubRepository, method: string, path: string): string {
    return `${generation}:${normalizeRepository(repository)}:${method}:${path}`;
  }

  private getCacheEntry(key: string): CacheEntry | undefined {
    const entry = this.responseCache.get(key);
    if (entry) this.touchCacheEntry(key, entry);
    return entry;
  }

  private touchCacheEntry(key: string, entry: CacheEntry): void {
    this.responseCache.delete(key);
    this.responseCache.set(key, entry);
  }

  private storeCacheEntry(key: string, repository: GitHubRepository, etag: string, payload: unknown, headers: Headers, size: number): void {
    if (this.maxCacheEntries <= 0 || size > this.maxCachePayloadBytes) return;
    this.responseCache.delete(key);
    this.responseCache.set(key, {
      repository: normalizeRepository(repository), etag, payload, storedAt: this.now(), headers: new Headers(headers), size
    });
    while (this.responseCache.size > this.maxCacheEntries) {
      const oldest = this.responseCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      this.responseCache.delete(oldest);
    }
  }
}

type GitHubFetchResult =
  | { response: Response; hasPayload: false }
  | { response: Response; hasPayload: true; payload: unknown };

function validatePath(path: string): void {
  if (!path.startsWith("/") || path.startsWith("//") || /^[a-z][a-z\d+.-]*:/i.test(path)) {
    throw new Error("GitHub API requests require a relative path beginning with '/'.");
  }
}

/** Case-insensitive identity of a GitHub repository, shared by every GitHub cache. */
export function normalizeRepository(repository: GitHubRepository): string {
  return repository.fullName.trim().toLowerCase();
}

function bodySize(payload: unknown): number {
  try { return Buffer.byteLength(JSON.stringify(payload)); } catch { return Number.POSITIVE_INFINITY; }
}

async function parseJson(response: Response, signal: AbortSignal, allowEmpty: boolean): Promise<unknown> {
  try {
    const text = await readResponseBody(response, signal);
    signal.throwIfAborted();
    if (allowEmpty && response.ok && !text.trim()) return null;
    return JSON.parse(text) as unknown;
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof GitHubResponseBodyError) throw error;
    throw new GitHubResponseBodyError(response.status, error);
  }
}

async function readResponseBody(response: Response, signal: AbortSignal): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let rejectAbort!: (reason?: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  // The promise is also raced below. This handler covers the narrow window in
  // which the signal is already aborted before the first read is registered.
  void aborted.catch(() => undefined);
  const abort = () => {
    rejectAbort(signal.reason);
    void reader.cancel(signal.reason).catch(() => undefined);
  };
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();

  let text = "";
  try {
    while (true) {
      const chunk = await Promise.race([reader.read(), aborted]);
      signal.throwIfAborted();
      if (chunk.done) return text + decoder.decode();
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    signal.removeEventListener("abort", abort);
    try { reader.releaseLock(); } catch { /* A pending cancelled read still owns the lock. */ }
  }
}

async function cancelResponseBody(response: Response, signal: AbortSignal): Promise<void> {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    await waitForAbortable(reader.cancel(), signal);
  } catch {
    // A failed best-effort disposal must not suppress the established 401
    // authentication retry. Abort and timeout reasons still take precedence.
    signal.throwIfAborted();
  } finally {
    try { reader.releaseLock(); } catch { /* The cancellation is still settling. */ }
  }
}

async function waitForAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let rejectAbort!: (reason?: unknown) => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });
  void aborted.catch(() => undefined);
  const abort = () => rejectAbort(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  try {
    return await Promise.race([operation, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function createGitHubRequestError(repository: GitHubRepository, status: number, rawPayload: unknown, headers: Headers): string {
  const payload = isErrorPayload(rawPayload) ? rawPayload : {};
  if (status === 429 || headers.get("x-ratelimit-remaining") === "0") {
    return payload.message?.trim() || `GitHub rate limit reached for ${repository.fullName}.`;
  }
  if (status === 404) {
    return `GitHub could not find ${repository.fullName}. Check the detected remote and GitHub App repository access.`;
  }
  if (status === 401) {
    return `${payload.message?.trim() || "GitHub authentication is no longer valid."} Connect GitHub, then try again.`;
  }
  if (status === 403) {
    return `${payload.message?.trim() || `GitHub rejected the request for ${repository.fullName}.`} Review Githead GitHub App repository access.`;
  }
  const details = (payload.errors ?? []).map((error) => (typeof error === "string" ? error : error.message ?? "").trim()).filter(Boolean).join(" ");
  return [payload.message?.trim(), details].filter(Boolean).join(" ") || `GitHub request for ${repository.fullName} failed with status ${status}.`;
}

function isErrorPayload(payload: unknown): payload is GitHubApiErrorResponse {
  return typeof payload === "object" && payload !== null;
}

function normalizeAuthSource(source: "GITHUB_TOKEN" | "GH_TOKEN" | "githubApp" | "gh"): "environment" | "githubApp" | "gh" {
  return source === "githubApp" ? "githubApp" : source === "gh" ? "gh" : "environment";
}

function getStatusErrorMessage(status: number, payload: unknown): string {
  const message = isErrorPayload(payload) ? payload.message?.trim() : "";
  if (status === 401) return message || "GitHub authentication is no longer valid.";
  if (status === 403) return message || "GitHub rejected the request because access is not granted.";
  return message || `GitHub connection check failed with status ${status}.`;
}

function isRejectedCredentials(error: unknown): boolean {
  return error instanceof GitHubHttpError && error.status === 401;
}

function connectionFailureFromError(error: unknown): GitHubFailure {
  if (error instanceof GitHubHttpError) {
    const rateLimited = error.status === 429 || error.headers.get("x-ratelimit-remaining") === "0";
    return connectionFailure(
      rateLimited ? "rateLimited" : error.status === 401 ? "authentication" : error.status === 403 || error.status === 404 ? "authorization" : error.status >= 500 ? "transient" : "unexpected",
      error.message,
      rateLimited || error.status >= 500,
      error.headers
    );
  }
  const message = error instanceof Error ? error.message : "Unable to check the GitHub connection.";
  const offline = /fetch failed|network|enotfound|econnreset|offline/i.test(message);
  const transient = error instanceof GitHubResponseBodyError || /timed out|timeout/i.test(message);
  return connectionFailure(offline ? "offline" : transient ? "transient" : "unexpected", message, offline || transient, new Headers());
}

function connectionFailure(kind: GitHubFailure["kind"], message: string, retryable: boolean, headers: Headers): GitHubFailure {
  const rateLimit = readRateLimit(headers);
  const retryAfterAt = readRetryAfter(headers, rateLimit?.resetAt ?? null);
  const failure: GitHubFailure = {
    kind,
    message,
    retryable,
    retryAfterAt,
    outcomeUnknown: false,
    source: "rest",
    rateLimit
  };
  reportGitHubFailure("connection", failure);
  return failure;
}

function readRateLimit(headers: Headers): GitHubRateLimit | null {
  const limit = parseHeaderNumber(headers.get("x-ratelimit-limit"));
  const remaining = parseHeaderNumber(headers.get("x-ratelimit-remaining"));
  const reset = parseHeaderNumber(headers.get("x-ratelimit-reset"));
  const resource = headers.get("x-ratelimit-resource")?.trim() || null;
  if (limit === null && remaining === null && reset === null && resource === null) return null;
  return {
    limit,
    remaining,
    resetAt: reset === null ? null : new Date(reset * 1_000).toISOString(),
    resource
  };
}

function readRetryAfter(headers: Headers, fallback: string | null): string | null {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return fallback;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return new Date(Date.now() + seconds * 1_000).toISOString();
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback;
}

function parseHeaderNumber(value: string | null): number | null {
  if (value === null || value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
