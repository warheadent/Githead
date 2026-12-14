import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GitIndexRefreshObserver } from "./gitIndexRefresh";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };

async function withRepo(run: (repo: string, git: (args: string[]) => string) => Promise<void>): Promise<void> {
  const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-index-refresh-"));
  const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv });
  try {
    git(["init", "-q", "-b", "main"]);
    git(["config", "user.email", "test@example.com"]);
    git(["config", "user.name", "Test"]);
    await fs.writeFile(path.join(repo, "a.txt"), "a\n");
    await fs.writeFile(path.join(repo, "b.txt"), "b\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "base"]);
    await run(repo, git);
  } finally {
    await fs.rm(repo, { recursive: true, force: true });
  }
}

/** Seconds of the index's recorded mtime for `file`. */
function indexedMtimeSeconds(git: (args: string[]) => string, file: string): number {
  const match = /mtime:\s*(\d+):/u.exec(git(["ls-files", "--debug", "--", file]));
  return Number(match?.[1]);
}

async function makeStale(repo: string, file = "a.txt"): Promise<number> {
  // A content-preserving touch leaves the index stat data stale.
  const seconds = Math.floor(Date.now() / 1000) - 3_600;
  await fs.utimes(path.join(repo, file), seconds, seconds);
  return seconds;
}

interface RecordedRun { args: string[]; options: ProcessRunOptions | undefined; result: ProcessResult }

function recordingRunner(): { runner: ProcessRunner; results: RecordedRun[] } {
  const actual = new NodeProcessRunner();
  const results: RecordedRun[] = [];
  return {
    results,
    runner: { run: async (command, args, options) => {
      const result = await actual.run(command, args, { ...options, env: gitEnv });
      results.push({ args, options, result });
      return result;
    } }
  };
}

