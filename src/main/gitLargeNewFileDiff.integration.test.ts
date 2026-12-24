import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { GitDiffSide, GitFileDiff } from "../shared/types";
import { parseUnifiedDiff } from "../shared/diffParser";
import { DIFF_OUTPUT_LIMIT_BYTES, STAGED_PREFIX_MIN_BYTES, readLargeUntrackedFileDiff } from "./gitLargeNewFileDiff";
import { decodePatchPath } from "./gitPatchSections";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const posix = process.platform !== "win32";
const LIMIT = DIFF_OUTPUT_LIMIT_BYTES;

/** Records commands. With `gitOnly` the attribute read fails, so Git makes every diff as it did before. */
class RecordingRunner implements ProcessRunner {
  readonly calls: string[][] = [];
  private readonly inner = new NodeProcessRunner();
  constructor(private readonly gitOnly = false) {}

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push(args);
    if (this.gitOnly && args.includes("check-attr")) return { exitCode: 128, stdout: "", stderr: "" };
    return this.inner.run(command, args, options);
  }

  get ranDiff(): boolean {
    return this.calls.some((args) => args.includes("diff"));
  }
}

let root = "";
let repoCount = 0;
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-large-new-file-"));
  // The user's and the system's Git settings must not change these results.
  await fs.writeFile(path.join(root, "gitconfig"), "[user]\n\tname = Test\n\temail = test@example.test\n");
  vi.stubEnv("GIT_CONFIG_GLOBAL", path.join(root, "gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  const template = path.join(root, "template");
  await fs.mkdir(template);
  await git(template, "init", "-q");
  await fs.writeFile(path.join(template, "seed"), "seed\n");
  await git(template, "add", "seed");
  await git(template, "commit", "-qm", "seed");
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

async function createRepo(): Promise<string> {
  const repo = path.join(root, `repo-${repoCount += 1}`);
  await fs.cp(path.join(root, "template"), repo, { recursive: true });
  return repo;
}

async function git(repo: string, ...args: string[]): Promise<string> {
  return (await promisify(execFile)("git", ["-C", repo, ...args])).stdout;
}

function lines(ending = "\n", bytes = LIMIT + 100_000): Buffer {
  const parts: string[] = [];
  for (let index = 0, length = 0; length < bytes; index += 1) {
    const line = `${index},++ some value for this row${ending}`;
    parts.push(line);
    length += line.length;
  }
  return Buffer.from(parts.join(""));
}

function withByte(content: Buffer, offset: number, value: number): Buffer {
  const copy = Buffer.from(content);
  copy[offset] = value;
  return copy;
}

function splitDiff(diff: GitFileDiff): { header: string[]; count: number; body: string } {
  if (diff.kind !== "text") throw new Error(`Expected text, got ${diff.kind}`);
  const match = /^@@ -0,0 \+1(?:,(\d+))? @@\n/m.exec(diff.text);
  if (!match) throw new Error("No hunk header");
  return {
    header: diff.text.slice(0, match.index).split("\n").filter((line) => !line.startsWith("index ")),
    count: Number(match[1] ?? 1),
    body: diff.text.slice(match.index + match[0].length)
  };
}

/** Compares the diff with the one that Git alone makes, and returns whether Git made this one too. */
async function compareWithGit(repoPath: string, filePath: string, side: GitDiffSide): Promise<{ usedGit: boolean; diff: GitFileDiff }> {
  const runner = new RecordingRunner();
  const oracleRunner = new RecordingRunner(true);
  const request = { repoPath, path: filePath, side };
  const [diff, expected] = await Promise.all([
    new GitService(runner).getFileDiff(request),
    new GitService(oracleRunner).getFileDiff(request)
  ]);
  expect(oracleRunner.ranDiff).toBe(true);
  expect(diff.fingerprint).toBe(expected.fingerprint);
  if (runner.ranDiff || expected.kind !== "text") {
    expect(diff).toEqual(expected);
    return { usedGit: runner.ranDiff, diff };
  }

  expect(diff).toMatchObject({ kind: "text", truncated: true, path: filePath, side });
  expect(expected).toMatchObject({ truncated: true });
  const actual = splitDiff(diff);
  const wanted = splitDiff(expected);
  expect(actual.header).toEqual(wanted.header);
  // Git's index line and total line count can move the cut by a few characters,
  // which is at most one line.
  const [short, long] = [actual.body, wanted.body].sort((left, right) => left.length - right.length) as [string, string];
  expect(long.startsWith(short)).toBe(true);
  const extra = long.slice(short.length);
  if (extra.endsWith("\n")) expect(extra.split("\n")).toHaveLength(2);
  else expect(extra.length).toBeLessThanOrEqual(8);

  const rows = parseUnifiedDiff(diff.kind === "text" ? diff.text : "").filter((row) => row.kind === "add");
  expect(rows).toHaveLength(actual.body.split("\n").length - (actual.body.endsWith("\n") ? 1 : 0));
  expect(actual.count).toBe(rows.length + 1);
  return { usedGit: false, diff };
}

interface Case {
  name: string;
  content: Buffer;
  file?: string;
  attributes?: string;
  config?: Record<string, string>;
  executable?: boolean;
  posixOnly?: boolean;
  /** Whether Git still makes the untracked and the staged diff. */
  git: [untracked: boolean, staged: boolean];
  kind?: "binary";
}

const FAST: [boolean, boolean] = [false, false];
const text = lines();
const crlf = lines("\r\n");
const threeByte = Buffer.from("漢字かな交じり文".repeat(12).concat("\n").repeat(4_000));
const emoji = Buffer.from("x😀".repeat(20).concat("\n").repeat(9_000));

const cases: Case[] = [
  { name: "plain text", content: text, git: FAST },
  { name: "one byte over the limit", content: text.subarray(0, LIMIT + 1), git: FAST },
  { name: "exactly the limit", content: text.subarray(0, LIMIT), git: [true, true] },
  { name: "no trailing newline", content: text.subarray(0, text.length - 3), git: FAST },
  { name: "blank lines only", content: Buffer.alloc(LIMIT + 10, "\n"), git: FAST },
  { name: "lines that look like diff headers", content: Buffer.from("++ b/x\n-- a/x\n@@ -1 +1 @@\ndiff --git a/x b/x\nBinary files a and b differ\n".repeat(16_000)), git: FAST },
  { name: "one giant line", content: Buffer.alloc(LIMIT + 50_000, "abcdefg"), git: FAST },
  { name: "short lines before a giant line", content: Buffer.concat([Buffer.from("a\nb\n"), Buffer.alloc(LIMIT, "z")]), git: FAST },
  { name: "three-byte characters", content: threeByte, git: FAST },
  { name: "three-byte characters shifted by one", content: Buffer.concat([Buffer.from("x"), threeByte]), git: FAST },
  { name: "three-byte characters shifted by two", content: Buffer.concat([Buffer.from("xy"), threeByte]), git: FAST },
  { name: "surrogate pairs in one giant line", content: Buffer.from("😀".repeat(200_000)), git: FAST },
  { name: "surrogate pairs in one shifted giant line", content: Buffer.from("a".concat("😀".repeat(200_000))), git: FAST },
  { name: "surrogate pairs", content: emoji, git: FAST },
  { name: "invalid UTF-8", content: Buffer.alloc(LIMIT + 5_000, Buffer.from([0xe2, 0x82, 0x0a, 0xff, 0xc3, 0x28, 0xf0, 0x9f, 0x0a])), git: FAST },
  { name: "UTF-8 byte order mark", content: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text]), git: FAST },
  { name: "UTF-16 with a byte order mark", content: Buffer.from(`\ufeff${text.toString()}`, "utf16le"), git: FAST, kind: "binary" },
  { name: "UTF-16 without NUL bytes", content: Buffer.from("漢字".repeat(300_000), "utf16le"), git: FAST },
  { name: "NUL as the last checked byte", content: withByte(text, 7_999, 0), git: FAST, kind: "binary" },
  { name: "NUL after the checked bytes", content: withByte(text, 8_000, 0), git: FAST },
  { name: "NUL as the last checked byte, inside a character", content: withByte(threeByte, 7_999, 0), git: [false, true], kind: "binary" },
  { name: "NUL past the boundary in bytes but not in characters", content: Buffer.concat([threeByte.subarray(0, 289 * 30), Buffer.from("\0"), threeByte]), git: FAST },
  { name: "CRLF", content: crlf, git: FAST },
  { name: "lone CR", content: Buffer.alloc(LIMIT + 10, "ab\rcd\n"), git: FAST },
  { name: "CRLF with core.autocrlf=true", content: crlf, config: { "core.autocrlf": "true" }, git: [true, false] },
  { name: "CRLF with core.autocrlf=input", content: crlf, config: { "core.autocrlf": "input" }, git: [true, false] },
  { name: "CRLF with core.autocrlf=false", content: crlf, config: { "core.autocrlf": "false" }, git: FAST },
  { name: "LF with core.autocrlf=true", content: text, config: { "core.autocrlf": "true" }, git: FAST },
  { name: "CRLF only after the shown part with core.autocrlf=true", content: Buffer.concat([text, crlf]), config: { "core.autocrlf": "true" }, git: FAST },
  { name: "CRLF with text=auto", content: crlf, attributes: "* text=auto", git: [true, false] },
  { name: "LF with text=auto", content: text, attributes: "* text=auto", git: FAST },
  { name: "CRLF with eol=crlf", content: crlf, attributes: "* eol=crlf", git: [true, false] },
  { name: "CRLF with the old crlf attribute", content: crlf, attributes: "* crlf", git: [true, false] },
  { name: "CRLF with -text and core.autocrlf=true", content: crlf, attributes: "* -text", config: { "core.autocrlf": "true" }, git: FAST },
  { name: "-diff", content: text, attributes: "*.txt -diff", git: [true, true], kind: "binary" },
  { name: "binary", content: text, attributes: "*.txt binary", git: [true, true], kind: "binary" },
  { name: "diff set on content with NUL bytes", content: withByte(text, 5, 0), attributes: "*.txt diff", git: [true, true] },
  { name: "diff driver", content: text, attributes: "*.txt diff=custom", config: { "diff.custom.binary": "true" }, git: [true, true], kind: "binary" },
  { name: "diff driver named unspecified", content: text, attributes: "*.txt diff=unspecified", config: { "diff.unspecified.binary": "true" }, git: [true, true], kind: "binary" },
  { name: "default diff driver", content: text, config: { "diff.default.binary": "true" }, git: [true, true], kind: "binary" },
  { name: "binary content with invalid UTF-8 first", content: withByte(Buffer.alloc(LIMIT + 10, 0xff), 100, 0), git: FAST, kind: "binary" },
  { name: "configured big file threshold", content: text, config: { "core.bigFileThreshold": "100k" }, git: [true, true], kind: "binary" },
  { name: "filter", content: text, attributes: "*.txt filter=short", config: { "filter.short.clean": "git --version" }, git: [true, true] },
  { name: "ident", content: Buffer.concat([Buffer.from("$Id: abc $\n"), text]), attributes: "*.txt ident", git: [true, false] },
  { name: "working-tree-encoding", content: Buffer.from(`\ufeff${text.toString()}`, "utf16le"), attributes: "*.txt working-tree-encoding=UTF-16", git: [true, false] },
  { name: "attributes for another file", content: text, attributes: "*.bin -diff filter=lfs", git: FAST },
  { name: "name with spaces in a folder", file: "a dir/my file.txt", content: text, git: FAST },
  { name: "non-ASCII name", file: "naïve 漢字.txt", content: text, git: FAST },
  { name: "non-ASCII name with core.quotePath=false", file: "naïve 漢字.txt", content: text, config: { "core.quotePath": "false" }, git: FAST },
  { name: "name that starts with a dash", file: "-n.txt", content: text, git: FAST },
  { name: "name with pathspec characters", file: "a[b] {c}.txt", content: text, git: FAST },
  { name: "name with quotes and control characters", file: "q\"\\\t\n\u0001\u007f.txt", content: text, posixOnly: true, git: FAST },
  { name: "binary file with a newline in its name", file: "a\nb.txt", content: withByte(text, 3, 0), posixOnly: true, git: FAST, kind: "binary" },
  { name: "executable", content: text, executable: true, posixOnly: true, git: FAST }
];

