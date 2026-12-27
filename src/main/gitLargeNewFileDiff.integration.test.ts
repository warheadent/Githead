import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import type { GitFileDiff } from "../shared/types";
import { parseUnifiedDiff } from "../shared/diffParser";
import { LARGE_FILE_MIN_BYTES, readLargeUntrackedFileDiff } from "./gitLargeNewFileDiff";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const posix = process.platform !== "win32";
const LIMIT = 750_004;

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

  /** Whether Git read the file itself instead of the prefix on standard input. */
  get readWholeFile(): boolean {
    return this.calls.some((args) => args.includes("diff") && args.at(-1) !== "-");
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

/** Repeats content past the minimum size, so its first bytes stay the same. */
function enlarge(content: Buffer): Buffer {
  return Buffer.concat(Array<Buffer>(Math.floor(LARGE_FILE_MIN_BYTES / content.length) + 1).fill(content));
}

function withByte(content: Buffer, offset: number, value: number): Buffer {
  const copy = Buffer.from(content);
  copy[offset] = value;
  return copy;
}

function shownRows(diff: GitFileDiff): string[] {
  if (diff.kind !== "text") throw new Error(`Expected text, got ${diff.kind}`);
  const rows = parseUnifiedDiff(diff.text);
  const hunk = rows.findIndex((row) => row.kind === "hunk");
  return rows.slice(hunk + 1).map((row) => `${row.kind} ${row.oldLine} ${row.newLine} ${row.text}`);
}

/** Compares the diff with the one that Git alone makes, and returns whether Git made this one too. */
async function compareWithGit(repoPath: string, filePath: string): Promise<{ usedGit: boolean; diff: GitFileDiff }> {
  const runner = new RecordingRunner();
  const oracleRunner = new RecordingRunner(true);
  const request = { repoPath, path: filePath, side: "unstaged" as const };
  const [diff, expected] = await Promise.all([
    new GitService(runner).getFileDiff(request),
    new GitService(oracleRunner).getFileDiff(request)
  ]);
  expect(oracleRunner.readWholeFile).toBe(true);
  expect(diff.fingerprint).toBe(expected.fingerprint);
  if (runner.readWholeFile || expected.kind !== "text") {
    expect(diff).toEqual(expected);
    return { usedGit: runner.readWholeFile, diff };
  }

  expect(diff).toMatchObject({ kind: "text", truncated: true, path: filePath });
  expect(expected).toMatchObject({ truncated: true });
  // The viewer limit counts the hidden file headers and converted line endings,
  // so the cut can move. Every row that both show must be the same.
  const actual = shownRows(diff);
  const wanted = shownRows(expected);
  const shared = Math.min(actual.length, wanted.length) - 1;
  expect(actual.slice(0, shared)).toEqual(wanted.slice(0, shared));
  const [shortRow, longRow] = [actual[shared]!, wanted[shared]!].sort((left, right) => left.length - right.length) as [string, string];
  expect(longRow.startsWith(shortRow)).toBe(true);
  expect(Math.abs(actual.join("").length - wanted.join("").length)).toBeLessThan(10_000);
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
  exactSize?: boolean;
  /** Whether Git still reads the whole file. */
  git: boolean;
  kind?: "binary";
}

const text = lines();
const largeText = enlarge(text);
const crlf = lines("\r\n");
const threeByte = Buffer.from("漢字かな交じり文".repeat(12).concat("\n").repeat(4_000));
const emoji = Buffer.from("x😀".repeat(20).concat("\n").repeat(9_000));

const cases: Case[] = [
  { name: "plain text", content: text, git: false },
  { name: "one byte over the minimum size", content: enlarge(text).subarray(0, LARGE_FILE_MIN_BYTES + 1), exactSize: true, git: false },
  { name: "exactly the minimum size", content: enlarge(text).subarray(0, LARGE_FILE_MIN_BYTES), exactSize: true, git: true },
  { name: "no trailing newline", content: text.subarray(0, text.length - 3), git: false },
  { name: "blank lines only", content: Buffer.alloc(LIMIT + 10, "\n"), git: false },
  { name: "lines that look like diff headers", content: Buffer.from("++ b/x\n-- a/x\n@@ -1 +1 @@\ndiff --git a/x b/x\nBinary files a and b differ\n".repeat(16_000)), git: false },
  { name: "one giant line", content: Buffer.alloc(LIMIT + 50_000, "abcdefg"), git: false },
  { name: "short lines before a giant line", content: Buffer.concat([Buffer.from("a\nb\n"), Buffer.alloc(LIMIT, "z")]), git: false },
  { name: "three-byte characters", content: threeByte, git: false },
  { name: "three-byte characters shifted by one", content: Buffer.concat([Buffer.from("x"), threeByte]), git: false },
  { name: "three-byte characters shifted by two", content: Buffer.concat([Buffer.from("xy"), threeByte]), git: false },
  { name: "surrogate pairs in one giant line", content: Buffer.from("😀".repeat(200_000)), git: false },
  { name: "surrogate pairs in one shifted giant line", content: Buffer.from("a".concat("😀".repeat(200_000))), git: false },
  { name: "surrogate pairs", content: emoji, git: false },
  { name: "invalid UTF-8", content: Buffer.alloc(LIMIT + 5_000, Buffer.from([0xe2, 0x82, 0x0a, 0xff, 0xc3, 0x28, 0xf0, 0x9f, 0x0a])), git: false },
  { name: "UTF-8 byte order mark", content: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), text]), git: false },
  { name: "UTF-16 with a byte order mark", content: Buffer.from(`\ufeff${text.toString()}`, "utf16le"), git: true, kind: "binary" },
  { name: "UTF-16 without NUL bytes", content: Buffer.from("漢字".repeat(300_000), "utf16le"), git: false },
  { name: "NUL as the last checked byte", content: withByte(text, 7_999, 0), git: true, kind: "binary" },
  { name: "NUL after the checked bytes", content: withByte(text, 8_000, 0), git: true },
  { name: "NUL as the last checked byte, inside a character", content: withByte(threeByte, 7_999, 0), git: true, kind: "binary" },
  { name: "NUL past the boundary in bytes but not in characters", content: Buffer.concat([threeByte.subarray(0, 289 * 30), Buffer.from("\0"), threeByte]), git: true },
  { name: "CRLF", content: crlf, git: false },
  { name: "lone CR", content: Buffer.alloc(LIMIT + 10, "ab\rcd\n"), git: true },
  { name: "CRLF with core.autocrlf=true", content: crlf, config: { "core.autocrlf": "true" }, git: false },
  { name: "CRLF with core.autocrlf=input", content: crlf, config: { "core.autocrlf": "input" }, git: false },
  { name: "CRLF with core.autocrlf=false", content: crlf, config: { "core.autocrlf": "false" }, git: false },
  { name: "LF with core.autocrlf=true", content: text, config: { "core.autocrlf": "true" }, git: false },
  { name: "CRLF only after the shown part with core.autocrlf=true", content: Buffer.concat([text, crlf]), config: { "core.autocrlf": "true" }, git: false },
  { name: "CRLF with text=auto", content: crlf, attributes: "* text=auto", git: false },
  { name: "LF with text=auto", content: text, attributes: "* text=auto", git: false },
  { name: "CRLF with eol=crlf", content: crlf, attributes: "* eol=crlf", git: false },
  { name: "CRLF with the old crlf attribute", content: crlf, attributes: "* crlf", git: false },
  { name: "CRLF with -text and core.autocrlf=true", content: crlf, attributes: "* -text", config: { "core.autocrlf": "true" }, git: false },
  { name: "-diff", content: text, attributes: "*.txt -diff", git: true, kind: "binary" },
  { name: "binary", content: text, attributes: "*.txt binary", git: true, kind: "binary" },
  { name: "diff set on content with NUL bytes", content: withByte(text, 5, 0), attributes: "*.txt diff", git: true },
  { name: "diff driver", content: text, attributes: "*.txt diff=custom", config: { "diff.custom.binary": "true" }, git: true, kind: "binary" },
  { name: "diff driver named unspecified", content: text, attributes: "*.txt diff=unspecified", config: { "diff.unspecified.binary": "true" }, git: true, kind: "binary" },
  { name: "default diff driver", content: text, config: { "diff.default.binary": "true" }, git: true, kind: "binary" },
  { name: "binary content with invalid UTF-8 first", content: withByte(Buffer.alloc(LIMIT + 10, 0xff), 100, 0), git: true, kind: "binary" },
  { name: "configured big file threshold", content: text, config: { "core.bigFileThreshold": "100k" }, git: true, kind: "binary" },
  { name: "filter", content: text, attributes: "*.txt filter=short", config: { "filter.short.clean": "git --version" }, git: true },
  { name: "ident", content: Buffer.concat([Buffer.from("$Id: abc $\n"), text]), attributes: "*.txt ident", git: true },
  { name: "working-tree-encoding", content: Buffer.from(`\ufeff${text.toString()}`, "utf16le"), attributes: "*.txt working-tree-encoding=UTF-16", git: true },
  { name: "attribute that matches the name of standard input", content: text, attributes: "* -diff\n*.txt !diff", git: true },
  { name: "filter that matches the name of standard input", content: text, attributes: "- filter=short", config: { "filter.short.clean": "git --version" }, git: false },
  { name: "CR before CRLF", content: Buffer.alloc(LIMIT + 10, "ab\r\r\n"), attributes: "* text", git: true },
  { name: "CR as the last byte read", content: Buffer.concat([Buffer.alloc(LIMIT - 1, "ab\n"), Buffer.from("\r\nb\n")]), config: { "core.autocrlf": "true" }, git: false },
  { name: "CRLF before a lone CR that is not shown", content: Buffer.concat([crlf, Buffer.from("a\rb\n")]), config: { "core.autocrlf": "true" }, git: false },
  { name: "settings that change the file header", content: text, config: { "diff.noprefix": "true", "diff.mnemonicPrefix": "true", "color.ui": "always" }, git: false },
  { name: "attributes for another file", content: text, attributes: "*.bin -diff filter=lfs", git: false },
  { name: "name with spaces in a folder", file: "a dir/my file.txt", content: text, git: false },
  { name: "non-ASCII name", file: "naïve 漢字.txt", content: text, git: false },
  { name: "non-ASCII name with core.quotePath=false", file: "naïve 漢字.txt", content: text, config: { "core.quotePath": "false" }, git: false },
  { name: "name that starts with a dash", file: "-n.txt", content: text, git: false },
  { name: "name with pathspec characters", file: "a[b] {c}.txt", content: text, git: false },
  { name: "name with quotes and control characters", file: "q\"\\\t\n\u0001\u007f.txt", content: text, posixOnly: true, git: false },
  { name: "binary file with a newline in its name", file: "a\nb.txt", content: withByte(text, 3, 0), posixOnly: true, git: true, kind: "binary" },
  { name: "executable", content: text, executable: true, posixOnly: true, git: false }
];

