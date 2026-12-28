import { Effect } from "effect";
import type { GitHubFailure } from "../shared/types";
import { forkEffect, tryPromise } from "../shared/effectRuntime";

export type GitHubResource = "workflowRuns" | "workflowRunDetail" | "openCounts" | "pullRequests" | "issues" | "viewer" | "pullRequestDetail" | "issueDetail";

export interface GitHubRepositoryScope { repoPath: string; githubFullName: string }
export type GitHubQueryParams = Record<string, unknown>;
export interface GitHubQueryDescriptor<TParams extends GitHubQueryParams = GitHubQueryParams> {
  repository: GitHubRepositoryScope;
  resource: GitHubResource;
  params: TParams;
}
export interface GitHubQuerySnapshot<T> {
  status: "idle" | "loading" | "success" | "refreshing" | "error";
  data: T | undefined;
  error: string;
  failure: GitHubFailure | null;
  updatedAt: number | null;
  isStale: boolean;
}
export type GitHubQueryMatcher = Partial<Pick<GitHubQueryDescriptor, "resource">> & { repository?: GitHubRepositoryScope; params?: GitHubQueryParams };

interface ActiveRequest {
  promise: Promise<unknown>;
  interrupt: () => void;
  /** False for a background poll over good data, which shows nothing until it ends. */
  visible: boolean;
}
/** What the entry knows. The snapshot status is derived from it, so the two cannot disagree. */
interface EntryState {
  answer: { data: unknown; updatedAt: number; isStale: boolean } | null;
  /** Why the last finished request failed. It is hidden while a visible request runs, and a success clears it. */
  failure: { error: string; failure: GitHubFailure | null } | null;
  /** The only request whose reply counts. Replacing or clearing it makes an older reply irrelevant. */
  request: ActiveRequest | null;
}
interface Entry extends EntryState {
  descriptor: GitHubQueryDescriptor;
  snapshot: GitHubQuerySnapshot<unknown>;
  listeners: Set<() => void>;
  invalidations: number;
  lastAccess: number;
}
export interface GitHubQueryStoreOptions {
  loaders: Partial<Record<GitHubResource, (descriptor: GitHubQueryDescriptor, requestId: string) => Promise<unknown>>>;
  now?: () => number;
  staleTimes?: Partial<Record<GitHubResource, number>>;
  maxEntries?: number;
  cancel?: (requestId: string) => Promise<void>;
}

const IDLE: GitHubQuerySnapshot<never> = Object.freeze({ status: "idle", data: undefined, error: "", failure: null, updatedAt: null, isStale: true });

function toSnapshot({ answer, failure, request }: EntryState): GitHubQuerySnapshot<unknown> {
  const visible = request?.visible ?? false;
  if (!answer && !failure && !visible) return IDLE;
  return {
    status: visible ? (answer ? "refreshing" : "loading") : failure ? "error" : "success",
    data: answer?.data,
    error: visible ? "" : failure?.error ?? "",
    failure: visible ? null : failure?.failure ?? null,
    updatedAt: answer?.updatedAt ?? null,
    isStale: answer?.isStale ?? true
  };
}

