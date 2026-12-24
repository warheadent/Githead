import { describe, expect, it, vi } from "vite-plus/test";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BinaryProcessResult, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { NodeProcessRunner } from "./processRunner";
import { createTerminalColorEnv, GitService, parsePorcelainStatus, parseWorktrees, STAGE_UPDATE_INDEX_MIN_PATHS } from "./gitService";
import { readActionsConfig } from "./actionsConfig";
import { createCommitPlanChanges } from "./commitPlanChanges";
import { completeStatusRecords } from "./gitStatusOutput";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { CONFIGURED_ACTION_TIMEOUT_MS, NETWORK_OPERATION_TIMEOUT_MS } from "./operationTimeouts";
import { runWithRepositoryGitOutput } from "./gitOutputBatcher";
import type { GitLfsImageFetchRequest, GitOutputEvent } from "../shared/types";

interface RunnerCall {
  command: string;
  args: string[];
  options?: ProcessRunOptions;
}

class FakeRunner implements ProcessRunner {
  readonly calls: RunnerCall[] = [];

  constructor(private readonly results: ProcessResult[]) {}

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    const call: RunnerCall = {
      command,
      args
    };

    if (options) {
      call.options = options;
    }

    this.calls.push(call);

    if (args.includes("--git-path") && args.includes("MERGE_HEAD")) {
      const queued = this.results[0];
      if (queued?.exitCode === 1 && !queued.stdout && !queued.stderr) this.results.shift();
      return failure("No operation metadata in this fake repository.");
    }

    if (args.includes("--get-regexp") && args.includes("--null") && args.some((arg) => arg.startsWith("^(pull"))) return ok("");

    const result = this.results.shift();
    if (!result) {
      throw new Error("Fake runner has no result queued.");
    }

    if (result.stdout) {
      options?.onOutput?.({
        stream: "stdout",
        text: result.stdout
      });
    }

    if (result.stderr) {
      options?.onOutput?.({
        stream: "stderr",
        text: result.stderr
      });
    }

    return result;
  }
}

class BinaryCapableFakeRunner extends FakeRunner {
  binaryCalls = 0;

  async runBinary(): Promise<BinaryProcessResult> {
    this.binaryCalls += 1;
    throw new Error("Commit-plan context must not load image preview bytes.");
  }
}

const ok = (stdout = ""): ProcessResult => ({
  exitCode: 0,
  stdout,
  stderr: ""
});

describe("GitService progressive Repository sections", () => {
  it("loads lightweight identity without File Status, submodules, actions, or ahead counts", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("feature/fast\n"), ok(`${oid}\n`)]);
    const service = new GitService(runner);

    await expect(service.getRepoIdentity({ repoPath: "D:\\Repo", generation: 7 })).resolves.toMatchObject({ branch: "feature/fast", generation: 7 });

    const commands = runner.calls.map((call) => call.args.slice(2).join(" "));
    expect(commands).not.toContain(expect.stringContaining("status --porcelain"));
    expect(commands).not.toContain(expect.stringContaining("submodule"));
    expect(commands).not.toContain(expect.stringContaining("rev-list"));
  });

  it("retains full untracked enumeration in the File Status section", async () => {
    const runner = new FakeRunner([ok("")]);
    const service = new GitService(runner);

    await expect(service.getRepoStatus({ repoPath: "D:\\Repo", generation: 2 })).resolves.toMatchObject({
      ahead: null,
      behind: null
    });

    expect(runner.calls[0]?.args).toEqual(["-C", "D:\\Repo", "--no-optional-locks", "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"]);
  });

  it.each<ProcessResult & { expected: string }>([
    { exitCode: 128, stdout: "", stderr: "fatal: index file corrupt", expected: "fatal: index file corrupt" },
    { exitCode: -1, stdout: "? partial.txt\0", stderr: "", error: "Command timed out.", expected: "Command timed out." },
    { exitCode: 0, stdout: "? partial.txt\0", stderr: "", exceededLimit: true, expected: "Unable to read repository file status." },
    { exitCode: 0, stdout: "? partial.txt\0", stderr: "", error: "Command was cancelled.", terminationReason: "aborted", expected: "Command was cancelled." },
    { exitCode: 0, stdout: "? partial.txt\0", stderr: "", error: "Command timed out.", terminationReason: "timedOut", expected: "Command timed out." }
  ])("rejects failed or incomplete File Status reads: $expected", async ({ expected, ...result }) => {
    const runner = new FakeRunner([result]);
    const service = new GitService(runner);

    await expect(service.getRepoStatus({ repoPath: "D:\\Repo", generation: 2 })).rejects.toThrow(expected);

    expect(runner.calls).toHaveLength(1);
  });

  const statusHeader = "# branch.oid 0123456789abcdef0123456789abcdef01234567\0# branch.head main\0# branch.upstream origin/main\0# branch.ab +1 -2\0";
  const statusObject = "0123456789abcdef0123456789abcdef01234567";
  const modifiedRecord = `1 .M N... 100644 100644 100644 ${statusObject} ${statusObject} src/app.ts\0`;
  const renamedRecord = `2 R. N... 100644 100644 100644 ${statusObject} ${statusObject} R100 src/new name.ts\0src/old name.ts\0`;

  it("reads File Status in truncate mode and reports a complete list as untruncated", async () => {
    const runner = new FakeRunner([ok(`${statusHeader}${modifiedRecord}? notes.txt\0`)]);

    await expect(new GitService(runner).getRepoStatus({ repoPath: "D:\\Repo", generation: 2 })).resolves.toMatchObject({
      files: [expect.objectContaining({ path: "src/app.ts" }), expect.objectContaining({ path: "notes.txt" })],
      statusTruncation: null
    });
    expect(runner.calls[0]?.options).toMatchObject({ outputMode: "truncate", maxOutputBytes: 8 * 1024 * 1024 });
  });

  it("returns the complete records of an oversized File Status with an untracked-file notice", async () => {
    const runner = new FakeRunner([{ ...ok(`${statusHeader}${modifiedRecord}${renamedRecord}? build/a.js\0? build/b.js\0? build/par`), stdoutTruncated: true }]);

    const status = await new GitService(runner).getRepoStatus({ repoPath: "D:\\Repo", generation: 2 });

    expect(status.files.map((file) => [file.path, file.originalPath])).toEqual([
      ["src/app.ts", undefined],
      ["src/new name.ts", "src/old name.ts"],
      ["build/a.js", undefined],
      ["build/b.js", undefined]
    ]);
    expect(status).toMatchObject({ ahead: 1, behind: 2, statusTruncation: { shownFileCount: 4, outputLimitBytes: 8 * 1024 * 1024, trackedComplete: true } });
  });

  it.each([
    ["inside the new path", `${statusHeader}${modifiedRecord}${renamedRecord.slice(0, renamedRecord.indexOf("new name"))}`],
    ["before the original path", `${statusHeader}${modifiedRecord}${renamedRecord.slice(0, renamedRecord.indexOf("\0") + 1)}`],
    ["inside the original path", `${statusHeader}${modifiedRecord}${renamedRecord.slice(0, renamedRecord.indexOf("old"))}`]
  ])("drops a rename cut off %s and marks tracked changes incomplete", async (_label, stdout) => {
    const runner = new FakeRunner([{ ...ok(stdout), stdoutTruncated: true }]);

    const status = await new GitService(runner).getRepoStatus({ repoPath: "D:\\Repo", generation: 2 });

    expect(status.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(status.statusTruncation).toEqual({ shownFileCount: 1, outputLimitBytes: 8 * 1024 * 1024, trackedComplete: false });
  });

  it("parses every truncation point of a status stream as a prefix of the complete file list", () => {
    const stream = `${statusHeader}${modifiedRecord}${renamedRecord}u UU N... 100644 100644 100644 100644 ${statusObject} ${statusObject} ${statusObject} conflict.ts\0? é dir/ü.txt\0? z.txt\0`;
    const complete = parsePorcelainStatus(stream).files;
    const bytes = Buffer.from(stream, "utf8");
    for (let length = 0; length < bytes.length; length += 1) {
      // The process runner never emits a partial UTF-8 sequence.
      const stdout = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, length)).replace(/\uFFFD$/, "");
      const files = parsePorcelainStatus(completeStatusRecords({ stdout, stdoutTruncated: true }), { truncated: true }).files;
      expect(files).toEqual(complete.slice(0, files.length));
    }
  });
});

const failure = (stderr = "fatal: failed"): ProcessResult => ({
  exitCode: 1,
  stdout: "",
  stderr
});

const ordinaryPushPreflight = (remoteName = "origin"): ProcessResult[] => [
  ok("main\n"),
  failure(),
  failure(),
  ok(`${remoteName}\n`),
  ok(`${remoteName}\n`)
];

const dubiousOwnershipError = [
  "fatal: detected dubious ownership in repository at 'D:/Repo'",
  "'D:/Repo' is owned by:",
  "\tEXAMPLE/owner (S-1-5-21-1000)",
  "but the current user is:",
  "\tEXAMPLE/current-user (S-1-5-21-2000)",
  "To add an exception for this directory, call:",
  "\tgit config --global --add safe.directory D:/Repo"
].join("\n");

const oid = "0123456789abcdef0123456789abcdef01234567";
// Read-context reuse is keyed by absolute repository paths, so tests that
// exercise it need a path that is absolute on every platform.
const absoluteRepoPath = path.resolve("D:/Repo");
const absoluteRepoValidation = `true\n${absoluteRepoPath}\n${path.join(absoluteRepoPath, ".git")}\n${path.join(absoluteRepoPath, ".git")}\n`;
const safeDirectoryRepoPath = path.join(path.parse(process.cwd()).root, "Repo");
const normalizedSafeDirectoryRepoPath = path.normalize(safeDirectoryRepoPath).replace(/\\/g, "/");

function trackedRecord(xy: string, path: string): string {
  return `1 ${xy} N... 100644 100644 100644 ${oid} ${oid} ${path}`;
}

function renamedRecord(xy: string, path: string): string {
  return `2 ${xy} N... 100644 100644 100644 ${oid} ${oid} R100 ${path}`;
}

function conflictedRecord(xy: string, path: string): string {
  return `u ${xy} N... 100644 100644 100644 ${oid} ${oid} ${oid} ${path}`;
}

function stdinText(call: RunnerCall): string {
  const stdin = call.options?.stdin;

  if (typeof stdin === "string") {
    return stdin;
  }

  return stdin?.toString("utf8") ?? "";
}

interface TerminalEnvSnapshot {
  NO_COLOR: string | undefined;
  FORCE_COLOR: string | undefined;
  TERM: string | undefined;
  COLORTERM: string | undefined;
}

function snapshotTerminalEnv(): TerminalEnvSnapshot {
  return {
    NO_COLOR: process.env.NO_COLOR,
    FORCE_COLOR: process.env.FORCE_COLOR,
    TERM: process.env.TERM,
    COLORTERM: process.env.COLORTERM
  };
}

