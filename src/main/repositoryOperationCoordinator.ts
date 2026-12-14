import path from "node:path";
import type { GitOperationStateResult } from "../shared/types";

export type CoordinatedOperationResult<T> =
  | { started: false }
  | { started: true; value: T };

export interface RepositoryOperationOptions {
  operationId: string;
  access?: "exclusive" | "remote-sync" | "actions-config" | "read";
  resolveAccess?: (signal: AbortSignal) => Promise<NonNullable<RepositoryOperationOptions["access"]>>;
  ownerId: string;
  repoPath: string;
  /** Zero disables the deadline; cancellation remains active. */
  timeoutMs: number;
  returnResultAfterAbort?: boolean;
  resolveScopePath?: (signal: AbortSignal) => Promise<string>;
}

export function repositoryOperationOwnerId(
  webContentsId: number,
  processId: number,
  frameId: number
): string {
  return `${webContentsId}:${processId}:${frameId}`;
}

export type RepositoryOperationCancelResult =
  | { accepted: true; state: "cancelling" | "already-cancelling" }
  | { accepted: false; state: "not-found" | "not-owner" };

interface ActiveOperation {
  operationId: string;
  ownerId: string;
  scopeKey: string;
  access: NonNullable<RepositoryOperationOptions["access"]>;
  controller: AbortController;
  timeout?: NodeJS.Timeout;
  state: "running" | "cancelling";
}

type OperationSettlement<T> =
  | { status: "fulfilled"; value: T }
  | { status: "rejected"; reason: unknown };

interface QueuedMaintenance {
  scopeKeys: readonly string[];
  start: () => void;
}

const DEFAULT_ABORT_GRACE_MS = 1_000;
// Maintenance is short, but an exclusive operation never waits on it
// indefinitely. Past this limit the operation runs anyway.
const DEFAULT_MAINTENANCE_WAIT_LIMIT_MS = 30_000;
const OPERATION_SCOPE_BUSY = Symbol("operation-scope-busy");

export class RepositoryOperationCoordinator {
  private readonly activeByScope = new Map<string, Set<ActiveOperation>>();
  private readonly activeById = new Map<string, ActiveOperation>();
  private readonly activeByOwner = new Map<string, Set<ActiveOperation>>();
  private readonly queuedMaintenance = new Set<QueuedMaintenance>();
  private readonly runningMaintenance = new Map<string, Set<Promise<void>>>();

  constructor(
    private readonly abortGraceMs = DEFAULT_ABORT_GRACE_MS,
    private readonly maintenanceWaitLimitMs = DEFAULT_MAINTENANCE_WAIT_LIMIT_MS
  ) {}

  async run<T>(
    options: RepositoryOperationOptions,
    operation: (signal: AbortSignal) => Promise<T>
  ): Promise<CoordinatedOperationResult<T>> {
    validateOperationId(options.operationId);
    if (this.activeById.has(options.operationId)) {
      throw new DuplicateRepositoryOperationIdError(options.operationId);
    }

    const scopeKey = repositoryOperationKey(options.repoPath);
    const access = options.access ?? "exclusive";
    if (this.hasConflict(scopeKey, access)) {
      return { started: false };
    }

    const controller = new AbortController();
    const active: ActiveOperation = {
      operationId: options.operationId,
      ownerId: options.ownerId,
      scopeKey,
      access,
      controller,
      state: "running"
    };
    if (options.timeoutMs !== 0) {
      active.timeout = setTimeout(() => {
        this.requestAbort(active, new DOMException(
          `Operation timed out after ${options.timeoutMs}ms.`,
          "TimeoutError"
        ));
      }, options.timeoutMs);
      active.timeout.unref();
    }
    this.addToScope(active);
    this.activeById.set(options.operationId, active);
    let ownerOperations = this.activeByOwner.get(options.ownerId);
    if (!ownerOperations) {
      ownerOperations = new Set();
      this.activeByOwner.set(options.ownerId, ownerOperations);
    }
    ownerOperations.add(active);

    let resolveAbort!: (reason: unknown) => void;
    const abortRequested = new Promise<unknown>((resolve) => {
      resolveAbort = resolve;
    });
    const onAbort = () => {
      clearTimeout(active.timeout);
      resolveAbort(getAbortReason(controller.signal));
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });

