import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
  HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS,
  HISTORY_COMMIT_GRAPH_MIN_COMMITS,
  HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS,
  HISTORY_COMMIT_GRAPH_SMALL_RECHECK_MS,
  HISTORY_COMMIT_GRAPH_STALE_COMMITS,
  HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS,
  HistoryCommitGraphSidecar,
  verifyCommitGraphFile,
  withAlternateObjectDir
} from "./gitHistoryCommitGraph";
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";

const TIP_A = "a".repeat(40);
const TIP_B = "b".repeat(40);

// A minimal file with a valid header, chunk table terminator, and trailing checksum.
function fakeGraph(seed: number, hashVersion: 1 | 2 = 1): Buffer {
  const header = Buffer.from([0x43, 0x47, 0x50, 0x48, 1, hashVersion, 0, 0]);
  const table = Buffer.alloc(12);
  table.writeBigUInt64BE(20n, 4);
  const body = Buffer.concat([header, table, Buffer.from(`commit data ${seed}`)]);
  return Buffer.concat([body, createHash(hashVersion === 1 ? "sha1" : "sha256").update(body).digest()]);
}

describe("HistoryCommitGraphSidecar", () => {
  let directory = "";
  let rootDir = "";
  let commonDir = "";
  let now = 0;
  let calls: Array<{ args: string[]; options: ProcessRunOptions | undefined }> = [];
  // Scripted Git state.
  let totalCommits = 0;
  let uncoveredCommits = 0;
  let tips: string[] = [];
  let replaceRefs = "";
  let writeResult: Partial<ProcessResult> = {};
  let writeCreatesGraph = true;
  let backgroundRuns = 0;
  let graphWrites = 0;
  let graphExistedAtWrite: boolean[] = [];

  const ok = (stdout = ""): ProcessResult => ({ exitCode: 0, stdout, stderr: "", terminationReason: "exited" });
  const runner: ProcessRunner = {
    async run(_command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
      calls.push({ args, options });
      const gitArgs = args.slice(2);
      if (gitArgs[0] === "for-each-ref") return ok(replaceRefs);
      if (gitArgs[0] === "rev-list" && gitArgs.includes("--no-walk")) return ok(tips.join("\n"));
      if (gitArgs[0] === "rev-list") {
        const limit = Number(gitArgs.find((arg) => arg.startsWith("--max-count="))!.split("=")[1]);
        return ok(String(Math.min(limit, gitArgs.includes("--stdin") ? uncoveredCommits : totalCommits)));
      }
      if (gitArgs.includes("commit-graph")) {
        const result = { ...ok(), ...writeResult };
        const objectDir = gitArgs[gitArgs.indexOf("--object-dir") + 1]!;
        graphExistedAtWrite.push(await fs.stat(path.join(objectDir, "info", "commit-graph")).then(() => true, () => false));
        if (result.exitCode === 0 && result.terminationReason === "exited" && writeCreatesGraph) {
          // Like Git: write a new file and rename it into place.
          graphWrites += 1;
          const graphPath = path.join(objectDir, "info", "commit-graph");
          await fs.writeFile(`${graphPath}.tmp`, fakeGraph(graphWrites));
          await fs.rename(`${graphPath}.tmp`, graphPath);
        }
        return result;
      }
      throw new Error(`Unexpected git ${args.join(" ")}`);
    }
  };

  const createSidecar = (options: { maxRepos?: number; runner?: ProcessRunner } = {}) => new HistoryCommitGraphSidecar({
    rootDir,
    runner,
    now: () => now,
    runInBackground: (operation) => {
      backgroundRuns += 1;
      return operation();
    },
    ...options
  });
  const writes = () => calls.filter((call) => call.args.includes("commit-graph"));
  const graphPathOf = async (sidecar: HistoryCommitGraphSidecar, dir = commonDir) => path.join(await sidecar.objectDir(dir), "info", "commit-graph");
  const damage = async (graphPath: string, offset: number) => {
    const bytes = await fs.readFile(graphPath);
    bytes[offset] = bytes[offset]! ^ 0xff;
    await fs.writeFile(graphPath, bytes);
  };
  const note = async (sidecar: HistoryCommitGraphSidecar, token: string, dir = commonDir) => {
    sidecar.noteHistory("/repo", dir, token);
    await sidecar.whenIdle();
  };

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-commit-graph-sidecar-"));
    rootDir = path.join(directory, "sidecars");
    commonDir = path.join(directory, "repo", ".git");
    await fs.mkdir(path.join(commonDir, "objects", "info"), { recursive: true });
    now = Date.now();
    calls = [];
    totalCommits = HISTORY_COMMIT_GRAPH_MIN_COMMITS * 2;
    uncoveredCommits = 0;
    tips = [TIP_A, TIP_B];
    replaceRefs = "";
    writeResult = {};
    writeCreatesGraph = true;
    backgroundRuns = 0;
    graphWrites = 0;
    graphExistedAtWrite = [];
  });

  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  it("adds the sidecar as an alternate object directory only once a graph exists", async () => {
    const sidecar = createSidecar();
    const base = { PATH: "/bin" };
    await expect(sidecar.readEnv(commonDir, base)).resolves.toEqual({ env: base, usesGraph: false });

    await note(sidecar, "t1");
    const objectDir = await sidecar.objectDir(commonDir);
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

  it("writes a graph for a large repository in the background, covering the recorded tips", async () => {
    const sidecar = createSidecar();
    sidecar.noteHistory("/repo", commonDir, "t1");
    // Single flight: another note while the check runs starts nothing.
    sidecar.noteHistory("/repo", commonDir, "t2");
    await sidecar.whenIdle();
    expect(backgroundRuns).toBe(1);
    expect(writes()).toHaveLength(1);
    const { args, options } = writes()[0]!;
    const objectDir = await sidecar.objectDir(commonDir);
    expect(args).toEqual(["-C", "/repo", "-c", "core.commitGraph=true", "commit-graph", "write", "--stdin-commits", "--no-progress", "--object-dir", objectDir]);
    expect(options?.stdin).toBe(`${TIP_A}\n${TIP_B}\n`);
    expect(options?.env).toMatchObject({ GIT_ALTERNATE_OBJECT_DIRECTORIES: expect.stringContaining(objectDir), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0" });
    expect(options?.timeoutMs).toBe(HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS);
    expect(options?.signal).toBeUndefined();
    await expect(fs.readFile(path.join(objectDir, "githead-commit-graph.json"), "utf8").then(JSON.parse)).resolves.toEqual({ version: 1, tips: [TIP_A, TIP_B] });
    // Nothing is written into the repository.
    await expect(fs.readdir(path.join(commonDir, "objects", "info"))).resolves.toEqual([]);

    // The same tips need no further work.
    const before = calls.length;
    await note(sidecar, "t1");
    expect(calls).toHaveLength(before);
  });

  it("does not write for small repositories and counts again only after a while", async () => {
    totalCommits = 100;
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(0);
    expect(calls.find((call) => call.args.includes("rev-list"))!.args).toContain(`--max-count=${HISTORY_COMMIT_GRAPH_MIN_COMMITS}`);

    const before = calls.length;
    await note(sidecar, "t2");
    expect(calls).toHaveLength(before);

    now += HISTORY_COMMIT_GRAPH_SMALL_RECHECK_MS;
    totalCommits = HISTORY_COMMIT_GRAPH_MIN_COMMITS;
    await note(sidecar, "t2");
    expect(writes()).toHaveLength(1);
  });

  it("rewrites only once many commits fall outside the graph's coverage", async () => {
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(1);

    uncoveredCommits = HISTORY_COMMIT_GRAPH_STALE_COMMITS - 1;
    await note(sidecar, "t2");
    expect(writes()).toHaveLength(1);
    const staleness = calls.filter((call) => call.args.includes("--stdin") && call.args.includes("rev-list")).at(-1)!;
    expect(staleness.args).toEqual(["-C", "/repo", "rev-list", "--count", `--max-count=${HISTORY_COMMIT_GRAPH_STALE_COMMITS}`, "--all", "--ignore-missing", "--stdin"]);
    expect(staleness.options?.stdin).toBe(`^${TIP_A}\n^${TIP_B}\n`);
    // The count runs with the graph, so refs at old commits stay cheap to count.
    expect(staleness.options?.env?.GIT_ALTERNATE_OBJECT_DIRECTORIES).toContain(await sidecar.objectDir(commonDir));

    uncoveredCommits = HISTORY_COMMIT_GRAPH_STALE_COMMITS;
    await note(sidecar, "t3");
    expect(writes()).toHaveLength(2);
  });

  it("keeps a still-valid sidecar from an earlier session without rewriting it", async () => {
    await note(createSidecar(), "t1");
    expect(writes()).toHaveLength(1);

    const nextSession = createSidecar();
    uncoveredCommits = 10;
    await note(nextSession, "t2");
    expect(writes()).toHaveLength(1);
    await expect(nextSession.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("skips repositories where Git would not use the graph, without backing off", async () => {
    const sidecar = createSidecar();
    const cases: Array<[string, () => Promise<void>, () => Promise<void>]> = [
      ["own graph", () => fs.writeFile(path.join(commonDir, "objects", "info", "commit-graph"), ""), () => fs.rm(path.join(commonDir, "objects", "info", "commit-graph"))],
      ["own chain", async () => {
        await fs.mkdir(path.join(commonDir, "objects", "info", "commit-graphs"));
        await fs.writeFile(path.join(commonDir, "objects", "info", "commit-graphs", "commit-graph-chain"), "");
      }, () => fs.rm(path.join(commonDir, "objects", "info", "commit-graphs"), { recursive: true })],
      ["grafts", async () => {
        await fs.mkdir(path.join(commonDir, "info"), { recursive: true });
        await fs.writeFile(path.join(commonDir, "info", "grafts"), "");
      }, () => fs.rm(path.join(commonDir, "info", "grafts"))],
      ["shallow", () => fs.writeFile(path.join(commonDir, "shallow"), ""), () => fs.rm(path.join(commonDir, "shallow"))],
      ["replace refs", async () => { replaceRefs = "refs/replace/abc\n"; }, async () => { replaceRefs = ""; }]
    ];
    const reasons: Record<string, RegExp> = {
      "own graph": /^repository has its own commit-graph: .*commit-graph$/,
      "own chain": /^repository has its own commit-graph chain: .*commit-graph-chain$/,
      grafts: /^repository has grafts: .*grafts$/,
      shallow: /^repository is shallow: .*shallow$/,
      "replace refs": /^repository has replace refs: refs\/replace\/abc$/
    };
    for (const [name, apply, undo] of cases) {
      await apply();
      await note(sidecar, `skip-${name}`);
      expect(writes(), name).toHaveLength(0);
      expect(sidecar.lastCheck(commonDir), name).toEqual({ outcome: "notNeeded", reason: expect.stringMatching(reasons[name]!) });
      await undo();
    }
    // Not a failure: changed tips are checked again right away.
    await note(sidecar, "usable");
    expect(writes()).toHaveLength(1);
  });

  it("backs off after failed writes and removes stale locks", async () => {
    const sidecar = createSidecar();
    const lockPath = path.join(await sidecar.objectDir(commonDir), "info", "commit-graph.lock");
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
    await fs.writeFile(lockPath, "");
    writeResult = { exitCode: 128, stderr: "fatal: Unable to create lock" };
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(1);
    // A fresh lock may belong to a running write and is kept.
    await expect(fs.stat(lockPath)).resolves.toBeTruthy();

    // After two failures the wait doubles.
    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS;
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(2);
    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS * 1.5;
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(2);

    now += HISTORY_COMMIT_GRAPH_WRITE_TIMEOUT_MS + HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS;
    writeResult = {};
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(3);
    await expect(fs.stat(lockPath)).rejects.toThrow();
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("treats a clean exit without a graph as unsuccessful", async () => {
    writeCreatesGraph = false;
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS / 2;
    await note(sidecar, "t2");
    expect(writes()).toHaveLength(1);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
  });

  it("retries an aborted write on the next read instead of backing off", async () => {
    writeResult = { exitCode: 1, terminationReason: "aborted" };
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(1);
    writeResult = {};
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(2);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("evicts the least recently used sidecars, counting only directories", async () => {
    const sidecar = createSidecar({ maxRepos: 2 });
    const repo = async (index: number) => {
      const dir = path.join(directory, `repo-${index}`, ".git");
      await fs.mkdir(path.join(dir, "objects", "info"), { recursive: true });
      return dir;
    };
    const [first, second, third] = [await repo(0), await repo(1), await repo(2)];
    await note(sidecar, "t", first);
    now += 1_000;
    await note(sidecar, "t", second);
    await fs.writeFile(path.join(rootDir, "stray-file"), "");
    // Reading the first repository's history marks its sidecar as recently used.
    now += 1_000;
    await sidecar.readEnv(first, {});
    now += 1_000;
    await note(sidecar, "t", third);
    await expect(fs.readdir(rootDir).then((names) => names.sort())).resolves.toEqual(
      [path.basename(await sidecar.objectDir(first)), path.basename(await sidecar.objectDir(third)), "stray-file"].sort()
    );
  });

  it("discards a sidecar and its state", async () => {
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    await sidecar.discard(commonDir);
    // Only the saved backoff remains.
    await expect(fs.readdir(path.dirname(await graphPathOf(sidecar)))).resolves.toEqual([]);
    await expect(fs.stat(path.join(await sidecar.objectDir(commonDir), "githead-commit-graph.json"))).rejects.toThrow();
    await expect(fs.stat(path.join(await sidecar.objectDir(commonDir), "githead-backoff.json"))).resolves.toBeTruthy();
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
    // A broken graph is written again only after the failure backoff.
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(1);
    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS;
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(2);
  });

  it("verifies the trailing checksum of SHA-1 and SHA-256 graphs", async () => {
    const file = path.join(directory, "graph");
    for (const hashVersion of [1, 2] as const) {
      await fs.writeFile(file, fakeGraph(1, hashVersion));
      await expect(verifyCommitGraphFile(file)).resolves.toBe("ok");
    }
    const valid = fakeGraph(1);
    const cases: Array<[string, Buffer]> = [
      ["flipped body byte", Buffer.concat([valid.subarray(0, 25), Buffer.from([valid[25]! ^ 1]), valid.subarray(26)])],
      ["flipped trailer byte", Buffer.concat([valid.subarray(0, -1), Buffer.from([valid.at(-1)! ^ 1])])],
      ["truncated", valid.subarray(0, valid.length - 7)],
      ["empty", Buffer.alloc(0)],
      ["garbage header", Buffer.concat([Buffer.from("XXXX"), valid.subarray(4)])],
      ["unknown hash version", Buffer.concat([valid.subarray(0, 5), Buffer.from([9]), valid.subarray(6)])]
    ];
    for (const [name, bytes] of cases) {
      await fs.writeFile(file, bytes);
      await expect(verifyCommitGraphFile(file), name).resolves.toBe("corrupt");
    }
  });

  it("drops a damaged graph instead of handing it to a read, and rewrites it at once", async () => {
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    await damage(await graphPathOf(sidecar), 30);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toEqual({ env: {}, usesGraph: false });
    await expect(fs.stat(await graphPathOf(sidecar))).rejects.toThrow();

    // Damage on disk is not a failure: the same tips are checked again without waiting.
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(2);
    expect(graphExistedAtWrite).toEqual([false, false]);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
    await expect(fs.stat(path.join(await sidecar.objectDir(commonDir), "githead-backoff.json"))).rejects.toThrow();
  });

  it("continues an earlier session's failure count when Git rejects a graph", async () => {
    const backoffPath = async () => path.join(await createSidecar().objectDir(commonDir), "githead-backoff.json");
    const first = createSidecar();
    await note(first, "t1");
    await first.discard(commonDir);
    await expect(fs.readFile(await backoffPath(), "utf8").then(JSON.parse)).resolves.toMatchObject({ failures: 1 });

    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS / 2;
    await createSidecar().discard(commonDir);
    await expect(fs.readFile(await backoffPath(), "utf8").then(JSON.parse)).resolves.toMatchObject({
      failures: 2,
      retryAt: now + HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS * 2
    });
  });

  it("caps a saved backoff that lies too far ahead", async () => {
    const sidecar = createSidecar();
    const objectDir = await sidecar.objectDir(commonDir);
    await fs.mkdir(objectDir, { recursive: true });
    await fs.writeFile(path.join(objectDir, "githead-backoff.json"), JSON.stringify({ version: 1, failures: 3, retryAt: now + 365 * 24 * 60 * 60_000 }));
    await note(sidecar, "t1");
    expect(calls).toHaveLength(0);
    now += HISTORY_COMMIT_GRAPH_MAX_COOLDOWN_MS;
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(1);
  });

  it("removes graphs renamed aside earlier on the next successful write", async () => {
    const sidecar = createSidecar();
    const infoDir = path.dirname(await graphPathOf(sidecar));
    await fs.mkdir(infoDir, { recursive: true });
    await fs.writeFile(path.join(infoDir, "commit-graph.discarded-123-456"), "old");
    await note(sidecar, "t1");
    await expect(fs.readdir(infoDir)).resolves.toEqual(["commit-graph"]);
  });

  it("rewrites a damaged graph found by a background check without letting Git read it", async () => {
    await note(createSidecar(), "t1");
    const sidecar = createSidecar();
    await damage(await graphPathOf(sidecar), 30);
    await note(sidecar, "t2");
    expect(writes()).toHaveLength(2);
    // The damaged file is gone before Git runs, so Git cannot read it while writing.
    expect(graphExistedAtWrite).toEqual([false, false]);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("keeps the backoff across sessions", async () => {
    writeResult = { exitCode: 128, stderr: "fatal: out of memory" };
    await note(createSidecar(), "t1");
    expect(writes()).toHaveLength(1);

    const callsBefore = calls.length;
    const nextSession = createSidecar();
    await note(nextSession, "t2");
    expect(calls).toHaveLength(callsBefore);

    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS;
    writeResult = {};
    await note(nextSession, "t2");
    expect(writes()).toHaveLength(2);
    // Success clears the saved backoff.
    await expect(fs.stat(path.join(await nextSession.objectDir(commonDir), "githead-backoff.json"))).rejects.toThrow();
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("stops using a damaged sidecar it cannot remove", async () => {
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    const infoDir = path.dirname(await graphPathOf(sidecar));
    await fs.chmod(rootDir, 0o555);
    await fs.chmod(infoDir, 0o555);
    try {
      await sidecar.discard(commonDir);
      await expect(fs.stat(await graphPathOf(sidecar))).resolves.toBeTruthy();
      await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
    } finally {
      await fs.chmod(infoDir, 0o755);
      await fs.chmod(rootDir, 0o755);
    }
  });

  it("reports the outcome and the failing Git step of the last check", async () => {
    const sidecar = createSidecar();
    writeCreatesGraph = false;
    await note(sidecar, "t1");
    expect(sidecar.lastCheck(commonDir)).toMatchObject({ outcome: "failed", failure: { step: "commit-graph write: no graph written", exitCode: 0 } });

    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS;
    writeCreatesGraph = true;
    writeResult = { exitCode: 128, stderr: "fatal: could not find object directory matching C:/x\n" };
    await note(sidecar, "t1");
    expect(sidecar.lastCheck(commonDir)).toEqual({
      outcome: "failed",
      failure: { step: "commit-graph write", exitCode: 128, stderr: "fatal: could not find object directory matching C:/x" }
    });

    now += HISTORY_COMMIT_GRAPH_RETRY_COOLDOWN_MS * 2;
    writeResult = {};
    await note(sidecar, "t1");
    expect(sidecar.lastCheck(commonDir)).toEqual({ outcome: "written" });
  });

  it.skipIf(process.platform === "win32")("shares one sidecar between spellings of the same repository", async () => {
    const alias = path.join(directory, "alias");
    await fs.symlink(path.dirname(commonDir), alias);
    const sidecar = createSidecar();
    await expect(sidecar.objectDir(path.join(alias, ".git"))).resolves.toBe(await sidecar.objectDir(commonDir));
    await expect(sidecar.objectDir(`${commonDir}${path.sep}`)).resolves.toBe(await sidecar.objectDir(commonDir));

    await note(sidecar, "t1");
    await expect(sidecar.readEnv(path.join(alias, ".git"), {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("removes its sidecar once the repository has a commit-graph of its own", async () => {
    const sidecar = createSidecar();
    await note(sidecar, "t1");
    await expect(fs.stat(await graphPathOf(sidecar))).resolves.toBeTruthy();
    // As Git 2.56 automatic maintenance does after commits and merges.
    await fs.mkdir(path.join(commonDir, "objects", "info", "commit-graphs"));
    await fs.writeFile(path.join(commonDir, "objects", "info", "commit-graphs", "commit-graph-chain"), "");
    await note(sidecar, "t2");
    expect(sidecar.lastCheck(commonDir)).toMatchObject({ outcome: "notNeeded" });
    await expect(fs.stat(await graphPathOf(sidecar))).rejects.toThrow();
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
  });

  it("checks a repository again when its sidecar was evicted while its tips stayed the same", async () => {
    const sidecar = createSidecar({ maxRepos: 1 });
    const other = path.join(directory, "other", ".git");
    await fs.mkdir(path.join(other, "objects", "info"), { recursive: true });
    await note(sidecar, "t1");
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });

    // Another repository's write evicts this one's sidecar.
    now += 1_000;
    await note(sidecar, "t1", other);
    await expect(fs.stat(await sidecar.objectDir(commonDir))).rejects.toThrow();
    expect(writes()).toHaveLength(2);

    // Unchanged tips: the read finds no graph, so the next note rebuilds it.
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: false });
    await note(sidecar, "t1");
    expect(writes()).toHaveLength(3);
    await expect(sidecar.readEnv(commonDir, {})).resolves.toMatchObject({ usesGraph: true });
  });

  it("never throws from noteHistory when Git cannot run", async () => {
    const sidecar = createSidecar({ runner: { run: () => Promise.reject(new Error("process host crashed")) } });
    expect(() => sidecar.noteHistory("/repo", commonDir, "t1")).not.toThrow();
    await expect(sidecar.whenIdle()).resolves.toBeUndefined();
  });
});