export function normalizeRepositoryPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  return /^[a-z]:/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function canonical(value: unknown): string {
  if (value === undefined) return "";
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  return `{${Object.keys(value as object).sort().filter((key) => (value as Record<string, unknown>)[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
}

export function getGitHubQueryKey(descriptor: GitHubQueryDescriptor): string {
  return `${normalizeRepositoryPath(descriptor.repository.repoPath)}\0${descriptor.repository.githubFullName.toLowerCase()}\0${descriptor.resource}\0${canonical(descriptor.params)}`;
}

export function createGitHubQueryStore(options: GitHubQueryStoreOptions) {
  const entries = new Map<string, Entry>();
  const now = options.now ?? (() => Date.now());
  const maxEntries = options.maxEntries ?? 100;
  let disposed = false;
  let requestSequence = 0;
  let clearCount = 0;
  const clearListeners = new Set<() => void>();

  const notify = (entry: Entry): void => entry.listeners.forEach((listener) => listener());
  const touch = (entry: Entry): void => { entry.lastAccess = now(); };
  const change = (entry: Entry, next: Partial<EntryState>): void => {
    Object.assign(entry, next);
    entry.snapshot = toSnapshot(entry);
  };
  const stop = (entry: Entry): void => {
    const { request } = entry;
    entry.request = null;
    request?.interrupt();
  };
  const cleanup = (): void => {
    if (entries.size <= maxEntries) return;
    const removable = [...entries.entries()].filter(([, entry]) => entry.listeners.size === 0 && !entry.request)
      .sort((a, b) => a[1].lastAccess - b[1].lastAccess);
    for (const [key] of removable.slice(0, entries.size - maxEntries)) entries.delete(key);
  };
  const entryFor = (descriptor: GitHubQueryDescriptor): Entry => {
    const key = getGitHubQueryKey(descriptor);
    let entry = entries.get(key);
    if (!entry) {
      entry = { descriptor, snapshot: IDLE, answer: null, failure: null, request: null, listeners: new Set(), invalidations: 0, lastAccess: now() };
      entries.set(key, entry);
      cleanup();
    }
    touch(entry);
    return entry;
  };
  const matches = (entry: Entry, matcher: GitHubQueryMatcher): boolean =>
    (!matcher.resource || entry.descriptor.resource === matcher.resource) &&
    (!matcher.repository || (normalizeRepositoryPath(entry.descriptor.repository.repoPath) === normalizeRepositoryPath(matcher.repository.repoPath) &&
      entry.descriptor.repository.githubFullName.toLowerCase() === matcher.repository.githubFullName.toLowerCase())) &&
    (!matcher.params || canonical(entry.descriptor.params) === canonical(matcher.params));

  const run = <T>(descriptor: GitHubQueryDescriptor, force: boolean, background = false): Promise<T> => {
    const entry = entryFor(descriptor);
    if (!force && entry.request) return entry.request.promise as Promise<T>;
    const staleTime = options.staleTimes?.[descriptor.resource] ?? Infinity;
    if (!force && entry.answer && !entry.answer.isStale && now() - entry.answer.updatedAt <= staleTime) return Promise.resolve(entry.answer.data as T);
    const loader = options.loaders[descriptor.resource];
    if (!loader) return Promise.reject(new Error(`No GitHub loader is registered for ${descriptor.resource}.`));
    // A background poll over good data says nothing until it has a different result or a failure.
    const visible = !background || entry.snapshot.status !== "success";
    stop(entry);
    const invalidations = entry.invalidations;
    const requestId = `${descriptor.resource}-${++requestSequence}`;
    const program = tryPromise(() => loader(descriptor, requestId) as Promise<T>).pipe(
      Effect.onInterrupt(() => options.cancel
        ? tryPromise(() => options.cancel!(requestId).catch(() => undefined)).pipe(Effect.asVoid)
        : Effect.succeed(undefined))
    );
    const running = forkEffect(program);
    const promise = running.promise;
    const request: ActiveRequest = { promise, interrupt: running.interrupt, visible };
    if (visible) {
      change(entry, { request });
      notify(entry);
    } else entry.request = request;
    void promise.then((data) => {
      if (disposed || entry.request !== request) return;
      const previous = entry.snapshot;
      const same = isSameData(previous.data, data);
      change(entry, {
        answer: { data: same ? previous.data : data, updatedAt: now(), isStale: entry.invalidations !== invalidations },
        failure: null,
        request: null
      });
      touch(entry);
      if (!same || previous.status !== "success" || previous.isStale !== entry.snapshot.isStale) notify(entry);
      cleanup();
    }, (error) => {
      if (disposed || entry.request !== request) return;
      change(entry, {
        answer: entry.answer && { ...entry.answer, isStale: true },
        failure: { error: error instanceof Error ? error.message : String(error), failure: getGitHubFailure(error) },
        request: null
      });
      touch(entry);
      notify(entry);
      cleanup();
    });
    return promise;
  };

  return {
    getSnapshot<T>(descriptor: GitHubQueryDescriptor): GitHubQuerySnapshot<T> { return entryFor(descriptor).snapshot as GitHubQuerySnapshot<T>; },
    subscribe(descriptor: GitHubQueryDescriptor, listener: () => void): () => void { const entry = entryFor(descriptor); entry.listeners.add(listener); return () => entry.listeners.delete(listener); },
    ensure<T>(descriptor: GitHubQueryDescriptor): Promise<T> { return run<T>(descriptor, false); },
    /** `background` is for polls: subscribers hear only about a different result or a failure. */
    refresh<T>(descriptor: GitHubQueryDescriptor, background = false): Promise<T> { return run<T>(descriptor, true, background); },
    cancel(descriptor: GitHubQueryDescriptor): void {
      const entry = entries.get(getGitHubQueryKey(descriptor));
      if (!entry?.request) return;
      stop(entry);
      change(entry, {});
      touch(entry);
      notify(entry);
    },
    invalidate(matcher: GitHubQueryMatcher): void {
      for (const entry of entries.values()) {
        if (!matches(entry, matcher)) continue;
        // An answer already on its way can predate the change.
        entry.invalidations += 1;
        if (entry.answer && !entry.answer.isStale) { change(entry, { answer: { ...entry.answer, isStale: true } }); notify(entry); }
      }
    },
    clearRepository(repository: GitHubRepositoryScope): void { for (const [key, entry] of entries) if (matches(entry, { repository })) { stop(entry); entries.delete(key); } },
    /** Changes when everything is cleared, as after a GitHub account change. Data loaded before that must not be shown. */
    getClearCount(): number { return clearCount; },
    clear(): void { clearCount++; for (const entry of entries.values()) stop(entry); entries.clear(); clearListeners.forEach((listener) => listener()); },
    onClear(listener: () => void): () => void { clearListeners.add(listener); return () => { clearListeners.delete(listener); }; },
    dispose(): void { disposed = true; for (const entry of entries.values()) { stop(entry); entry.listeners.clear(); } entries.clear(); }
  };
}

/** Compares JSON values from IPC, which arrive as new objects even when GitHub answered "not modified". */
export function isSameData(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== "object" || typeof right !== "object" || !left || !right || Array.isArray(left) !== Array.isArray(right)) return false;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length
    && keys.every((key) => Object.hasOwn(right, key) && isSameData((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

function getGitHubFailure(error: unknown): GitHubFailure | null {
  if (!(error instanceof Error) || !("failure" in error)) return null;
  const failure = (error as Error & { failure?: unknown }).failure;
  return failure && typeof failure === "object" && "kind" in failure ? failure as GitHubFailure : null;
}

export type GitHubQueryStore = ReturnType<typeof createGitHubQueryStore>;
