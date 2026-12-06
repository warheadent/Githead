import { AsyncLocalStorage } from "node:async_hooks";
import type { BinaryProcessResult, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";

const backgroundLaneScope = new AsyncLocalStorage<true>();

/** True when the current async call chain is executing inside a background lane. */
export function isInBackgroundProcessLane(): boolean {
  return backgroundLaneScope.getStore() === true;
}

/**
 * Routes commands to a foreground or a background runner. Work started
 * inside {@link runInBackground}, including every command it awaits, uses the
 * background runner; everything else uses the foreground runner.
 *
 * Each runner owns its own process host. On Windows, starting a process can
 * block the starting thread for seconds, so background probes across many
 * repositories (sync status, worktree groups) must not share a thread with
 * interactive reads such as diffs and commit details.
 */
export class LaneProcessRunner implements ProcessRunner {
  constructor(
    private readonly foreground: ProcessRunner,
    private readonly background: ProcessRunner
  ) {}

  runInBackground<T>(operation: () => Promise<T>): Promise<T> {
    return backgroundLaneScope.run(true, operation);
  }

  get isBackground(): boolean {
    return isInBackgroundProcessLane();
  }

  run(command: string, args: string[], options: ProcessRunOptions = {}): Promise<ProcessResult> {
    return this.current().run(command, args, options);
  }

  runBinary(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }): Promise<BinaryProcessResult> {
    const runner = this.current();
    if (!runner.runBinary) {
      return Promise.reject(new Error("Binary process output is unavailable."));
    }
    return runner.runBinary(command, args, options);
  }

  private current(): ProcessRunner {
    return this.isBackground ? this.background : this.foreground;
  }
}
