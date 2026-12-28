import { describe, expect, it, vi } from "vite-plus/test";
import path from "node:path";
import { DuplicateRepositoryOperationIdError, RepositoryOperationCoordinator } from "./repositoryOperationCoordinator";

describe("RepositoryOperationCoordinator", () => {
  it("keeps operations without a deadline running until cancellation", async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new RepositoryOperationCoordinator();
      let observedSignal!: AbortSignal;
      const pending = coordinator.run(operationOptions("unlimited", "Repo", 0), (signal) => {
        observedSignal = signal;
        return new Promise<void>((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      });
      const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(observedSignal.aborted).toBe(false);
      expect(coordinator.cancel("unlimited", "owner-1").accepted).toBe(true);
      await rejection;
      expect(coordinator.isRunning("Repo")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("allows action saves alongside fetch or push, but keeps both exclusive against working-tree mutations", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const repoPath = path.resolve("Repo");
    let finishNetwork!: () => void;
    let finishSave!: () => void;
    const network = coordinator.run({ ...operationOptions("fetch", repoPath), access: "remote-sync" },
      () => new Promise<void>((resolve) => { finishNetwork = resolve; }));
    const save = coordinator.run({ ...operationOptions("save", repoPath), access: "actions-config" },
      () => new Promise<void>((resolve) => { finishSave = resolve; }));
    await expect(coordinator.run(operationOptions("checkout", repoPath), async () => "bad")).resolves.toEqual({ started: false });
    await expect(coordinator.run({ ...operationOptions("save-again", repoPath), access: "actions-config" }, async () => "bad")).resolves.toEqual({ started: false });
    finishNetwork();
    await network;
    expect(coordinator.isRunning(repoPath)).toBe(true);
    await expect(coordinator.run(operationOptions("reset", repoPath), async () => "bad")).resolves.toEqual({ started: false });
    finishSave();
    await save;
    await expect(coordinator.run(operationOptions("checkout-after", repoPath), async () => "ok")).resolves.toEqual({ started: true, value: "ok" });
  });

  it("lets only the listed pairs of operations share a repository, in either order", async () => {
    const kinds = ["exclusive", "remote-sync", "fetch", "actions-config", "index", "read"] as const;
    const beside = new Set(["actions-config+remote-sync", "actions-config+fetch", "index+fetch"]);
    const repoPath = path.resolve("Repo");
    for (const first of kinds) {
      for (const second of kinds) {
        const coordinator = new RepositoryOperationCoordinator();
        let finishFirst!: () => void;
        const running = coordinator.run({ ...operationOptions("first", repoPath), access: first },
          () => new Promise<void>((resolve) => { finishFirst = resolve; }));
        const allowed = first === "read" || second === "read" || beside.has(`${first}+${second}`) || beside.has(`${second}+${first}`);
        const result = await coordinator.run({ ...operationOptions("second", repoPath), access: second }, async () => "ran");
        expect(result, `${second} during ${first}`).toEqual(allowed ? { started: true, value: "ran" } : { started: false });
        finishFirst();
        await running;
      }
    }
  });

  it("refuses a fetch that turns out to be unsafe beside staging that already started", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const repoPath = path.resolve("Repo");
    const commonDir = path.join(repoPath, ".git");
    let finishAccess!: (access: "remote-sync") => void;
    let finishStaging!: () => void;
    const fetched = vi.fn(async () => "fetched");
    const fetch = coordinator.run({ ...operationOptions("fetch", repoPath), access: "fetch", resolveScopePath: async () => commonDir,
      resolveAccess: () => new Promise((resolve) => { finishAccess = resolve; }) }, fetched);
    const staging = coordinator.run({ ...operationOptions("stage", repoPath), access: "index", resolveScopePath: async () => commonDir },
      () => new Promise<void>((resolve) => { finishStaging = resolve; }));
    await vi.waitFor(() => expect(finishStaging).toBeTypeOf("function"));
    finishAccess("remote-sync");
    await expect(fetch).resolves.toEqual({ started: false });
    expect(fetched).not.toHaveBeenCalled();
    finishStaging();
    await staging;
  });

  it("permits snapshot reads during mutation and cancels each request by its own ID", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const repoPath = path.resolve("Repo");
    let finishMutation!: () => void;
    const mutation = coordinator.run(operationOptions("mutation", repoPath), () => new Promise<void>((resolve) => { finishMutation = resolve; }));
    const read = coordinator.run({ ...operationOptions("read", repoPath), access: "read" }, (signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }));
    const rejected = expect(read).rejects.toMatchObject({ name: "AbortError" });
    expect(coordinator.cancel("read", "owner-1").accepted).toBe(true);
    await rejected;
    expect(coordinator.getStates(["mutation"], "owner-1")).toEqual([{ operationId: "mutation", state: "running" }]);
    finishMutation();
    await mutation;
    expect(coordinator.isRunning(repoPath)).toBe(false);
  });

  it("reports recent writes from any scope, but not reads", async () => {
    vi.useFakeTimers();
    try {
      const coordinator = new RepositoryOperationCoordinator();
      await coordinator.run({ ...operationOptions("read", "Repo"), access: "read" }, async () => {
        expect(coordinator.wroteWithin(1_000)).toBe(false);
      });
      expect(coordinator.wroteWithin(1_000)).toBe(false);
      const write = { ...operationOptions("write", "Worktree"), resolveScopePath: async () => path.resolve("Shared") };
      await coordinator.run(write, async () => {
        expect(coordinator.wroteWithin(1_000)).toBe(true);
      });
      vi.advanceTimersByTime(999);
      expect(coordinator.wroteWithin(1_000)).toBe(true);
      vi.advanceTimersByTime(1);
      expect(coordinator.wroteWithin(1_000)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("blocks other operations without counting as a write when it only reads the repository", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    await coordinator.run({ ...operationOptions("generate", "Repo"), writesRepository: false }, async () => {
      expect(coordinator.wroteWithin(1_000)).toBe(false);
      await expect(coordinator.run(operationOptions("commit", "Repo"), async () => "bad")).resolves.toEqual({ started: false });
      await expect(coordinator.run({ ...operationOptions("stage", "Repo"), access: "index" }, async () => "bad")).resolves.toEqual({ started: false });
    });
    expect(coordinator.wroteWithin(1_000)).toBe(false);
  });

  it("applies access conflicts after resolving linked worktree scopes", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const commonDir = path.resolve("Shared", ".git");
    let finishSave!: () => void;
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const save = coordinator.run({ ...operationOptions("save", path.resolve("Worktree-A")), access: "actions-config", resolveScopePath: async () => commonDir }, () => new Promise<void>((resolve) => {
      finishSave = resolve;
      started();
    }));
    await ready;
    await expect(coordinator.run({ ...operationOptions("fetch", path.resolve("Worktree-B")), access: "remote-sync", resolveScopePath: async () => commonDir }, async () => "ok")).resolves.toEqual({ started: true, value: "ok" });
    await expect(coordinator.run({ ...operationOptions("checkout", path.resolve("Worktree-B")), resolveScopePath: async () => commonDir }, async () => "bad")).resolves.toEqual({ started: false });
    finishSave();
    await save;
    expect(coordinator.isRunning(commonDir)).toBe(false);
  });

  it("registers cancellation before asynchronous access classification finishes", async () => {
    const coordinator = new RepositoryOperationCoordinator(0);
    const repoPath = path.resolve("Repo");
    let finishAccess!: (access: "exclusive") => void;
    const callback = vi.fn(async () => "must not run");
    const pending = coordinator.run({ ...operationOptions("classify", repoPath), access: "remote-sync",
      resolveAccess: () => new Promise((resolve) => { finishAccess = resolve; }) }, callback);
    await Promise.resolve();
    const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(coordinator.cancel("classify", "owner-1").accepted).toBe(true);
    await rejected;
    finishAccess("exclusive");
    await vi.waitFor(() => expect(coordinator.isRunning(repoPath)).toBe(false));
    expect(callback).not.toHaveBeenCalled();
  });

  it("rejects overlap in one repository while allowing another repository", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const repoPath = path.resolve("Repo");
    const equivalentRepoPath = process.platform === "win32" ? `${repoPath.toLocaleLowerCase()}${path.sep}` : `${repoPath}${path.sep}`;
    const otherRepoPath = path.resolve("Other");
    let finishFirst!: () => void;
    const first = coordinator.run(operationOptions("first", repoPath), () => new Promise<void>((resolve) => {
      finishFirst = resolve;
    }));

    expect(coordinator.isRunning(equivalentRepoPath)).toBe(true);
    await expect(coordinator.run(operationOptions("same-scope", repoPath), async () => "same")).resolves.toEqual({ started: false });
    expect(coordinator.cancel("same-scope", "owner-1")).toEqual({ accepted: false, state: "not-found" });
    await expect(coordinator.run(operationOptions("other-scope", otherRepoPath), async () => "other")).resolves.toEqual({ started: true, value: "other" });

    finishFirst();
    await expect(first).resolves.toEqual({ started: true, value: undefined });
    expect(coordinator.isRunning(repoPath)).toBe(false);
  });

  it("serializes linked worktrees after both resolve to one Git common directory", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const commonDir = path.resolve("Shared", ".git");
    let finishFirst!: () => void;
    const firstMutation = vi.fn(() => new Promise<void>((resolve) => { finishFirst = resolve; }));
    const secondMutation = vi.fn(async () => "second");
    const first = coordinator.run({
      ...operationOptions("linked-first", path.resolve("Worktree-A")),
      resolveScopePath: async () => commonDir
    }, firstMutation);
    const second = coordinator.run({
      ...operationOptions("linked-second", path.resolve("Worktree-B")),
      resolveScopePath: async () => commonDir
    }, secondMutation);

    await expect(second).resolves.toEqual({ started: false });
    expect(secondMutation).not.toHaveBeenCalled();
    expect(firstMutation).toHaveBeenCalledOnce();
    finishFirst();
    await expect(first).resolves.toEqual({ started: true, value: undefined });
  });

  it("cancels during linked-worktree scope resolution without starting the mutation", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    let resolveScope!: (scope: string) => void;
    const mutation = vi.fn(async () => "mutated");
    const operation = coordinator.run({
      ...operationOptions("scope-cancel", path.resolve("Worktree")),
      resolveScopePath: () => new Promise<string>((resolve) => { resolveScope = resolve; })
    }, mutation);
    await Promise.resolve();

    expect(coordinator.cancel("scope-cancel", "owner-1")).toEqual({ accepted: true, state: "cancelling" });
    resolveScope(path.resolve("Shared", ".git"));

    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    expect(mutation).not.toHaveBeenCalled();
  });

  it("aborts an operation explicitly and releases its repository", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    const operation = coordinator.run(operationOptions("cancel-me", "D:\\Repo"), (signal) => new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => resolve((signal.reason as Error).name), { once: true });
    }));

    expect(coordinator.getStates(["cancel-me", "missing", "cancel-me"], "owner-1")).toEqual([
      { operationId: "cancel-me", state: "running" },
      { operationId: "missing", state: "not-found" }
    ]);
    expect(coordinator.getStates(["cancel-me"], "other-owner")).toEqual([
      { operationId: "cancel-me", state: "not-owner" }
    ]);
    expect(coordinator.cancel("cancel-me", "owner-1")).toEqual({ accepted: true, state: "cancelling" });
    expect(coordinator.getStates(["cancel-me"], "owner-1")).toEqual([
      { operationId: "cancel-me", state: "cancelling" }
    ]);
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
    expect(coordinator.isRunning("D:\\Repo")).toBe(false);
    expect(coordinator.getStates(["cancel-me"], "owner-1")).toEqual([
      { operationId: "cancel-me", state: "not-found" }
    ]);
    expect(coordinator.cancel("cancel-me", "owner-1")).toEqual({ accepted: false, state: "not-found" });
  });

  it("can return a structured result after cancellation while keeping the repository serialized", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    let finishCancellation!: () => void;
    const operation = coordinator.run({
      ...operationOptions("partial-push", "D:\\Repo"),
      returnResultAfterAbort: true
    }, (signal) => new Promise<{ partialSuccess: true }>((resolve) => {
      signal.addEventListener("abort", () => {
        finishCancellation = () => resolve({ partialSuccess: true });
      }, { once: true });
    }));

    expect(coordinator.cancel("partial-push", "owner-1")).toEqual({ accepted: true, state: "cancelling" });
    expect(coordinator.isRunning("D:\\Repo")).toBe(true);
    await expect(coordinator.run(operationOptions("overlap-after-cancel", "D:\\Repo"), async () => "overlap"))
      .resolves.toEqual({ started: false });

    finishCancellation();
    await expect(operation).resolves.toEqual({ started: true, value: { partialSuccess: true } });
    expect(coordinator.isRunning("D:\\Repo")).toBe(false);
  });

  it("only lets the renderer that owns an operation cancel it", async () => {
    const coordinator = new RepositoryOperationCoordinator();
    let signal!: AbortSignal;
    const operation = coordinator.run(operationOptions("owned", "D:\\Repo", 10_000, "owner-41"), (operationSignal) => {
      signal = operationSignal;
      return new Promise<void>((resolve) => {
        operationSignal.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    expect(coordinator.cancel("owned", "owner-42")).toEqual({ accepted: false, state: "not-owner" });
    expect(signal.aborted).toBe(false);
    expect(coordinator.cancel("owned", "owner-41")).toEqual({ accepted: true, state: "cancelling" });
    await expect(operation).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects after the abort grace when a timed-out operation ignores abort", async () => {
    vi.useFakeTimers();
    const coordinator = new RepositoryOperationCoordinator(25);
    let signal!: AbortSignal;
    const operation = coordinator.run(operationOptions("timeout", "D:\\Repo", 50), (operationSignal) => {
      signal = operationSignal;
      return new Promise<never>(() => undefined);
    });
    const rejected = expect(operation).rejects.toMatchObject({ name: "TimeoutError" });

    await vi.advanceTimersByTimeAsync(75);
    await rejected;
    expect(signal.aborted).toBe(true);
    expect(coordinator.isRunning("D:\\Repo")).toBe(true);
    expect(coordinator.cancel("timeout", "owner-1")).toEqual({ accepted: true, state: "already-cancelling" });
    vi.useRealTimers();
  });

  it("rejects cancellation after the grace while keeping an ignored operation quarantined", async () => {
    vi.useFakeTimers();
    const coordinator = new RepositoryOperationCoordinator(25);
    const operation = coordinator.run(operationOptions("ignored-cancel", "D:\\Repo"), () => new Promise<never>(() => undefined));
    const rejected = expect(operation).rejects.toMatchObject({ name: "AbortError" });

    expect(coordinator.cancel("ignored-cancel", "owner-1")).toEqual({ accepted: true, state: "cancelling" });
    expect(coordinator.cancel("ignored-cancel", "owner-1")).toEqual({ accepted: true, state: "already-cancelling" });
    await vi.advanceTimersByTimeAsync(25);
    await rejected;
    expect(coordinator.isRunning("D:\\Repo")).toBe(true);
    vi.useRealTimers();
  });

  it("observes a late rejection and releases quarantine when the callback settles", async () => {
    vi.useFakeTimers();
    const coordinator = new RepositoryOperationCoordinator(25);
    let rejectUnderlying!: (reason: unknown) => void;
    const operation = coordinator.run(operationOptions("late", "D:\\Repo"), () => new Promise<never>((_resolve, reject) => {
      rejectUnderlying = reject;
    }));
    const rejected = expect(operation).rejects.toMatchObject({ name: "AbortError" });

    coordinator.cancel("late", "owner-1");
    await vi.advanceTimersByTimeAsync(25);
    await rejected;
    expect(coordinator.isRunning("D:\\Repo")).toBe(true);
    await expect(coordinator.run(operationOptions("late", "D:\\Other"), async () => "duplicate")).rejects.toBeInstanceOf(DuplicateRepositoryOperationIdError);

    rejectUnderlying(new Error("late failure"));
    await Promise.resolve();
    await Promise.resolve();
    expect(coordinator.isRunning("D:\\Repo")).toBe(false);
    await expect(coordinator.run(operationOptions("late", "D:\\Repo"), async () => "next")).resolves.toEqual({ started: true, value: "next" });
    vi.useRealTimers();
  });

  it("cancels every operation owned by a lost renderer and releases each scope only after late settlement", async () => {
    vi.useFakeTimers();
    const coordinator = new RepositoryOperationCoordinator(25);
    let finishFirst!: () => void;
    let finishSecond!: () => void;
    let finishOtherOwner!: () => void;
    let firstSignal!: AbortSignal;
    let secondSignal!: AbortSignal;
    let otherOwnerSignal!: AbortSignal;
    const first = coordinator.run(operationOptions("owner-first", "D:\\First", 10_000, "owner-7"), (signal) => {
      firstSignal = signal;
      return new Promise<void>((resolve) => { finishFirst = resolve; });
    });
    const second = coordinator.run(operationOptions("owner-second", "D:\\Second", 10_000, "owner-7"), (signal) => {
      secondSignal = signal;
      return new Promise<void>((resolve) => { finishSecond = resolve; });
    });
    const otherOwner = coordinator.run(operationOptions("other-owner", "D:\\Other", 10_000, "owner-8"), (signal) => {
      otherOwnerSignal = signal;
      return new Promise<void>((resolve) => { finishOtherOwner = resolve; });
    });
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const secondRejected = expect(second).rejects.toMatchObject({ name: "AbortError" });

    coordinator.cancelAll("owner-7");
    expect(firstSignal.aborted).toBe(true);
    expect(secondSignal.aborted).toBe(true);
    expect(otherOwnerSignal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(25);
    await Promise.all([firstRejected, secondRejected]);
    expect(coordinator.isRunning("D:\\First")).toBe(true);
    expect(coordinator.isRunning("D:\\Second")).toBe(true);
    expect(coordinator.isRunning("D:\\Other")).toBe(true);

    finishFirst();
    finishSecond();
    await Promise.resolve();
    await Promise.resolve();
    expect(coordinator.isRunning("D:\\First")).toBe(false);
    expect(coordinator.isRunning("D:\\Second")).toBe(false);
    expect(coordinator.isRunning("D:\\Other")).toBe(true);
    await expect(coordinator.run(operationOptions("after-owner", "D:\\First", 10_000, "owner-9"), async () => "next"))
      .resolves.toEqual({ started: true, value: "next" });

    finishOtherOwner();
    await expect(otherOwner).resolves.toEqual({ started: true, value: undefined });
    vi.useRealTimers();
  });
});

function operationOptions(operationId: string, repoPath: string, timeoutMs = 10_000, ownerId = "owner-1") {
  return { operationId, ownerId, repoPath, timeoutMs };
}