describe.concurrent("large new file diffs match Git", () => {
  for (const testCase of cases) {
    it.skipIf(testCase.posixOnly && !posix)(testCase.name, async () => {
      const repo = await createRepo();
      const file = testCase.file ?? "data.txt";
      for (const [key, value] of Object.entries(testCase.config ?? {})) await git(repo, "config", key, value);
      if (testCase.attributes) await fs.writeFile(path.join(repo, ".gitattributes"), `${testCase.attributes}\n`);
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), testCase.content, { mode: testCase.executable ? 0o755 : 0o644 });

      const untracked = await compareWithGit(repo, file, "unstaged");
      await git(repo, "add", "--", `:(literal)${file}`);
      // Only the size of the working file is read here; the shown content comes from the index.
      await fs.truncate(path.join(repo, file), STAGED_PREFIX_MIN_BYTES + 1);
      const staged = await compareWithGit(repo, file, "staged");

      expect([untracked.usedGit, staged.usedGit]).toEqual(testCase.git);
      if (testCase.kind) expect(untracked.diff.kind).toBe(testCase.kind);
      const header = untracked.diff.kind === "text" ? /^\+\+\+ (.*)$/m.exec(untracked.diff.text)?.[1] : undefined;
      if (header) expect(decodePatchPath(header)).toBe(`b/${file}`);
    });
  }
});

