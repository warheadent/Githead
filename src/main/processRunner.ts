import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createWriteStream, type WriteStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";

export interface ProcessOutput { stream: "stdout" | "stderr"; text: string }
export interface ProcessInput { write(data: string | Buffer): boolean; end(data?: string | Buffer): void }
export type ProcessTerminationReason = "aborted" | "timedOut" | "outputLimit" | "spawnFailed" | "exited";
/**
 * What happens when a text stream exceeds `maxOutputBytes`. "error" stops the command. "truncate" keeps the
 * start and stops delivering output. "tail" delivers all output through `onOutput` and keeps only the end.
 */
export type ProcessOutputMode = "error" | "truncate" | "tail";
export interface ProcessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  error?: string;
  terminationReason?: ProcessTerminationReason;
  /** The system error code, such as ENOENT, when the process could not be started. */
  spawnErrorCode?: string;
  exceededLimit?: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  outputLimitStream?: "stdout" | "stderr";
}
export interface ProcessRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string | Buffer;
  onInputReady?: (input: ProcessInput) => void;
  /** Zero disables the deadline; cancellation remains active. */
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (output: ProcessOutput) => void;
  stdoutFilePath?: string;
  /**
   * Deliver stdout only through `onOutput`. The result's stdout is empty and
   * `maxOutputBytes` does not apply to stdout, so callers can parse output of
   * any size incrementally without buffering it.
   */
  streamStdout?: boolean;
  maxOutputBytes?: number;
  /** A best-effort command whose failure is expected and harmless; it is not reported as an operational failure. */
  bestEffort?: boolean;
  outputMode?: ProcessOutputMode;
  truncatedMarker?: string;
}
export interface BinaryProcessResult {
  exitCode: number;
  stdout: Uint8Array;
  stderr: string;
  error?: string;
  exceededLimit?: boolean;
  stderrTruncated?: boolean;
  outputLimitStream?: "stdout" | "stderr";
  terminationReason?: ProcessTerminationReason;
  spawnErrorCode?: string;
}
export interface ProcessRunner {
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult>;
  runBinary?(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }): Promise<BinaryProcessResult>;
}

const DEFAULT_PROCESS_CLOSE_GRACE_MS = 1_000;
const DEFAULT_PROCESS_TERMINATION_GRACE_MS = 1_000;
export const DEFAULT_PROCESS_TIMEOUT_MS = 60_000;
export const DEFAULT_PROCESS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/**
 * How long taskkill may take before only the direct child is killed. Keep this generous: a busy machine can
 * need seconds, and killing the direct child first loses the only link to the rest of the tree.
 */
const WINDOWS_TASKKILL_MINIMUM_WAIT_MS = 10_000;
/** taskkill's exit code when the process had already ended. */
const WINDOWS_TASKKILL_NOT_FOUND = 128;
const STDOUT_DRAIN_ERROR = "Command exited before stdout reached EOF and the output file finished draining.";

interface TextWriteResult {
  text: string;
  exceeded: boolean;
  observedBytes: number;
}

class BoundedTextOutput {
  private readonly decoder = new StringDecoder("utf8");
  private readonly parts: string[] = [];
  private acceptedBytes = 0;
  private observedBytes = 0;
  private ended = false;
  private markerWritten = false;
  truncated = false;

  constructor(
    private readonly maxBytes: number | undefined,
    private readonly mode: ProcessOutputMode,
    private readonly truncatedMarker: string,
    private readonly retain = true
  ) {}

  write(chunk: Buffer): TextWriteResult {
    if (this.ended) return { text: "", exceeded: false, observedBytes: this.observedBytes };
    this.observedBytes += chunk.length;
    if (this.truncated) return { text: "", exceeded: false, observedBytes: this.observedBytes };

    const remainingBytes = this.maxBytes === undefined
      ? chunk.length
      : Math.max(0, this.maxBytes - this.acceptedBytes);
    const acceptedChunk = remainingBytes >= chunk.length ? chunk : chunk.subarray(0, remainingBytes);
    this.acceptedBytes += acceptedChunk.length;
    let text = acceptedChunk.length > 0 ? this.decoder.write(acceptedChunk) : "";
    const exceeded = acceptedChunk.length < chunk.length;
    if (exceeded) {
      this.truncated = true;
      if (this.mode === "truncate" && !this.markerWritten) {
        this.markerWritten = true;
        text += this.truncatedMarker;
      }
    }
    if (this.retain && text) this.parts.push(text);
    return { text, exceeded, observedBytes: this.observedBytes };
  }

