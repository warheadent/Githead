import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import v8 from "node:v8";
import { describe, expect, it, vi } from "vite-plus/test";
import { AiCliStatusService } from "./aiCliStatusService";
import { AiSettingsService } from "./aiSettingsService";
import { serveProcessRunner, type ProcessHostRequest, type ProcessHostResponse } from "./processHostProtocol";
import type { ProcessInput, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { LaneProcessRunner } from "./laneProcessRunner";
import { UtilityProcessRunner, type ProcessHostConnection } from "./utilityProcessRunner";

function cloneHostMessage<T>(message: T): T {
  // Electron's utilityProcess.postMessage rejects V8 host objects such as
  // process.env, while Node's structuredClone accepts them. Run v8.serialize
  // first so tests enforce the same constraint as Electron.
  v8.serialize(message);
  return structuredClone(message);
}

interface FakeHost {
  connection: ProcessHostConnection;
  exit(): void;
}

/** Connects a runner to `serveProcessRunner` through cloned, asynchronous messages, as Electron does. */
function createFakeHost(runner: ProcessRunner): FakeHost {
  const toHost: Array<(message: ProcessHostRequest) => void> = [];
  const toMain: Array<(message: ProcessHostResponse) => void> = [];
  const exitListeners: Array<() => void> = [];
  let exited = false;
  serveProcessRunner({
    postMessage: (message) => {
      const copy = cloneHostMessage(message);
      queueMicrotask(() => { if (!exited) toMain.forEach((listener) => listener(copy)); });
    },
    onMessage: (listener) => { toHost.push(listener); }
  }, runner);
  return {
    connection: {
      postMessage: (message) => {
        if (exited) throw new Error("Host exited.");
        const copy = cloneHostMessage(message);
        queueMicrotask(() => toHost.forEach((listener) => listener(copy)));
      },
      onMessage: (listener) => { toMain.push(listener); },
      onExit: (listener) => { exitListeners.push(listener); }
    },
    exit: () => {
      exited = true;
      exitListeners.forEach((listener) => listener());
    }
  };
}

function unusedFallback(): ProcessRunner {
  return {
    run: vi.fn().mockRejectedValue(new Error("The fallback runner must not be used.")),
    runBinary: vi.fn().mockRejectedValue(new Error("The fallback runner must not be used."))
  };
}

describe("UtilityProcessRunner", () => {
  it("runs commands in the host and forwards their output and result", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn(async (_command: string, _args: string[], options?: ProcessRunOptions) => {
        options?.onOutput?.({ stream: "stdout", text: "line\n" });
        return { exitCode: 0, stdout: "line\n", stderr: "", terminationReason: "exited" as const };
      })
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());
    const onOutput = vi.fn();

    const result = await runner.run("git", ["status"], { cwd: "D:\\Repo", env: { PATH: "C:\\Git" }, onOutput });

    expect(result).toEqual({ exitCode: 0, stdout: "line\n", stderr: "", terminationReason: "exited" });
    expect(onOutput).toHaveBeenCalledWith({ stream: "stdout", text: "line\n" });
    expect(hostRunner.run).toHaveBeenCalledWith("git", ["status"], expect.objectContaining({
      cwd: "D:\\Repo",
      env: { PATH: "C:\\Git" },
      signal: expect.any(AbortSignal)
    }));
  });

  it("starts one host for concurrent commands", async () => {
    const hostRunner: ProcessRunner = { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" }) };
    const createHost = vi.fn(async () => createFakeHost(hostRunner).connection);
    const runner = new UtilityProcessRunner(createHost, unusedFallback());

    runner.start();
    await Promise.all([runner.run("git", ["a"]), runner.run("git", ["b"]), runner.run("git", ["c"])]);

    expect(createHost).toHaveBeenCalledTimes(1);
    expect(hostRunner.run).toHaveBeenCalledTimes(3);
  });

  it("returns binary stdout as a Buffer", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn(),
      runBinary: vi.fn().mockResolvedValue({ exitCode: 0, stdout: Buffer.from([0x89, 0x50, 0x4e, 0x47]), stderr: "" })
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());

    const result = await runner.runBinary("git", ["show", "HEAD:image.png"], { maxBytes: 16 });

    expect(Buffer.isBuffer(result.stdout)).toBe(true);
    expect(Buffer.from(result.stdout).toString("hex")).toBe("89504e47");
    expect(hostRunner.runBinary).toHaveBeenCalledWith("git", ["show", "HEAD:image.png"], expect.objectContaining({ maxBytes: 16 }));
  });

  it("forwards cancellation with the abort reason name", async () => {
    let hostSignal: AbortSignal | undefined;
    const hostRunner: ProcessRunner = {
      run: vi.fn((_command: string, _args: string[], options?: ProcessRunOptions) => new Promise<ProcessResult>((resolve) => {
        hostSignal = options?.signal;
        options?.signal?.addEventListener("abort", () => resolve({ exitCode: -1, stdout: "", stderr: "", terminationReason: "timedOut" }));
      }))
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());
    const controller = new AbortController();

    const execution = runner.run("git", ["fetch"], { signal: controller.signal });
    await vi.waitFor(() => expect(hostSignal).toBeDefined());
    controller.abort(new DOMException("Fetch exceeded its deadline.", "TimeoutError"));

    await expect(execution).resolves.toMatchObject({ terminationReason: "timedOut" });
    expect(hostSignal?.reason).toMatchObject({ name: "TimeoutError", message: "Fetch exceeded its deadline." });
  });

  it("passes an already aborted signal to the host before the command starts", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn(async (_command: string, _args: string[], options?: ProcessRunOptions) => ({
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: options?.signal?.aborted ? "Command was cancelled." : "Not cancelled.",
        terminationReason: "aborted" as const
      }))
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());
    const controller = new AbortController();
    controller.abort();

    await expect(runner.run("git", ["status"], { signal: controller.signal })).resolves.toMatchObject({ error: "Command was cancelled." });
  });

  it("forwards standard input written after the host reports it ready", async () => {
    const written: string[] = [];
    const hostRunner: ProcessRunner = {
      run: vi.fn((_command: string, _args: string[], options?: ProcessRunOptions) => new Promise<ProcessResult>((resolve) => {
        const input: ProcessInput = {
          write: (data) => { written.push(String(data)); return true; },
          end: (data) => {
            if (data !== undefined) written.push(String(data));
            resolve({ exitCode: 0, stdout: "", stderr: "" });
          }
        };
        options?.onInputReady?.(input);
      }))
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());

    await runner.run("codex", ["app-server"], {
      onInputReady: (input) => {
        input.write("{\"id\":1}\n");
        input.end("bye\n");
      }
    });

    expect(written).toEqual(["{\"id\":1}\n", "bye\n"]);
  });

  it("fails pending commands when the host exits and starts a new host for later commands", async () => {
    const hosts: FakeHost[] = [];
    const hostRunner: ProcessRunner = {
      run: vi.fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "" })
    };
    const runner = new UtilityProcessRunner(async () => {
      const host = createFakeHost(hostRunner);
      hosts.push(host);
      return host.connection;
    }, unusedFallback());

    const pending = runner.run("git", ["log"]);
    await vi.waitFor(() => expect(hostRunner.run).toHaveBeenCalledTimes(1));
    hosts[0]!.exit();

    await expect(pending).resolves.toMatchObject({ exitCode: -1, error: expect.stringContaining("process host stopped") });
    await expect(runner.run("git", ["status"])).resolves.toMatchObject({ exitCode: 0, stdout: "ok" });
    expect(hosts).toHaveLength(2);
  });

  it("runs commands in this process when the host cannot start", async () => {
    const fallback: ProcessRunner = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "fallback", stderr: "" }),
      runBinary: vi.fn().mockResolvedValue({ exitCode: 0, stdout: new Uint8Array([1]), stderr: "" })
    };
    const createHost = vi.fn().mockRejectedValue(new Error("Utility processes are unavailable."));
    const runner = new UtilityProcessRunner(createHost, fallback);

    await expect(runner.run("git", ["status"], { cwd: "D:\\Repo" })).resolves.toMatchObject({ stdout: "fallback" });
    await expect(runner.runBinary("git", ["show"], { maxBytes: 4 })).resolves.toMatchObject({ exitCode: 0 });
    expect(fallback.run).toHaveBeenCalledWith("git", ["status"], { cwd: "D:\\Repo" });
    expect(fallback.runBinary).toHaveBeenCalledWith("git", ["show"], { maxBytes: 4 });
    // A failed start is retried by the next command rather than cached.
    expect(createHost).toHaveBeenCalledTimes(2);
  });

  it("clones process.env when callers pass it explicitly in run options", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "ok", stderr: "", terminationReason: "exited" as const })
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());

    const result = await runner.run("codex", ["--version"], { env: process.env, timeoutMs: 2_000 });

    expect(result).toEqual({ exitCode: 0, stdout: "ok", stderr: "", terminationReason: "exited" });
    const passedEnv = vi.mocked(hostRunner.run).mock.calls[0]?.[2]?.env;
    expect(passedEnv).toBeDefined();
    expect(passedEnv).not.toBe(process.env);
    expect(Object.keys(passedEnv ?? {}).sort()).toEqual(Object.keys(process.env).sort());
  });

  it("resolves repository AI settings through the process host without stalling or overwriting saved data", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn().mockResolvedValue({
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: "spawn codex ENOENT",
        terminationReason: "spawnFailed" as const,
        spawnErrorCode: "ENOENT"
      })
    };
    const runner = new UtilityProcessRunner(async () => createFakeHost(hostRunner).connection, unusedFallback());
    const cliStatusService = new AiCliStatusService(runner);
    const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-repo-ai-settings-host-"));
    try {
      const userDataDir = path.join(rootDir, "user-data");
      const repoDir = path.join(rootDir, "repo");
      await fs.mkdir(path.join(repoDir, ".githead"), { recursive: true });
      const savedRepoSettings = {
        version: 1,
        selectedProvider: "openrouter",
        providerModels: { openrouter: "anthropic/claude-sonnet-4" },
        commitMessagePrompt: "Keep saved repository prompt."
      };
      const repoSettingsPath = path.join(repoDir, ".githead", "ai-settings.json");
      const originalContents = `${JSON.stringify(savedRepoSettings, null, 2)}\n`;
      await fs.writeFile(repoSettingsPath, originalContents, "utf8");

      const settingsService = new AiSettingsService(
        userDataDir,
        {
          isEncryptionAvailable: () => false,
          encryptString: (value) => Buffer.from(value, "utf8"),
          decryptString: (value) => value.toString("utf8")
        },
        () => cliStatusService.getStatus()
      );

      const loaded = await settingsService.getRepositorySettings(repoDir);

      expect(loaded.enabled).toBe(true);
      expect(loaded.settings.providers.openrouter.model).toBe("anthropic/claude-sonnet-4");
      expect(loaded.settings.commitMessagePrompt).toBe("Keep saved repository prompt.");
      expect(loaded.settings.cliStatus["codex-cli"].detected).toBe(false);
      expect(loaded.settings.cliStatus["claude-code"].detected).toBe(false);
      await expect(fs.readFile(repoSettingsPath, "utf8")).resolves.toBe(originalContents);
    } finally {
      await fs.rm(rootDir, { recursive: true, force: true });
    }
  });

  it("settles immediately instead of hanging when host.postMessage throws on a live host", async () => {
    const hostRunner: ProcessRunner = {
      run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "recovered", stderr: "", terminationReason: "exited" as const })
    };
    const fakeHost = createFakeHost(hostRunner);
    let failNextRun = true;
    const flakyConnection: ProcessHostConnection = {
      ...fakeHost.connection,
      postMessage: (message) => {
        if (message.type === "run" && failNextRun) {
          failNextRun = false;
          throw new Error("An object could not be cloned.");
        }
        fakeHost.connection.postMessage(message);
      }
    };
    const runner = new UtilityProcessRunner(async () => flakyConnection, unusedFallback());
    const controller = new AbortController();
    const removeListenerSpy = vi.spyOn(controller.signal, "removeEventListener");

    const failed = await runner.run("codex", ["--version"], { signal: controller.signal });

    expect(failed).toEqual({
      exitCode: -1,
      stdout: "",
      stderr: "",
      error: "An object could not be cloned.",
      terminationReason: "spawnFailed"
    });
    expect(removeListenerSpy).toHaveBeenCalledWith("abort", expect.any(Function));
    await expect(runner.run("git", ["status"])).resolves.toEqual({
      exitCode: 0,
      stdout: "recovered",
      stderr: "",
      terminationReason: "exited"
    });
  });
});