describe("large new file diffs", () => {
  it("leaves small files, modified files, and symlinks to Git", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "small.txt"), "small\n");
    await fs.writeFile(path.join(repo, "seed"), text);
    const small = await compareWithGit(repo, "small.txt", "unstaged");
    expect(small.usedGit).toBe(true);
    expect((await compareWithGit(repo, "seed", "unstaged")).usedGit).toBe(true);
    await git(repo, "add", ".");
    expect((await compareWithGit(repo, "small.txt", "staged")).usedGit).toBe(true);
    expect((await compareWithGit(repo, "seed", "staged")).usedGit).toBe(true);
    // Below the staged minimum Git is faster, so these files must not pay for the extra reads.
    await fs.writeFile(path.join(repo, "medium.txt"), text);
    await git(repo, "add", "medium.txt");
    for (const file of ["small.txt", "medium.txt"]) {
      const runner = new RecordingRunner();
      await new GitService(runner).getFileDiff({ repoPath: repo, path: file, side: "staged" });
      expect(runner.calls.some((args) => args.includes("check-attr") || args.includes("cat-file"))).toBe(false);
    }

    if (!posix) return;
    await fs.writeFile(path.join(root, "outside.txt"), text);
    await fs.symlink(path.join(root, "outside.txt"), path.join(repo, "link.txt"));
    const link = await compareWithGit(repo, "link.txt", "unstaged");
    expect(link.usedGit).toBe(true);
    expect(JSON.stringify(link.diff)).not.toContain("some value for this row");
  });

  it("does not show a file outside the repository", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(root, "secret.txt"), text);
    const diff = await new GitService(new RecordingRunner()).getFileDiff({ repoPath: repo, path: "../secret.txt", side: "unstaged" });
    expect(JSON.stringify(diff)).not.toContain("some value for this row");
  });

  it("uses the staged version when the working file changed afterwards", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "data.txt"), text);
    await git(repo, "add", "data.txt");
    await fs.writeFile(path.join(repo, "data.txt"), Buffer.alloc(STAGED_PREFIX_MIN_BYTES + 6, "other\n"));
    expect((await compareWithGit(repo, "data.txt", "staged")).usedGit).toBe(false);
    // The unstaged side of a staged file is a real comparison.
    expect((await compareWithGit(repo, "data.txt", "unstaged")).usedGit).toBe(true);
    await fs.rm(path.join(repo, "data.txt"));
    expect((await compareWithGit(repo, "data.txt", "staged")).usedGit).toBe(true);
  });

  it("falls back when a file shrinks, vanishes, or is replaced during the read", async () => {
    const repo = await createRepo();
    const file = path.join(repo, "data.txt");
    const runner = new NodeProcessRunner();
    const read = () => readLargeUntrackedFileDiff(runner, repo, "data.txt");
    const lstat = fs.lstat.bind(fs);
    const open = fs.open.bind(fs);
    const afterLstat = (change: () => Promise<unknown>) => vi.spyOn(fs, "lstat").mockImplementationOnce((async (target: string) => {
      const stats = await lstat(target);
      await change();
      return stats;
    }) as typeof fs.lstat);

    await fs.writeFile(file, text);
    expect(await read()).toMatchObject({ exitCode: 0, stdoutTruncated: true });
    afterLstat(() => fs.appendFile(file, text));
    expect(await read()).toMatchObject({ exitCode: 0, stdoutTruncated: true });
    afterLstat(() => fs.truncate(file, 100));
    expect(await read()).toBeNull();

    await fs.writeFile(file, text);
    vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
      const handle = await open(...args);
      const stat = handle.stat.bind(handle);
      handle.stat = (async () => {
        const stats = await stat();
        await fs.truncate(file, 1_000);
        return stats;
      }) as typeof handle.stat;
      return handle;
    });
    expect(await read()).toBeNull();

    await fs.writeFile(file, text);
    afterLstat(() => fs.rm(file));
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();

    if (!posix) return;
    await fs.writeFile(path.join(root, "target.txt"), text);
    await fs.writeFile(file, text);
    afterLstat(async () => { await fs.rm(file); await fs.symlink(path.join(root, "target.txt"), file); });
    expect(await read()).toBeNull();
    await fs.rm(file);
    await fs.writeFile(file, text);
    afterLstat(async () => { await fs.rm(file); execFileSync("mkfifo", [file]); });
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
  });

  it("falls back when an attribute or settings read fails or throws", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "data.txt"), text);
    for (const command of ["check-attr", "config"]) {
      for (const fail of [async () => ({ exitCode: 128, stdout: "", stderr: "" }), async () => { throw new Error("spawn failed"); }]) {
        const inner = new NodeProcessRunner();
        const runner: ProcessRunner = { run: (name, args, options) => args.includes(command) ? fail() : inner.run(name, args, options) };
        expect(await readLargeUntrackedFileDiff(runner, repo, "data.txt")).toBeNull();
      }
    }
  });

  it("makes a diff that Git refuses to apply, and leaves commit plans complete", async () => {
    const repo = await createRepo();
    const oneLine = Buffer.alloc(LIMIT + 9, "x");
    for (const [name, content] of [["data.txt", text], ["line.txt", oneLine]] as const) {
      await fs.writeFile(path.join(repo, name), content);
      const service = new GitService(new NodeProcessRunner());
      const diff = await service.getFileDiff({ repoPath: repo, path: name, side: "unstaged" });
      if (diff.kind !== "text") throw new Error("Expected text");
      expect(diff.truncated).toBe(true);
      const applied = spawnSync("git", ["-C", repo, "apply", "--cached", "-"], { input: diff.text, encoding: "utf8" });
      expect(applied.status).not.toBe(0);
      expect(applied.stderr).toContain("corrupt patch");

      const [plan] = await service.getCommitPlanDiffs({ repoPath: repo, paths: [name] });
      expect(plan).toMatchObject({ kind: "text" });
      expect(plan?.kind === "text" && plan.truncated).toBeFalsy();
      expect(plan?.kind === "text" ? plan.text.length : 0).toBeGreaterThan(content.length);
    }
  });

  it("stops the staged blob read early without leaving a process behind", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "data.txt"), lines("\n", 20_000_000));
    await git(repo, "add", "data.txt");
    const objectId = (await git(repo, "rev-parse", ":data.txt")).trim();
    const runner = new RecordingRunner();
    const diff = await new GitService(runner).getFileDiff({ repoPath: repo, path: "data.txt", side: "staged" });
    expect(diff).toMatchObject({ kind: "text", truncated: true });
    expect(runner.ranDiff).toBe(false);
    expect(runner.calls.filter((args) => args.includes("cat-file"))).toEqual([["-C", repo, "cat-file", "blob", objectId]]);
    if (posix) expect(spawnSync("ps", ["-eo", "args"], { encoding: "utf8" }).stdout).not.toContain(objectId);
  });
});