  end(): string {
    if (this.ended) return "";
    this.ended = true;
    // Do not flush an incomplete UTF-8 sequence after truncation. Flushing it
    // would add a replacement character that was not present in the command.
    const text = this.truncated ? "" : this.decoder.end();
    if (this.retain && text) this.parts.push(text);
    return text;
  }

  value(): string {
    return this.parts.join("");
  }
}

/** Passes all text through and retains only the last `maxBytes`, however much the command prints. */
class TailTextOutput {
  private readonly decoder = new StringDecoder("utf8");
  /** Holds up to twice the limit, so old bytes are discarded in bulk instead of on every write. */
  private buffer: Buffer | undefined;
  private length = 0;
  private observedBytes = 0;
  private ended = false;

  constructor(private readonly maxBytes: number, private readonly truncatedMarker: string) {}

  get truncated(): boolean {
    return this.observedBytes > this.maxBytes;
  }

  write(chunk: Buffer): TextWriteResult {
    if (this.ended) return { text: "", exceeded: false, observedBytes: this.observedBytes };
    this.observedBytes += chunk.length;
    this.retain(chunk);
    return { text: this.decoder.write(chunk), exceeded: false, observedBytes: this.observedBytes };
  }

  end(): string {
    if (this.ended) return "";
    this.ended = true;
    return this.decoder.end();
  }

  value(): string {
    if (!this.buffer) return "";
    let start = Math.max(0, this.length - this.maxBytes);
    if (!this.truncated) return this.buffer.toString("utf8", start, this.length);
    // Do not start inside a UTF-8 character whose first bytes were discarded.
    for (let skipped = 0; skipped < 3 && start < this.length && (this.buffer[start]! & 0xc0) === 0x80; skipped += 1) start += 1;
    return this.truncatedMarker + this.buffer.toString("utf8", start, this.length);
  }

  private retain(chunk: Buffer): void {
    this.buffer ??= Buffer.allocUnsafe(this.maxBytes * 2);
    const tail = chunk.length > this.maxBytes ? chunk.subarray(chunk.length - this.maxBytes) : chunk;
    if (this.length + tail.length > this.buffer.length) {
      const kept = Math.min(this.length, this.maxBytes - tail.length);
      this.buffer.copyWithin(0, this.length - kept, this.length);
      this.length = kept;
    }
    tail.copy(this.buffer, this.length);
    this.length += tail.length;
  }
}

function normalizedOutputLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_PROCESS_MAX_OUTPUT_BYTES;
  if (!Number.isFinite(value) || value < 0) return DEFAULT_PROCESS_MAX_OUTPUT_BYTES;
  return Math.floor(value);
}

function hasExited(child: ChildProcessWithoutNullStreams): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

interface ProcessTreeTermination {
  /** Resolves to false when descendants of the direct child may still be running. */
  completion: Promise<boolean>;
  cancel: () => void;
}

function completedTermination(): ProcessTreeTermination {
  return { completion: Promise.resolve(true), cancel: () => {} };
}