describe.concurrent("large new file diffs match Git", () => {
  for (const testCase of cases) {
    // Good test: caught large-file diffs that differed from Git.
    it.skipIf(testCase.posixOnly && !posix)(testCase.name, async () => {
      const repo = await createRepo();
      const file = testCase.file ?? "data.txt";
      for (const [key, value] of Object.entries(testCase.config ?? {})) await git(repo, "config", key, value);
      if (testCase.attributes) await fs.writeFile(path.join(repo, ".gitattributes"), `${testCase.attributes}\n`);
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), testCase.exactSize ? testCase.content : enlarge(testCase.content), { mode: testCase.executable ? 0o755 : 0o644 });

      const { usedGit, diff } = await compareWithGit(repo, file);
      expect(usedGit).toBe(testCase.git);
      if (testCase.kind) expect(diff.kind).toBe(testCase.kind);
    });
  }
});

describe("large new file diffs", () => {
  it("leaves small files, staged files, and symlinks to Git", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "small.txt"), "small\n");
    await fs.writeFile(path.join(repo, "staged.txt"), largeText);
    await git(repo, "add", "staged.txt");
    for (const [file, side] of [["small.txt", "unstaged"], ["staged.txt", "staged"]] as const) {
      const runner = new RecordingRunner();
      expect(await new GitService(runner).getFileDiff({ repoPath: repo, path: file, side })).toMatchObject({ kind: "text" });
      expect(runner.readWholeFile).toBe(true);
      expect(runner.calls.some((args) => args.includes("check-attr") || args.at(-1) === "-")).toBe(false);
    }

    if (!posix) return;
    await fs.writeFile(path.join(root, "outside.txt"), largeText);
    await fs.symlink(path.join(root, "outside.txt"), path.join(repo, "link.txt"));
    const link = await compareWithGit(repo, "link.txt");
    expect(link.usedGit).toBe(true);
    expect(JSON.stringify(link.diff)).not.toContain("some value for this row");
  });

  it("does not show a file outside the repository", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(root, "secret.txt"), largeText);
    const diff = await new GitService(new RecordingRunner()).getFileDiff({ repoPath: repo, path: "../secret.txt", side: "unstaged" });
    expect(JSON.stringify(diff)).not.toContain("some value for this row");
  });

  it("falls back when a file shrinks, vanishes, or is replaced during the read", async () => {
    const repo = await createRepo();
    const file = path.join(repo, "data.txt");
    const runner = new NodeProcessRunner();
    const read = () => readLargeUntrackedFileDiff(runner, repo, "data.txt", { cwd: repo, maxOutputBytes: LIMIT, outputMode: "truncate" }, LIMIT);
    const lstat = fs.lstat.bind(fs);
    const open = fs.open.bind(fs);
    const afterLstat = (change: () => Promise<unknown>) => vi.spyOn(fs, "lstat").mockImplementationOnce((async (target: string) => {
      const stats = await lstat(target);
      await change();
      return stats;
    }) as typeof fs.lstat);

    await fs.writeFile(file, largeText);
    expect(await read()).toMatchObject({ exitCode: 0, stdoutTruncated: true });
    afterLstat(() => fs.appendFile(file, largeText));
    expect(await read()).toMatchObject({ exitCode: 0, stdoutTruncated: true });
    afterLstat(() => fs.truncate(file, 100));
    expect(await read()).toBeNull();

    await fs.writeFile(file, largeText);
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

    await fs.writeFile(file, largeText);
    afterLstat(() => fs.rm(file));
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();

    if (!posix) return;
    await fs.writeFile(path.join(root, "target.txt"), largeText);
    await fs.writeFile(file, largeText);
    afterLstat(async () => { await fs.rm(file); await fs.symlink(path.join(root, "target.txt"), file); });
    expect(await read()).toBeNull();
    await fs.rm(file);
    await fs.writeFile(file, largeText);
    afterLstat(async () => { await fs.rm(file); execFileSync("mkfifo", [file]); });
    expect(await read()).toBeNull();
    expect(await read()).toBeNull();
  });

  it("falls back when an attribute or settings read fails or throws", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "data.txt"), largeText);
    for (const command of ["check-attr", "config", "-"]) {
      for (const fail of [async () => ({ exitCode: 128, stdout: "", stderr: "" }), async () => { throw new Error("spawn failed"); }]) {
        const inner = new NodeProcessRunner();
        const runner: ProcessRunner = { run: (name, args, options) => args.includes(command) ? fail() : inner.run(name, args, options) };
        expect(await readLargeUntrackedFileDiff(runner, repo, "data.txt", { cwd: repo, maxOutputBytes: LIMIT, outputMode: "truncate" }, LIMIT)).toBeNull();
      }
    }
  });

  it("makes a diff that Git refuses to apply, and leaves commit plans complete", async () => {
    const repo = await createRepo();
    const oneLine = Buffer.alloc(LARGE_FILE_MIN_BYTES + 9, "x");
    for (const [name, content] of [["data.txt", largeText], ["line.txt", oneLine]] as const) {
      await fs.writeFile(path.join(repo, name), content);
      const service = new GitService(new NodeProcessRunner());
      const diff = await service.getFileDiff({ repoPath: repo, path: name, side: "unstaged" });
      if (diff.kind !== "text") throw new Error("Expected text");
      expect(diff.truncated).toBe(true);
      const applied = spawnSync("git", ["-C", repo, "apply", "--cached", "-"], { input: diff.text, encoding: "utf8" });
      expect(applied.status).not.toBe(0);
      expect(applied.stderr).toContain("patch fragment without header");

      const [plan] = await service.getCommitPlanDiffs({ repoPath: repo, paths: [name] });
      expect(plan).toMatchObject({ kind: "text" });
      expect(plan?.kind === "text" && plan.truncated).toBeFalsy();
      expect(plan?.kind === "text" ? plan.text.length : 0).toBeGreaterThan(content.length);
    }
  });
});