describe("index refresh with real Git", () => {
  it("writes refreshed stat data back to the index", async () => {
    await withRepo(async (repo, git) => {
      const touched = await makeStale(repo);
      git(["--no-optional-locks", "status", "--porcelain"]);
      expect(indexedMtimeSeconds(git, "a.txt")).not.toBe(touched);

      await expect(new GitService(new NodeProcessRunner()).refreshIndexStat(repo)).resolves.toBe(true);

      expect(indexedMtimeSeconds(git, "a.txt")).toBe(touched);
      expect(git(["status", "--porcelain"])).toBe("");
    });
  });

  it("skips the write and exits successfully when another process holds index.lock", async () => {
    await withRepo(async (repo, git) => {
      const touched = await makeStale(repo);
      const lockPath = path.join(repo, ".git", "index.lock");
      await fs.writeFile(lockPath, "");
      const { runner, results } = recordingRunner();

      await expect(new GitService(runner).refreshIndexStat(repo)).resolves.toBe(true);

      expect(results.at(-1)?.args).toContain("status");
      expect(results.at(-1)?.result.exitCode).toBe(0);
      // Only the refresh itself is exempt from failure reporting.
      expect(Object.fromEntries(results.map((run) => [run.args[2], run.options?.bestEffort === true])))
        .toEqual({ config: false, "rev-parse": false, status: true });
      await expect(fs.stat(lockPath)).resolves.toBeTruthy();
      await fs.rm(lockPath);
      expect(indexedMtimeSeconds(git, "a.txt")).not.toBe(touched);
    });
  });

  // A clean filter makes re-hashing the stale file slow, which opens a window
  // for another writer between Git reading the index and writing it back.
  it.skipIf(process.platform === "win32")("never holds index.lock while hashing and never overwrites a concurrent index write", async () => {
    await withRepo(async (repo, git) => {
      const marker = path.join(repo, ".git", "filter-started");
      const filter = path.join(repo, ".git", "slow-filter.mjs");
      await fs.writeFile(filter, [
        "import fs from 'node:fs';",
        `fs.writeFileSync(${JSON.stringify(marker)}, '');`,
        "await new Promise((resolve) => setTimeout(resolve, 1500));",
        "process.stdin.pipe(process.stdout);"
      ].join("\n"));
      git(["config", "filter.slow.clean", `"${process.execPath}" "${filter}"`]);
      await fs.writeFile(path.join(repo, ".gitattributes"), "a.txt filter=slow\n");
      git(["add", ".gitattributes"]);
      git(["commit", "-q", "-m", "attributes"]);
      await rmIfExists(marker);
      const touched = await makeStale(repo);

      const refresh = new GitService(new NodeProcessRunner()).refreshIndexStat(repo);
      await vi.waitFor(() => expect(existsSync(marker)).toBe(true), { timeout: 10_000 });
      expect(existsSync(path.join(repo, ".git", "index.lock"))).toBe(false);
      // A user's `git add` during the refresh succeeds...
      await fs.writeFile(path.join(repo, "b.txt"), "changed\n");
      git(["add", "b.txt"]);
      await expect(refresh).resolves.toBe(true);

      // ...and the refresh does not write its older view over it.
      expect(git(["diff", "--cached", "--name-only"]).trim()).toBe("b.txt");
      expect(indexedMtimeSeconds(git, "a.txt")).not.toBe(touched);
    });
  }, 20_000);

  // With index.skipHash the index has no checksum, so Git cannot detect a
  // concurrent write before writing back; the refresh must not run at all.
  it.each([
    ["feature.manyFiles", ["config", "feature.manyFiles", "true"], []],
    ["index.skipHash", ["config", "index.skipHash", "true"], []],
    // Repository config is off, but another client writes with skipHash.
    ["an index another client writes with skipHash", ["-c", "index.skipHash=true", "update-index", "--force-write-index"], ["-c", "index.skipHash=true"]]
  ])("skips the refresh with %s and keeps a concurrent index write", async (_label, enable, writerOptions) => {
    await withRepo(async (repo, git) => {
      git(enable);
      const touched = await makeStale(repo);
      const statusCommands: string[][] = [];
      const actual = new NodeProcessRunner();
      const runner: ProcessRunner = { run: async (command, args, options) => {
        if (args.includes("status")) statusCommands.push(args);
        return actual.run(command, args, { ...options, env: gitEnv });
      } };

      const refresh = new GitService(runner).refreshIndexStat(repo);
      await fs.writeFile(path.join(repo, "b.txt"), "changed\n");
      git([...writerOptions, "add", "b.txt"]);

      await expect(refresh).resolves.toBe(false);
      expect(statusCommands).toEqual([]);
      expect(git(["diff", "--cached", "--name-only"]).trim()).toBe("b.txt");
      expect(indexedMtimeSeconds(git, "a.txt")).not.toBe(touched);
    });
  });

  it("reports branch switches and times repository-wide status reads", async () => {
    await withRepo(async (repo, git) => {
      git(["branch", "other"]);
      git(["branch", "created"]);
      const finishRead = vi.fn();
      const observer: GitIndexRefreshObserver = {
        statusReadStarted: vi.fn(() => finishRead),
        workingTreeRewritten: vi.fn()
      };
      const service = new GitService(new NodeProcessRunner(), undefined, { indexRefresh: observer });

      await expect(service.createBranch({ repoPath: repo, branchName: "new-branch" })).resolves.toMatchObject({ exitCode: 0 });
      expect(observer.workingTreeRewritten).not.toHaveBeenCalled();
      await expect(service.switchBranch({ repoPath: repo, branchName: "other" })).resolves.toMatchObject({ exitCode: 0 });
      expect(observer.workingTreeRewritten).toHaveBeenCalledWith(repo);

      await service.getRepoStatus({ repoPath: repo, generation: 1 });
      expect(observer.statusReadStarted).toHaveBeenCalledWith(repo);
      expect(finishRead).toHaveBeenCalledTimes(1);
      expect(observer.workingTreeRewritten).toHaveBeenCalledTimes(1);
    });
  });
});

async function rmIfExists(file: string): Promise<void> {
  await fs.rm(file, { force: true });
}