function terminateWindowsProcessTree(
  child: ChildProcessWithoutNullStreams,
  processId: number,
  terminationGraceMs: number
): ProcessTreeTermination {
  let cancelled = false;
  let settled = false;
  let deadline: NodeJS.Timeout | undefined;
  let resolveCompletion: (treeEnded: boolean) => void = () => {};
  const completion = new Promise<boolean>((resolve) => { resolveCompletion = resolve; });
  const finish = (treeEnded: boolean) => {
    if (settled) return;
    settled = true;
    if (deadline) clearTimeout(deadline);
    resolveCompletion(treeEnded);
  };
  const killChildDirectly = () => {
    if (cancelled || hasExited(child)) return;
    try {
      child.kill();
    } catch {
      // The child may have exited between the state check and the kill request.
    }
  };

  try {
    const killer = spawn("taskkill", ["/pid", String(processId), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    killer.once("error", () => {
      killChildDirectly();
      finish(false);
    });
    killer.once("close", (code) => {
      if (code !== 0) killChildDirectly();
      finish(code === 0 || code === WINDOWS_TASKKILL_NOT_FOUND);
    });
    deadline = setTimeout(() => {
      killChildDirectly();
      try {
        killer.kill();
      } catch {
        // The taskkill helper may already have exited.
      }
      finish(false);
    }, Math.max(terminationGraceMs, WINDOWS_TASKKILL_MINIMUM_WAIT_MS));
  } catch {
    killChildDirectly();
    finish(false);
  }

  return {
    completion,
    cancel: () => {
      cancelled = true;
      finish(false);
    }
  };
}

function systemErrorCode(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function isProcessGroupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function signalProcessGroup(processGroupId: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-processGroupId, signal);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function terminatePosixProcessTree(
  child: ChildProcessWithoutNullStreams,
  processGroupId: number,
  terminationGraceMs: number
): ProcessTreeTermination {
  let cancelled = false;
  let settled = false;
  let escalationTimer: NodeJS.Timeout | undefined;
  let pollTimer: NodeJS.Timeout | undefined;
  let resolveCompletion: (treeEnded: boolean) => void = () => {};
  const completion = new Promise<boolean>((resolve) => { resolveCompletion = resolve; });
  const finish = () => {
    if (settled) return;
    settled = true;
    if (escalationTimer) clearTimeout(escalationTimer);
    if (pollTimer) clearTimeout(pollTimer);
    resolveCompletion(true);
  };
  const killDirectChild = (signal: NodeJS.Signals) => {
    if (cancelled || hasExited(child)) return;
    try {
      child.kill(signal);
    } catch {
      // The direct child may have exited between the state check and signal.
    }
  };
  const signalTree = (signal: NodeJS.Signals) => {
    if (cancelled) return;
    if (!signalProcessGroup(processGroupId, signal)) killDirectChild(signal);
  };
  const pollIntervalMs = Math.max(5, Math.min(25, Math.floor(terminationGraceMs / 4) || 5));
  const pollForExit = () => {
    if (cancelled || settled) return;
    if (!isProcessGroupAlive(processGroupId)) {
      finish();
      return;
    }
    pollTimer = setTimeout(pollForExit, pollIntervalMs);
  };

  signalTree("SIGTERM");
  escalationTimer = setTimeout(() => signalTree("SIGKILL"), terminationGraceMs);
  pollForExit();

  return {
    completion,
    cancel: () => {
      cancelled = true;
      finish();
    }
  };
}

function terminateProcessTree(child: ChildProcessWithoutNullStreams, terminationGraceMs: number): ProcessTreeTermination {
  if (!child.pid) return completedTermination();
  return process.platform === "win32"
    ? terminateWindowsProcessTree(child, child.pid, terminationGraceMs)
    : terminatePosixProcessTree(child, child.pid, terminationGraceMs);
}

export class NodeProcessRunner implements ProcessRunner {
  constructor(
    private readonly processCloseGraceMs = DEFAULT_PROCESS_CLOSE_GRACE_MS,
    private readonly processTerminationGraceMs = DEFAULT_PROCESS_TERMINATION_GRACE_MS
  ) {}

  run(command: string, args: string[], options: ProcessRunOptions = {}): Promise<ProcessResult> {
    return this.execute(command, args, options, undefined) as Promise<ProcessResult>;
  }

  runBinary(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }): Promise<BinaryProcessResult> {
    return this.execute(command, args, options, options.maxBytes) as Promise<BinaryProcessResult>;
  }

  private execute(command: string, args: string[], options: ProcessRunOptions, maxBytes: number | undefined): Promise<ProcessResult | BinaryProcessResult> {
    const binary = maxBytes !== undefined;
    const empty = binary ? new Uint8Array() : "";
    const timeoutMs = options.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS;
    const textOutputLimit = normalizedOutputLimit(options.maxOutputBytes);
    const outputMode = options.outputMode ?? "error";
    const truncatedMarker = options.truncatedMarker ?? "";
    if (options.signal?.aborted) {
      const abortReason = options.signal.reason;
      const timedOut = abortReason instanceof Error && abortReason.name === "TimeoutError";
      return Promise.resolve({
        exitCode: -1,
        stdout: empty,
        stderr: "",
        error: timedOut && abortReason instanceof Error ? abortReason.message : timedOut ? "Command timed out." : "Command was cancelled.",
        terminationReason: timedOut ? "timedOut" : "aborted",
        exceededLimit: false,
        ...(!binary ? { stdoutTruncated: false, stderrTruncated: false } : {})
      } as ProcessResult | BinaryProcessResult);
    }
    return new Promise<ProcessResult | BinaryProcessResult>((resolve) => {
      const stdout: Buffer[] = [];
      const retainStdout = options.stdoutFilePath === undefined && !options.streamStdout;
      const stdoutText = binary
        ? undefined
        : outputMode === "tail" && retainStdout
          ? new TailTextOutput(textOutputLimit, truncatedMarker)
          : new BoundedTextOutput(
            retainStdout ? textOutputLimit : undefined,
            outputMode,
            truncatedMarker,
            retainStdout
          );
      const stderrText = outputMode === "tail"
        ? new TailTextOutput(textOutputLimit, truncatedMarker)
        : new BoundedTextOutput(textOutputLimit, outputMode, truncatedMarker);
      let stdoutLength = 0;
      let exceededLimit = false;
      let outputLimitStream: "stdout" | "stderr" | undefined;
      let requested: "aborted" | "timedOut" | "outputLimit" | null = null;
      let requestedError: string | undefined;
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      let closeTimer: NodeJS.Timeout | undefined;
      let cancelTermination: (() => void) | undefined;
      let terminationStarted = false;
      let processTreeTerminationDone = true;
      let processTreeEnded = true;
      let child: ChildProcessWithoutNullStreams;
      let outputSink: WriteStream | undefined;
      let outputSinkFinished = options.stdoutFilePath === undefined;
      let outputSinkClosed = options.stdoutFilePath === undefined;
      let outputSinkError: string | undefined;
      let inputError: string | undefined;
      let spawnErrorCode: string | undefined;
      let inputClosed = false;
      let stdoutEnded = options.stdoutFilePath === undefined;
      let processDrainDone = false;
      let frozenOutcome: { code: number; error?: string; reason: ProcessTerminationReason } | undefined;
      let acceptingTerminationRequests = true;
      const emitOutput = (stream: "stdout" | "stderr", text: string) => {
        if (!binary && text) options.onOutput?.({ stream, text });
      };
      const finishTextOutput = (stream: "stdout" | "stderr") => {
        const text = stream === "stdout" ? stdoutText?.end() ?? "" : stderrText.end();
        emitOutput(stream, text);
      };
      const output = (): string | Uint8Array => binary ? Buffer.concat(stdout) : stdoutText?.value() ?? "";
      const stopAcceptingTerminationRequests = () => {
        if (!acceptingTerminationRequests) return;
        acceptingTerminationRequests = false;
        if (timer) clearTimeout(timer);
        timer = undefined;
        options.signal?.removeEventListener("abort", onAbort);
      };
      const cleanup = () => {
        stopAcceptingTerminationRequests();
        if (closeTimer) clearTimeout(closeTimer);
        cancelTermination?.();
      };
      const finish = (code: number, error?: string, reason: ProcessTerminationReason = "exited") => {
        if (settled) return;
        settled = true;
        finishTextOutput("stdout");
        finishTextOutput("stderr");
        cleanup();
        resolve({
          exitCode: code,
          stdout: output(),
          stderr: stderrText.value(),
          ...(error ? { error } : {}),
          terminationReason: reason,
          ...(reason === "spawnFailed" && spawnErrorCode ? { spawnErrorCode } : {}),
          exceededLimit,
          ...(!binary ? {
            stdoutTruncated: stdoutText?.truncated ?? false,
            stderrTruncated: stderrText.truncated
          } : {
            stderrTruncated: stderrText.truncated
          }),
          ...(outputLimitStream ? { outputLimitStream } : {})
        } as ProcessResult | BinaryProcessResult);
      };
      const freezeOutcome = (code: number | null, reasonOverride?: ProcessTerminationReason, errorOverride?: string) => {
        if (frozenOutcome) return;
        const reason = requested ?? "exited";
        const error = requestedError ?? (reason === "timedOut" ? "Command timed out." : reason === "aborted" ? "Command was cancelled." : undefined);
        const frozenError = errorOverride ?? error;
        frozenOutcome = {
          code: reason === "outputLimit" ? -1 : code ?? -1,
          ...(frozenError ? { error: frozenError } : {}),
          reason: reasonOverride ?? reason
        };
        stopAcceptingTerminationRequests();
      };
      const outputDrainDone = () => options.stdoutFilePath === undefined || (
        outputSinkError
          ? outputSink === undefined || outputSinkClosed
          : stdoutEnded && outputSinkFinished
      );
      const maybeFinish = () => {
        if (!frozenOutcome || !processDrainDone || !inputClosed || !processTreeTerminationDone || !outputDrainDone()) return;
        const error = outputSinkError ?? inputError ?? frozenOutcome.error;
        finish(outputSinkError || inputError ? -1 : frozenOutcome.code, error, frozenOutcome.reason);
      };
      const endOutputSink = () => {
        if (!outputSink || outputSinkFinished || outputSink.writableEnded) return;
        outputSink.end();
      };
      const finishProcessDrain = () => {
        if (processDrainDone) return;
        processDrainDone = true;
        maybeFinish();
      };
      const failOutputDrain = () => {
        if (options.stdoutFilePath === undefined || outputDrainDone()) return;
        outputSinkError ??= STDOUT_DRAIN_ERROR;
        child.stdout.unpipe(outputSink);
        if (outputSink && !outputSinkClosed) outputSink.destroy();
      };
      const startCloseGrace = () => {
        if (settled || processDrainDone || closeTimer || !processTreeTerminationDone) return;
        if (!processTreeEnded) {
          // Only the direct child is known to have ended. On Windows that can be
          // Git's launcher, with the real Git and its hook still changing the
          // repository. They hold our pipes open, so wait for `close` instead.
          child.stdout.resume();
          return;
        }
        // Node's `close` event waits for every inherited stdio handle to close. A
        // detached helper can keep those handles alive after the command itself
        // has exited, leaving the operation and its Cancel button stuck forever.
        // Give buffered output a short drain window, then close our pipe handles
        // and settle from the confirmed process exit. File-backed stdout is only
        // successful after EOF and the sink's `finish`; expiry is a hard error so
        // callers never accept a potentially truncated file.
        closeTimer = setTimeout(() => {
          failOutputDrain();
          child.stdout.unpipe(outputSink);
          child.stdout.destroy();
          child.stderr.destroy();
          finishProcessDrain();
        }, this.processCloseGraceMs);
        closeTimer.unref();
      };
      const requestProcessTermination = () => {
        if (terminationStarted || frozenOutcome) return;
        if (hasExited(child)) {
          freezeOutcome(child.exitCode);
          return;
        }
        terminationStarted = true;
        processTreeTerminationDone = false;
        const termination = terminateProcessTree(child, this.processTerminationGraceMs);
        cancelTermination = termination.cancel;
        void termination.completion.then((treeEnded) => {
          processTreeTerminationDone = true;
          processTreeEnded = treeEnded;
          if (frozenOutcome) startCloseGrace();
          maybeFinish();
        });
      };
      const stop = (reason: "aborted" | "timedOut", error?: string) => {
        if (requested || frozenOutcome) return;
        if (hasExited(child)) {
          freezeOutcome(child.exitCode);
          return;
        }
        requested = reason;
        requestedError = error;
        requestProcessTermination();
      };
      const stopForOutputLimit = (stream: "stdout" | "stderr", observedBytes: number, limit: number) => {
        if (requested && requested !== "outputLimit") return;
        exceededLimit = true;
        outputLimitStream ??= stream;
        const error = `Command ${stream} exceeded the ${limit} byte output limit after producing at least ${observedBytes} bytes.`;
        if (!requested) {
          requested = "outputLimit";
          requestedError = error;
        }
        // Output can drain after the process exit event. Keep a late limit
        // observation from being reported as a successful command.
        if (frozenOutcome?.reason === "exited") {
          frozenOutcome = { code: -1, error, reason: "outputLimit" };
        }
        requestProcessTermination();
      };
      const onAbort = () => {
        const abortReason = options.signal?.reason;
        const timedOut = abortReason instanceof Error && abortReason.name === "TimeoutError";
        stop(timedOut ? "timedOut" : "aborted", timedOut && abortReason instanceof Error ? abortReason.message : undefined);
      };
      try {
        child = spawn(command, args, {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          windowsHide: true,
          detached: process.platform !== "win32"
        });
      } catch (error) {
        spawnErrorCode = systemErrorCode(error);
        finish(-1, error instanceof Error ? error.message : "Unable to start command.", "spawnFailed"); return;
      }
      // A pending write can fail asynchronously, even after process exit or
      // cancellation has settled. Keep this listener for the stream's lifetime;
      // ChildProcess's error event does not handle errors from its stdin.
      child.stdin.on("error", (error) => {
        if (settled || requested || frozenOutcome?.reason === "spawnFailed") return;
        inputError ??= `Command stdin failed: ${error.message}`;
        stopAcceptingTerminationRequests();
        requestProcessTermination();
        maybeFinish();
      });
      // ChildProcess's close event waits for stdout and stderr, but not stdin.
      // Wait for stdin too so a late write failure cannot turn into success.
      child.stdin.once("close", () => {
        inputClosed = true;
        maybeFinish();
      });
      if (options.stdoutFilePath !== undefined) {
        try {
          outputSink = createWriteStream(options.stdoutFilePath);
        } catch (error) {
          outputSinkClosed = true;
          outputSinkError = error instanceof Error ? error.message : "Unable to open stdout output file.";
          requestProcessTermination();
        }
        if (outputSink) {
          outputSink.once("finish", () => {
            outputSinkFinished = true;
            maybeFinish();
          });
          outputSink.once("error", (error) => {
            outputSinkError ??= error.message;
            requestProcessTermination();
            maybeFinish();
          });
          outputSink.once("close", () => {
            outputSinkClosed = true;
            maybeFinish();
          });
          child.stdout.pipe(outputSink);
        }
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      // The signal can become aborted after the pre-spawn check but before the
      // listener above is installed. Re-check after subscribing so that either
      // the event or this state check observes every cancellation request.
      if (options.signal?.aborted) onAbort();
      if (timeoutMs !== 0) {
        timer = setTimeout(() => stop("timedOut", `Command timed out after ${timeoutMs}ms.`), timeoutMs);
      }
      child.stdout.on("data", (chunk: Buffer) => {
        if (settled) return;
        if (binary) {
          if (exceededLimit) return;
          stdoutLength += chunk.length;
          if (maxBytes !== undefined && stdoutLength > maxBytes) {
            stdout.length = 0;
            stopForOutputLimit("stdout", stdoutLength, maxBytes);
            return;
          }
          if (options.stdoutFilePath === undefined) stdout.push(chunk);
          return;
        }
        const written = stdoutText?.write(chunk);
        if (!written) return;
        emitOutput("stdout", written.text);
        if (written.exceeded && outputMode === "error") {
          stopForOutputLimit("stdout", written.observedBytes, textOutputLimit);
        }
      });
      child.stdout.once("end", () => {
        finishTextOutput("stdout");
        stdoutEnded = true;
        maybeFinish();
      });
      child.stderr.on("data", (chunk: Buffer) => {
        if (settled) return;
        const written = stderrText.write(chunk);
        emitOutput("stderr", written.text);
        if (written.exceeded && outputMode === "error") {
          stopForOutputLimit("stderr", written.observedBytes, textOutputLimit);
        }
      });
      child.stderr.once("end", () => finishTextOutput("stderr"));
      child.on("error", (error) => {
        if (child.pid && !hasExited(child)) return;
        spawnErrorCode ??= systemErrorCode(error);
        freezeOutcome(-1, "spawnFailed", error.message);
        stdoutEnded = true;
        processDrainDone = true;
        endOutputSink();
        maybeFinish();
      });
      child.on("exit", (code) => {
        if (settled) return;
        freezeOutcome(code);
        startCloseGrace();
      });
      child.on("close", (code) => {
        freezeOutcome(code);
        finishProcessDrain();
      });
      const canWriteInput = () => !settled && !requested && !frozenOutcome && !inputError
        && !child.stdin.destroyed && !child.stdin.writableEnded;
      if (options.onInputReady) {
        try {
          options.onInputReady({
            write: (data) => canWriteInput() && child.stdin.write(data),
            end: (data) => { if (canWriteInput()) child.stdin.end(data); }
          });
        } catch (error) {
          stop("aborted", error instanceof Error ? error.message : "Unable to write process input.");
        }
      } else if (canWriteInput()) {
        child.stdin.end(options.stdin);
      }
    });
  }
}