    const resolveScopePath = options.resolveScopePath;
    const resolveAccess = options.resolveAccess;
    let operationPromise: Promise<T | typeof OPERATION_SCOPE_BUSY>;
    try {
      operationPromise = resolveScopePath || resolveAccess
        ? Promise.resolve().then(async () => {
          controller.signal.throwIfAborted();
          if (resolveAccess) {
            active.access = await resolveAccess(controller.signal);
            controller.signal.throwIfAborted();
            if (this.hasConflict(active.scopeKey, active.access, active)) return OPERATION_SCOPE_BUSY;
            // A non-exclusive operation no longer holds back queued maintenance.
            if (active.access !== "exclusive") this.startIdleMaintenance();
          }
          const resolvedScopeKey = resolveScopePath
            ? repositoryOperationKey(await resolveScopePath(controller.signal))
            : active.scopeKey;
          controller.signal.throwIfAborted();
          if (resolvedScopeKey !== active.scopeKey) {
            if (this.hasConflict(resolvedScopeKey, active.access)) {
              return OPERATION_SCOPE_BUSY;
            }
            this.removeFromScope(active);
            active.scopeKey = resolvedScopeKey;
            this.addToScope(active);
            // Leaving the request scope can unblock maintenance queued there.
            this.startIdleMaintenance();
          }
          await this.waitForMaintenance(active, controller.signal);
          return operation(controller.signal);
        })
        : this.hasRunningMaintenance(active)
          ? this.waitForMaintenance(active, controller.signal).then(() => operation(controller.signal))
          : Promise.resolve(operation(controller.signal));
    } catch (error) {
      operationPromise = Promise.reject(error);
    }

    // Convert rejection into data immediately. If cancellation wins the public
    // race, the callback remains observed until it eventually settles and can
    // safely release the quarantined repository key.
    const settlement: Promise<OperationSettlement<T | typeof OPERATION_SCOPE_BUSY>> = operationPromise.then(
      (value): OperationSettlement<T | typeof OPERATION_SCOPE_BUSY> => ({ status: "fulfilled", value }),
      (reason: unknown): OperationSettlement<T | typeof OPERATION_SCOPE_BUSY> => ({ status: "rejected", reason })
    );
    void settlement.then(() => {
      this.release(active);
    });

    const outcome = await Promise.race([
      settlement.then((value) => ({ kind: "settled" as const, value })),
      abortRequested.then((reason) => ({ kind: "aborted" as const, reason }))
    ]);

    if (outcome.kind === "settled") {
      controller.signal.removeEventListener("abort", onAbort);
      if (controller.signal.aborted && !options.returnResultAfterAbort) {
        throw getAbortReason(controller.signal);
      }
      if (outcome.value.status === "rejected") {
        throw outcome.value.reason;
      }
      return outcome.value.value === OPERATION_SCOPE_BUSY
        ? { started: false }
        : { started: true, value: outcome.value.value };
    }

    if (options.returnResultAfterAbort) {
      const completed = await settlement;
      controller.signal.removeEventListener("abort", onAbort);
      if (completed.status === "rejected") {
        throw completed.reason;
      }
      return completed.value === OPERATION_SCOPE_BUSY
        ? { started: false }
        : { started: true, value: completed.value };
    }