describe("UtilityProcessRunner foreground and background lanes", () => {
  function createLanes(foregroundRunner: ProcessRunner, backgroundRunner: ProcessRunner) {
    const foregroundHosts: FakeHost[] = [];
    const backgroundHosts: FakeHost[] = [];
    const foreground = new UtilityProcessRunner(async () => {
      const host = createFakeHost(foregroundRunner);
      foregroundHosts.push(host);
      return host.connection;
    }, unusedFallback());
    const background = new UtilityProcessRunner(async () => {
      const host = createFakeHost(backgroundRunner);
      backgroundHosts.push(host);
      return host.connection;
    }, foreground);
    return { lanes: new LaneProcessRunner(foreground, background), foregroundHosts, backgroundHosts };
  }

  it("serves foreground reads while a background host is stalled", async () => {
    const foregroundRunner: ProcessRunner = { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "diff", stderr: "" }) };
    const backgroundRunner: ProcessRunner = { run: vi.fn(() => new Promise<ProcessResult>(() => {})) };
    const { lanes } = createLanes(foregroundRunner, backgroundRunner);

    void lanes.runInBackground(() => Promise.all([lanes.run("git", ["worktree", "list"]), lanes.run("git", ["rev-list"])]));
    await vi.waitFor(() => expect(backgroundRunner.run).toHaveBeenCalledTimes(2));

    await expect(lanes.run("git", ["diff"])).resolves.toMatchObject({ stdout: "diff" });
    expect(foregroundRunner.run).toHaveBeenCalledTimes(1);
    expect(foregroundRunner.run).toHaveBeenCalledWith("git", ["diff"], expect.anything());
  });

  it("fails only background commands when the background host exits", async () => {
    const foregroundRunner: ProcessRunner = {
      run: vi.fn()
        .mockReturnValueOnce(new Promise<ProcessResult>((resolve) => setTimeout(() => resolve({ exitCode: 0, stdout: "status", stderr: "" }), 10)))
    };
    const backgroundRunner: ProcessRunner = {
      run: vi.fn()
        .mockReturnValueOnce(new Promise(() => {}))
        .mockResolvedValue({ exitCode: 0, stdout: "probe", stderr: "" })
    };
    const { lanes, backgroundHosts } = createLanes(foregroundRunner, backgroundRunner);

    const foreground = lanes.run("git", ["status"]);
    const background = lanes.runInBackground(() => lanes.run("git", ["rev-list"]));
    await vi.waitFor(() => expect(backgroundRunner.run).toHaveBeenCalledTimes(1));
    backgroundHosts[0]!.exit();

    await expect(background).resolves.toMatchObject({ exitCode: -1, error: expect.stringContaining("process host stopped") });
    await expect(foreground).resolves.toMatchObject({ exitCode: 0, stdout: "status" });
    await expect(lanes.runInBackground(() => lanes.run("git", ["rev-list"]))).resolves.toMatchObject({ stdout: "probe" });
    expect(backgroundHosts).toHaveLength(2);
  });

  it("runs background commands in the foreground host when the background host cannot start", async () => {
    const foregroundRunner: ProcessRunner = { run: vi.fn().mockResolvedValue({ exitCode: 0, stdout: "shared", stderr: "" }) };
    const foreground = new UtilityProcessRunner(async () => createFakeHost(foregroundRunner).connection, unusedFallback());
    const background = new UtilityProcessRunner(vi.fn().mockRejectedValue(new Error("Utility processes are unavailable.")), foreground);
    const lanes = new LaneProcessRunner(foreground, background);

    await expect(lanes.runInBackground(() => lanes.run("git", ["rev-list"]))).resolves.toMatchObject({ stdout: "shared" });
    expect(foregroundRunner.run).toHaveBeenCalledWith("git", ["rev-list"], expect.anything());
  });
});