function restoreTerminalEnv(snapshot: TerminalEnvSnapshot): void {
  for (const key of [
    "NO_COLOR",
    "FORCE_COLOR",
    "TERM",
    "COLORTERM"
  ] as const) {
    const value = snapshot[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

async function withTempDir<T>(callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-test-"));

  try {
    return await callback(dir);
  } finally {
    await fs.rm(dir, {
      recursive: true,
      force: true
    });
  }
}

function repoSummaryResults(repoRoot: string): ProcessResult[] {
  return [
    ok("true\n"),
    ok("main\n"),
    ok("origin/main\n"),
    ok("origin\thttps://example.test/repo.git (fetch)\norigin\thttps://example.test/repo.git (push)\n"),
    ok("\0"),
    ok(`${oid}\n`),
    ok("main\torigin/main\t*\n"),
    ok("refs/remotes/origin/main\t\n"),
    ok(`${repoRoot}\n`),
    ok("")
  ];
}

function createLfsFetchFixture(dir: string) {
  const mediaDir = path.join(dir, "lfs", "objects");
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const objectId = createHash("sha256").update(bytes).digest("hex");
  const pointer = Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${objectId}\nsize ${bytes.length}\n`);
  const objectPath = path.join(mediaDir, objectId.slice(0, 2), objectId.slice(2, 4), objectId);
  const parentHash = "a".repeat(40);
  const fetch = vi.fn<(options?: ProcessRunOptions) => Promise<ProcessResult>>(async () => {
    await fs.mkdir(path.dirname(objectPath), { recursive: true });
    await fs.writeFile(objectPath, bytes);
    return ok();
  });
  const runner = {
    run: vi.fn<ProcessRunner["run"]>(async (_command, args, options) => {
      if (args.includes("--is-inside-work-tree")) return ok("true\n");
      if (args[2] === "rev-parse" && args[3] === "--verify") return ok(`${parentHash}\n`);
      if (args[2] === "lfs" && args[3] === "env") return ok(`LocalMediaDir=${mediaDir}\n`);
      if (args[2] === "symbolic-ref") return ok("main\n");
      if (args[2] === "config") return args.at(-1) === "branch.main.remote" ? ok("origin\n") : failure();
      if (args[2] === "remote") return ok("origin\n");
      if (args.includes("--help")) return ok("--refetch  Also fetch objects that are already present locally.\n");
      if (args.includes("fetch")) return fetch(options);
      throw new Error(`Unexpected Git arguments: ${args.join(" ")}`);
    }),
    runBinary: vi.fn<NonNullable<ProcessRunner["runBinary"]>>(async () => ({ exitCode: 0, stdout: pointer, stderr: "" }))
  };
  return { runner, fetch, parentHash, bytes, pointer, objectPath };
}

describe("GitService LFS preview fetch", () => {
  it("repairs an existing corrupt object with a scoped refetch", async () => {
    await withTempDir(async (dir) => {
      const { runner, bytes, objectPath } = createLfsFetchFixture(dir);
      await fs.mkdir(path.dirname(objectPath), { recursive: true });
      await fs.writeFile(objectPath, new Uint8Array(bytes.length));
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" });
      expect(result.exitCode).toBe(0);
      expect(await fs.readFile(objectPath)).toEqual(bytes);
      const fetchArgs = runner.run.mock.calls.find(([, args]) => args.includes("fetch") && !args.includes("--help"))?.[1];
      expect(fetchArgs).toEqual(["-C", dir, "-c", "lfs.fetchrecentalways=false", "-c", "lfs.forceprogress=true", "lfs", "fetch", "--refetch", "--include=image.png", "--exclude=", "origin", "HEAD"]);
    });
  });

  it("explains a corrupt-object retry when Git LFS does not support refetch", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch, bytes, objectPath } = createLfsFetchFixture(dir);
      await fs.mkdir(path.dirname(objectPath), { recursive: true });
      const corrupt = new Uint8Array(bytes.length);
      await fs.writeFile(objectPath, corrupt);
      const run = runner.run.getMockImplementation()!;
      runner.run.mockImplementation((command, args, options) => args.includes("--help") ? Promise.resolve(ok("usage: git lfs fetch")) : run(command, args, options));
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Git LFS 3.7 or later");
      expect(fetch).not.toHaveBeenCalled();
      expect(await fs.readFile(objectPath)).toEqual(Buffer.from(corrupt));
    });
  });

  it("reports the size limit without downloading an oversized pointer", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch, pointer } = createLfsFetchFixture(dir);
      runner.runBinary.mockResolvedValue({ exitCode: 0, stdout: Buffer.from(pointer.toString().replace(/size \d+/, `size ${11 * 1024 * 1024}`)), stderr: "" });
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("10 MiB preview limit");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("does not report an absent or invalid pointer as an available preview", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      runner.runBinary.mockResolvedValue({ exitCode: 0, stdout: Buffer.from("not an image or pointer"), stderr: "" });
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("No Git LFS image version");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("does not report an available preview when another selected version is invalid", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch, pointer, parentHash, objectPath, bytes } = createLfsFetchFixture(dir);
      await fs.mkdir(path.dirname(objectPath), { recursive: true });
      await fs.writeFile(objectPath, bytes);
      runner.runBinary.mockImplementation(async (_command, args) => ({ exitCode: 0, stdout: args.at(-1)?.startsWith(parentHash) ? Buffer.from("invalid image") : pointer, stderr: "" }));
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "commit", repoPath: dir, path: "image.png", hash: oid });
      expect(result.exitCode).not.toBe(0);
      expect(result.stdout).not.toContain("already available");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("reports setup errors separately from missing objects", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      const run = runner.run.getMockImplementation()!;
      runner.run.mockImplementation((command, args, options) => args[2] === "lfs" && args[3] === "env"
        ? Promise.resolve(failure("git: 'lfs' is not a git command."))
        : run(command, args, options));
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Check that Git LFS is installed");
      expect(result.stderr).toContain("git: 'lfs' is not a git command.");
      expect(fetch).not.toHaveBeenCalled();
    });
  });

  it("streams verification failures after a successful transfer", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      fetch.mockResolvedValue(ok());
      const output: GitOutputEvent[] = [];
      const result = await new GitService(runner).fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" }, (event) => output.push(event));
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("still missing");
      expect(output).toContainEqual(expect.objectContaining({ action: "lfs-fetch", stream: "stderr", text: `${result.stderr}\n` }));
    });
  });

  it.each<GitLfsImageFetchRequest["context"]>(["status", "commit"])("limits %s preview downloads to the selected paths and refs", async (context) => {
    await withTempDir(async (dir) => {
      const { runner, parentHash } = createLfsFetchFixture(dir);
      const service = new GitService(runner);
      const request: GitLfsImageFetchRequest = context === "status"
        ? { context, repoPath: dir, path: "assets/image[1].png", side: "unstaged" }
        : { context, repoPath: dir, hash: oid, path: "assets/image[1].png", originalPath: "assets/old[1].png" };

      await expect(service.fetchLfsImageVersions(request)).resolves.toMatchObject({ exitCode: 0 });

      const fetchCalls = runner.run.mock.calls.filter(([, args]) => args.includes("fetch"));
      const expected = context === "status"
        ? [["--include=assets/image\\[1\\].png", "HEAD"]]
        : [["--include=assets/image\\[1\\].png", oid], ["--include=assets/old\\[1\\].png", parentHash]];
      expect(fetchCalls).toHaveLength(expected.length);
      for (const [index, [command, args]] of fetchCalls.entries()) {
        expect(command).toBe("git");
        expect(args.slice(0, 4)).toEqual(["-C", dir, "-c", "lfs.fetchrecentalways=false"]);
        expect(args.slice(args.indexOf("lfs"))).toEqual(["lfs", "fetch", expected[index]![0], "--exclude=", "origin", expected[index]![1]]);
      }
      expect(runner.run.mock.calls.filter(([, args]) => args.includes("config")).every(([, args]) => args.includes("--get"))).toBe(true);
    });
  });

  it("streams progress through repository activity before the download completes", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      const download = fetch.getMockImplementation()!;
      const output: GitOutputEvent[] = [];
      const flush = vi.fn();
      fetch.mockImplementationOnce(async (options) => {
        expect(options?.timeoutMs).toBe(NETWORK_OPERATION_TIMEOUT_MS);
        options?.onOutput?.({ stream: "stdout", text: "Downloading LFS objects: 50% (1/2), 4 KB | 1 KB/s\r" });
        options?.onOutput?.({ stream: "stderr", text: "Fetching reference HEAD\n" });
        expect(output).toEqual(expect.arrayContaining([
          expect.objectContaining({ repoPath: dir, action: "lfs-fetch", stream: "stdout", text: "Downloading LFS objects: 50% (1/2), 4 KB | 1 KB/s\r" }),
          expect.objectContaining({ repoPath: dir, action: "lfs-fetch", stream: "stderr", text: "Fetching reference HEAD\n" })
        ]));
        expect(output.every((event) => event.exitCode === undefined)).toBe(true);
        return download(options);
      });

      const service = new GitService(runner);
      const result = await runWithRepositoryGitOutput({ write: (event) => output.push(event), flush }, dir, (onOutput) =>
        service.fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" }, onOutput));

      expect(result).toMatchObject({ exitCode: 0, outputStreamed: true });
      expect(runner.run.mock.calls.find(([, args]) => args.includes("fetch"))?.[1]).toContain("lfs.forceprogress=true");
      expect(output.at(-1)).toMatchObject({ repoPath: dir, action: "lfs-fetch", exitCode: 0 });
      expect(new Set(output.map((event) => event.runId)).size).toBe(1);
      expect(flush).toHaveBeenCalledOnce();
    });
  });

  it.each(["timedOut", "aborted"] as const)("keeps %s visible with existing transfer diagnostics", async (terminationReason) => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      const error = terminationReason === "timedOut" ? "Command timed out after 1800000ms." : "Command was cancelled.";
      fetch.mockResolvedValueOnce({ exitCode: -1, stdout: "partial transfer", stderr: "Fetching reference HEAD", error, terminationReason });
      const output: GitOutputEvent[] = [];
      const service = new GitService(runner);

      const result = await service.fetchLfsImageVersions({ context: "status", repoPath: dir, path: "image.png", side: "unstaged" }, (event) => output.push(event));

      expect(result).toMatchObject({ exitCode: -1, stdout: "partial transfer", stderr: `Fetching reference HEAD\n${error}` });
      expect(output).toContainEqual(expect.objectContaining({ stream: "stderr", text: `${error}\n` }));
    });
  });

  it("keeps the repository cancellation signal on the preview transfer", async () => {
    await withTempDir(async (dir) => {
      const { runner, fetch } = createLfsFetchFixture(dir);
      const controller = new AbortController();
      const cancellable = new CancellableProcessRunner(runner);
      const service = new GitService(cancellable);
      fetch.mockImplementationOnce(async (options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort();
        expect(options?.signal?.aborted).toBe(true);
        return { exitCode: 0, stdout: "", stderr: "partial transfer", error: "Command was cancelled.", terminationReason: "aborted" };
      });

      const result = await cancellable.runWithSignal(controller.signal, () => service.fetchLfsImageVersions({
        context: "status", repoPath: dir, path: "image.png", side: "unstaged"
      }));

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain("Command was cancelled.");
      expect(fetch).toHaveBeenCalledOnce();
    });
  });
});

interface RealRecoveryFixture {
  writer: string;
  work: string;
  baseOid: string;
  originalHead: string;
  service: GitService;
  run(args: string[]): Promise<ProcessResult>;
}

async function createRealRecoveryFixture(
  dir: string,
  branchName: string,
  remoteFile: string,
  remoteContent: string,
  localFile: string,
  localContent: string
): Promise<RealRecoveryFixture> {
  const remote = path.join(dir, "remote.git");
  const writer = path.join(dir, "writer");
  const work = path.join(dir, "work");
  const runner = new NodeProcessRunner();
  const run = async (args: string[]): Promise<ProcessResult> => {
    const result = await runner.run("git", args);
    expect(result.exitCode, result.stderr).toBe(0);
    return result;
  };

  await run(["init", "--bare", remote]);
  await run(["init", "-b", "main", writer]);
  await run(["-C", writer, "config", "user.name", "Githead Test"]);
  await run(["-C", writer, "config", "user.email", "githead@example.test"]);
  await fs.writeFile(path.join(writer, "base.txt"), "base\n", "utf8");
  await run(["-C", writer, "add", "base.txt"]);
  await run(["-C", writer, "commit", "-m", "Base"]);
  const baseOid = (await run(["-C", writer, "rev-parse", "HEAD"])).stdout.trim();
  await run(["-C", writer, "switch", "-c", branchName]);
  await fs.writeFile(path.join(writer, remoteFile), remoteContent, "utf8");
  await run(["-C", writer, "add", remoteFile]);
  await run(["-C", writer, "commit", "-m", "Old remote commit"]);
  await run(["-C", writer, "remote", "add", "origin", remote]);
  await run(["-C", writer, "push", "--set-upstream", "origin", branchName]);

  await run(["clone", "--branch", branchName, remote, work]);
  await run(["-C", work, "config", "user.name", "Githead Test"]);
  await run(["-C", work, "config", "user.email", "githead@example.test"]);
  // Recovery starts from a rejected fast-forward-only pull, independent of machine policy.
  await run(["-C", work, "config", "pull.ff", "only"]);
  await fs.writeFile(path.join(work, localFile), localContent, "utf8");
  await run(["-C", work, "add", localFile]);
  await run(["-C", work, "commit", "-m", "Local commit"]);
  const originalHead = (await run(["-C", work, "rev-parse", "HEAD"])).stdout.trim();

  return {
    writer,
    work,
    baseOid,
    originalHead,
    service: new GitService(runner),
    run
  };
}

describe("GitService", () => {
  it("streams commit file versions through the shared runner and preserves failures", async () => {
    const runner = new FakeRunner([{
      exitCode: -1,
      stdout: "",
      stderr: "fatal: unable to read blob",
      error: "Command was cancelled."
    }]);
    const service = new GitService(runner);

    await expect(service.writeCommitFileVersionToPath(
      "D:\\Repo",
      oid,
      "assets/large.bin",
      "D:\\Temp\\large.bin"
    )).resolves.toEqual({
      exitCode: -1,
      stderr: "fatal: unable to read blob",
      error: "Command was cancelled."
    });
    expect(runner.calls).toEqual([{
      command: "git",
      args: ["-C", "D:\\Repo", "cat-file", "blob", `${oid}:assets/large.bin`],
      options: {
        stdoutFilePath: "D:\\Temp\\large.bin"
      }
    }]);
  });

  it("loads working MDX plus staged and commit Markdown preview versions", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "README.mdx"), "# Working MDX\n", "utf8");
      // The repository check runs once; later reads of the same repository reuse it.
      const runner = new FakeRunner([
        ok("true\n"), ok(`${dir}\n`),
        ok("# Staged\n"),
        ok("# Commit\n")
      ]);
      const service = new GitService(runner);

      await expect(service.getFilePreview({ repoPath: dir, path: "README.mdx", source: { kind: "working" } }))
        .resolves.toEqual({ path: "README.mdx", text: "# Working MDX\n" });
      await expect(service.getFilePreview({ repoPath: dir, path: "README.md", source: { kind: "staged" } }))
        .resolves.toEqual({ path: "README.md", text: "# Staged\n" });
      await expect(service.getFilePreview({ repoPath: dir, path: "README.md", source: { kind: "commit", hash: oid } }))
        .resolves.toEqual({ path: "README.md", text: "# Commit\n" });

      expect(runner.calls[0]?.args).toEqual(expect.arrayContaining(["rev-parse", "--is-inside-work-tree"]));
      expect(runner.calls[2]?.args).toEqual(["-C", dir, "cat-file", "blob", ":README.md"]);
      expect(runner.calls[3]?.args).toEqual(["-C", dir, "cat-file", "blob", `${oid}:README.md`]);
      expect(runner.calls).toHaveLength(4);
    });
  });

  it("rejects unsafe, missing, invalid-revision, and oversized Markdown previews", async () => {
    const oversized = "x".repeat(1_000_001);
    // An absolute path enables the shared repository check on every platform.
    const repoPath = path.resolve("D:/Repo");
    const runner = new FakeRunner([
      ok("true\n"),
      // A failed read on a reused check revalidates, then the next read checks again.
      failure("fatal: not found"), ok("true\n"),
      ok("true\n"), ok(oversized)
    ]);
    const service = new GitService(runner);

    await expect(service.getFilePreview({ repoPath, path: "../README.md", source: { kind: "staged" } }))
      .rejects.toThrow("inside the repository");
    await expect(service.getFilePreview({ repoPath, path: "README.md", source: { kind: "commit", hash: "HEAD~1" } }))
      .rejects.toThrow("Commit hash is invalid");
    await expect(service.getFilePreview({ repoPath, path: "README.md", source: { kind: "staged" } }))
      .rejects.toThrow("fatal: not found");
    await expect(service.getFilePreview({ repoPath, path: "README.md", source: { kind: "staged" } }))
      .rejects.toThrow("larger than 1 MB");
  });

  it("parses NUL-delimited worktree records and preserves worktree state", () => {
    const parsed = parseWorktrees([
      "worktree D:/Repo", `HEAD ${oid}`, "branch refs/heads/main", "",
      "worktree D:/Repo feature", `HEAD ${oid}`, "branch refs/heads/feature/nav", "locked portable drive", "",
      "worktree D:/Missing", `HEAD ${oid}`, "detached", "prunable gitdir file points to non-existent location", ""
    ].join("\0"));

    expect(parsed).toEqual([
      expect.objectContaining({ path: path.normalize("D:/Repo"), branch: "main", isMain: true, isBare: false }),
      expect.objectContaining({ path: path.normalize("D:/Repo feature"), branch: "feature/nav", isMain: false, locked: true, lockReason: "portable drive" }),
      expect.objectContaining({ path: path.normalize("D:/Missing"), branch: null, isDetached: true, prunable: true, prunableReason: "gitdir file points to non-existent location" })
    ]);
  });

  it("parses bare and reasonless locked worktrees", () => {
    expect(parseWorktrees(["worktree D:/Bare.git", "bare", "", "worktree D:/Linked", `HEAD ${oid}`, "detached", "locked", ""].join("\0"))).toEqual([
      expect.objectContaining({ isMain: false, isBare: true }),
      expect.objectContaining({ isMain: false, isDetached: true, locked: true, lockReason: null })
    ]);
  });

  it("retries transient status failures before checking worktree removal", async () => {
    const repo = path.resolve("D:/Repo");
    const linked = path.resolve("D:/Repo-feature");
    const worktrees = [
      `worktree ${repo}`,
      `HEAD ${oid}`,
      "branch refs/heads/main",
      "",
      `worktree ${linked}`,
      `HEAD ${oid}`,
      "branch refs/heads/feature",
      ""
    ].join("\0");
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${path.join(repo, ".git")}\n`),
      ok(worktrees),
      failure("fatal: transient status failure"),
      ok("? dirty.txt\0")
    ]);
    const service = new GitService(runner);

    await expect(service.checkWorktreeRemoval({ repoPath: repo, worktreePath: linked })).resolves.toMatchObject({
      canRemove: false,
      canForceRemove: true,
      isClean: false,
      reason: "Worktree has uncommitted or untracked files."
    });
    expect(runner.calls.filter((call) => call.args.includes("status"))).toHaveLength(2);
  });

  it("matches a worktree request through a filesystem path alias", async () => {
    await withTempDir(async (dir) => {
      const repo = path.join(dir, "Repo");
      const linked = path.join(dir, "Repo-feature");
      const linkedAlias = path.join(dir, "Repo-feature-alias");
      await fs.mkdir(repo);
      await fs.mkdir(linked);
      await fs.symlink(linked, linkedAlias, process.platform === "win32" ? "junction" : "dir");
      const worktrees = [
        `worktree ${repo}`,
        `HEAD ${oid}`,
        "branch refs/heads/main",
        "",
        `worktree ${linked}`,
        `HEAD ${oid}`,
        "branch refs/heads/feature",
        ""
      ].join("\0");
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${path.join(repo, ".git")}\n`),
        ok(worktrees),
        ok("? dirty.txt\0")
      ]);
      const service = new GitService(runner);

      await expect(service.checkWorktreeRemoval({ repoPath: repo, worktreePath: linkedAlias })).resolves.toMatchObject({
        canRemove: false,
        canForceRemove: true,
        isClean: false,
        reason: "Worktree has uncommitted or untracked files."
      });
    });
  });

  it("creates, discovers, checks, and safely removes a linked worktree", async () => {
    await withTempDir(async (dir) => {
      const repo = path.join(dir, "Repo");
      const linked = path.join(dir, "Repo-feature");
      const runner = new NodeProcessRunner();
      const run = async (args: string[]): Promise<void> => {
        const result = await runner.run("git", args);
        expect(result.exitCode, result.stderr).toBe(0);
      };
      await run(["init", "-b", "main", repo]);
      await run(["-C", repo, "config", "user.name", "Githead Test"]);
      await run(["-C", repo, "config", "user.email", "githead@example.test"]);
      await fs.writeFile(path.join(repo, "README.md"), "test\n", "utf8");
      await run(["-C", repo, "add", "README.md"]);
      await run(["-C", repo, "commit", "-m", "Initial"]);
      await run(["-C", repo, "branch", "feature"]);

      const runSpy = vi.spyOn(runner, "run");
      const onOutput = vi.fn();
      const service = new GitService(runner);
      await expect(service.createWorktree({ repoPath: repo, destinationPath: linked, mode: "existing-branch", branchName: "feature" }, onOutput)).resolves.toMatchObject({ exitCode: 0 });
      expect(runSpy).toHaveBeenCalledWith("git", ["-C", repo, "worktree", "add", "--", linked, "feature"], expect.objectContaining({ timeoutMs: 0, onOutput: expect.any(Function) }));
      expect(onOutput).toHaveBeenCalledWith(expect.objectContaining({ action: "worktree-add", stream: "stderr" }));
      const canonicalLinkedPath = await fs.realpath(linked);
      await expect(service.getWorktrees(repo)).resolves.toMatchObject({ worktrees: [expect.objectContaining({ isMain: true, branch: "main" }), expect.objectContaining({ path: path.normalize(canonicalLinkedPath), branch: "feature" })] });

      await fs.writeFile(path.join(linked, "dirty.txt"), "dirty\n", "utf8");
      await expect(service.checkWorktreeRemoval({ repoPath: repo, worktreePath: linked })).resolves.toMatchObject({ canRemove: false, canForceRemove: true, isClean: false });
      await expect(service.removeWorktree({ repoPath: repo, worktreePath: linked })).resolves.toMatchObject({ exitCode: -1, stderr: "Worktree has uncommitted or untracked files." });
      await expect(service.removeWorktree({ repoPath: repo, worktreePath: linked, force: true })).resolves.toMatchObject({ exitCode: 0 });
      await expect(fs.stat(linked)).rejects.toMatchObject({ code: "ENOENT" });
      await expect(service.createWorktree({ repoPath: repo, destinationPath: linked, mode: "new-branch", branchName: "fresh", startPoint: "HEAD", track: false })).resolves.toMatchObject({ exitCode: 0 });
      expect(runSpy).toHaveBeenCalledWith("git", ["-C", repo, "worktree", "add", "-b", "fresh", "--", linked, "HEAD"], { timeoutMs: 0 });
      await expect(service.removeWorktree({ repoPath: repo, worktreePath: linked })).resolves.toMatchObject({ exitCode: 0 });
    });
  });

  it("parses porcelain v2 submodule commit and dirty flags", () => {
    const parsed = parsePorcelainStatus([
      `1 .M S.MU 160000 160000 160000 ${oid} ${oid} vendor/engine`,
      ""
    ].join("\0"));

    expect(parsed.files[0]).toMatchObject({
      path: "vendor/engine",
      isUnstaged: true,
      submodule: {
        commitChanged: false,
        trackedChanges: true,
        untrackedChanges: true,
        canStage: false
      }
    });
  });

  it("runs recursive recorded-commit submodule lifecycle commands", async () => {
    const runner = new FakeRunner([ok("true\n"), ok(), ok("true\n"), ok()]);
    const service = new GitService(runner);

    await expect(service.updateSubmodules({ repoPath: "D:\\Repo", path: "vendor/engine" })).resolves.toMatchObject({ exitCode: 0 });
    await expect(service.syncSubmodules({ repoPath: "D:\\Repo" })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls[1]?.args).toEqual(["-C", "D:\\Repo", "submodule", "update", "--init", "--recursive", "--", "vendor/engine"]);
    expect(runner.calls[3]?.args).toEqual(["-C", "D:\\Repo", "submodule", "sync", "--recursive"]);
  });

  it("creates terminal color env with sensible defaults", () => {
    expect(createTerminalColorEnv({})).toMatchObject({
      FORCE_COLOR: "1",
      TERM: "xterm-256color",
      COLORTERM: "truecolor"
    });
  });

  it("preserves existing terminal color env values", () => {
    expect(createTerminalColorEnv({
      FORCE_COLOR: "3",
      TERM: "xterm-direct",
      COLORTERM: "24bit"
    })).toMatchObject({
      FORCE_COLOR: "3",
      TERM: "xterm-direct",
      COLORTERM: "24bit"
    });
  });

  it("honors NO_COLOR when creating terminal color env", () => {
    expect(createTerminalColorEnv({
      NO_COLOR: "1"
    })).toBeUndefined();
  });

  it("maps fetch to the expected git command", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("done\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "fetch"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: ["-C", "D:\\Repo", "-c", "fetch.prune=true", "fetch", "--all"],
      options: expect.objectContaining({
        timeoutMs: 30 * 60_000
      })
    });
  });

  it("creates and clears pull snapshots around a normal pull", async () => {
    const oldUpstream = "1".repeat(40);
    const head = "2".repeat(40);
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/recovery\n"),
      ok(`${head}\n`),
      ok(`${oldUpstream}\n`),
      ok(),
      ok(),
      ok("updated\n"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({ repoPath: "D:\\Repo", action: "pull" });

    expect(result.exitCode).toBe(0);
    expect(result.pullRecovery).toBeUndefined();
    expect(runner.calls.map((call) => call.args)).toContainEqual(["-C", "D:\\Repo", "pull", "--ff-only"]);
    expect(runner.calls.slice(-2).map((call) => call.args)).toEqual([
      ["-C", "D:\\Repo", "update-ref", "-d", "refs/githead/pull-base/feature/recovery"],
      ["-C", "D:\\Repo", "update-ref", "-d", "refs/githead/pull-head/feature/recovery"]
    ]);
  });

  it("returns structured recovery data when pull sees a forced update", async () => {
    const oldUpstream = "1".repeat(40);
    const newUpstream = "3".repeat(40);
    const head = "2".repeat(40);
    const notAncestor: ProcessResult = { exitCode: 1, stdout: "", stderr: "" };
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/recovery\n"),
      ok(`${head}\n`),
      ok(`${oldUpstream}\n`),
      ok(),
      ok(),
      failure("fatal: Not possible to fast-forward, aborting."),
      ok(`${oldUpstream}\n`),
      ok(`origin/feature/recovery\0${newUpstream}\n`),
      notAncestor,
      ok(`${head}\n`),
      ok(),
      ok("2\n"),
      notAncestor,
      ok(),
      ok("feature/recovery\n"),
      ok(`${head}\n`)
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({ repoPath: "D:\\Repo", action: "pull" });

    expect(result.exitCode).toBe(1);
    expect(result.pullRecovery).toEqual({
      branchName: "feature/recovery",
      upstreamName: "origin/feature/recovery",
      oldUpstreamOid: oldUpstream,
      newUpstreamOid: newUpstream,
      originalHeadOid: head,
      localCommitCount: 2,
      hasWorkingChanges: false,
      canReapply: true,
      phase: "ready"
    });
    expect(runner.calls.some((call) => call.args.includes("refs/githead/pull-base/feature/recovery"))).toBe(true);
  });

  it("reapplies only local commits and keeps a durable recovery ref", async () => {
    const oldUpstream = "1".repeat(40);
    const newUpstream = "3".repeat(40);
    const head = "2".repeat(40);
    const notFound: ProcessResult = { exitCode: 1, stdout: "", stderr: "" };
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/recovery\n"),
      ok(`${oldUpstream}\n`),
      ok(`origin/feature/recovery\0${newUpstream}\n`),
      notFound,
      ok(`${head}\n`),
      ok(),
      ok("2\n"),
      notFound,
      ok(),
      ok("feature/recovery\n"),
      ok(`${head}\n`),
      ok("feature/recovery\n"),
      ok(`${head}\n`),
      ok(),
      ok("Successfully rebased.\n"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.resolvePullRecovery({
      repoPath: "D:\\Repo",
      branchName: "feature/recovery",
      action: "reapply"
    });

    expect(result).toMatchObject({
      exitCode: 0,
      outcome: "complete",
      recovery: null,
      recoveryRef: "refs/githead/recovery/feature/recovery"
    });
    expect(runner.calls.map((call) => call.args)).toContainEqual([
      "-C", "D:\\Repo", "update-ref", "refs/githead/recovery/feature/recovery", head
    ]);
    expect(runner.calls.map((call) => call.args)).toContainEqual([
      "-C", "D:\\Repo", "rebase", "--onto", newUpstream, oldUpstream, "feature/recovery"
    ]);
  });

  it("recovers a real force-updated branch without restoring removed remote commits", async () => {
    await withTempDir(async (dir) => {
      const { writer, work, baseOid, originalHead, service, run } = await createRealRecoveryFixture(
        dir,
        "feature/recovery",
        "removed-by-rewrite.txt",
        "old remote history\n",
        "local.txt",
        "local work\n"
      );

      await run(["-C", writer, "reset", "--hard", baseOid]);
      await fs.writeFile(path.join(writer, "new-remote.txt"), "new remote history\n", "utf8");
      await run(["-C", writer, "add", "new-remote.txt"]);
      await run(["-C", writer, "commit", "-m", "New remote commit"]);
      await run(["-C", writer, "push", "--force", "origin", "feature/recovery"]);

      const pull = await service.runGitAction({ repoPath: work, action: "pull" });
      expect(pull.exitCode).not.toBe(0);
      expect(pull).toMatchObject({ pullRecovery: { localCommitCount: 1, canReapply: true } });

      const recovery = await service.resolvePullRecovery({ repoPath: work, branchName: "feature/recovery", action: "reapply" });
      expect(recovery).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect((await fs.readFile(path.join(work, "local.txt"), "utf8")).trim()).toBe("local work");
      expect((await fs.readFile(path.join(work, "new-remote.txt"), "utf8")).trim()).toBe("new remote history");
      await expect(fs.stat(path.join(work, "removed-by-rewrite.txt"))).rejects.toMatchObject({ code: "ENOENT" });
      expect((await run(["-C", work, "rev-list", "--count", "origin/feature/recovery..HEAD"])).stdout.trim()).toBe("1");
      expect((await run(["-C", work, "rev-parse", "refs/githead/recovery/feature/recovery"])).stdout.trim()).toBe(originalHead);
    });
  }, 15_000);

  it("keeps a real force-update conflict recoverable after abort", async () => {
    await withTempDir(async (dir) => {
      const { writer, work, baseOid, originalHead, service, run } = await createRealRecoveryFixture(
        dir,
        "feature/conflict",
        "conflict.txt",
        "old remote value\n",
        "conflict.txt",
        "local value\n"
      );

      await run(["-C", writer, "reset", "--hard", baseOid]);
      await fs.writeFile(path.join(writer, "conflict.txt"), "rewritten remote value\n", "utf8");
      await run(["-C", writer, "add", "conflict.txt"]);
      await run(["-C", writer, "commit", "-m", "Rewritten conflict base"]);
      await run(["-C", writer, "push", "--force", "origin", "feature/conflict"]);

      const conflictPull = await service.runGitAction({ repoPath: work, action: "pull" });
      expect(conflictPull.pullRecovery).toMatchObject({ branchName: "feature/conflict", phase: "ready" });
      const conflicted = await service.resolvePullRecovery({ repoPath: work, branchName: "feature/conflict", action: "reapply" });
      expect(conflicted).toMatchObject({ outcome: "conflicts", recovery: { phase: "rebase-conflicts" } });
      const aborted = await service.resolvePullRecovery({ repoPath: work, branchName: "feature/conflict", action: "abort" });
      expect(aborted).toMatchObject({ exitCode: 0, outcome: "ready", recovery: { phase: "ready" } });
      expect((await run(["-C", work, "rev-parse", "HEAD"])).stdout.trim()).toBe(originalHead);
      expect((await fs.readFile(path.join(work, "conflict.txt"), "utf8")).trim()).toBe("local value");
    });
  }, 15_000);

  it("pushes commits before pushing tags", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      failure(),
      failure(),
      ok("origin\n"),
      ok("origin\n"),
      ok("branch pushed\n"),
      ok("tags pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "push"
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("branch pushed\ntags pushed\n");
    expect(runner.calls.slice(-2)).toMatchObject([
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "push",
          "origin"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "push",
          "origin",
          "--tags"
        ]
      }
    ]);
  });

  it("does not push tags when pushing commits fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      failure(),
      failure(),
      ok("origin\n"),
      ok("origin\n"),
      failure("fatal: no upstream configured")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "push"
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("fatal: no upstream configured");
    expect(runner.calls).toHaveLength(7);
    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: [
        "-C",
        "D:\\Repo",
        "push",
        "origin"
      ]
    });
  });

  it("uses one ordinary push with follow-tags for reachable annotated tags", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      ok("branch and annotated tags pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({ repoPath: "D:\\Repo", action: "push" }, undefined, {
      tagPushBehavior: "follow"
    });

    expect(result).toMatchObject({
      exitCode: 0,
      push: {
        branchSucceeded: true,
        partialSuccess: false,
        remoteName: "origin",
        tagPushBehavior: "follow",
        tagOutcome: "included-with-branch"
      }
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C", "D:\\Repo", "push", "--follow-tags", "origin"
    ]);
  });

  it("uses one branch-only ordinary push when automatic tags are disabled", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      ok("branch pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({ repoPath: "D:\\Repo", action: "push" }, undefined, {
      tagPushBehavior: "none"
    });

    expect(result.push).toMatchObject({
      branchSucceeded: true,
      tagPushBehavior: "none",
      tagOutcome: "not-requested"
    });
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "push", "origin"]);
  });

  it("rejects an option-like configured ordinary push remote", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight("--mirror")
    ]);
    const result = await new GitService(runner).runGitAction({
      repoPath: "D:\\Repo",
      action: "push"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Push remote names cannot start with a dash."
    });
    expect(runner.calls.some((call) => call.args.includes("push"))).toBe(false);
  });

  it("reports partial success when an ordinary tag push fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight("upstream"),
      ok("branch pushed\n"),
      failure("fatal: tag rejected")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({ repoPath: "D:\\Repo", action: "push" });

    expect(result).toMatchObject({
      exitCode: 1,
      push: {
        branchSucceeded: true,
        partialSuccess: true,
        remoteName: "upstream",
        tagOutcome: "failed"
      }
    });
    expect(result.stderr).toContain("Branch push to 'upstream' succeeded");
    expect(result.stderr).toContain("The branch remains pushed and was not rolled back.");
  });

  it("does not start the tag phase when cancellation arrives between phases", async () => {
    const controller = new AbortController();
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      ok("branch pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction(
      { repoPath: "D:\\Repo", action: "push" },
      (event) => {
        if (event.stream === "stdout" && event.text.includes("branch pushed")) controller.abort();
      },
      { tagPushBehavior: "all", signal: controller.signal }
    );

    expect(result.push).toMatchObject({
      branchSucceeded: true,
      partialSuccess: true,
      tagOutcome: "cancelled"
    });
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "push", "origin"]);
    expect(result.stderr).toContain("automatic tag pushing was cancelled");
  });

  it("snapshots tag behavior before an active ordinary push can observe later changes", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      ok("branch pushed\n"),
      ok("tags pushed\n")
    ]);
    const service = new GitService(runner);
    const options: { tagPushBehavior: "all" | "none" } = { tagPushBehavior: "all" };

    const operation = service.runGitAction({ repoPath: "D:\\Repo", action: "push" }, undefined, options);
    options.tagPushBehavior = "none";
    const result = await operation;

    expect(result.push?.tagPushBehavior).toBe("all");
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "push", "origin", "--tags"]);
  });

  it("reports a tag-phase timeout as partial success and keeps phase output distinct", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      ok("branch pushed\n"),
      {
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: "Command timed out.",
        terminationReason: "timedOut"
      }
    ]);
    const service = new GitService(runner);
    const output: string[] = [];
    const outputActions: string[] = [];

    const result = await service.runGitAction(
      { repoPath: "D:\\Repo", action: "push" },
      (event) => {
        output.push(event.text);
        outputActions.push(event.action);
      }
    );

    expect(result.push).toMatchObject({
      branchSucceeded: true,
      partialSuccess: true,
      tagOutcome: "timed-out"
    });
    expect(result.stderr).toContain("automatic tag pushing timed out");
    expect(output.join("")).toContain("[Branch push]");
    expect(output.join("")).toContain("[Tag push]");
    expect(outputActions).toContain("push:branch");
    expect(outputActions).toContain("push:tags");
  });

  it("pushes HEAD to a selected remote branch before pushing tags to that remote", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/source\n"),
      ok("origin\nupstream\n"),
      ok("release/candidate\n"),
      ok("branch pushed\n"),
      ok("tags pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "push",
      pushTarget: {
        sourceBranch: "feature/source",
        remoteName: "upstream",
        destinationBranch: "release/candidate"
      }
    });

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("branch pushed\ntags pushed\n");
    expect(runner.calls.slice(1)).toMatchObject([
      { args: ["-C", "D:\\Repo", "branch", "--show-current"] },
      { args: ["-C", "D:\\Repo", "remote"] },
      { args: ["-C", "D:\\Repo", "check-ref-format", "--branch", "release/candidate"] },
      { args: ["-C", "D:\\Repo", "push", "upstream", "HEAD:refs/heads/release/candidate"] },
      { args: ["-C", "D:\\Repo", "push", "upstream", "--tags"] }
    ]);
  });

  it("preserves the selected remote and refspec for follow-tags and branch-only targeted pushes", async () => {
    for (const [tagPushBehavior, expectedArgs] of [
      ["follow", ["-C", "D:\\Repo", "push", "--follow-tags", "upstream", "HEAD:refs/heads/release/candidate"]],
      ["none", ["-C", "D:\\Repo", "push", "upstream", "HEAD:refs/heads/release/candidate"]]
    ] as const) {
      const runner = new FakeRunner([
        ok("true\n"),
        ok("feature/source\n"),
        ok("origin\nupstream\n"),
        ok("release/candidate\n"),
        ok("branch pushed\n")
      ]);

      const result = await new GitService(runner).runGitAction({
        repoPath: "D:\\Repo",
        action: "push",
        pushTarget: {
          sourceBranch: "feature/source",
          remoteName: "upstream",
          destinationBranch: "release/candidate"
        }
      }, undefined, { tagPushBehavior });

      expect(result.exitCode).toBe(0);
      expect(result.push?.remoteName).toBe("upstream");
      expect(runner.calls.at(-1)?.args).toEqual(expectedArgs);
    }
  });

  it("rejects a targeted push when the current branch changed", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/other\n")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "push",
      pushTarget: {
        sourceBranch: "feature/source",
        remoteName: "origin",
        destinationBranch: "release/candidate"
      }
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Current branch changed before pushing. Refresh and try again.");
    expect(runner.calls).toHaveLength(2);
  });

  it("rejects targeted pushes to missing remotes and invalid branch names", async () => {
    const missingRemoteRunner = new FakeRunner([
      ok("true\n"),
      ok("feature/source\n"),
      ok("origin\n")
    ]);
    const missingRemoteResult = await new GitService(missingRemoteRunner).runGitAction({
      repoPath: "D:\\Repo",
      action: "push",
      pushTarget: {
        sourceBranch: "feature/source",
        remoteName: "missing",
        destinationBranch: "release/candidate"
      }
    });
    expect(missingRemoteResult.exitCode).toBe(-1);
    expect(missingRemoteResult.stderr).toBe("Remote is invalid.");

    const invalidBranchRunner = new FakeRunner([
      ok("true\n"),
      ok("feature/source\n"),
      ok("origin\n"),
      failure("fatal: invalid branch name")
    ]);
    const invalidBranchResult = await new GitService(invalidBranchRunner).runGitAction({
      repoPath: "D:\\Repo",
      action: "push",
      pushTarget: {
        sourceBranch: "feature/source",
        remoteName: "origin",
        destinationBranch: "invalid branch"
      }
    });
    expect(invalidBranchResult.exitCode).toBe(-1);
    expect(invalidBranchResult.stderr).toBe("fatal: invalid branch name");
    expect(invalidBranchRunner.calls).toHaveLength(4);
  });

  it("does not push targeted tags when the branch push fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/source\n"),
      ok("origin\n"),
      ok("release/candidate\n"),
      failure("rejected non-fast-forward")
    ]);
    const service = new GitService(runner);

    const result = await service.runGitAction({
      repoPath: "D:\\Repo",
      action: "push",
      pushTarget: {
        sourceBranch: "feature/source",
        remoteName: "origin",
        destinationBranch: "release/candidate"
      }
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("rejected non-fast-forward");
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "push",
      "origin",
      "HEAD:refs/heads/release/candidate"
    ]);
  });

  it("publishes a branch with upstream before pushing tags to the same remote", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("origin\n"),
      ok("feature/x\n"),
      ok("branch published\n"),
      ok("tags pushed\n")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "origin"
    });

    expect(result.action).toBe("publish");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe("branch published\ntags pushed\n");
    expect(runner.calls).toMatchObject([
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "rev-parse",
          "--is-inside-work-tree"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "check-ref-format",
          "--branch",
          "feature/x"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "show-ref",
          "--verify",
          "--quiet",
          "refs/heads/feature/x"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "remote"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "branch",
          "--show-current"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "push",
          "--set-upstream",
          "origin",
          "feature/x"
        ]
      },
      {
        command: "git",
        args: [
          "-C",
          "D:\\Repo",
          "push",
          "origin",
          "--tags"
        ]
      }
    ]);
  });

  it("preserves upstream publication for follow-tags and branch-only modes", async () => {
    for (const [tagPushBehavior, expectedArgs] of [
      ["follow", ["-C", "D:\\Repo", "push", "--follow-tags", "--set-upstream", "origin", "feature/x"]],
      ["none", ["-C", "D:\\Repo", "push", "--set-upstream", "origin", "feature/x"]]
    ] as const) {
      const runner = new FakeRunner([
        ok("true\n"),
        ok("feature/x\n"),
        ok(""),
        ok("origin\n"),
        ok("feature/x\n"),
        ok("branch published\n")
      ]);

      const result = await new GitService(runner).publishBranch({
        repoPath: "D:\\Repo",
        branchName: "feature/x",
        remoteName: "origin"
      }, undefined, { tagPushBehavior });

      expect(result.exitCode).toBe(0);
      expect(result.push).toMatchObject({
        branchSucceeded: true,
        remoteName: "origin",
        tagPushBehavior
      });
      expect(runner.calls.at(-1)?.args).toEqual(expectedArgs);
    }
  });

  it("does not push tags when publishing a branch fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("origin\n"),
      ok("feature/x\n"),
      failure("fatal: rejected")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "origin"
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("fatal: rejected");
    expect(runner.calls).toHaveLength(6);
  });

  it("reports tag push failure after a branch is published", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("upstream\norigin\n"),
      ok("feature/x\n"),
      ok("branch published\n"),
      failure("fatal: tag rejected")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "upstream"
    });

    expect(result.exitCode).toBe(1);
    expect(result.stdout).toBe("branch published\n");
    expect(result.stderr).toContain("Branch push to 'upstream' succeeded");
    expect(result.stderr).toContain("fatal: tag rejected");
    expect(result.push).toMatchObject({
      branchSucceeded: true,
      partialSuccess: true,
      remoteName: "upstream",
      tagOutcome: "failed"
    });
    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: [
        "-C",
        "D:\\Repo",
        "push",
        "upstream",
        "--tags"
      ]
    });
  });

  it("rejects invalid publish remotes", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("origin\n")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "missing"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Remote is invalid.");
    expect(runner.calls).toHaveLength(4);
  });

  it("rejects option-like publish remotes before running git push", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok("")
    ]);
    const result = await new GitService(runner).publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "--receive-pack=./evil.sh"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Push remote names cannot start with a dash."
    });
    expect(runner.calls.some((call) => call.args.includes("push"))).toBe(false);
  });

  it("rejects publishing when the current branch changed", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("origin\n"),
      ok("main\n")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "origin"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Current branch changed before publishing. Refresh and try again.");
    expect(runner.calls).toHaveLength(5);
  });

  it("rejects publishing from detached HEAD", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/x\n"),
      ok(""),
      ok("origin\n"),
      ok("")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/x",
      remoteName: "origin"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Current branch changed before publishing. Refresh and try again.");
    expect(runner.calls).toHaveLength(5);
  });

  it("rejects publish branch names that start with a dash", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.publishBranch({
      repoPath: "D:\\Repo",
      branchName: "-bad",
      remoteName: "origin"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Branch name cannot start with a dash.");
    expect(runner.calls).toHaveLength(1);
  });

  it("rejects non-repository folders in summaries", async () => {
    const runner = new FakeRunner([
      failure("fatal: not a git repository")
    ]);
    const service = new GitService(runner);

    const summary = await service.getRepoSummary("D:\\NotRepo");

    expect(summary.isValid).toBe(false);
    expect(summary.validationErrors).toContain("Selected folder is not a git repository.");
    expect(runner.calls).toHaveLength(1);
  });

  it("adds terminal color environment hints to visible git action output", async () => {
    const original = snapshotTerminalEnv();
    delete process.env.NO_COLOR;
    delete process.env.FORCE_COLOR;
    delete process.env.TERM;
    delete process.env.COLORTERM;

    try {
      const runner = new FakeRunner([
        ok("true\n"),
        ok("done\n")
      ]);
      const service = new GitService(runner);

      await service.runGitAction({
        repoPath: "D:\\Repo",
        action: "fetch"
      });

      expect(runner.calls.at(-1)?.options?.env).toMatchObject({
        FORCE_COLOR: "1",
        TERM: "xterm-256color",
        COLORTERM: "truecolor"
      });
    } finally {
      restoreTerminalEnv(original);
    }
  });

  it("does not add terminal color environment hints to parsed summary commands", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok("origin/main\n"),
      ok(""),
      ok("\0"),
      ok(`${oid}\n`),
      ok("main\torigin/main\t*\n"),
      ok(""),
      ok("D:\\Repo\n")
    ]);
    const service = new GitService(runner);

    await service.getRepoSummary("D:\\Repo");

    expect(runner.calls.some((call) => Boolean(call.options?.env))).toBe(false);
  });

  it("reports dubious ownership as a safe.directory requirement", async () => {
    const runner = new FakeRunner([
      failure(dubiousOwnershipError)
    ]);
    const service = new GitService(runner);

    const summary = await service.getRepoSummary("D:\\Repo");

    expect(summary.isValid).toBe(false);
    expect(summary.validationErrors).toContain("Git blocked this repository because its ownership differs from your current user.");
    expect(summary.validationErrors).not.toContain("Selected folder is not a git repository.");
    expect(summary.safeDirectory).toEqual({
      required: true,
      path: "D:/Repo",
      message: "Git blocked this repository because its ownership differs from your current user."
    });
  });

  it("rejects blank safe.directory requests before spawning git", async () => {
    const runner = new FakeRunner([]);
    const service = new GitService(runner);

    const result = await service.addSafeDirectory({
      repoPath: " "
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Select a repository folder.");
    expect(runner.calls).toHaveLength(0);
  });

  it("rejects relative safe.directory requests before spawning git", async () => {
    const runner = new FakeRunner([]);
    const service = new GitService(runner);

    const result = await service.addSafeDirectory({
      repoPath: "Repo"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Repository folder must be an absolute path.");
    expect(runner.calls).toHaveLength(0);
  });

  it("adds a safe.directory exception through global git config", async () => {
    const runner = new FakeRunner([
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.addSafeDirectory({
      repoPath: safeDirectoryRepoPath
    });

    expect(result).toEqual({
      repoPath: normalizedSafeDirectoryRepoPath,
      exitCode: 0,
      stdout: "",
      stderr: ""
    });
    expect(runner.calls).toEqual([
      {
        command: "git",
        args: [
          "config",
          "--global",
          "--add",
          "safe.directory",
          normalizedSafeDirectoryRepoPath
        ]
      }
    ]);
  });

  it("returns safe.directory config failures without throwing", async () => {
    const runner = new FakeRunner([
      failure("error: could not lock config file")
    ]);
    const service = new GitService(runner);

    const result = await service.addSafeDirectory({
      repoPath: safeDirectoryRepoPath
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("error: could not lock config file");
  });

  it("returns structured failures without throwing", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ...ordinaryPushPreflight(),
      failure("fatal: no upstream configured")
    ]);
    const service = new GitService(runner);
    const output: string[] = [];

    const result = await service.runGitAction(
      {
        repoPath: "D:\\Repo",
        action: "push"
      },
      (event) => output.push(event.text)
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("fatal: no upstream configured");
    expect(output.join("")).toContain("git -C");
    expect(output.join("")).toContain("exited with code 1");
  });

  it("clones repositories with safe argv construction and advanced options", async () => {
    await withTempDir(async (dir) => {
      const runner = new FakeRunner([
        ok("")
      ]);
      const service = new GitService(runner);

      const result = await service.cloneRepository({
        source: "git@github.com:openai/repo.git",
        parentPath: dir,
        directoryName: "repo",
        branchName: "main",
        depth: 1
      });

      expect(result.exitCode).toBe(0);
      expect(result.repoPath).toBe(path.join(dir, "repo"));
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]).toMatchObject({
        command: "git",
        args: [
          "clone",
          "--progress",
          "--branch",
          "main",
          "--depth",
          "1",
          "--",
          "git@github.com:openai/repo.git",
          path.join(dir, "repo")
        ],
        options: {
          cwd: dir,
          timeoutMs: 30 * 60_000
        }
      });
    });
  });

  it("can skip LFS downloads without losing the inherited process environment", async () => {
    await withTempDir(async (parentPath) => {
      const runner = new FakeRunner([ok()]);
      const service = new GitService(runner);
      const result = await service.cloneRepository({ source: "https://example.test/repo.git", parentPath, directoryName: "repo", skipLfs: true });
      expect(result.exitCode).toBe(0);
      expect(runner.calls[0]?.options?.env).toEqual({ ...process.env, GIT_LFS_SKIP_SMUDGE: "1" });
    });
  });

  it("checks repository access and parses branch details", async () => {
    const stdout = [
      "ref: refs/heads/main\tHEAD",
      "0123456789abcdef0123456789abcdef01234567\tHEAD",
      "0123456789abcdef0123456789abcdef01234567\trefs/heads/main",
      "abcdef0123456789abcdef0123456789abcdef01\trefs/heads/feature/demo"
    ].join("\n");
    const runner = new FakeRunner([
      ok(stdout)
    ]);
    const service = new GitService(runner);

    const result = await service.checkRepositoryAccess({
      source: "https://example.test/repo.git"
    });

    expect(result).toMatchObject({
      source: "https://example.test/repo.git",
      exitCode: 0,
      branches: [
        "feature/demo",
        "main"
      ],
      defaultBranch: "main"
    });
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]).toMatchObject({
      command: "git",
      args: [
        "ls-remote",
        "--symref",
        "--",
        "https://example.test/repo.git",
        "HEAD",
        "refs/heads/*"
      ]
    });
    expect(runner.calls.at(0)?.options?.timeoutMs).toBeGreaterThan(0);
  });

  it("rejects empty repository access checks before spawning git", async () => {
    const runner = new FakeRunner([]);
    const service = new GitService(runner);

    const result = await service.checkRepositoryAccess({
      source: "   "
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Enter a repository URL or path.");
    expect(result.branches).toEqual([]);
    expect(result.defaultBranch).toBeNull();
    expect(runner.calls).toHaveLength(0);
  });

  it("returns failed repository access checks without branch details", async () => {
    const runner = new FakeRunner([
      failure("fatal: Authentication failed")
    ]);
    const service = new GitService(runner);

    const result = await service.checkRepositoryAccess({
      source: "git@example.test:owner/private.git"
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("fatal: Authentication failed");
    expect(result.branches).toEqual([]);
    expect(result.defaultBranch).toBeNull();
  });

  it("redacts credentials from repository access check output", async () => {
    const source = "https://user:token@example.test/repo.git";
    const runner = new FakeRunner([
      failure(`fatal: Authentication failed for '${source}'`)
    ]);
    const service = new GitService(runner);

    const result = await service.checkRepositoryAccess({
      source
    });

    expect(result.stderr).toContain("https://***@example.test/repo.git");
    expect(result.stderr).not.toContain("user:token");
  });

  it("passes through repository access check timeouts as failures", async () => {
    const runner = new FakeRunner([
      {
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: "Command timed out after 30000ms."
      }
    ]);
    const service = new GitService(runner);

    const result = await service.checkRepositoryAccess({
      source: "https://example.test/repo.git"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Command timed out after 30000ms.");
    expect(result.branches).toEqual([]);
  });

  it("treats clone depth 0 as a full clone", async () => {
    await withTempDir(async (dir) => {
      const runner = new FakeRunner([
        ok("")
      ]);
      const service = new GitService(runner);

      const result = await service.cloneRepository({
        source: "https://example.test/repo.git",
        parentPath: dir,
        directoryName: "repo",
        branchName: "",
        depth: 0
      });

      expect(result.exitCode).toBe(0);
      expect(runner.calls.at(0)?.args).not.toContain("--depth");
    });
  });

  it("rejects unsafe or unavailable clone destinations before spawning git", async () => {
    await withTempDir(async (dir) => {
      const nonEmptyDestination = path.join(dir, "existing");
      await fs.mkdir(nonEmptyDestination);
      await fs.writeFile(path.join(nonEmptyDestination, "file.txt"), "content", "utf8");

      const cases = [
        {
          request: {
            source: "",
            parentPath: dir,
            directoryName: "repo"
          },
          error: "Enter a repository URL or path."
        },
        {
          request: {
            source: "https://example.test/repo.git",
            parentPath: "relative",
            directoryName: "repo"
          },
          error: "Select an absolute destination folder."
        },
        {
          request: {
            source: "https://example.test/repo.git",
            parentPath: dir,
            directoryName: "..\\repo"
          },
          error: "Destination folder name cannot include a path."
        },
        {
          request: {
            source: "https://example.test/repo.git",
            parentPath: dir,
            directoryName: "existing"
          },
          error: "Destination folder already exists and is not empty."
        }
      ];

      for (const testCase of cases) {
        const runner = new FakeRunner([]);
        const service = new GitService(runner);
        const result = await service.cloneRepository({
          branchName: "",
          depth: null,
          ...testCase.request
        });

        expect(result.exitCode).toBe(-1);
        expect(result.stderr).toBe(testCase.error);
        expect(runner.calls).toHaveLength(0);
      }
    });
  });

  it("allows cloning into an empty existing destination folder", async () => {
    await withTempDir(async (dir) => {
      const destination = path.join(dir, "empty");
      await fs.mkdir(destination);
      const runner = new FakeRunner([
        ok("")
      ]);
      const service = new GitService(runner);

      const result = await service.cloneRepository({
        source: "https://example.test/repo.git",
        parentPath: dir,
        directoryName: "empty",
        branchName: "",
        depth: null
      });

      expect(result.exitCode).toBe(0);
      expect(runner.calls).toHaveLength(1);
    });
  });

  it("redacts credentials from clone output", async () => {
    await withTempDir(async (dir) => {
      const source = "https://user:token@example.test/repo.git";
      const runner = new FakeRunner([
        failure(`fatal: Authentication failed for '${source}'`)
      ]);
      const service = new GitService(runner);

      const result = await service.cloneRepository({
        source,
        parentPath: dir,
        directoryName: "repo",
        branchName: "",
        depth: null
      });

      expect(result.stderr).toContain("https://***@example.test/repo.git");
      expect(result.stderr).not.toContain("user:token");
    });
  });

  it("parses repo details and porcelain v2 file states", async () => {
    const status = [
      "# branch.oid abc",
      "# branch.head main",
      trackedRecord("M.", "staged.ts"),
      trackedRecord(".M", "unstaged.ts"),
      "? new file.ts",
      trackedRecord("D.", "deleted.ts"),
      renamedRecord("R.", "new-name.ts"),
      "old-name.ts",
      conflictedRecord("UU", "conflict.ts")
    ].join("\0");
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok(`${oid}\n`),
      ok(`${status}\0`),
      ok("origin/main\n"),
      ok("origin\thttps://example.test/repo.git (fetch)\norigin\thttps://example.test/repo.git (push)\n"),
      ok("main\torigin/main\t*\nfeature/nav\t\t \n"),
      ok([
        "refs/remotes/origin/HEAD\trefs/remotes/origin/main",
        "refs/remotes/origin/main\t",
        "refs/remotes/origin/feature/nav\t"
      ].join("\n")),
      ok("D:\\Repo\n"),
      ok("3\n"),
      ok("")
    ]);
    const service = new GitService(runner);

    const summary = await service.getRepoSummary("D:\\Repo");

    expect(summary).toMatchObject({
      isValid: true,
      branch: "main",
      upstream: "origin/main",
      hasHead: true,
      githubRepository: null
    });
    expect(summary.defaultRemoteBranch).toEqual({
      name: "origin/main",
      remote: "origin",
      branch: "main"
    });
    expect(summary.commitsAheadOfDefaultBranch).toBe(3);
    // The ahead count uses the full ref so a same-named local branch cannot shadow it.
    expect(runner.calls.at(-2)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "rev-list",
      "--count",
      "refs/remotes/origin/main..HEAD"
    ]);
    expect(summary.branches).toEqual([
      {
        name: "main",
        current: true,
        upstream: "origin/main"
      },
      {
        name: "feature/nav",
        current: false,
        upstream: null
      }
    ]);
    expect(summary.remoteBranches).toEqual([
      {
        name: "origin/feature/nav",
        remote: "origin",
        branch: "feature/nav"
      },
      {
        name: "origin/main",
        remote: "origin",
        branch: "main"
      }
    ]);
    expect(summary.remotes).toHaveLength(2);
    expect(summary.files).toEqual([
      expect.objectContaining({
        path: "staged.ts",
        indexStatus: "M",
        worktreeStatus: ".",
        isStaged: true,
        isUnstaged: false
      }),
      expect.objectContaining({
        path: "unstaged.ts",
        indexStatus: ".",
        worktreeStatus: "M",
        isStaged: false,
        isUnstaged: true
      }),
      expect.objectContaining({
        path: "new file.ts",
        indexStatus: "?",
        worktreeStatus: "?",
        isStaged: false,
        isUnstaged: true
      }),
      expect.objectContaining({
        path: "deleted.ts",
        indexStatus: "D",
        isStaged: true
      }),
      expect.objectContaining({
        path: "new-name.ts",
        originalPath: "old-name.ts",
        indexStatus: "R",
        isStaged: true
      }),
      expect.objectContaining({
        path: "conflict.ts",
        isStaged: true,
        isUnstaged: true,
        isConflicted: true
      })
    ]);
  });

  it("parses lastCommitAt timestamps for local and remote branches in metadata", async () => {
    const runner = new FakeRunner([
      ok("origin/main\n"),
      ok("origin\thttps://example.test/repo.git (fetch)\n"),
      ok("main\torigin/main\t*\t\t1700000500\nfeature/nav\t\t \t\t1700000200\n"),
      ok([
        "refs/remotes/origin/HEAD\trefs/remotes/origin/main\t1700000500",
        "refs/remotes/origin/main\t\t1700000500",
        "refs/remotes/origin/feature/remote\t\t1700000400"
      ].join("\n")),
      ok("D:\\Repo\n"),
      ok("0\n"),
      ok("")
    ]);
    const service = new GitService(runner);

    const metadata = await service.getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

    expect(metadata.branches).toEqual([
      { name: "main", current: true, upstream: "origin/main", lastCommitAt: 1700000500 },
      { name: "feature/nav", current: false, upstream: null, lastCommitAt: 1700000200 }
    ]);
    expect(metadata.remoteBranches).toEqual([
      { name: "origin/feature/remote", remote: "origin", branch: "feature/remote", lastCommitAt: 1700000400 },
      { name: "origin/main", remote: "origin", branch: "main", lastCommitAt: 1700000500 }
    ]);
  });

  describe("remote branch short names", () => {
    const metadataResults = (remoteRefs: string, ...rest: ProcessResult[]) => [
      ok(""),
      ok("origin\thttps://example.test/repo.git (fetch)\n"),
      ok("main\t\t*\t\t1700000500\n"),
      ok(remoteRefs),
      ok("D:\\Repo\n"),
      ...rest
    ];
    const scopeArgs = ["-C", "D:\\Repo", "for-each-ref", "--format=%(refname)"];

    it("keeps plain names when the collision query fails", async () => {
      const runner = new FakeRunner(metadataResults("refs/remotes/origin/main\t\t1700000500\n", failure("fatal: cannot list refs")));

      const metadata = await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(["origin/main"]);
      expect(runner.calls.at(-1)?.args.slice(0, 4)).toEqual(scopeArgs);
    });

    it("reads core.warnAmbiguousRefs only after finding a collision", async () => {
      const runner = new FakeRunner(metadataResults(
        "refs/remotes/origin/main\t\t1700000500\nrefs/remotes/origin/feature\t\t1700000400\n",
        ok("refs/heads/origin/main\n"),
        failure("")
      ));

      const metadata = await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(["origin/feature", "remotes/origin/main"]);
      expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "config", "--type=bool", "--get", "core.warnAmbiguousRefs"]);
    });

    it("applies non-strict abbreviation when core.warnAmbiguousRefs is false", async () => {
      const runner = new FakeRunner(metadataResults(
        "refs/remotes/origin/main\t\t1700000500\n",
        ok("refs/heads/origin/main\nrefs/tags/remotes/origin/main\n"),
        ok("false\n")
      ));

      const metadata = await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(["remotes/origin/main"]);
    });

    it("skips the collision query when no ref names a remote branch", async () => {
      const runner = new FakeRunner(metadataResults("refs/remotes/svn-trunk\t\t1700000500\nrefs/remotes/svn-branch\t\t1700000400\n"));

      const metadata = await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(metadata.remoteBranches).toEqual([]);
      expect(runner.calls.some((call) => call.args.includes("--format=%(refname)"))).toBe(false);
    });

    it("bounds the collision query's command line by listing every ref when there are many remotes", async () => {
      const refs = Array.from({ length: 2000 }, (_, index) => `refs/remotes/contributor-fork-${index}/main\t\t1700000500`);
      // Slashless refs are not branches and add no patterns.
      refs.push(...Array.from({ length: 5000 }, (_, index) => `refs/remotes/svn-branch-${index}\t\t1700000500`));
      const runner = new FakeRunner(metadataResults(`${refs.join("\n")}\n`, ok("")));

      const metadata = await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(metadata.remoteBranches).toHaveLength(2000);
      expect(runner.calls.at(-1)?.args).toEqual(scopeArgs);
    });

    it("passes per-remote patterns for a few remotes", async () => {
      const refs = Array.from({ length: 30000 }, (_, index) => `refs/remotes/svn-branch-${index}\t\t1700000500`);
      refs.push("refs/remotes/origin/main\t\t1700000500", "refs/remotes/upstream/main\t\t1700000500");
      const runner = new FakeRunner(metadataResults(`${refs.join("\n")}\n`, ok("")));

      await new GitService(runner).getRepoMetadata({ repoPath: "D:\\Repo", generation: 1 });

      expect(runner.calls.at(-1)?.args.slice(scopeArgs.length)).toEqual([
        "refs/origin", "refs/tags/origin", "refs/heads/origin", "refs/tags/remotes/origin", "refs/heads/remotes/origin",
        "refs/upstream", "refs/tags/upstream", "refs/heads/upstream", "refs/tags/remotes/upstream", "refs/heads/remotes/upstream"
      ]);
    });
  });

  it("reads local ahead and behind counts from refs without scanning the working tree", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("1\t4\n")
    ]);
    const service = new GitService(runner);

    const status = await service.getRepoSyncStatus("D:\\Repo");

    expect(status).toEqual({
      repoPath: "D:\\Repo",
      kind: "git",
      isValid: true,
      ahead: 1,
      behind: 4,
      error: ""
    });
    expect(runner.calls[1]?.args).toEqual(["-C", "D:\\Repo", "rev-list", "--left-right", "--count", "HEAD...@{upstream}", "--"]);
    expect(runner.calls.map((call) => call.args)).not.toContainEqual(expect.arrayContaining(["status"]));
  });

  it("returns zero sync counts when the current branch has no upstream to compare", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: no upstream configured for branch 'main'"),
      failure("")
    ]);
    const service = new GitService(runner);

    await expect(service.getRepoSyncStatus("D:\\Repo")).resolves.toEqual({
      repoPath: "D:\\Repo",
      kind: "git",
      isValid: true,
      ahead: 0,
      behind: 0,
      error: ""
    });
    expect(runner.calls[2]?.args).toEqual(["-C", "D:\\Repo", "rev-parse", "--verify", "--quiet", "@{upstream}"]);
  });

  it("reports a sync failure when an existing upstream cannot be compared", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: bad object HEAD"),
      ok(`${oid}\n`)
    ]);

    await expect(new GitService(runner).getRepoSyncStatus("D:\\Repo")).resolves.toMatchObject({
      isValid: false,
      error: "fatal: bad object HEAD"
    });
  });

  it("returns an invalid sync status without throwing for non-repositories", async () => {
    const runner = new FakeRunner([
      failure("fatal: not a git repository")
    ]);
    const service = new GitService(runner);

    await expect(service.getRepoSyncStatus("D:\\Missing")).resolves.toEqual({
      repoPath: "D:\\Missing",
      kind: "git",
      isValid: false,
      ahead: 0,
      behind: 0,
      error: "Selected folder is not a git repository."
    });
    expect(runner.calls).toHaveLength(1);
  });

  it("explains when a recent repository folder no longer exists", async () => {
    const runner = new FakeRunner([
      failure("fatal: cannot change to 'D:\\Moved': No such file or directory")
    ]);
    const service = new GitService(runner);

    await expect(service.getRepoSyncStatus("D:\\Moved")).resolves.toMatchObject({
      isValid: false,
      error: "Repository folder does not exist or is no longer available."
    });
  });

  it("reuses one repository validation across sync status, worktree, and diff reads", async () => {
    const runner = new FakeRunner([
      ok(absoluteRepoValidation),
      ok("0\t0\n"),
      ok(`worktree D:/Repo\0HEAD ${oid}\0branch refs/heads/main\0\0`),
      ok(`${trackedRecord("M.", "a.ts")}\0`),
      ok("diff --git a/a.ts b/a.ts\n+added\n")
    ]);
    const service = new GitService(runner);

    await expect(service.getRepoSyncStatus(absoluteRepoPath)).resolves.toMatchObject({ isValid: true });
    await expect(service.getWorktrees(absoluteRepoPath)).resolves.toMatchObject({
      commonDir: path.join(absoluteRepoPath, ".git"),
      worktrees: [expect.objectContaining({ branch: "main" })]
    });
    await expect(service.getFileDiff({ repoPath: absoluteRepoPath, path: "a.ts", side: "staged" })).resolves.toMatchObject({ kind: "text" });

    // One validation, and the worktree read takes the common directory from it.
    expect(runner.calls.filter((call) => call.args.includes("--is-inside-work-tree"))).toHaveLength(1);
    expect(runner.calls.filter((call) => call.args.includes("--git-common-dir"))).toHaveLength(1);
    expect(runner.calls).toHaveLength(5);
  });

  it("revalidates a reused sync status read when the upstream probe fails unexpectedly", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("0\t0\n"),
      { exitCode: 128, stdout: "", stderr: "fatal: cannot change to 'D:\\Repo': No such file or directory" },
      { exitCode: 128, stdout: "", stderr: "fatal: cannot change to 'D:\\Repo': No such file or directory" },
      failure("fatal: cannot change to 'D:\\Repo': No such file or directory")
    ]);
    const service = new GitService(runner);

    await expect(service.getRepoSyncStatus(absoluteRepoPath)).resolves.toMatchObject({ isValid: true });
    await expect(service.getRepoSyncStatus(absoluteRepoPath)).resolves.toMatchObject({
      isValid: false,
      error: "Repository folder does not exist or is no longer available."
    });
    expect(runner.calls.at(-1)?.args).toEqual(["-C", absoluteRepoPath, "rev-parse", "--is-inside-work-tree"]);
  });

  it("does not revalidate a reused sync status read for a branch without an upstream", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("0\t0\n"),
      { exitCode: 128, stdout: "", stderr: "fatal: no upstream configured for branch 'main'" },
      failure("")
    ]);
    const service = new GitService(runner);

    await service.getRepoSyncStatus(absoluteRepoPath);
    await expect(service.getRepoSyncStatus(absoluteRepoPath)).resolves.toMatchObject({ isValid: true, ahead: 0, behind: 0 });
    expect(runner.calls).toHaveLength(4);
  });

  it("reports the validation error when a reused file diff read fails because the repository is gone", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${trackedRecord("M.", "a.ts")}\0`),
      ok("diff --git a/a.ts b/a.ts\n+added\n"),
      failure("fatal: not a git repository"),
      failure("fatal: not a git repository"),
      failure("fatal: not a git repository")
    ]);
    const service = new GitService(runner);

    await service.getFileDiff({ repoPath: absoluteRepoPath, path: "a.ts", side: "staged" });
    await expect(service.getFileDiff({ repoPath: absoluteRepoPath, path: "a.ts", side: "staged" })).resolves.toMatchObject({
      kind: "error",
      text: "Selected folder is not a git repository."
    });
  });

  it("reports no configured actions without a .githead folder", async () => {
    await withTempDir(async (dir) => {
      const runner = new FakeRunner(repoSummaryResults(dir));
      const service = new GitService(runner);

      const summary = await service.getRepoSummary(dir);

      expect(summary.actionsConfig).toMatchObject({
        hasGitheadDir: false,
        actions: [],
        error: "",
        shared: {
          exists: false,
          actions: [],
          writable: true
        },
        local: {
          exists: false,
          actions: [],
          writable: true
        }
      });
    });
  });

  it("loads configured actions and lets local actions override shared actions", async () => {
    await withTempDir(async (dir) => {
      const githeadDir = path.join(dir, ".githead");
      await fs.mkdir(githeadDir);
      await fs.writeFile(path.join(githeadDir, "actions.toml"), [
        "[[actions]]",
        "name = \"Build\"",
        "command = \"npm run build\"",
        "shell = \"powershell\"",
        "",
        "[[actions]]",
        "name = \"Test\"",
        "command = \"npm test\"",
        "shell = \"bash\"",
        ""
      ].join("\n"), "utf8");
      await fs.writeFile(path.join(githeadDir, "actions.local.toml"), [
        "[[actions]]",
        "name = \"test\"",
        "command = \"npm run test:local\"",
        "shell = \"cmd\"",
        "",
        "[[actions]]",
        "name = \"Lint\"",
        "command = \"npm run lint\"",
        "shell = \"powershell\"",
        ""
      ].join("\n"), "utf8");
      const runner = new FakeRunner(repoSummaryResults(dir));
      const service = new GitService(runner);

      const summary = await service.getRepoSummary(dir);

      expect(summary.actionsConfig).toMatchObject({
        hasGitheadDir: true,
        error: "",
        actions: [
          {
            name: "Build",
            command: "npm run build",
            shell: "powershell"
          },
          {
            name: "test",
            command: "npm run test:local",
            shell: "cmd"
          },
          {
            name: "Lint",
            command: "npm run lint",
            shell: "powershell"
          }
        ],
        shared: {
          exists: true,
          actions: [
            {
              name: "Build",
              command: "npm run build",
              shell: "powershell"
            },
            {
              name: "Test",
              command: "npm test",
              shell: "bash"
            }
          ]
        },
        local: {
          exists: true,
          actions: [
            {
              name: "test",
              command: "npm run test:local",
              shell: "cmd"
            },
            {
              name: "Lint",
              command: "npm run lint",
              shell: "powershell"
            }
          ]
        }
      });
    });
  });

  it("fails configured actions closed for invalid config", async () => {
    await withTempDir(async (dir) => {
      const githeadDir = path.join(dir, ".githead");
      await fs.mkdir(githeadDir);
      await fs.writeFile(path.join(githeadDir, "actions.toml"), [
        "[[actions]]",
        "name = \"Build\"",
        "command = \"npm run build\"",
        "shell = \"zsh\"",
        ""
      ].join("\n"), "utf8");
      const runner = new FakeRunner(repoSummaryResults(dir));
      const service = new GitService(runner);

      const summary = await service.getRepoSummary(dir);

      expect(summary.actionsConfig).toMatchObject({
        hasGitheadDir: true,
        actions: [],
        error: "actions.toml: Action \"Build\" has an invalid shell.",
        shared: {
          exists: true,
          error: "actions.toml: Action \"Build\" has an invalid shell."
        }
      });
    });
  });

  it.each([
    {
      shell: "powershell",
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        "npm run build"
      ]
    },
    {
      shell: "cmd",
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        "npm run build"
      ]
    },
    {
      shell: "bash",
      command: "bash",
      args: [
        "-lc",
        "npm run build"
      ]
    }
  ] as const)("runs configured $shell actions from the repository root", async ({ shell, command, args }) => {
    await withTempDir(async (dir) => {
      const githeadDir = path.join(dir, ".githead");
      await fs.mkdir(githeadDir);
      await fs.writeFile(path.join(githeadDir, "actions.toml"), [
        "[[actions]]",
        "name = \"Build\"",
        "command = \"npm run build\"",
        `shell = "${shell}"`,
        ""
      ].join("\n"), "utf8");
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${dir}\n`),
        ok("done\n")
      ]);
      const service = new GitService(runner);

      const result = await service.runConfiguredAction({
        repoPath: path.join(dir, "subdir"),
        name: "build",
        expectedAction: {
          name: "Build",
          description: "",
          command: "npm run build",
          shell
        }
      });

      expect(result).toMatchObject({
        action: "Build",
        exitCode: 0,
        stdout: "done\n"
      });
      expect(runner.calls.at(-1)).toMatchObject({
        command,
        args,
        options: expect.objectContaining({
          cwd: dir,
          timeoutMs: CONFIGURED_ACTION_TIMEOUT_MS
        })
      });
    });
  });

  it("refuses to run an action whose command changed after it was displayed", async () => {
    await withTempDir(async (dir) => {
      const githeadDir = path.join(dir, ".githead");
      await fs.mkdir(githeadDir);
      await fs.writeFile(path.join(githeadDir, "actions.toml"), [
        "[[actions]]",
        "name = \"Build\"",
        "description = \"Current command\"",
        "command = \"npm run compromised\"",
        "shell = \"bash\"",
        ""
      ].join("\n"), "utf8");
      const runner = new FakeRunner([ok("true\n"), ok(`${dir}\n`)]);
      const service = new GitService(runner);

      const result = await service.runConfiguredAction({
        repoPath: dir,
        name: "Build",
        expectedAction: {
          name: "Build",
          description: "Previous command",
          command: "npm run build",
          shell: "bash"
        }
      });

      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toContain("changed after it was displayed");
      expect(runner.calls).toHaveLength(2);
    });
  });

  it("runs script actions with validated input values as separate arguments", async () => {
    await withTempDir(async (dir) => {
      const githeadDir = path.join(dir, ".githead");
      await fs.mkdir(githeadDir);
      await fs.mkdir(path.join(dir, "scripts"));
      await fs.writeFile(path.join(dir, "scripts", "notes.mjs"), [
        "// @param {string} --from Since tag",
        "// @param {main|beta} [channel=main] Channel",
        ""
      ].join("\n"), "utf8");
      await fs.writeFile(path.join(githeadDir, "actions.toml"), [
        "[[actions]]",
        "name = \"Notes\"",
        "script = \"scripts/notes.mjs\"",
        ""
      ].join("\n"), "utf8");
      const expectedAction = (await readActionsConfig(dir)).actions[0]!;
      const scriptPath = path.join("scripts", "notes.mjs");
      const outputs: string[] = [];

      const runner = new FakeRunner([ok("true\n"), ok(`${dir}\n`), ok("done\n")]);
      const result = await new GitService(runner).runConfiguredAction({
        repoPath: dir,
        name: "Notes",
        expectedAction,
        inputValues: { from: "v1.0 && rm -rf /", channel: "beta" }
      }, (event) => outputs.push(event.text));

      expect(result.exitCode).toBe(0);
      expect(runner.calls.at(-1)).toMatchObject({
        command: "node",
        args: [scriptPath, "--from", "v1.0 && rm -rf /", "beta"],
        options: expect.objectContaining({ cwd: dir })
      });
      expect(outputs[0]).toBe(`> node ${scriptPath} --from "v1.0 && rm -rf /" beta\n`);

      const invalidRunner = new FakeRunner([ok("true\n"), ok(`${dir}\n`)]);
      const invalid = await new GitService(invalidRunner).runConfiguredAction({
        repoPath: dir,
        name: "Notes",
        expectedAction,
        inputValues: { from: "", channel: "nightly" }
      });
      expect(invalid.exitCode).toBe(-1);
      expect(invalid.stderr).toContain("From is required.");
      expect(invalid.stderr).toContain("Channel must be one of main, beta.");
      expect(invalidRunner.calls).toHaveLength(2);
    });
  });

  it("refuses to run a script action whose parameters changed after they were displayed", async () => {
    await withTempDir(async (dir) => {
      await fs.mkdir(path.join(dir, ".githead"));
      await fs.writeFile(path.join(dir, "run.sh"), "# @param --name\n", "utf8");
      await fs.writeFile(path.join(dir, ".githead", "actions.toml"), "[[actions]]\nname = \"Run\"\nscript = \"run.sh\"\n", "utf8");
      const expectedAction = (await readActionsConfig(dir)).actions[0]!;
      await fs.writeFile(path.join(dir, "run.sh"), "# @param --name\n# @param --force\n", "utf8");
      await fs.utimes(path.join(dir, "run.sh"), new Date(), new Date(Date.now() + 5_000));

      const runner = new FakeRunner([ok("true\n"), ok(`${dir}\n`)]);
      const result = await new GitService(runner).runConfiguredAction({ repoPath: dir, name: "Run", expectedAction, inputValues: { name: "x" } });

      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toContain("changed after it was displayed");
      expect(runner.calls).toHaveLength(2);
    });
  });

  it("detects a supported GitHub origin in repository summaries", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok(`${oid}\n`),
      ok("\0"),
      ok("origin/main\n"),
      ok("origin\tgit@github.com:openai/githead.git (fetch)\norigin\tgit@github.com:openai/githead.git (push)\n"),
      ok("main\torigin/main\t*\n"),
      ok("refs/remotes/origin/main\t\n"),
      ok("D:\\Repo\n"),
      ok("")
    ]);
    const service = new GitService(runner);

    const summary = await service.getRepoSummary("D:\\Repo");

    expect(summary.githubRepository).toEqual({
      owner: "openai",
      name: "githead",
      fullName: "openai/githead",
      webUrl: "https://github.com/openai/githead"
    });
  });

  it("loads the supported GitHub origin without reading the full summary", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("https://github.com/openai/githead.git\n")
    ]);
    const service = new GitService(runner);

    await expect(service.getGitHubRepository("D:\\Repo")).resolves.toEqual({
      owner: "openai",
      name: "githead",
      fullName: "openai/githead",
      webUrl: "https://github.com/openai/githead"
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "remote",
      "get-url",
      "origin"
    ]);
  });

  it("loads commit history with parent hashes and refs", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\n`),
      ok([
        `\x1f${oid}\x1fad4f1df\x1fHEAD -> refs/heads/master, refs/remotes/origin/master, tag: refs/tags/v1\x1ffix(ai): combat attacks now properly loop\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-26T21:42:20-07:00\x1f2 hours ago\x1f${"1".repeat(40)} ${"2".repeat(40)}\x1e`,
        `\x1f${"1".repeat(40)}\x1f1111111\x1frefs/heads/feature\x1ffeat: add graph\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-25T10:00:00-07:00\x1fyesterday\x1f\x1e`
      ].join("\n"))
    ]);
    const service = new GitService(runner);

    const history = await service.getCommitHistory({
      repoPath: "D:\\Repo",
      limit: 200
    });

    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: expect.arrayContaining([
        "log",
        "--topo-order",
        "--parents",
        "--max-count=200",
        "--decorate=full"
      ])
    });
    expect(runner.calls.at(-1)?.args).not.toContain("--graph");
    expect(runner.calls.at(-1)?.args).not.toContain("--branches");
    expect(runner.calls.at(-1)?.args).not.toContain("--remotes");
    expect(runner.calls.at(-1)?.args).not.toContain("--tags");
    expect(runner.calls.at(-1)?.args).toContain("--pretty=format:%x1f%H%x1f%h%x1f%D%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%P%x1f%cI%x1e");
    expect(history).toEqual([
      expect.objectContaining({
        hash: oid,
        shortHash: "ad4f1df",
        parents: [
          "1".repeat(40),
          "2".repeat(40)
        ],
        subject: "fix(ai): combat attacks now properly loop",
        refs: [
          {
            name: "master",
            kind: "branch"
          },
          {
            name: "origin/master",
            kind: "remote"
          },
          {
            name: "v1",
            kind: "tag"
          }
        ]
      }),
      expect.objectContaining({
        parents: [],
        refs: [
          {
            name: "feature",
            kind: "branch"
          }
        ]
      })
    ]);
  });

  it("loads all local, remote-tracking, and tag histories without contacting remotes", async () => {
    const remoteOid = "f".repeat(40);
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\n`),
      ok([
        `\x1f${remoteOid}\x1fffffff\x1frefs/remotes/origin/feature\x1ffeat: remote only\x1fTaylor\x1ftaylor@example.test\x1f2026-05-27T10:00:00-07:00\x1f1 hour ago\x1f\x1e`,
        `\x1f${oid}\x1fad4f1df\x1fHEAD -> refs/heads/master\x1ffeat: current\x1fTaylor\x1ftaylor@example.test\x1f2026-05-26T10:00:00-07:00\x1fyesterday\x1f\x1e`
      ].join("\n"))
    ]);
    const service = new GitService(runner);

    const history = await service.getCommitHistory({
      repoPath: "D:\\Repo",
      limit: 200,
      scope: "all"
    });

    expect(runner.calls.at(-1)?.args).toEqual(expect.arrayContaining([
      "log",
      "HEAD",
      "--branches",
      "--remotes",
      "--tags"
    ]));
    expect(runner.calls.at(-1)?.args).not.toContain("--all");
    expect(runner.calls.at(-1)?.options?.env?.GIT_NO_LAZY_FETCH).toBe("1");
    expect(history[0]).toMatchObject({
      hash: remoteOid,
      refs: [{ name: "origin/feature", kind: "remote" }]
    });
  });

  it("loads fetched remote history in all scope when local HEAD is missing", async () => {
    const remoteOid = "f".repeat(40);
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: Needed a single revision"),
      ok(`${remoteOid}\n`),
      ok(`\x1f${remoteOid}\x1fffffff\x1frefs/remotes/origin/main\x1ffeat: fetched remote\x1fTaylor\x1ftaylor@example.test\x1f2026-05-27T10:00:00-07:00\x1f1 hour ago\x1f\x1e`)
    ]);
    const service = new GitService(runner);

    await expect(service.getCommitHistory({ repoPath: "D:\\Repo", scope: "all" })).resolves.toEqual([
      expect.objectContaining({ hash: remoteOid })
    ]);
    expect(runner.calls[2]?.args).toEqual([
      "-C",
      "D:\\Repo",
      "for-each-ref",
      "--count=1",
      "--format=%(objectname)",
      "refs/heads",
      "refs/remotes",
      "refs/tags"
    ]);
    expect(runner.calls.at(-1)?.args).not.toContain("HEAD");
  });

  it("returns empty all-scope history when HEAD and relevant refs do not exist", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: Needed a single revision"),
      ok("")
    ]);
    const service = new GitService(runner);

    await expect(service.getCommitHistory({ repoPath: "D:\\Repo", scope: "all" })).resolves.toEqual([]);
    expect(runner.calls).toHaveLength(3);
  });

  it("keeps explicit current scope on the HEAD-only history path", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\n`),
      ok(`\x1f${oid}\x1fad4f1df\x1fHEAD -> refs/heads/master\x1ffeat: current\x1fTaylor\x1ftaylor@example.test\x1f2026-05-26T10:00:00-07:00\x1fyesterday\x1f\x1e`)
    ]);
    const service = new GitService(runner);

    await service.getCommitHistory({ repoPath: "D:\\Repo", scope: "current" });

    expect(runner.calls.at(-1)?.args).not.toContain("--branches");
    expect(runner.calls.at(-1)?.args).not.toContain("--remotes");
    expect(runner.calls.at(-1)?.args).not.toContain("--tags");
  });

  it("allows loading commit history beyond 500 commits", async () => {
    const runner = new FakeRunner([ok("true\n"), ok(`${oid}\n`), ok("")]);
    await new GitService(runner).getCommitHistory({ repoPath: "D:\\Repo", limit: 800 });
    expect(runner.calls.at(-1)?.args).toContain("--max-count=800");
  });

  it("returns empty commit history when HEAD does not exist", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: Needed a single revision")
    ]);
    const service = new GitService(runner);

    await expect(service.getCommitHistory({
      repoPath: "D:\\Repo"
    })).resolves.toEqual([]);
    expect(runner.calls).toHaveLength(2);
  });

  it("parses root, normal, merge, and octopus parent lists", async () => {
    const firstParent = "1".repeat(40);
    const secondParent = "2".repeat(40);
    const thirdParent = "3".repeat(40);
    const fourthParent = "4".repeat(40);
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\n`),
      ok([
        `\x1f${oid}\x1fad4f1df\x1f\x1fmerge\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-26T21:42:20-07:00\x1f2 hours ago\x1f${firstParent} ${secondParent}\x1e`,
        `\x1f${firstParent}\x1f1111111\x1f\x1fnormal\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-25T10:00:00-07:00\x1fyesterday\x1f${thirdParent}\x1e`,
        `\x1f${secondParent}\x1f2222222\x1f\x1foctopus\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-24T10:00:00-07:00\x1f2 days ago\x1f${thirdParent} ${fourthParent} ${oid}\x1e`,
        `\x1f${thirdParent}\x1f3333333\x1f\x1froot\x1fTaylor Bombay\x1ftaylor@example.test\x1f2026-05-23T10:00:00-07:00\x1f3 days ago\x1f\x1e`
      ].join("\n"))
    ]);
    const service = new GitService(runner);

    const history = await service.getCommitHistory({
      repoPath: "D:\\Repo",
      limit: 200
    });

    expect(history.map((commit) => commit.parents)).toEqual([
      [
        firstParent,
        secondParent
      ],
      [
        thirdParent
      ],
      [
        thirdParent,
        fourthParent,
        oid
      ],
      []
    ]);
  });

  it("loads commit details with changed file stats", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\x1fad4f1df\x1fHEAD -> refs/heads/master\x1fSubject\x1fTaylor\x1ftaylor@example.test\x1f2026-05-26T21:42:20-07:00\x1fTaylor\x1ftaylor@example.test\x1f2026-05-26T21:42:20-07:00\x1f${"1".repeat(40)}\x1eBody text\n`),
      ok(`:100644 100644 ${oid} ${oid} M\0src/app.ts\0:100644 100644 ${oid} ${oid} R100\0old.ts\0new.ts\0${"12"}\t3\tsrc/app.ts\0`)
    ]);
    const service = new GitService(runner);

    const details = await service.getCommitDetails({
      repoPath: "D:\\Repo",
      hash: oid
    });

    expect(runner.calls.filter((call) => call.args.includes("diff-tree"))).toHaveLength(1);
    expect(details).toMatchObject({
      hash: oid,
      shortHash: "ad4f1df",
      body: "Body text",
      parents: [
        "1".repeat(40)
      ],
      files: [
        {
          path: "src/app.ts",
          status: "M",
          additions: 12,
          deletions: 3
        },
        {
          path: "new.ts",
          originalPath: "old.ts",
          status: "R",
          additions: 0,
          deletions: 0
        }
      ]
    });
  });

  it("reads combined file stats from real Git for roots, renames, copies, binary files, and empty commits", async () => {
    await withTempDir(async (repoPath) => {
      const runner = new NodeProcessRunner();
      const git = async (...args: string[]): Promise<string> => {
        const result = await runner.run("git", ["-C", repoPath, ...args]);
        expect(result.exitCode, result.stderr).toBe(0);
        return result.stdout.trim();
      };
      await git("init");
      await git("config", "user.name", "Githead Test");
      await git("config", "user.email", "githead@example.test");
      const unusualPath = process.platform === "win32" ? "spaced file.txt" : ":tab\tline\nfile.txt";
      const original = Array.from({ length: 40 }, (_, index) => `source line ${index}\n`).join("");
      await fs.writeFile(path.join(repoPath, "source.txt"), original);
      await fs.writeFile(path.join(repoPath, "old.txt"), "rename content\n");
      await fs.writeFile(path.join(repoPath, "deleted.txt"), "removed\n");
      await fs.writeFile(path.join(repoPath, "binary.dat"), Buffer.from([0, 1, 2]));
      await git("add", ".");
      await git("commit", "-m", "Root");
      const service = new GitService(runner);
      const root = await service.getCommitDetails({ repoPath, hash: await git("rev-parse", "HEAD") });
      expect(root.files).toHaveLength(4);
      expect(root.files.every((file) => file.status === "A")).toBe(true);
      expect(root.files.find((file) => file.path === "binary.dat")).toMatchObject({ additions: 0, deletions: 0 });

      await fs.copyFile(path.join(repoPath, "source.txt"), path.join(repoPath, "copy.txt"));
      await fs.appendFile(path.join(repoPath, "source.txt"), "new line\n");
      await fs.rename(path.join(repoPath, "old.txt"), path.join(repoPath, unusualPath));
      await fs.unlink(path.join(repoPath, "deleted.txt"));
      await fs.writeFile(path.join(repoPath, "binary.dat"), Buffer.from([0, 3, 4]));
      await fs.writeFile(path.join(repoPath, "added.txt"), "added\n");
      await git("add", "-A");
      await git("commit", "-m", "Changes");
      const changed = await service.getCommitDetails({ repoPath, hash: await git("rev-parse", "HEAD") });
      expect(changed.files).toEqual(expect.arrayContaining([
        { path: "source.txt", status: "M", additions: 1, deletions: 0 },
        { path: "copy.txt", originalPath: "source.txt", status: "C", additions: 0, deletions: 0 },
        { path: unusualPath, originalPath: "old.txt", status: "R", additions: 0, deletions: 0 },
        { path: "deleted.txt", status: "D", additions: 0, deletions: 1 },
        { path: "binary.dat", status: "M", additions: 0, deletions: 0 },
        { path: "added.txt", status: "A", additions: 1, deletions: 0 }
      ]));
      expect(changed.files).toHaveLength(6);
      // Also exercise an inline numstat path with tabs and newlines.
      await fs.appendFile(path.join(repoPath, unusualPath), "another line\n");
      await git("add", "-A");
      await git("commit", "-m", "Unusual path");
      const unusual = await service.getCommitDetails({ repoPath, hash: await git("rev-parse", "HEAD") });
      expect(unusual.files).toEqual([{ path: unusualPath, status: "M", additions: 1, deletions: 0 }]);
      await git("commit", "--allow-empty", "-m", "Empty");
      const empty = await service.getCommitDetails({ repoPath, hash: await git("rev-parse", "HEAD") });
      expect(empty.files).toEqual([]);
    });
  });

  it("loads and truncates selected commit file diffs", async () => {
    const largeDiff = `diff --git a/a.ts b/a.ts\n${"x".repeat(260_000)}`;
    const runner = new FakeRunner([
      ok("true\n"),
      ok(largeDiff)
    ]);
    const service = new GitService(runner);

    const diff = await service.getCommitFileDiff({
      repoPath: "D:\\Repo",
      hash: oid,
      path: "a.ts"
    });

    expect(diff.kind).toBe("text");
    expect(diff.truncated).toBe(true);
    expect(diff.text.length).toBe(250_000);
    expect(runner.calls.at(-1)).toMatchObject({
      options: { maxOutputBytes: 750_004, outputMode: "truncate" },
      args: [
        "-C",
        "D:\\Repo",
        "--no-optional-locks",
        "show",
        "--format=",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--find-renames",
        "--find-copies",
        oid,
        "--",
        "a.ts"
      ]
    });
  });

  it("rejects invalid commit hashes before reading commit details", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    await expect(service.getCommitDetails({
      repoPath: "D:\\Repo",
      hash: "HEAD~1"
    })).rejects.toThrow("Commit hash is invalid.");
    expect(runner.calls).toHaveLength(1);
  });

  const indexEntry = (filePath: string, mode = "100644", tag = "H", stage = 0): string => `${tag} ${mode} ${oid} ${stage}\t${filePath}\0`;
  const indexArgs = ["-C", "D:\\Repo", "--no-optional-locks", "--literal-pathspecs", "ls-files", "-z", "--stage", "-v"];
  const worktreeArgs = ["-C", "D:\\Repo", "--no-optional-locks", "--literal-pathspecs", "ls-files", "-z", "-t", "--others", "--killed", "--exclude-standard"];
  const stageConfigArgs = ["-C", "D:\\Repo", "config", "-z", "--bool", "--get-regexp", "^core\\.(sparsecheckout|ignorecase|ignorestat)$"];
  const updateIndexArgs = ["-C", "D:\\Repo", "update-index", "--add", "--remove", "-z", "--stdin"];
  const gitAddArgs = ["-C", "D:\\Repo", "--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"];
  /** A bulk selection spread over two directories, all tracked. */
  const bulkPaths = Array.from({ length: STAGE_UPDATE_INDEX_MIN_PATHS }, (_value, index) => `src/${index % 2 ? "a" : "b"}/file-${index}.ts`);
  const bulkIndex = bulkPaths.map((filePath) => indexEntry(filePath)).join("");

  it("stages small selections with git add after reading only the index", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(indexEntry("src/nested.ts")),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.stageFiles({
      repoPath: "D:\\Repo",
      paths: [
        "a file.ts",
        "src/nested.ts"
      ]
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.map((call) => call.args)).toEqual([
      ["-C", "D:\\Repo", "rev-parse", "--is-inside-work-tree"],
      [...indexArgs, "--", "a file.ts", "src/nested.ts"],
      gitAddArgs
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("a file.ts\0src/nested.ts\0");
  });

  it("stages bulk selections through update-index after reading the index, the selected directories, and config", async () => {
    const paths = [...bulkPaths, "src/a/new file.ts"];
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex + indexEntry("unrelated.ts")),
      ok("? src/a/new file.ts\0? src/a/unrelated-untracked.ts\0"),
      ok("core.ignorecase\nfalse\0"),
      ok()
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls.map((call) => call.args)).toEqual([
      ["-C", "D:\\Repo", "rev-parse", "--is-inside-work-tree"],
      indexArgs,
      [...worktreeArgs, "--", "src/b", "src/a"],
      stageConfigArgs,
      updateIndexArgs
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe(`${paths.join("\0")}\0`);
  });

  it.each([
    ["an ignored or missing untracked path", ["new.log"], "", "", ""],
    ["a skip-worktree entry", ["sparse.ts"], indexEntry("sparse.ts", "100644", "S"), "", ""],
    ["an assume-unchanged entry", ["pinned.ts"], indexEntry("pinned.ts", "100644", "h"), "", ""],
    ["an unmerged entry", ["conflict.sh"], indexEntry("conflict.sh", "100755", "M", 1) + indexEntry("conflict.sh", "100755", "M", 2), "", ""],
    ["a tracked file replaced by a directory", ["dir"], indexEntry("dir"), "? dir/new.ts\0K dir/new.ts\0", ""],
    ["a tracked file replaced by a nested repository", ["nested"], indexEntry("nested"), "K nested/\0", ""],
    ["a new file with core.ignorecase", ["new.ts"], "", "? new.ts\0", "core.ignorecase\ntrue\0"],
    ["tracked files with core.ignoreStat", [], "", "", "core.ignorestat\ntrue\0"],
    ["a tracked file in a sparse checkout", ["outside/b.ts"], indexEntry("outside/b.ts"), "", "core.sparsecheckout\ntrue\0core.ignorecase\nfalse\0"],
    ["any selection when the config cannot be read", [], "", "", "core.ignorecase\nmaybe\0"]
  ])("stages a bulk selection containing %s with git add", async (_name, extraPaths, indexOutput, worktreeOutput, configOutput) => {
    const paths = [...bulkPaths, ...extraPaths];
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex + indexOutput),
      ok(worktreeOutput),
      configOutput ? ok(configOutput) : failure(""),
      ok()
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls.map((call) => call.args).slice(-2)).toEqual([stageConfigArgs, gitAddArgs]);
    expect(stdinText(runner.calls.at(-1)!)).toBe(`${paths.join("\0")}\0`);
  });

  it.each([
    ["a directory path", "src/"],
    ["a reserved .git alias", "git~1"],
    ["a reserved .git segment", "dir/.GIT. /config"]
  ])("stages a bulk selection containing %s with git add without reading the worktree", async (_name, extraPath) => {
    const runner = new FakeRunner([ok("true\n"), ok(bulkIndex), ok()]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: [...bulkPaths, extraPath] })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls.map((call) => call.args).slice(1)).toEqual([indexArgs, gitAddArgs]);
  });

  it("drops submodules with only internal changes and stages the rest", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex + indexEntry("vendor/engine", "160000")),
      ok(),
      failure(""),
      ok(`1 .M S.MU 160000 160000 160000 ${oid} ${oid} vendor/engine\0`),
      ok()
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: ["vendor/engine", ...bulkPaths] })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls[4]?.args).toEqual([
      "-C", "D:\\Repo", "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all", "--", "vendor/engine"
    ]);
    expect(runner.calls.at(-1)?.args).toEqual(updateIndexArgs);
    expect(stdinText(runner.calls.at(-1)!)).toBe(`${bulkPaths.join("\0")}\0`);
  });

  it("refuses to stage only internal submodule changes", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(indexEntry("vendor/engine", "160000")),
      ok(`1 .M S.MU 160000 160000 160000 ${oid} ${oid} vendor/engine\0`)
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: ["vendor/engine"] })).resolves.toMatchObject({
      exitCode: -1,
      stderr: "Internal submodule changes must be staged from the submodule repository."
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("falls back to git add when update-index rejects a path", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex),
      ok(),
      failure(""),
      failure("error: 'a/y' appears as both a file and as a directory\nfatal: Unable to process path a/y\n"),
      ok()
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: bulkPaths })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls.map((call) => call.args).slice(-2)).toEqual([updateIndexArgs, gitAddArgs]);
  });

  it("reruns git add when update-index skips a path it refuses", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex),
      ok(),
      failure(""),
      { exitCode: 0, stdout: "", stderr: "Ignoring path src/a/file-1.ts\n" },
      failure("error: invalid path 'src/a/file-1.ts'\nfatal: adding files failed\n")
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: bulkPaths })).resolves.toMatchObject({ exitCode: 1 });
    expect(runner.calls.map((call) => call.args).slice(-2)).toEqual([updateIndexArgs, gitAddArgs]);
  });

  it("falls back to the repository status check when the index cannot be listed", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: index file corrupt"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    await expect(service.stageFiles({ repoPath: "D:\\Repo", paths: ["src/app.ts"] })).resolves.toMatchObject({ exitCode: 0 });
    expect(runner.calls[2]?.args).toEqual([
      "-C", "D:\\Repo", "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all", "--", "src/app.ts"
    ]);
    expect(runner.calls.at(-1)?.args).toEqual(gitAddArgs);
  });

  it("explains index lock failures without removing the lock", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(bulkIndex),
      ok(),
      failure(""),
      failure("fatal: Unable to create 'D:/Repo/.git/index.lock': File exists.\n")
    ]);
    const service = new GitService(runner);

    const result = await service.stageFiles({
      repoPath: "D:\\Repo",
      paths: bulkPaths
    });

    expect(result.exitCode).toBe(1);
    expect(runner.calls.at(-1)?.args).toEqual(updateIndexArgs);
    expect(result.stderr).toContain("Unable to create 'D:/Repo/.git/index.lock'");
    expect(result.stderr).toContain("Another Git process may still be using this repository.");
    expect(result.stderr).toContain("Wait for any Git operation to finish, then retry.");
    expect(result.stderr).toContain("use the recovery prompt to check and delete the lock");
    expect(result.stderr).toContain("Githead will not remove the lock without your confirmation");
  });

  it("unstages with restore when HEAD exists", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${oid}\n`),
      ok()
    ]);
    const service = new GitService(runner);

    await service.unstageFiles({
      repoPath: "D:\\Repo",
      paths: [
        "staged.ts"
      ]
    });

    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--literal-pathspecs",
      "restore",
      "--staged",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("staged.ts\0");
  });

  it("unstages initial staged additions with rm --cached when HEAD is absent", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: Needed a single revision"),
      ok()
    ]);
    const service = new GitService(runner);

    await service.unstageFiles({
      repoPath: "D:\\Repo",
      paths: [
        "new.ts"
      ]
    });

    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--literal-pathspecs",
      "rm",
      "--cached",
      "-r",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("new.ts\0");
  });

  it("stages a hunk by applying the patch to the index", async () => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      ""
    ].join("\n");
    const runner = new FakeRunner([
      ok("true\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.stageHunk({
      repoPath: "D:\\Repo",
      path: "src/app.ts",
      side: "unstaged",
      patch
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: [
        "-C",
        "D:\\Repo",
        "apply",
        "--cached",
        "--whitespace=nowarn",
        "-"
      ]
    });
    expect(stdinText(runner.calls.at(-1)!)).toBe(patch);
  });

  it("unstages a hunk by reverse-applying the patch to the index", async () => {
    const patch = [
      "diff --git a/src/app.ts b/src/app.ts",
      "--- a/src/app.ts",
      "+++ b/src/app.ts",
      "@@ -1 +1 @@",
      "-old",
      "+new",
      ""
    ].join("\n");
    const runner = new FakeRunner([
      ok("true\n"),
      ok()
    ]);
    const service = new GitService(runner);

    await service.unstageHunk({
      repoPath: "D:\\Repo",
      path: "src/app.ts",
      side: "staged",
      patch
    });

    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "apply",
      "--cached",
      "--reverse",
      "--whitespace=nowarn",
      "-"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe(patch);
  });

  it("rejects empty hunk patches before applying", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.stageHunk({
      repoPath: "D:\\Repo",
      path: "src/app.ts",
      side: "unstaged",
      patch: " \n"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Select a hunk to apply."
    });
    expect(runner.calls).toHaveLength(1);
  });

  it.each([
    ["soft", "--soft"],
    ["mixed", "--mixed"],
    ["hard", "--hard"]
  ] as const)("resets the current branch to a commit with %s mode", async (mode, flag) => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.resetBranchToCommit({
      repoPath: "D:\\Repo",
      hash: oid,
      mode
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "reset",
      flag,
      oid
    ]);
  });

  it("rejects invalid reset requests before running reset", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.resetBranchToCommit({
      repoPath: "D:\\Repo",
      hash: "HEAD~1",
      mode: "mixed"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Commit hash is invalid.");
    expect(runner.calls).toHaveLength(1);
  });

  it("resets selected files to a commit with NUL-delimited pathspec stdin", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.resetFilesToCommit({
      repoPath: "D:\\Repo",
      hash: oid,
      paths: [
        "src/a file.ts",
        "src/nested.ts"
      ]
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "restore",
      "--worktree",
      `--source=${oid}`,
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("src/a file.ts\0src/nested.ts\0");
  });

  it("rejects invalid commit hashes before resetting selected files", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.resetFilesToCommit({
      repoPath: "D:\\Repo",
      hash: "HEAD~1",
      paths: [
        "src/app.ts"
      ]
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Commit hash is invalid.");
    expect(runner.calls).toHaveLength(1);
  });

  it("rejects empty paths before resetting selected files", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.resetFilesToCommit({
      repoPath: "D:\\Repo",
      hash: oid,
      paths: [
        ""
      ]
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Select at least one file.");
    expect(runner.calls).toHaveLength(1);
  });

  it("reverts a commit with a conventional commit message", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("add account settings\n"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.revertCommit({
      repoPath: "D:\\Repo",
      hash: oid
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-2)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "revert",
      "--no-commit",
      oid
    ]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "commit",
      "--message",
      "revert: add account settings"
    ]);
  });

  it("creates an annotated tag on a selected commit", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.createTag({
      repoPath: "D:\\Repo",
      hash: oid,
      tagName: "v1.2.3",
      message: "Release 1.2.3",
      lightweight: false,
      force: false,
      pushRemote: null
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "tag",
      "-a",
      "-m",
      "Release 1.2.3",
      "v1.2.3",
      oid
    ]);
  });

  it("creates and pushes a forced lightweight tag", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok(),
      ok("origin\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.createTag({
      repoPath: "D:\\Repo",
      hash: oid,
      tagName: "v1.2.3",
      message: "",
      lightweight: true,
      force: true,
      pushRemote: "origin"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-3)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "tag",
      "-f",
      "v1.2.3",
      oid
    ]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "push",
      "origin",
      "refs/tags/v1.2.3"
    ]);
  });

  it("does not push a tag when local tag creation fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      failure("fatal: tag already exists")
    ]);
    const service = new GitService(runner);

    const result = await service.createTag({
      repoPath: "D:\\Repo",
      hash: oid,
      tagName: "v1.2.3",
      message: "",
      lightweight: true,
      force: false,
      pushRemote: "origin"
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toBe("fatal: tag already exists");
    expect(runner.calls).toHaveLength(3);
  });

  it("deletes a tag and optionally pushes the remote delete", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok(),
      ok("origin\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.deleteTag({
      repoPath: "D:\\Repo",
      tagName: "v1.2.3",
      pushRemote: "origin"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-3)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "tag",
      "-d",
      "v1.2.3"
    ]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "push",
      "origin",
      ":refs/tags/v1.2.3"
    ]);
  });

  it("rejects invalid tag names before creating a tag", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.createTag({
      repoPath: "D:\\Repo",
      hash: oid,
      tagName: "",
      message: "",
      lightweight: true,
      force: false,
      pushRemote: null
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Enter a tag name.");
    expect(runner.calls).toHaveLength(1);
  });

  it("commits with the commit message supplied on stdin", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("[main abc123] subject\n")
    ]);
    const service = new GitService(runner);

    const result = await service.commitChanges({
      repoPath: "D:\\Repo",
      message: "subject\n\nbody\n"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "commit",
      "--file=-"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("subject\n\nbody\n");
  });

  it("parses compact ahead and behind values without retained status lines", () => {
    const parsed = parsePorcelainStatus([
      "# branch.head main",
      "# branch.upstream origin/main",
      "# branch.ab +12 -3",
      trackedRecord(".M", "src/file.ts")
    ].join("\0"));

    expect(parsed).toMatchObject({
      ahead: 12,
      behind: 3,
      files: [
        expect.objectContaining({ path: "src/file.ts" })
      ]
    });
    expect(parsed).not.toHaveProperty("statusLines");
  });

  it("returns null counts for malformed ahead-behind data", () => {
    expect(parsePorcelainStatus("# branch.ab +2\0")).toMatchObject({
      ahead: null,
      behind: null
    });
  });

  it("stages and commits only the Quick Commit paths", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok("true\n"),
      ok(indexEntry("src/a.ts") + indexEntry("src/a.test.ts")),
      ok(),
      ok("true\n"),
      ok("[main abc123] focused change\n")
    ]);
    const service = new GitService(runner);

    const result = await service.quickCommitFiles({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts", "src/a.test.ts"],
      message: "feat: focused change"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls[1]?.args).toEqual([
      "-C", "D:\\Repo", "diff", "--cached", "--quiet", "--no-ext-diff"
    ]);
    expect(runner.calls[4]?.args).toEqual(gitAddArgs);
    expect(stdinText(runner.calls[4]!)).toBe("src/a.ts\0src/a.test.ts\0");
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "commit", "--file=-"]);
  });

  it("blocks Quick Commit when the index contains staged files", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("")
    ]);
    const service = new GitService(runner);

    const result = await service.quickCommitFiles({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts"],
      message: "feat: focused change"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Unstage existing files before using Quick Commit.");
    expect(runner.calls).toHaveLength(2);
  });

  it("restores the staged state after a normal Quick Commit failure", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok("true\n"),
      ok(),
      ok(),
      ok("true\n"),
      failure("fatal: cannot lock ref"),
      ok("true\n"),
      ok(`${oid}\n`),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.quickCommitFiles({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts"],
      message: "feat: focused change"
    });

    expect(result.exitCode).toBe(1);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C", "D:\\Repo", "--literal-pathspecs", "restore", "--staged", "--pathspec-from-file=-", "--pathspec-file-nul"
    ]);
  });

  it("keeps binary commit-plan fingerprints valid without loading image previews", async () => {
    const rawDiff = "diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nindex 0000000..1234567\nBinary files /dev/null and b/assets/logo.png differ\n";
    const change = createCommitPlanChanges([{
      path: "assets/logo.png",
      side: "unstaged",
      kind: "binary",
      text: rawDiff
    }], "file")[0]!;
    const runner = new BinaryCapableFakeRunner([
      ok("true\n"),
      ok(),
      ok("true\n"),
      ok("? assets/logo.png\0"),
      { exitCode: 1, stdout: rawDiff, stderr: "" },
      ok("true\n"),
      ok(),
      ok(),
      ok("true\n"),
      ok("[main abc123] update logo\n")
    ]);
    const service = new GitService(runner);

    const result = await service.quickCommitFiles({
      repoPath: "D:\\Repo",
      changes: [{ path: change.path, kind: change.kind, fingerprint: change.fingerprint }],
      message: "feat: update logo"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.binaryCalls).toBe(0);
  });

  it("reads structured stash entries", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`stash@{0}\x1f${oid}\x1fOn feature/cache: traversal cleanup\x1f2026-08-04T20:00:00-07:00\x1e`)
    ]);
    const service = new GitService(runner);

    await expect(service.getStashes({ repoPath: "D:\\Repo" })).resolves.toEqual([{
      ref: "stash@{0}",
      hash: oid,
      message: "traversal cleanup",
      sourceBranch: "feature/cache",
      createdAt: "2026-08-04T20:00:00-07:00"
    }]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C", "D:\\Repo", "stash", "list", "--format=%gd%x1f%H%x1f%gs%x1f%cI%x1e"
    ]);
  });

  it("creates a selected-file stash with NUL-delimited pathspec input", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("Saved working directory\n")]);
    const service = new GitService(runner);

    const result = await service.createStash({
      repoPath: "D:\\Repo",
      message: "cache cleanup",
      scope: "selected",
      paths: ["src/a file.ts", "src/cache.ts"],
      includeUntracked: true,
      keepIndex: false
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C", "D:\\Repo", "stash", "push", "--include-untracked", "--message", "cache cleanup", "--pathspec-from-file=-", "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("src/a file.ts\0src/cache.ts\0");
  });

  it("rejects incompatible staged-only stash options", async () => {
    const runner = new FakeRunner([ok("true\n")]);
    const service = new GitService(runner);

    const result = await service.createStash({
      repoPath: "D:\\Repo",
      message: "staged",
      scope: "staged",
      paths: [],
      includeUntracked: true,
      keepIndex: false
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("Staged-only stashes cannot include untracked files");
    expect(runner.calls).toHaveLength(1);
  });

  it("falls back to the untracked stash parent for an added file diff", async () => {
    const diff = "diff --git a/new.ts b/new.ts\nnew file mode 100644\n";
    const runner = new FakeRunner([ok("true\n"), ok(""), ok(oid), ok(diff)]);
    const service = new GitService(runner);

    await expect(service.getStashFileDiff({ repoPath: "D:\\Repo", stashRef: "stash@{0}", path: "new.ts" })).resolves.toMatchObject({
      kind: "text",
      text: diff
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C", "D:\\Repo", "--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "stash@{0}^1", "stash@{0}^3", "--", "new.ts"
    ]);
  });

  it("validates stash references before an apply operation", async () => {
    const runner = new FakeRunner([ok("true\n")]);
    const service = new GitService(runner);

    const result = await service.applyStash({ repoPath: "D:\\Repo", stashRef: "stash@{0}; reset --hard" });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Stash reference is invalid.");
    expect(runner.calls).toHaveLength(1);
  });

  it("marks missing author identity commit failures", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure([
        "Author identity unknown",
        "",
        "*** Please tell me who you are.",
        "fatal: unable to auto-detect email address"
      ].join("\n"))
    ]);
    const service = new GitService(runner);

    const result = await service.commitChanges({
      repoPath: "D:\\Repo",
      message: "subject"
    });

    expect(result).toMatchObject({
      exitCode: 1,
      errorKind: "missing-author-identity"
    });
  });

  it("leaves normal commit failures unclassified", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: cannot lock ref")
    ]);
    const service = new GitService(runner);

    const result = await service.commitChanges({
      repoPath: "D:\\Repo",
      message: "subject"
    });

    expect(result.errorKind).toBeUndefined();
  });

  it("switches branches without remote guessing", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/nav\n"),
      ok("2\n"),
      { ...ok(), stderr: "Updating files:  50% (1/2)\rUpdating files: 100% (2/2), done.\nSwitched to branch 'feature/nav'\n" }
    ]);
    const service = new GitService(runner);

    const result = await service.switchBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/nav"
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe("Switched to branch 'feature/nav'\n");
    // The configured worker count is kept, so no override is passed.
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "switch",
      "--progress",
      "--no-guess",
      "feature/nav"
    ]);
    // A deadline would kill Git partway through a large checkout.
    expect(runner.calls.at(-1)?.options?.timeoutMs).toBe(0);
  });

  it("creates and switches to a new branch", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/new\n"),
      failure(""),
      ok("Switched to a new branch 'feature/new'\n")
    ]);
    const service = new GitService(runner);

    const result = await service.createBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/new"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-2)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "show-ref",
      "--verify",
      "--quiet",
      "refs/heads/feature/new"
    ]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "switch",
      "-c",
      "feature/new"
    ]);
  });

  it("sets a branch upstream to a fetched remote branch", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok(),
      ok("origin\thttps://example.test/repo.git (fetch)\n"),
      ok("refs/remotes/origin/main\t\n"),
      ok(""),
      ok("branch 'main' set up to track 'origin/main'.\n")
    ]);
    const service = new GitService(runner);

    const result = await service.setBranchUpstream({
      repoPath: "D:\\Repo",
      branchName: "main",
      upstream: "origin/main"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "branch",
      "--set-upstream-to=origin/main",
      "main"
    ]);
  });

  it("checks out a fetched remote branch with tracking", async () => {
    const runner = new FakeRunner([
      ok("true\n"), ok("feature/nav\n"),
      ok("origin\thttps://github.com/openai/githead.git (fetch)\n"),
      ok("refs/remotes/origin/feature/nav\t\n"),
      ok(""),
      failure(""), ok("2\n"), ok("Switched to a new branch 'feature/nav'\n")
    ]);
    const result = await new GitService(runner).checkoutRemoteBranch({ repoPath: "D:\\Repo", branchName: "feature/nav", remoteBranch: "origin/feature/nav" });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "switch", "--progress", "-c", "feature/nav", "--track", "origin/feature/nav"]);
  });

  it("classifies a remote checkout name collision", async () => {
    const runner = new FakeRunner([
      ok("true\n"), ok("feature/nav\n"),
      ok("origin\thttps://github.com/openai/githead.git (fetch)\n"),
      ok("refs/remotes/origin/feature/nav\t\n"),
      ok(""),
      ok(""), failure("fatal: no upstream")
    ]);
    const result = await new GitService(runner).checkoutRemoteBranch({ repoPath: "D:\\Repo", branchName: "feature/nav", remoteBranch: "origin/feature/nav" });
    expect(result.errorKind).toBe("branch-name-conflict");
  });

  it("fetches a GitHub pull request head without adding a fork remote", async () => {
    const runner = new FakeRunner([
      ok("true\n"), ok("feature/fork\n"), ok("true\n"), ok("https://github.com/openai/githead.git\n"),
      failure(""), ok("fetched\n"), ok("2\n"), ok("switched\n")
    ]);
    const result = await new GitService(runner).checkoutGitHubPullRequest({ repoPath: "D:\\Repo", branchName: "feature/fork", pullRequestNumber: 42, sourceBranch: "feature/fork", sourceRepositoryFullName: "contributor/githead" });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-3)?.args).toEqual(["-C", "D:\\Repo", "fetch", "--progress", "origin", "refs/pull/42/head"]);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "switch", "--progress", "-c", "feature/fork", "FETCH_HEAD"]);
  });

  it("renames a local branch without force", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("feature/old\n"), ok("feature/new\n"), ok(), failure(""), ok()]);
    const service = new GitService(runner);
    const result = await service.renameBranch({ repoPath: "D:\\Repo", branchName: "feature/old", newBranchName: "feature/new" });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "branch", "-m", "feature/old", "feature/new"]);
  });

  it("safely deletes only a local branch", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("main\nfeature/old\n"), ok()]);
    const service = new GitService(runner);
    const result = await service.deleteBranch({ repoPath: "D:\\Repo", branchNames: ["feature/old"], force: false });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "branch", "-d", "feature/old"]);
  });

  it("deletes several local branches in one git call", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("main\nfeature/a\nfeature/b\n"), ok()]);
    const service = new GitService(runner);
    const result = await service.deleteBranch({ repoPath: "D:\\Repo", branchNames: ["feature/a", " feature/b ", "feature/a"], force: false });
    expect(result.exitCode).toBe(0);
    expect(runner.calls).toHaveLength(3);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "branch", "-d", "feature/a", "feature/b"]);
  });

  it("refuses a bulk delete when any branch is missing or option-like", async () => {
    const missingRunner = new FakeRunner([ok("true\n"), ok("main\nfeature/a\n")]);
    const missing = await new GitService(missingRunner).deleteBranch({ repoPath: "D:\\Repo", branchNames: ["feature/a", "feature/gone"], force: false });
    expect(missing.exitCode).not.toBe(0);
    expect(missing.stderr).toContain("feature/gone");
    expect(missingRunner.calls.some((call) => call.args.includes("branch"))).toBe(false);

    const dashRunner = new FakeRunner([ok("true\n")]);
    const dash = await new GitService(dashRunner).deleteBranch({ repoPath: "D:\\Repo", branchNames: ["feature/a", "-D"], force: false });
    expect(dash.stderr).toContain("cannot start with a dash");
  });

  it("force deletes a local branch only when requested", async () => {
    const runner = new FakeRunner([ok("true\n"), ok("feature/old\n"), ok()]);
    const service = new GitService(runner);
    const result = await service.deleteBranch({ repoPath: "D:\\Repo", branchNames: ["feature/old"], force: true });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual(["-C", "D:\\Repo", "branch", "-D", "feature/old"]);
  });

  it("loads detailed remotes with all URLs and tracked branches", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("origin\nupstream\n"),
      ok("feature/nav\torigin\nmain\tupstream\nlocal\t.\n"),
      ok("https://example.test/fetch.git\nhttps://mirror.test/fetch.git\n"),
      ok("https://example.test/push.git\n"),
      ok("git@example.test:project/repo.git\n"),
      failure("missing pushurl")
    ]);
    const service = new GitService(runner);

    await expect(service.getRemoteConfigs("D:\\Repo")).resolves.toEqual([
      {
        name: "origin",
        fetchUrls: ["https://example.test/fetch.git", "https://mirror.test/fetch.git"],
        pushUrls: ["https://example.test/push.git"],
        trackedBranches: ["feature/nav"]
      },
      {
        name: "upstream",
        fetchUrls: ["git@example.test:project/repo.git"],
        pushUrls: [],
        trackedBranches: ["main"]
      }
    ]);
    expect(runner.calls.map((call) => call.args.slice(2))).toContainEqual([
      "config",
      "--get-all",
      "remote.origin.url"
    ]);
  });

  it("adds a remote without contacting it", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.addRemote({
      repoPath: "D:\\Repo With Spaces",
      name: "origin",
      url: "C:\\Remote Repositories\\project.git"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo With Spaces",
      "remote",
      "add",
      "origin",
      "C:\\Remote Repositories\\project.git"
    ]);
    expect(runner.calls.some((call) => call.args.includes("fetch"))).toBe(false);
  });

  it("rejects duplicate remote names before mutation", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("origin\n"),
      ok(),
      ok("https://example.test/repo.git\n"),
      failure("missing pushurl")
    ]);
    const service = new GitService(runner);

    const result = await service.addRemote({ repoPath: "D:\\Repo", name: "origin", url: "https://other.test/repo.git" });

    expect(result).toMatchObject({ exitCode: -1, stderr: "A remote with this name already exists." });
    expect(runner.calls.at(-1)?.args).toContain("remote.origin.pushurl");
  });

  it("renames and removes existing remotes with native Git commands", async () => {
    const renameRunner = new FakeRunner([
      ok("true\n"), ok("origin\n"), ok(), ok("https://example.test/repo.git\n"), failure(), ok()
    ]);
    const renameService = new GitService(renameRunner);
    expect((await renameService.renameRemote({ repoPath: "D:\\Repo", currentName: "origin", newName: "upstream" })).exitCode).toBe(0);
    expect(renameRunner.calls.at(-1)?.args.slice(2)).toEqual(["remote", "rename", "origin", "upstream"]);

    const removeRunner = new FakeRunner([
      ok("true\n"), ok("upstream\n"), ok("main\tupstream\n"), ok("https://example.test/repo.git\n"), failure(), ok()
    ]);
    const removeService = new GitService(removeRunner);
    expect((await removeService.removeRemote({ repoPath: "D:\\Repo", name: "upstream" })).exitCode).toBe(0);
    expect(removeRunner.calls.at(-1)?.args.slice(2)).toEqual(["remote", "remove", "upstream"]);
  });

  it("edits only conventional single-URL remotes", async () => {
    const runner = new FakeRunner([
      ok("true\n"), ok("origin\n"), ok(), ok("https://example.test/old.git\n"), failure(), ok()
    ]);
    const service = new GitService(runner);
    const result = await service.setRemoteUrl({ repoPath: "D:\\Repo", name: "origin", url: "https://example.test/new.git" });
    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args.slice(2)).toEqual(["remote", "set-url", "origin", "https://example.test/new.git"]);
  });

  it("protects advanced remote URLs from editing", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("origin\n"),
      ok(),
      ok("https://example.test/fetch.git\nhttps://mirror.test/fetch.git\n"),
      failure()
    ]);
    const service = new GitService(runner);
    const result = await service.setRemoteUrl({ repoPath: "D:\\Repo", name: "origin", url: "https://example.test/new.git" });
    expect(result).toMatchObject({ exitCode: -1 });
    expect(result.stderr).toContain("advanced URL configuration");
    expect(runner.calls.some((call) => call.args.includes("set-url"))).toBe(false);
  });

  it("clears a branch upstream", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok(),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.setBranchUpstream({
      repoPath: "D:\\Repo",
      branchName: "main",
      upstream: null
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "branch",
      "--unset-upstream",
      "main"
    ]);
  });

  it("rejects invalid branch names before changing upstream", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: 'bad..name' is not a valid branch name")
    ]);
    const service = new GitService(runner);

    const result = await service.setBranchUpstream({
      repoPath: "D:\\Repo",
      branchName: "bad..name",
      upstream: "origin/main"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("not a valid branch name");
    expect(runner.calls).toHaveLength(2);
  });

  it("rejects upstreams that are not fetched remote branches", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("main\n"),
      ok(),
      ok("origin\thttps://example.test/repo.git (fetch)\n"),
      ok("refs/remotes/origin/main\t\n"),
      ok("")
    ]);
    const service = new GitService(runner);

    const result = await service.setBranchUpstream({
      repoPath: "D:\\Repo",
      branchName: "main",
      upstream: "origin/missing"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Upstream must be a fetched remote branch."
    });
    expect(runner.calls.at(-2)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "for-each-ref",
      "--format=%(refname)%09%(symref)",
      "refs/remotes"
    ]);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "for-each-ref",
      "--format=%(refname)",
      "refs/origin",
      "refs/tags/origin",
      "refs/heads/origin",
      "refs/tags/remotes/origin",
      "refs/heads/remotes/origin"
    ]);
  });

  it("rejects invalid branch names before switching", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      failure("fatal: 'bad..name' is not a valid branch name")
    ]);
    const service = new GitService(runner);

    const result = await service.switchBranch({
      repoPath: "D:\\Repo",
      branchName: "bad..name"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("not a valid branch name");
    expect(runner.calls).toHaveLength(2);
  });

  it("does not overwrite existing branches", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("feature/existing\n"),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.createBranch({
      repoPath: "D:\\Repo",
      branchName: "feature/existing"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Branch already exists."
    });
    expect(runner.calls).toHaveLength(3);
  });

  it("returns the full staged diff", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("diff --git a/a.ts b/a.ts\n+added\n")
    ]);
    const service = new GitService(runner);

    const result = await service.getStagedDiff("D:\\Repo");

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "diff --git a/a.ts b/a.ts\n+added\n"
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "diff",
      "--cached",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv"
    ]);
  });

  it("returns the selected stash diff with untracked file names", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("diff --git a/a.ts b/a.ts\n+added\n"),
      ok("new.ts\0")
    ]);
    const service = new GitService(runner);

    const result = await service.getStashDiff("D:\\Repo", {
      scope: "selected",
      paths: ["a.ts", "new.ts"],
      includeUntracked: true,
      keepIndex: false
    });

    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "diff --git a/a.ts b/a.ts\n+added\n\nUntracked files:\n- new.ts"
    });
    expect(runner.calls[1]?.args).toEqual([
      "-C", "D:\\Repo", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "HEAD", "--", "a.ts", "new.ts"
    ]);
    expect(runner.calls[2]?.args).toEqual([
      "-C", "D:\\Repo", "ls-files", "--others", "--exclude-standard", "-z", "--", "a.ts", "new.ts"
    ]);
  });

  it("reverts initial staged additions with rm --cached when HEAD is absent", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("true\n"),
      failure("fatal: Needed a single revision"),
      ok()
    ]);
    const service = new GitService(runner);

    await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        "new.ts"
      ],
      side: "staged"
    });

    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--literal-pathspecs",
      "rm",
      "--cached",
      "-r",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("new.ts\0");
  });

  it("reverts multiple staged changes by unstaging with one pathspec", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("true\n"),
      ok(`${oid}\n`),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        "src/first.ts",
        "src/second.ts"
      ],
      side: "staged"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--literal-pathspecs",
      "restore",
      "--staged",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("src/first.ts\0src/second.ts\0");
  });

  it("reverts multiple unstaged tracked changes with one pathspec", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${trackedRecord(".M", "src/first.ts")}\0${trackedRecord(".M", "src/second.ts")}\0`),
      ok()
    ]);
    const service = new GitService(runner);

    const result = await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        "src/first.ts",
        "src/second.ts"
      ],
      side: "unstaged"
    });

    expect(result.exitCode).toBe(0);
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--literal-pathspecs",
      "restore",
      "--worktree",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ]);
    expect(stdinText(runner.calls.at(-1)!)).toBe("src/first.ts\0src/second.ts\0");
  });

  it("rejects empty paths when reverting file changes", async () => {
    const runner = new FakeRunner([
      ok("true\n")
    ]);
    const service = new GitService(runner);

    const result = await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        ""
      ],
      side: "unstaged"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Select at least one file.");
  });

  it("rejects revert for untracked files", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("? new.ts\0")
    ]);
    const service = new GitService(runner);

    const result = await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        "new.ts"
      ],
      side: "unstaged"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Untracked files cannot be reverted. Use Delete to remove this file.");
  });

  it("rejects multi-file revert when any selected file is untracked", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(`${trackedRecord(".M", "tracked.ts")}\0? new.ts\0`)
    ]);
    const service = new GitService(runner);

    const result = await service.revertFileChanges({
      repoPath: "D:\\Repo",
      paths: [
        "tracked.ts",
        "new.ts"
      ],
      side: "unstaged"
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toBe("Untracked files cannot be reverted. Use Delete to remove this file.");
    expect(runner.calls).toHaveLength(2);
  });

  it("appends exact repo-relative paths to .gitignore", async () => {
    await withTempDir(async (repoRoot) => {
      await fs.writeFile(path.join(repoRoot, ".gitignore"), "dist/\n", "utf8");
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${repoRoot}\n`)
      ]);
      const service = new GitService(runner);

      const result = await service.addPathToIgnore({
        repoPath: repoRoot,
        path: "src/file name.ts"
      });

      expect(result.exitCode).toBe(0);
      await expect(fs.readFile(path.join(repoRoot, ".gitignore"), "utf8"))
        .resolves.toBe("dist/\nsrc/file name.ts\n");
    });
  });

  it("does not duplicate exact .gitignore lines", async () => {
    await withTempDir(async (repoRoot) => {
      await fs.writeFile(path.join(repoRoot, ".gitignore"), "src/file.ts\n", "utf8");
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${repoRoot}\n`)
      ]);
      const service = new GitService(runner);

      const result = await service.addPathToIgnore({
        repoPath: repoRoot,
        path: "src/file.ts"
      });

      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "Path is already ignored."
      });
      await expect(fs.readFile(path.join(repoRoot, ".gitignore"), "utf8"))
        .resolves.toBe("src/file.ts\n");
    });
  });

  it("escapes gitignore metacharacters in repo-relative paths", async () => {
    await withTempDir(async (repoRoot) => {
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${repoRoot}\n`)
      ]);
      const service = new GitService(runner);

      const result = await service.addPathToIgnore({
        repoPath: repoRoot,
        path: "#drafts\\file[1]*?.ts"
      });

      expect(result.exitCode).toBe(0);
      await expect(fs.readFile(path.join(repoRoot, ".gitignore"), "utf8"))
        .resolves.toBe("\\#drafts/file\\[1\\]\\*\\?.ts\n");
    });
  });

  it("creates .gitignore when adding an ignored path", async () => {
    await withTempDir(async (repoRoot) => {
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${repoRoot}\n`)
      ]);
      const service = new GitService(runner);

      const result = await service.addPathToIgnore({
        repoPath: repoRoot,
        path: "new-file.ts"
      });

      expect(result.exitCode).toBe(0);
      await expect(fs.readFile(path.join(repoRoot, ".gitignore"), "utf8"))
        .resolves.toBe("new-file.ts\n");
    });
  });

  it("preserves .gitignore content and adds newline separation", async () => {
    await withTempDir(async (repoRoot) => {
      await fs.writeFile(path.join(repoRoot, ".gitignore"), "# generated\nbuild", "utf8");
      const runner = new FakeRunner([
        ok("true\n"),
        ok(`${repoRoot}\n`)
      ]);
      const service = new GitService(runner);

      await service.addPathToIgnore({
        repoPath: repoRoot,
        path: "src/next.ts"
      });

      await expect(fs.readFile(path.join(repoRoot, ".gitignore"), "utf8"))
        .resolves.toBe("# generated\nbuild\nsrc/next.ts\n");
    });
  });

  it("returns staged text diffs", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(trackedRecord("M.", "a.ts")),
      ok("diff --git a/a.ts b/a.ts\n+added\n")
    ]);
    const service = new GitService(runner);

    const diff = await service.getFileDiff({
      repoPath: "D:\\Repo",
      path: "a.ts",
      side: "staged"
    });

    expect(diff).toMatchObject({
      kind: "text",
      text: expect.stringContaining("+added")
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--no-optional-locks",
      "diff",
      "--cached",
      "--submodule=short",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "a.ts"
    ]);
  });

  it("returns unstaged tracked text diffs without textconv helpers", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok(trackedRecord(" M", "a.ts")),
      ok("diff --git a/a.ts b/a.ts\n+changed\n")
    ]);
    const service = new GitService(runner);

    const diff = await service.getFileDiff({
      repoPath: "D:\\Repo",
      path: "a.ts",
      side: "unstaged"
    });

    expect(diff).toMatchObject({
      kind: "text",
      text: expect.stringContaining("+changed")
    });
    expect(runner.calls.at(-1)?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--no-optional-locks",
      "diff",
      "--submodule=short",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "a.ts"
    ]);
  });

  it("returns the fingerprint read before the diff from one File Status call", async () => {
    const status = ok(`${trackedRecord(".M", "a.ts")}\0`);
    const runner = new FakeRunner([
      ok("true\n"),
      status,
      ok("diff --git a/a.ts b/a.ts\n+changed\n"),
      status
    ]);
    const service = new GitService(runner);

    const diff = await service.getFileDiff({ repoPath: "D:\\Repo", path: "a.ts", side: "unstaged" });
    expect(runner.calls.map((call) => call.args.includes("status") ? "status" : call.args[2] === "--no-optional-locks" ? call.args[3] : call.args[2])).toEqual(["rev-parse", "status", "diff"]);
    expect(diff.fingerprint).toMatch(/^[0-9a-f]{40}$/);

    const latest = await service.getFileDiffFingerprint({ repoPath: "D:\\Repo", path: "a.ts", side: "unstaged" });
    expect(latest.fingerprint).toBe(diff.fingerprint);
    expect(runner.calls).toHaveLength(4);
  });

  it("omits fingerprints when the diff or File Status failed", async () => {
    const failedDiff = await new GitService(new FakeRunner([
      ok("true\n"),
      ok(`${trackedRecord("M.", "a.ts")}\0`),
      failure("fatal: timed out")
    ])).getFileDiff({ repoPath: "D:\\Repo", path: "a.ts", side: "staged" });
    expect(failedDiff).toMatchObject({ kind: "error" });
    expect(failedDiff.fingerprint).toBeUndefined();

    const failedStatus = await new GitService(new FakeRunner([
      ok("true\n"),
      failure("fatal: index unavailable"),
      ok("diff --git a/a.ts b/a.ts\n+changed\n")
    ])).getFileDiff({ repoPath: "D:\\Repo", path: "a.ts", side: "unstaged" });
    expect(failedStatus).toMatchObject({ kind: "text" });
    expect(failedStatus.fingerprint).toBeUndefined();

    await expect(new GitService(new FakeRunner([failure("fatal: not a git repository")]))
      .getFileDiffFingerprint({ repoPath: "D:\\Repo", path: "a.ts", side: "unstaged" }))
      .resolves.toEqual({ fingerprint: null });
  });

  it("bounds every viewer diff read and shows cut output as truncated text", async () => {
    const viewerLimit = { maxOutputBytes: 750_004, outputMode: "truncate" };
    const cutOutput: ProcessResult = {
      ...ok(`diff --git a/a.ts b/a.ts\n${"+line\n".repeat(60_000)}+partial`),
      stdoutTruncated: true
    };
    const runner = new FakeRunner([
      ok("true\n"), ok(`${trackedRecord("M.", "a.ts")}\0`), cutOutput,
      // The second file diff reuses the first read's repository validation.
      ok("? new.ts\0"), { ...ok("diff --git a/new.ts b/new.ts\n+new\n"), exitCode: 1 },
      ok("true\n"), ok("diff --git a/a.ts b/a.ts\n+stashed\n")
    ]);
    const service = new GitService(runner);

    const staged = await service.getFileDiff({ repoPath: absoluteRepoPath, path: "a.ts", side: "staged" });
    expect(staged).toMatchObject({ kind: "text", truncated: true });
    expect(staged.text.length).toBeLessThanOrEqual(250_000);
    expect(staged.text.endsWith("+line\n")).toBe(true);
    expect(runner.calls[2]?.options).toMatchObject(viewerLimit);

    await service.getFileDiff({ repoPath: absoluteRepoPath, path: "new.ts", side: "unstaged" });
    expect(runner.calls[4]?.options).toMatchObject({ ...viewerLimit, cwd: absoluteRepoPath });

    await service.getStashFileDiff({ repoPath: absoluteRepoPath, stashRef: "stash@{0}", path: "a.ts" });
    expect(runner.calls[6]?.options).toMatchObject(viewerLimit);
  });

  it("reads commit-plan diffs with one repository validation, one File Status call, and batched tracked diffs", async () => {
    const runner = new BinaryCapableFakeRunner([
      ok("true\n"),
      ok([
        trackedRecord(" M", "src/a.ts"),
        trackedRecord(" M", "src/b.ts"),
        "? assets/logo.png",
        ""
      ].join("\0")),
      ok([
        "diff --git a/src/a.ts b/src/a.ts\n+first\n",
        "diff --git a/src/b.ts b/src/b.ts\n+second\n"
      ].join("")),
      {
        exitCode: 1,
        stdout: "diff --git a/assets/logo.png b/assets/logo.png\nnew file mode 100644\nindex 0000000..1234567\nBinary files /dev/null and b/assets/logo.png differ\n",
        stderr: ""
      }
    ]);
    const service = new GitService(runner);

    const diffs = await service.getCommitPlanDiffs({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts", "src/b.ts", "assets/logo.png"]
    });

    expect(diffs).toMatchObject([
      { path: "src/a.ts", kind: "text", text: "diff --git a/src/a.ts b/src/a.ts\n+first\n" },
      { path: "src/b.ts", kind: "text", text: "diff --git a/src/b.ts b/src/b.ts\n+second\n" },
      { path: "assets/logo.png", kind: "binary" }
    ]);
    expect(runner.calls.filter((call) => call.args.includes("--is-inside-work-tree"))).toHaveLength(1);
    expect(runner.calls.filter((call) => call.args.includes("status"))).toHaveLength(1);
    expect(runner.calls[2]?.args).toEqual([
      "-C",
      "D:\\Repo",
      "--no-optional-locks",
      "--literal-pathspecs",
      "diff",
      "--no-renames",
      "--submodule=short",
      "--no-color",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "src/a.ts",
      "src/b.ts"
    ]);
    expect(runner.calls).toHaveLength(4);
    expect(runner.binaryCalls).toBe(0);
  });

  it("chunks long tracked commit-plan diffs under the pathspec budget and preserves requested path order", async () => {
    const paths = Array.from({ length: 80 }, (_, index) =>
      `tracked/${String(index).padStart(3, "0")}-${"nested-path-".repeat(14)}file.ts`);
    const diffCalls: string[][] = [];
    const runner: ProcessRunner = {
      async run(_command, args) {
        if (args.includes("--is-inside-work-tree")) return ok("true\n");
        if (args.includes("status")) {
          const batch = args.slice(args.indexOf("--") + 1);
          return ok(batch.map((filePath) => trackedRecord(" M", filePath)).join("\0"));
        }
        expect(args).toContain("--no-optional-locks");
        expect(args).toContain("--no-renames");
        const batch = args.slice(args.indexOf("--") + 1);
        diffCalls.push(batch);
        // Emit sections in reverse order to ensure caller ordering is preserved.
        return ok([...batch].reverse().map((filePath) => `diff --git a/${filePath} b/${filePath}\n+${filePath}\n`).join(""));
      }
    };
    const service = new GitService(runner);

    const diffs = await service.getCommitPlanDiffs({ repoPath: "D:\\Repo", paths });

    expect(diffCalls.length).toBeGreaterThan(1);
    expect(diffCalls.length).toBeLessThan(paths.length);
    expect(diffCalls.flat()).toEqual(paths);
    expect(diffCalls.every((batch) => batch.reduce((total, filePath) => total + (filePath.length * 2) + 3, 0)
      <= 12_000)).toBe(true);
    expect(diffs.map((diff) => diff.path)).toEqual(paths);
    expect(diffs.every((diff) => diff.kind === "text" && diff.text.includes(`+${diff.path}\n`))).toBe(true);
  });

  it("reuses provided commit-plan status files without spawning git status", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("diff --git a/src/a.ts b/src/a.ts\n+a\n"),
      { exitCode: 1, stdout: "diff --git a/new.ts b/new.ts\n+new\n", stderr: "" }
    ]);
    const service = new GitService(runner);

    const diffs = await service.getCommitPlanDiffs({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts", "new.ts"],
      statusFiles: [
        { path: "src/a.ts", indexStatus: " ", worktreeStatus: "M", isStaged: false, isUnstaged: true, isConflicted: false },
        { path: "new.ts", indexStatus: "?", worktreeStatus: "?", isStaged: false, isUnstaged: true, isConflicted: false }
      ]
    });

    expect(diffs).toMatchObject([
      { path: "src/a.ts", kind: "text", text: "diff --git a/src/a.ts b/src/a.ts\n+a\n" },
      { path: "new.ts", kind: "text", text: "diff --git a/new.ts b/new.ts\n+new\n" }
    ]);
    expect(runner.calls.filter((call) => call.args.includes("status"))).toHaveLength(0);
    expect(runner.calls).toHaveLength(3);
  });

  it("falls back to per-file diffs when a tracked batch fails or contains unmatched output", async () => {
    const failedBatchRunner = new FakeRunner([
      ok("true\n"),
      ok([trackedRecord(" M", "src/a.ts"), trackedRecord(" M", "src/bad.ts"), ""].join("\0")),
      { exitCode: 128, stdout: "", stderr: "fatal: bad object" },
      ok("diff --git a/src/a.ts b/src/a.ts\n+ok\n"),
      { exitCode: 128, stdout: "", stderr: "fatal: cannot read src/bad.ts" }
    ]);
    const failedBatchDiffs = await new GitService(failedBatchRunner).getCommitPlanDiffs({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts", "src/bad.ts"]
    });
    expect(failedBatchDiffs).toMatchObject([
      { path: "src/a.ts", kind: "text", text: "diff --git a/src/a.ts b/src/a.ts\n+ok\n" },
      { path: "src/bad.ts", kind: "error", text: "fatal: cannot read src/bad.ts" }
    ]);

    const unmatchedRunner = new FakeRunner([
      ok("true\n"),
      ok([trackedRecord(" M", "src/a.ts"), trackedRecord(" M", "src/b.ts"), ""].join("\0")),
      ok("unrecognized custom diff output\n"),
      ok("diff --git a/src/a.ts b/src/a.ts\n+a\n"),
      ok("diff --git a/src/b.ts b/src/b.ts\n+b\n")
    ]);
    const unmatchedDiffs = await new GitService(unmatchedRunner).getCommitPlanDiffs({
      repoPath: "D:\\Repo",
      paths: ["src/a.ts", "src/b.ts"]
    });
    expect(unmatchedDiffs).toMatchObject([
      { path: "src/a.ts", kind: "text", text: "diff --git a/src/a.ts b/src/a.ts\n+a\n" },
      { path: "src/b.ts", kind: "text", text: "diff --git a/src/b.ts b/src/b.ts\n+b\n" }
    ]);
  });

  it("batches long commit-plan status pathspecs and keeps untracked files", async () => {
    const paths = Array.from({ length: 80 }, (_, index) =>
      `generated/${String(index).padStart(3, "0")}-${"nested-path-".repeat(14)}file.ts`);
    const statusCalls: string[][] = [];
    const runner: ProcessRunner = {
      async run(_command, args) {
        if (args.includes("--is-inside-work-tree")) return ok("true\n");
        if (args.includes("status")) {
          const separator = args.indexOf("--");
          const batch = args.slice(separator + 1);
          statusCalls.push(batch);
          return ok(batch.map((filePath) => `? ${filePath}`).join("\0"));
        }
        return {
          exitCode: 1,
          stdout: "diff --git a/file.ts b/file.ts\n+new\n",
          stderr: ""
        };
      }
    };
    const service = new GitService(runner);

    const diffs = await service.getCommitPlanDiffs({ repoPath: "D:\\Repo", paths });

    expect(statusCalls.length).toBeGreaterThan(1);
    expect(statusCalls.flat()).toEqual(paths);
    expect(statusCalls.every((batch) => batch.reduce((total, filePath) => total + (filePath.length * 2) + 3, 0)
      <= 12_000)).toBe(true);
    expect(diffs).toHaveLength(paths.length);
    expect(diffs.every((diff) => diff.kind === "text")).toBe(true);
  });

  it("preserves large commit-plan diffs beyond the viewer and process limits", async () => {
    const text = `diff --git a/new.ts b/new.ts\n${"+change\n".repeat(1_300_000)}+tail\n`;
    const runner = new FakeRunner([ok("true\n"), ok("? new.ts\0"), { ...ok(text), exitCode: 1 }]);
    const service = new GitService(runner);
    const diffs = await service.getCommitPlanDiffs({ repoPath: "D:\\Repo", paths: ["new.ts"] });
    expect(diffs).toEqual([{ path: "new.ts", side: "unstaged", kind: "text", text }]);
    expect(runner.calls.at(-1)?.options?.maxOutputBytes).toBe(Number.MAX_SAFE_INTEGER);
    expect(runner.calls.at(-1)?.options?.outputMode).not.toBe("truncate");
  });

  it("reads complete staged diffs without the default process output cap", async () => {
    const text = `diff --git a/a.ts b/a.ts\n${"+change\n".repeat(50_000)}+tail\n`;
    const runner = new FakeRunner([ok("true\n"), ok(text)]);
    const result = await new GitService(runner).getStagedDiff("D:\\Repo");
    expect(result.stdout).toBe(text);
    expect(runner.calls.at(-1)?.options?.maxOutputBytes).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("never reports an interrupted staged diff stream as complete, whatever exit code the platform gives", async () => {
    for (const terminationReason of ["aborted", "timedOut"] as const) {
      // Windows reports 1 after taskkill; 0 means Git ended just before it was stopped.
      for (const exitCode of [-1, 0, 1]) {
        const runner = new FakeRunner([
          ok("true\n"),
          { exitCode, stdout: "", stderr: "", error: "Command was stopped.", terminationReason }
        ]);
        await expect(new GitService(runner).streamStagedDiff("D:\\Repo", () => {}))
          .resolves.toMatchObject({ exitCode: -1, stdout: "", stderr: "Command was stopped." });

        const fingerprintRunner = new FakeRunner([{ exitCode, stdout: "", stderr: "", terminationReason }]);
        await expect(new GitService(fingerprintRunner).getStagedChangesFingerprint("D:\\Repo")).resolves.toBeNull();
      }
    }
  });

  it("fails commit-plan collection when File Status fails", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      { exitCode: 1, stdout: "", stderr: "status unavailable" }
    ]);
    const service = new GitService(runner);

    await expect(service.getCommitPlanDiffs({ repoPath: "D:\\Repo", paths: ["new.ts"] }))
      .rejects.toThrow("status unavailable");
    expect(runner.calls).toHaveLength(2);
  });

  it("cancels active commit-plan diff processes and stops scheduling remaining batches and paths", async () => {
    const controller = new AbortController();
    const cancellation = new DOMException("Operation was cancelled.", "AbortError");
    // Build enough long tracked paths to require 5 diff batches under the 12,000-char budget.
    const paths = Array.from({ length: 140 }, (_, index) =>
      `src/${String(index).padStart(3, "0")}-${"deeply-nested-path-".repeat(10)}file.ts`);
    let diffCalls = 0;
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => { resolveStarted = resolve; });
    const runner: ProcessRunner = {
      async run(_command, args, options) {
        if (args.includes("--is-inside-work-tree")) return ok("true\n");
        if (args.includes("status")) {
          const batch = args.slice(args.indexOf("--") + 1);
          return ok(batch.map((filePath) => trackedRecord(" M", filePath)).join("\0"));
        }
        diffCalls += 1;
        if (diffCalls === 4) resolveStarted();
        return new Promise<ProcessResult>((resolve) => {
          const finish = () => resolve({
            exitCode: -1,
            stdout: "",
            stderr: "",
            terminationReason: "aborted"
          });
          if (options?.signal?.aborted) finish();
          else options?.signal?.addEventListener("abort", finish, { once: true });
        });
      }
    };
    const service = new GitService(runner);
    const result = service.getCommitPlanDiffs({
      repoPath: "D:\\Repo",
      paths,
      signal: controller.signal
    });
    await started;

    controller.abort(cancellation);

    await expect(result).rejects.toBe(cancellation);
    expect(diffCalls).toBe(4);
  });

  it("uses no-index diff for untracked files and treats exit code 1 as a diff", async () => {
    const runner = new FakeRunner([
      ok("true\n"),
      ok("? new.ts\0"),
      {
        exitCode: 1,
        stdout: "diff --git a/new.ts b/new.ts\n+new\n",
        stderr: ""
      }
    ]);
    const service = new GitService(runner);

    const diff = await service.getFileDiff({
      repoPath: "D:\\Repo",
      path: "new.ts",
      side: "unstaged"
    });

    expect(diff.kind).toBe("text");
    expect(runner.calls.at(-1)).toMatchObject({
      command: "git",
      args: [
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        "/dev/null",
        "new.ts"
      ],
      options: {
        cwd: "D:\\Repo"
      }
    });
  });

  it("returns binary and error diff results distinctly", async () => {
    const binaryRunner = new FakeRunner([
      ok("true\n"),
      ok(trackedRecord("M.", "logo.png")),
      ok("diff --git a/logo.png b/logo.png\nBinary files a/logo.png and b/logo.png differ\n")
    ]);
    const binaryService = new GitService(binaryRunner);

    await expect(binaryService.getFileDiff({
      repoPath: "D:\\Repo",
      path: "logo.png",
      side: "staged"
    })).resolves.toMatchObject({
      kind: "binary",
      text: "Binary file diff is not available."
    });

    const errorRunner = new FakeRunner([
      ok("true\n"),
      ok(""),
      failure("fatal: bad path")
    ]);
    const errorService = new GitService(errorRunner);

    await expect(errorService.getFileDiff({
      repoPath: "D:\\Repo",
      path: "missing.ts",
      side: "staged"
    })).resolves.toMatchObject({
      kind: "error",
      text: "fatal: bad path"
    });
  });

  it("retries repository validation on a replacement host when the process host exits during read context lookup", async () => {
    const runner = new FakeRunner([
      {
        exitCode: -1,
        stdout: "",
        stderr: "",
        error: "Githead's process host stopped before the command finished. The command's outcome is unknown.",
        terminationReason: "exited"
      },
      ok("true\n"),
      ok(trackedRecord("M.", "a.ts")),
      ok("diff --git a/a.ts b/a.ts\n+ok\n")
    ]);
    const service = new GitService(runner);

    await expect(service.getFileDiff({
      repoPath: absoluteRepoPath,
      path: "a.ts",
      side: "staged"
    })).resolves.toMatchObject({
      kind: "text",
      text: "diff --git a/a.ts b/a.ts\n+ok\n"
    });
  });
});
