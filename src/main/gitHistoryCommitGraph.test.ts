import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS,
  HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS,
  HistoryCommitGraphSidecar,
  withAlternateObjectDir
} from "./gitHistoryCommitGraph";
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";

describe("HistoryCommitGraphSidecar", () => {
  let directory = "";
  let rootDir = "";
  let commonDir = "";
  let now = 1_000_000;
  let calls: Array<{ args: string[]; options: ProcessRunOptions | undefined }> = [];
  let exitCode = 0;
  let busy = false;
  let backgroundRuns = 0;

  const runner: ProcessRunner = {
    async run(_command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
      calls.push({ args, options });
      if (exitCode === 0) {
        const objectDir = args[args.indexOf("--object-dir") + 1]!;
        await fs.writeFile(path.join(objectDir, "info", "commit-graph"), "graph");
      }
      return { exitCode, stdout: "", stderr: exitCode === 0 ? "" : "fatal: Unable to create lock", terminationReason: "exited" };
    }
  };

  const createSidecar = (options: { maxRepos?: number } = {}) => new HistoryCommitGraphSidecar({
    rootDir,
    runner,
    now: () => now,
    isRepoBusy: () => busy,
    runInBackground: (operation) => {
      backgroundRuns += 1;
      return operation();
    },
    ...options
  });

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-commit-graph-sidecar-"));
    rootDir = path.join(directory, "sidecars");
    commonDir = path.join(directory, "repo", ".git");
    await fs.mkdir(path.join(commonDir, "objects", "info"), { recursive: true });
    now = 1_000_000;
    calls = [];
    exitCode = 0;
    busy = false;
    backgroundRuns = 0;
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("adds the sidecar as an alternate object directory only once a graph exists", async () => {
    const sidecar = createSidecar();
    const base = { PATH: "/bin" };
    await expect(sidecar.readEnv(commonDir, base)).resolves.toEqual({ env: base, usesGraph: false });

    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    const objectDir = sidecar.objectDir(commonDir);
    expect(objectDir.startsWith(rootDir)).toBe(true);
    await expect(sidecar.readEnv(commonDir, base)).resolves.toEqual({
      env: { PATH: "/bin", GIT_ALTERNATE_OBJECT_DIRECTORIES: objectDir },
      usesGraph: true
    });
  });

  it("keeps existing alternates and quotes paths Git would split", () => {
    expect(withAlternateObjectDir({ GIT_ALTERNATE_OBJECT_DIRECTORIES: "/a" }, "/b")).toEqual({
      GIT_ALTERNATE_OBJECT_DIRECTORIES: `/a${path.delimiter}/b`
    });
    const awkward = `/x${path.delimiter}y\\"z`;
    expect(withAlternateObjectDir({}, awkward).GIT_ALTERNATE_OBJECT_DIRECTORIES)
      .toBe(`"/x${path.delimiter}y\\\\\\"z"`);
  });

  it("writes in the background only after a slow read, once per cooldown", async () => {
    const sidecar = createSidecar();
    sidecar.noteRead("/repo", commonDir, "current", 5, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(0);

    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    // Single flight: a second slow read while writing does not start another write.
    sidecar.noteRead("/repo", commonDir, "all", 500, false);
    await sidecar.whenIdle();
    expect(backgroundRuns).toBe(1);
    expect(calls).toHaveLength(1);
    const { args, options } = calls[0]!;
    const objectDir = sidecar.objectDir(commonDir);
    expect(args).toEqual(["-C", "/repo", "-c", "core.commitGraph=true", "commit-graph", "write", "--reachable", "--no-progress", "--object-dir", objectDir]);
    expect(options?.env).toMatchObject({ GIT_ALTERNATE_OBJECT_DIRECTORIES: expect.stringContaining(objectDir), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" });
    expect(options?.timeoutMs).toBe(HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS);
    // Nothing is written into the repository.
    await expect(fs.readdir(path.join(commonDir, "objects", "info"))).resolves.toEqual([]);
  });

  it("does not rewrite a fresh graph for reads that are slow for other reasons", async () => {
    const sidecar = createSidecar();
    sidecar.noteRead("/repo", commonDir, "all", 400, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);

    now += HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS * 10;
    // Old tags keep an all-refs listing slow even with a fresh graph.
    sidecar.noteRead("/repo", commonDir, "all", 90, true);
    sidecar.noteRead("/repo", commonDir, "all", 120, true);
    sidecar.noteRead("/repo", commonDir, "current", 60, true);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);

    // Reads several times slower than with the fresh graph mean it went stale.
    sidecar.noteRead("/repo", commonDir, "all", 400, true);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(2);
  });

  it("refreshes a graph left by an earlier session once", async () => {
    const sidecar = createSidecar();
    sidecar.noteRead("/repo", commonDir, "current", 300, true);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);
    now += HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS * 10;
    sidecar.noteRead("/repo", commonDir, "current", 300, true);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);
  });

  it("skips repositories with their own commit-graph and while an operation runs", async () => {
    const sidecar = createSidecar();
    busy = true;
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(0);

    busy = false;
    await fs.mkdir(path.join(commonDir, "objects", "info", "commit-graphs"));
    await fs.writeFile(path.join(commonDir, "objects", "info", "commit-graphs", "commit-graph-chain"), "");
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(0);
    await expect(fs.stat(rootDir)).rejects.toThrow();
  });

  it("backs off silently after failed writes and removes stale locks", async () => {
    const sidecar = createSidecar();
    const lockPath = path.join(sidecar.objectDir(commonDir), "info", "commit-graph.lock");
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, "");
    exitCode = 128;
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);
    // A fresh lock may belong to a running write and is kept.
    await expect(fs.stat(lockPath)).resolves.toBeTruthy();

    // After one failure the cooldown doubles.
    now += HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS * 1.5;
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);

    now += HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS;
    const abandoned = new Date(Date.now() - HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS * 2);
    await fs.utimes(lockPath, abandoned, abandoned);
    exitCode = 0;
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(2);
    await expect(fs.stat(lockPath)).rejects.toThrow();
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("keeps only the most recently written sidecars", async () => {
    const sidecar = createSidecar({ maxRepos: 2 });
    const write = async (index: number) => {
      const dir = path.join(directory, `repo-${index}`, ".git");
      await fs.mkdir(path.join(dir, "objects", "info"), { recursive: true });
      sidecar.noteRead(`/repo-${index}`, dir, "current", 500, false);
      await sidecar.whenIdle();
      const time = new Date(1_700_000_000_000 + index * 1_000);
      await fs.utimes(path.join(sidecar.objectDir(dir), "info", "commit-graph"), time, time);
      return sidecar.objectDir(dir);
    };
    await write(0);
    const second = await write(1);
    const third = await write(2);
    await expect(fs.readdir(rootDir).then((names) => names.sort())).resolves.toEqual([path.basename(second), path.basename(third)].sort());
  });

  it("treats a clean exit without a graph as unsuccessful", async () => {
    const sidecar = new HistoryCommitGraphSidecar({
      rootDir,
      runner: { run: async (_command, args) => {
        calls.push({ args, options: undefined });
        return { exitCode: 0, stdout: "", stderr: "", terminationReason: "exited" };
      } },
      now: () => now
    });
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    // Backed off: the base cooldown is not enough after an unsuccessful attempt.
    now += HISTORY_COMMIT_GRAPH_REWRITE_COOLDOWN_MS * 1.5;
    sidecar.noteRead("/repo", commonDir, "current", 500, false);
    await sidecar.whenIdle();
    expect(calls).toHaveLength(1);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
  });

  it("never throws from noteRead when the write fails unexpectedly", async () => {
    const sidecar = new HistoryCommitGraphSidecar({
      rootDir,
      runner: { run: () => Promise.reject(new Error("process host crashed")) },
      now: () => now
    });
    expect(() => sidecar.noteRead("/repo", commonDir, "current", 500, false)).not.toThrow();
    await expect(sidecar.whenIdle()).resolves.toBeUndefined();
  });
});
