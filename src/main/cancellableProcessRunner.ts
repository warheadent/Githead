import { AsyncLocalStorage } from "node:async_hooks";
import type { BinaryProcessResult, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";

/** Time for checks and rollbacks after an interrupted operation. They usually take milliseconds. */
const FOLLOW_UP_TIMEOUT_MS = 2 * 60_000;

/** The signal of the operation that the current async call chain belongs to. */
const operationSignal = new AsyncLocalStorage<AbortSignal>();

/**
 * Runs commands that must finish even when the surrounding operation was cancelled or timed out, such as checking
 * whether a commit exists or putting the index back. A new time limit replaces the operation's signal for them.
 */
export function runAfterInterruption<T>(followUp: () => Promise<T>): Promise<T> {
  return operationSignal.run(AbortSignal.timeout(FOLLOW_UP_TIMEOUT_MS), followUp);
}

/** Whether the surrounding operation was cancelled or timed out. Commands it still starts are refused. */
export function isOperationInterrupted(): boolean {
  return operationSignal.getStore()?.aborted === true;
}

export class CancellableProcessRunner implements ProcessRunner {
  constructor(private readonly delegate: ProcessRunner) {}

  runWithSignal<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    return operationSignal.run(signal, operation);
  }

  run(command: string, args: string[], options: ProcessRunOptions = {}): Promise<ProcessResult> {
    return this.delegate.run(command, args, this.withContextSignal(options));
  }

  runBinary(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }): Promise<BinaryProcessResult> {
    if (!this.delegate.runBinary) {
      return Promise.reject(new Error("Binary process output is unavailable."));
    }
    return this.delegate.runBinary(command, args, this.withContextSignal(options));
  }

  private withContextSignal<T extends ProcessRunOptions>(options: T): T {
    const signal = combineAbortSignals(options.signal, operationSignal.getStore());
    return signal ? { ...options, signal } : options;
  }
}

function combineAbortSignals(
  explicit: AbortSignal | undefined,
  contextual: AbortSignal | undefined
): AbortSignal | undefined {
  if (!explicit) return contextual;
  if (!contextual || explicit === contextual) return explicit;
  return AbortSignal.any([explicit, contextual]);
}
