import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { MessageDiffSampler, prepareMessageDiff } from "./commitMessagePromptBuilder";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";

// Keeps the real spawn, and records each child process so a test can follow the one it means.
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: vi.fn(actual.spawn) };
});

const service = new GitService(new NodeProcessRunner());
let repo = "";

const git = (...args: string[]) => execFileSync("git", ["-C", repo, "-c", "core.autocrlf=false", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
async function write(relativePath: string, content: string | Buffer) {
  await fs.mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true });
  await fs.writeFile(path.join(repo, relativePath), content);
}

/** Compares the streamed sample with the whole staged diff and returns both. */
async function expectSampleMatches() {
  const whole = await service.getStagedDiff(repo);
  const sampler = new MessageDiffSampler();
  let chunks = 0;
  const streamed = await service.streamStagedDiff(repo, (text) => {
    chunks += 1;
    sampler.write(text);
  });
  expect(streamed).toEqual({ ...whole, stdout: "" });
  const actual = sampler.finish();
  const expected = prepareMessageDiff(whole.stdout.trim());
  expect(actual.warning).toBe(expected.warning);
  expect(actual.text === expected.text).toBe(true);
  return { whole: whole.stdout, sample: actual, chunks };
}

beforeEach(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-staged-sample-"));
  git("init", "-q");
  git("config", "user.name", "Githead");
  git("config", "user.email", "githead@example.com");
  await write("base.txt", "base\n");
  git("add", "-A");
  git("commit", "-qm", "base");
});

afterEach(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

describe("staged diff sample with real Git", () => {
  it("matches the whole diff for many small files", async () => {
    // Two commands instead of 1,200 file writes, which take over 15 s on Windows CI.
    const files = Array.from({ length: 1_200 }, (_, i) => {
      const content = `export const v${i} = ${i};\n`;
      return `M 100644 inline src/dir${i % 20}/file${i}.ts\ndata ${content.length}\n${content}\n`;
    });
    const commit = `commit refs/heads/many\ncommitter Githead <githead@example.com> 0 +0000\ndata 0\nfrom ${git("rev-parse", "HEAD").trim()}\n`;
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: commit + files.join("") });
    git("read-tree", "refs/heads/many");
    const { whole, sample } = await expectSampleMatches();
    expect(whole.match(/^diff --git /gm)).toHaveLength(1_200);
    expect(sample.warning).not.toBe("");
  });

  it("matches the whole diff for huge files, one huge line and split characters", async () => {
    await write("a.csv", Array.from({ length: 120_000 }, (_, i) => `${i},é😀,日本\n`).join(""));
    await write("b.json", `{"data":"${"日本語😀".repeat(120_000)}"}`);
    await write("c.txt", "small\n");
    git("add", "-A");
    const { sample, chunks } = await expectSampleMatches();
    expect(chunks).toBeGreaterThan(10);
    expect(sample.text.length).toBeLessThanOrEqual(60_000);
  });

  it("matches the whole diff for renames, modes, binary, CRLF, non-UTF-8, submodule and unusual names", async () => {
    await write("old name.txt", Array.from({ length: 50 }, (_, i) => `line ${i}\n`).join(""));
    await write("script.sh", "echo hi\n");
    await write("gone.txt", "gone\n");
    git("add", "-A");
    git("commit", "-qm", "more");

    git("mv", "old name.txt", "new name.txt");
    git("update-index", "--chmod=+x", "script.sh");
    git("rm", "-q", "gone.txt");
    await write("binary.bin", Buffer.from([0, 1, 2, 255, 0]));
    await write("crlf.txt", "one\r\ntwo\r\nlone\rdiff --git a/fake b/fake\r\n");
    await write("latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0xff, 0xfe, 0x0a]));
    await write("naïve 文件.txt", "name\n");
    await write("empty.txt", "");
    git("add", "crlf.txt", "binary.bin", "latin1.txt", "naïve 文件.txt", "empty.txt");
    git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},vendor/module`);

    const small = await expectSampleMatches();
    expect(small.sample).toEqual({ text: small.whole.trim(), warning: "" });
    for (const text of ["rename from old name.txt", "new mode 100755", "deleted file mode", "Binary files", "Subproject commit", "caf\uFFFD"]) {
      expect(small.whole).toContain(text);
    }

    // The same changes when the sample is truncated.
    await write("zz.txt", "filler line\r\n".repeat(20_000));
    git("add", "zz.txt");
    expect((await expectSampleMatches()).sample.warning).not.toBe("");
  });

  it("matches the whole diff for nothing staged, a repository without commits, and a failure", async () => {
    expect((await expectSampleMatches()).sample.text).toBe("");
    await fs.rm(path.join(repo, ".git"), { recursive: true, force: true });
    expect(await service.streamStagedDiff(repo, () => {})).toEqual(await service.getStagedDiff(repo));
    expect(await service.getStagedChangesFingerprint(repo)).toBeNull();
    git("init", "-q");
    git("add", "-A");
    expect((await expectSampleMatches()).sample.text).toContain("new file mode");
  });

  it("changes the fingerprint exactly when the staged changes change", async () => {
    const fingerprint = () => service.getStagedChangesFingerprint(repo);
    await write("a.txt", "one\n");
    git("add", "a.txt");
    const first = await fingerprint();
    expect(first).toMatch(/^[0-9a-f]{64}$/);

    // Work that is not staged does not count.
    await write("a.txt", "unstaged\n");
    await write("untracked.txt", "x\n");
    expect(await fingerprint()).toBe(first);

    const seen = new Set([first]);
    const expectNew = async () => {
      const next = await fingerprint();
      expect(seen.has(next)).toBe(false);
      seen.add(next);
    };
    git("add", "a.txt");
    await expectNew();
    git("update-index", "--chmod=+x", "a.txt");
    await expectNew();
    git("add", "untracked.txt");
    await expectNew();
    git("mv", "base.txt", "moved.txt");
    await expectNew();
    // The staging area stays the same, but HEAD moves under it.
    const tree = git("write-tree").trim();
    git("update-ref", "HEAD", git("commit-tree", tree, "-p", "HEAD", "-m", "elsewhere").trim());
    await expectNew();
  });

  it("stops Git promptly when the operation is cancelled", async () => {
    await write("large.txt", "a line of text\n".repeat(2_000_000));
    git("add", "large.txt");
    const runner = new CancellableProcessRunner(new NodeProcessRunner());
    const controller = new AbortController();
    // Follow Git itself. On Windows, taskkill is a child process too.
    const findGitDiff = () => {
      const calls = vi.mocked(spawn).mock;
      const index = calls.calls.findIndex(([command, args]) => command === "git" && args.includes(repo) && args.includes("diff"));
      return calls.results[index]?.value;
    };
    const isAlive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let aliveAtCancel = false;
    // Git still has most of the diff to write when the first chunk arrives, so it cannot have finished.
    const result = await runner.runWithSignal(controller.signal, () => new GitService(runner).streamStagedDiff(repo, () => {
      if (controller.signal.aborted) return;
      const child = findGitDiff();
      aliveAtCancel = child !== undefined && child.exitCode === null && child.signalCode === null;
      controller.abort();
    }));
    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("cancelled");
    expect(aliveAtCancel).toBe(true);

    // The runner must not settle before Git's exit event.
    const gitDiff = findGitDiff();
    expect(gitDiff?.exitCode ?? gitDiff?.signalCode ?? null).not.toBeNull();
    // Ask the system as well, with time for it to release the process.
    await expect.poll(() => isAlive(gitDiff!.pid!), { timeout: 5_000 }).toBe(false);
  });
});