    await waitForSettlementOrGrace(settlement, this.abortGraceMs);
    controller.signal.removeEventListener("abort", onAbort);
    throw outcome.reason;
  }

  cancel(operationId: string, ownerId: string): RepositoryOperationCancelResult {
    const operation = this.activeById.get(operationId);
    if (!operation) {
      return { accepted: false, state: "not-found" };
    }
    if (operation.ownerId !== ownerId) {
      return { accepted: false, state: "not-owner" };
    }

    if (operation.state === "cancelling") {
      return { accepted: true, state: "already-cancelling" };
    }

    this.requestAbort(operation, new DOMException("Operation was cancelled.", "AbortError"));
    return { accepted: true, state: "cancelling" };
  }

  getStates(operationIds: string[], ownerId: string): GitOperationStateResult[] {
    return [...new Set(operationIds)].map((operationId) => {
      const operation = this.activeById.get(operationId);
      if (!operation) {
        return { operationId, state: "not-found" };
      }
      if (operation.ownerId !== ownerId) {
        return { operationId, state: "not-owner" };
      }
      return { operationId, state: operation.state };
    });
  }

  cancelAll(ownerId: string): void {
    for (const operation of this.activeByOwner.get(ownerId) ?? []) {
      this.requestAbort(operation, new DOMException("Operation owner was released.", "AbortError"));
    }
  }

  isRunning(repoPath: string): boolean {
    return this.activeByScope.has(repositoryOperationKey(repoPath));
  }

  /**
   * Runs low-priority background work that writes repository state Git
   * operations also lock, such as an index stat refresh. The task starts once
   * no exclusive operation holds any of the scopes. Exclusive operations that
   * start while it runs wait for it, up to a limit, before their callback
   * runs, so the task never contends with Githead's own Git commands. Task
   * failures are swallowed: maintenance must never fail an operation.
   */
  runMaintenance(scopePaths: readonly string[], task: () => Promise<void>): Promise<void> {
    const scopeKeys = [...new Set(scopePaths.map(repositoryOperationKey))];
    return new Promise((resolve) => {
      this.queuedMaintenance.add({
        scopeKeys,
        start: () => {
          const running = Promise.resolve().then(task).catch(() => undefined);
          for (const key of scopeKeys) {
            const tasks = this.runningMaintenance.get(key) ?? new Set<Promise<void>>();
            tasks.add(running);
            this.runningMaintenance.set(key, tasks);
          }
          void running.then(() => {
            for (const key of scopeKeys) {
              const tasks = this.runningMaintenance.get(key);
              tasks?.delete(running);
              if (tasks?.size === 0) this.runningMaintenance.delete(key);
            }
            resolve();
          });
        }
      });
      this.startIdleMaintenance();
    });
  }

  private startIdleMaintenance(): void {
    for (const queued of this.queuedMaintenance) {
      if (queued.scopeKeys.some((key) => this.hasExclusiveOperation(key))) continue;
      this.queuedMaintenance.delete(queued);
      queued.start();
    }
  }

  private hasExclusiveOperation(scopeKey: string): boolean {
    for (const active of this.activeByScope.get(scopeKey) ?? []) {
      if (active.access === "exclusive") return true;
    }
    return false;
  }

  private hasRunningMaintenance(active: ActiveOperation): boolean {
    return active.access === "exclusive" && this.runningMaintenance.has(active.scopeKey);
  }

  private async waitForMaintenance(active: ActiveOperation, signal: AbortSignal): Promise<void> {
    if (!this.hasRunningMaintenance(active)) return;
    const running = [...this.runningMaintenance.get(active.scopeKey) ?? []];
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    try {
      await Promise.race([
        Promise.all(running),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, this.maintenanceWaitLimitMs);
          timer.unref();
        }),
        new Promise<void>((resolve) => {
          onAbort = resolve;
          signal.addEventListener("abort", onAbort, { once: true });
        })
      ]);
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    signal.throwIfAborted();
  }

  private hasConflict(scopeKey: string, access: ActiveOperation["access"], self?: ActiveOperation): boolean {
    return [...this.activeByScope.get(scopeKey) ?? []].some((active) => {
      if (active === self) return false;
      if (access === "read" || active.access === "read") return false;
      return !((access === "actions-config" && active.access === "remote-sync")
        || (access === "remote-sync" && active.access === "actions-config"));
    });
  }

  private addToScope(active: ActiveOperation): void {
    const operations = this.activeByScope.get(active.scopeKey) ?? new Set<ActiveOperation>();
    operations.add(active);
    this.activeByScope.set(active.scopeKey, operations);
  }

  private removeFromScope(active: ActiveOperation): void {
    const operations = this.activeByScope.get(active.scopeKey);
    operations?.delete(active);
    if (operations?.size === 0) this.activeByScope.delete(active.scopeKey);
  }

  private requestAbort(active: ActiveOperation, reason: DOMException): void {
    if (active.state === "cancelling") {
      return;
    }
    active.state = "cancelling";
    active.controller.abort(reason);
  }

  private release(active: ActiveOperation): void {
    if (active.timeout) {
      clearTimeout(active.timeout);
    }
    this.removeFromScope(active);
    if (this.queuedMaintenance.size > 0) this.startIdleMaintenance();
    if (this.activeById.get(active.operationId) === active) {
      this.activeById.delete(active.operationId);
    }
    const ownerOperations = this.activeByOwner.get(active.ownerId);
    ownerOperations?.delete(active);
    if (ownerOperations?.size === 0) {
      this.activeByOwner.delete(active.ownerId);
    }
  }
}

export class DuplicateRepositoryOperationIdError extends Error {
  constructor(readonly operationId: string) {
    super(`Repository operation ID is already active: ${operationId}`);
    this.name = "DuplicateRepositoryOperationIdError";
  }
}

function getAbortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("Operation was cancelled.", "AbortError");
}

function waitForSettlementOrGrace(settlement: Promise<unknown>, graceMs: number): Promise<void> {
  if (graceMs <= 0) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let finished = false;
    const finish = () => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, graceMs);
    timer.unref();
    void settlement.then(finish);
  });
}

function validateOperationId(operationId: string): void {
  if (!operationId.trim()) {
    throw new TypeError("Repository operation ID is required.");
  }
}

export function repositoryOperationKey(repoPath: string): string {
  const normalized = path.resolve(repoPath.trim() || ".");
  return process.platform === "win32" ? normalized.toLocaleLowerCase() : normalized;
}
