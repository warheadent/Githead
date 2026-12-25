import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { CHANGE_ADDED, CHANGE_LFS, type AnalyticsHistory } from "./gitAnalyticsHistory";
import { NodeProcessRunner, type ProcessRunner, type ProcessRunOptions } from "./processRunner";
import { decodeStoredHistory, encodeStoredHistory, fileExtension, RepositoryAnalyticsService } from "./repositoryAnalyticsService";

class RecordingRunner implements ProcessRunner {
  readonly commands: string[][] = [];
  /** Standard input of each `git log` command, in order. */
  readonly stdins: Array<string | undefined> = [];
  private readonly delegate = new NodeProcessRunner();

  run(command: string, args: string[], options?: ProcessRunOptions) {
    this.commands.push(args);
    if (args.includes("log")) this.stdins.push(typeof options?.stdin === "string" ? options.stdin : undefined);
    return this.delegate.run(command, args, options);
  }

  runBinary(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }) {
    this.commands.push(args);
    return this.delegate.runBinary(command, args, options);
  }

  logCommands(): string[][] {
    return this.commands.filter((args) => args.includes("log"));
  }

  revisionLists(): string[][] {
    return this.commands.filter((args) => args.includes("rev-list") && !args.includes("--count"));
  }
}

async function withRepository(callback: (repo: string, git: (...args: string[]) => string, cacheDirectory: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-analytics-service-"));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" }
  });
  try {
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Githead Test");
    git("config", "user.email", "githead@example.test");
    git("config", "core.autocrlf", "false");
    await callback(repo, git, path.join(root, "cache"));
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
  }
}

const pointer = (size: number) => `version https://git-lfs.github.com/spec/v1\noid sha256:${"e".repeat(64)}\nsize ${size}\n`;

describe("RepositoryAnalyticsService with real Git", () => {
  it("skips unchanged inputs and updates storage without rebuilding history or branch drift", async () => {
    await withRepository(async (repo, git) => {
      await fs.writeFile(path.join(repo, "a.txt"), "one\n");
      git("add", ".");
      git("commit", "-qm", "First");
      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner);
      const query = { repoPath: repo, excludePaths: false, excludedPathPatterns: [] };
      const first = await service.getAnalytics(query);
      runner.commands.length = 0;
      await fs.writeFile(path.join(repo, ".git", "FETCH_HEAD"), "background fetch\n");
      await fs.mkdir(path.join(repo, ".git", "lfs", "tmp"), { recursive: true });
      await fs.writeFile(path.join(repo, ".git", "lfs", "tmp", "probe"), "temporary\n");
      const progress: string[] = [];
      expect(await service.getAnalytics({ ...query, knownInputKey: first.inputKey }, (event) => progress.push(event.phase))).toBeNull();
      expect(progress).toEqual([]);
      expect(runner.logCommands()).toHaveLength(0);
      expect(runner.commands.some((args) => args.some((arg) => arg.includes("ahead-behind")))).toBe(false);

      // Incompressible data changes Git's KiB-rounded storage size on Windows too.
      await fs.writeFile(path.join(repo, "untracked.txt"), randomBytes(16 * 1024));
      git("hash-object", "-w", "untracked.txt");
      const changed = await service.getAnalytics({ ...query, knownInputKey: first.inputKey }, (event) => progress.push(event.phase));
      expect(changed).not.toBeNull();
      expect(changed?.assets.packedBytes).toBeGreaterThan(first.assets.packedBytes!);
      expect(changed?.ranges).toBe(first.ranges);
      expect(changed?.branches).toBe(first.branches);
      expect(runner.logCommands()).toHaveLength(0);
      expect(runner.commands.some((args) => args.some((arg) => arg.includes("ahead-behind")))).toBe(false);
      expect(progress).toEqual([]);
    });
  });

  it("detects refs, branch selection, mailmap, filters, and day rollover", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await fs.writeFile(path.join(repo, "a.txt"), "one\n");
      git("add", ".");
      git("commit", "-qm", "First");
      let now = new Date(2026, 9, 8, 12).getTime();
      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner, { cacheDirectory, now: () => now });
      const query = { repoPath: repo, excludePaths: false, excludedPathPatterns: [] };
      let previous = await service.getAnalytics(query);
      git("branch", "feature");
      let next = await service.getAnalytics({ ...query, knownInputKey: previous.inputKey });
      expect(next?.branches.branches.some((branch) => branch.name === "feature")).toBe(true);
      expect(next?.ranges).toBe(previous.ranges);
      previous = next!;
      git("switch", "-q", "feature");
      next = await service.getAnalytics({ ...query, knownInputKey: previous.inputKey });
      expect(next?.branch).toBe("feature");
      previous = next!;
      git("tag", "v1");
      next = await service.getAnalytics({ ...query, knownInputKey: previous.inputKey });
      expect(next?.tags[0]?.name).toBe("v1");
      previous = next!;
      await fs.writeFile(path.join(repo, ".mailmap"), "Mapped Author <mapped@example.test> <githead@example.test>\n");
      next = await service.getAnalytics({ ...query, knownInputKey: previous.inputKey });
      expect(next?.people[0]?.name).toBe("Mapped Author");
      expect(runner.logCommands()).toHaveLength(1);
      previous = next!;
      next = await service.getAnalytics({ ...query, excludePaths: true, excludedPathPatterns: ["*.txt"], knownInputKey: previous.inputKey });
      expect(next?.ranges.all.hotspots).toEqual([]);
      previous = next!;
      now += 86_400_000;
      next = await service.getAnalytics({ ...query, excludePaths: true, excludedPathPatterns: ["*.txt"], knownInputKey: previous.inputKey });
      expect(next?.generatedAt).toBe(now / 1000);
      expect(runner.logCommands()).toHaveLength(1);

      await fs.writeFile(path.join(repo, ".mailmap"), "New Mapping <new@example.test> <githead@example.test>\n");
      const restartedRunner = new RecordingRunner();
      const restarted = new RepositoryAnalyticsService(restartedRunner, { cacheDirectory });
      expect((await restarted.getAnalytics(query)).people[0]?.name).toBe("New Mapping");
      expect(restartedRunner.logCommands()).toHaveLength(0);
    });
  });

  it("reads history once and then only new commits, across service instances", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await fs.writeFile(path.join(repo, "a.txt"), "one\n");
      git("add", ".");
      git("commit", "-qm", "First");
      const firstHead = git("rev-parse", "HEAD").trim();

      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner, { cacheDirectory });
      const progress: string[] = [];
      const first = await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] }, (event) => progress.push(event.phase));
      expect(first).toMatchObject({ headHash: firstHead, branch: "main", history: { commits: 1 } });
      expect(progress).toEqual(expect.arrayContaining(["history", "assets", "branches"]));
      expect(runner.logCommands()).toHaveLength(1);

      await service.getAnalytics({ repoPath: repo, excludePaths: true, excludedPathPatterns: ["*.txt"] });
      expect(runner.logCommands()).toHaveLength(1);

      await fs.writeFile(path.join(repo, "a.txt"), "one\ntwo\n");
      git("commit", "-qam", "Second");
      const second = await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(second.history.commits).toBe(2);
      expect(runner.revisionLists().at(-1)).toContain(`^${firstHead}`);
      expect(runner.logCommands()).toHaveLength(2);

      const restarted = new RecordingRunner();
      const reloaded = await new RepositoryAnalyticsService(restarted, { cacheDirectory }).getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(reloaded.history.commits).toBe(2);
      expect(reloaded.ranges.all.hotspots[0]).toMatchObject({ path: "a.txt", commits: 2 });
      expect(restarted.logCommands()).toHaveLength(0);
    });
  }, 30_000);

  it("rereads history after HEAD moves to an unrelated commit", async () => {
    await withRepository(async (repo, git) => {
      await fs.writeFile(path.join(repo, "a.txt"), "one\n");
      git("add", ".");
      git("commit", "-qm", "First");
      await fs.writeFile(path.join(repo, "a.txt"), "two\n");
      git("commit", "-qam", "Second");
      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner);
      expect((await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] })).history.commits).toBe(2);
      git("reset", "-q", "--hard", "HEAD~1");
      expect((await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] })).history.commits).toBe(1);
      expect(runner.revisionLists().at(-1)?.some((arg) => arg.startsWith("^"))).toBe(false);
    });
  }, 30_000);

  it("reuses cached commits after switching to a diverged branch and matches a full read", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await fs.writeFile(path.join(repo, "a.txt"), "one\n");
      git("add", ".");
      git("commit", "-qm", "First");
      git("branch", "feature");
      for (const line of ["two", "three"]) {
        await fs.appendFile(path.join(repo, "a.txt"), `${line}\n`);
        git("commit", "-qam", line);
      }
      // Both reads use the same clock so their date windows match.
      const now = () => Date.parse("2026-12-01T12:00:00Z");
      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner, { cacheDirectory, now });
      expect((await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] })).history.commits).toBe(3);

      git("switch", "-q", "feature");
      await fs.writeFile(path.join(repo, "b.txt"), "feature\n");
      git("add", ".");
      git("commit", "-qm", "Feature");
      const featureHead = git("rev-parse", "HEAD").trim();
      const reused = await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });

      // Only the commit the cache lacks is read.
      const logs = runner.logCommands();
      expect(logs).toHaveLength(2);
      const stdin = runner.stdins.at(-1);
      expect(stdin?.trim().split("\n")).toEqual([featureHead]);

      const fresh = await new RepositoryAnalyticsService(new RecordingRunner(), { now }).getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(reused.history).toEqual(fresh.history);
      expect(reused.ranges).toEqual(fresh.ranges);
      expect(reused.history.commits).toBe(2);
    });
  }, 30_000);

  it("summarizes the tree with LFS sizes and reports branch drift", async () => {
    await withRepository(async (repo, git) => {
      await fs.writeFile(path.join(repo, "Hero.uasset"), pointer(5_000_000));
      await fs.writeFile(path.join(repo, "big.png"), Buffer.alloc(1_200_000, 1));
      await fs.writeFile(path.join(repo, "notes.md"), "hello\n");
      git("add", ".");
      git("commit", "-qm", "Assets");
      git("tag", "v1");
      git("switch", "-q", "-c", "feature");
      await fs.writeFile(path.join(repo, "notes.md"), "hello\nworld\n");
      git("commit", "-qam", "Feature work");
      git("switch", "-q", "main");

      const result = await new RepositoryAnalyticsService(new NodeProcessRunner()).getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(result.assets).toMatchObject({ treeFiles: 3, lfsFiles: 1, lfsBytes: 5_000_000, largeFilesOutsideLfsCount: 1 });
      expect(result.assets.types[0]).toMatchObject({ extension: ".uasset", lfsFiles: 1, lfsBytes: 5_000_000 });
      expect(result.assets.binaryTypesOutsideLfs).toEqual([expect.objectContaining({ extension: ".png", files: 1, example: "big.png" })]);
      expect(result.assets.largeFilesOutsideLfs).toEqual([{ path: "big.png", bytes: 1_200_000 }]);
      expect(result.assets.packedBytes).toBeGreaterThan(0);
      expect(result.tags.map((tag) => tag.name)).toEqual(["v1"]);
      expect(result.branches.base).toBe("main");
      expect(result.branches.branches).toEqual([expect.objectContaining({ name: "feature", remote: false, current: false, ahead: 1, behind: 0 })]);
    });
  }, 30_000);

  it("returns empty analytics for a repository without commits", async () => {
    await withRepository(async (repo) => {
      const result = await new RepositoryAnalyticsService(new NodeProcessRunner()).getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(result).toMatchObject({ headHash: null, history: { commits: 0 }, assets: { treeFiles: 0 }, branches: { branches: [] } });
    });
  }, 30_000);

  it("rejects folders that are not repositories", async () => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), "githead-analytics-plain-"));
    try {
      await expect(new RepositoryAnalyticsService(new NodeProcessRunner()).getAnalytics({ repoPath: folder, excludePaths: false, excludedPathPatterns: [] })).rejects.toThrow();
    } finally {
      await fs.rm(folder, { recursive: true, force: true });
    }
  });
});

describe("saved tree summary and branch drift", () => {
  const appVersion = "1.0.0";
  const query = (repoPath: string) => ({ repoPath, excludePaths: false, excludedPathPatterns: [] as string[] });
  const treeReads = (runner: RecordingRunner) => runner.commands.filter((args) => args.includes("ls-tree") || (args.includes("cat-file") && args.includes("--batch"))).length;
  const driftReads = (runner: RecordingRunner) => runner.commands.filter((args) => args.some((arg) => arg.includes("ahead-behind")));
  const savedFile = async (cacheDirectory: string, extension: string) => {
    const names = (await fs.readdir(cacheDirectory)).filter((name) => name.endsWith(extension));
    expect(names).toHaveLength(1);
    return path.join(cacheDirectory, names[0]!);
  };
  /** Opens analytics in a new session and checks it against a computation without any cache. */
  const open = async (request: ReturnType<typeof query>, cacheDirectory: string, now = Date.now(), version = appVersion) => {
    const runner = new RecordingRunner();
    const clock = () => now;
    const result = await new RepositoryAnalyticsService(runner, { cacheDirectory, now: clock, appVersion: version }).getAnalytics(request);
    expect(result).toEqual(await new RepositoryAnalyticsService(new NodeProcessRunner(), { now: clock }).getAnalytics(request));
    return { result, runner };
  };
  const commit = async (repo: string, git: (...args: string[]) => string, name: string, content: string | Buffer) => {
    await fs.writeFile(path.join(repo, name), content);
    git("add", ".");
    git("commit", "-qm", name);
  };
  const seed = async (repo: string, git: (...args: string[]) => string) => {
    await commit(repo, git, "Hero.uasset", pointer(5_000_000));
    await commit(repo, git, "notes.md", "a line that is long enough to be checked for a pointer\n".repeat(5));
    git("branch", "feature");
    await commit(repo, git, "b.txt", "b\n");
  };

  it("does not reread the tree or the branch drift in a new session, also on a later day", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const now = Date.now();
      const first = await open(query(repo), cacheDirectory, now);
      expect(treeReads(first.runner)).toBeGreaterThan(0);
      expect(driftReads(first.runner)).toHaveLength(1);
      for (const time of [now, now + 86_400_000, now + 40 * 86_400_000]) {
        const { runner, result } = await open(query(repo), cacheDirectory, time);
        expect(treeReads(runner)).toBe(0);
        expect(driftReads(runner)).toHaveLength(0);
        expect(result.generatedAt).toBe(Math.floor(time / 1000));
        expect(result.branches.branches).toEqual([expect.objectContaining({ name: "feature", ahead: 0, behind: 1 })]);
      }
      const filtered = await open({ ...query(repo), excludePaths: true, excludedPathPatterns: ["*.md"] }, cacheDirectory, now);
      expect(treeReads(filtered.runner)).toBe(0);
    });
  }, 60_000);

  it("matches a fresh computation after every kind of repository change", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      const steps: Array<[string, () => unknown]> = [
        ["new commit", () => commit(repo, git, "c.txt", "c\n")],
        ["amend", async () => { await fs.writeFile(path.join(repo, "c.txt"), "amended\n"); git("commit", "-qa", "--amend", "-m", "Amended"); }],
        ["branch switch", () => git("switch", "-q", "feature")],
        ["commit on branch", () => commit(repo, git, "f.txt", "f\n")],
        ["rebase", () => git("rebase", "-q", "main")],
        ["new branch", () => git("branch", "other", "main~1")],
        ["moved branch", () => git("branch", "-f", "other", "main~2")],
        ["same commits under other names", () => git("branch", "copy", "other")],
        ["renamed branch", () => git("branch", "-m", "other", "renamed")],
        ["tag that shadows a branch name", () => git("tag", "renamed")],
        ["deleted branch", () => git("branch", "-D", "renamed")],
        ["moved tag", () => git("tag", "-f", "renamed", "main~1")],
        ["remote default branch", () => {
          git("update-ref", "refs/remotes/origin/main", "main~1");
          git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        }],
        ["fetched remote branch", () => git("update-ref", "refs/remotes/origin/main", "main")],
        ["mailmap", () => fs.writeFile(path.join(repo, ".mailmap"), "Mapped <mapped@example.test> <githead@example.test>\n")],
        ["pointer replaced by content", () => commit(repo, git, "Hero.uasset", Buffer.alloc(300, 1))],
        ["gitattributes and pointer", async () => {
          await fs.writeFile(path.join(repo, ".gitattributes"), "*.bin -text\n");
          await commit(repo, git, "New.bin", pointer(42));
        }],
        ["replaced commit", () => git("replace", "main", "main~2")],
        ["replacement removed", () => git("replace", "-d", git("rev-parse", "main").trim())],
        ["detached HEAD", () => git("switch", "-q", "--detach", "main~1")],
        ["orphan branch", () => { git("switch", "-q", "--orphan", "empty"); }]
      ];
      for (const [name, change] of steps) {
        await change();
        // The history cache does not notice replace refs, so only the tree and the branches are compared.
        if (name.startsWith("replace")) {
          const saved = await new RepositoryAnalyticsService(new NodeProcessRunner(), { cacheDirectory, appVersion }).getAnalytics(query(repo));
          const fresh = await new RepositoryAnalyticsService(new NodeProcessRunner()).getAnalytics(query(repo));
          expect({ branches: saved.branches, types: saved.assets.types }, name).toEqual({ branches: fresh.branches, types: fresh.assets.types });
          continue;
        }
        await open(query(repo), cacheDirectory);
      }
    });
  }, 120_000);

  it("recounts all drift when any branch moved, and keeps the tree", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      git("branch", "-f", "feature", "main~2");
      const { runner } = await open(query(repo), cacheDirectory);
      expect(treeReads(runner)).toBe(0);
      expect(driftReads(runner)).toHaveLength(1);
      expect(driftReads((await open(query(repo), cacheDirectory)).runner)).toHaveLength(0);
    });
  }, 60_000);

  it("limits the branch list to the same rows with saved drift", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const head = git("rev-parse", "main~1").trim();
      const refs = Array.from({ length: 205 }, (_, index) => `create refs/heads/a${index} ${head}\n`).join("");
      execFileSync("git", ["-C", repo, "update-ref", "--stdin"], { input: refs });
      await open(query(repo), cacheDirectory);
      const { result, runner } = await open(query(repo), cacheDirectory);
      expect(result.branches.truncated).toBe(true);
      expect(driftReads(runner)).toHaveLength(0);
    });
  }, 60_000);

  it("reads everything while replace refs or grafts can change what a commit id stands for", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      const session = async () => {
        const runner = new RecordingRunner();
        const result = await new RepositoryAnalyticsService(runner, { cacheDirectory, appVersion }).getAnalytics(query(repo));
        return { saved: treeReads(runner) === 0 && driftReads(runner).length === 0, behind: result.branches.branches[0]?.behind };
      };
      expect(await session()).toEqual({ saved: true, behind: 1 });
      git("replace", "main~2", "main~1");
      expect((await session()).saved).toBe(false);
      git("replace", "-d", git("rev-parse", "main~2").trim());
      expect(await session()).toEqual({ saved: true, behind: 1 });
      await fs.mkdir(path.join(repo, ".git", "info"), { recursive: true });
      await fs.writeFile(path.join(repo, ".git", "info", "grafts"), `${git("rev-parse", "main").trim()}\n`);
      expect((await session()).saved).toBe(false);
    });
  }, 60_000);

  it("rereads the tree after an app update", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      expect(treeReads((await open(query(repo), cacheDirectory, Date.now(), "1.0.1")).runner)).toBeGreaterThan(0);
      expect(treeReads((await open(query(repo), cacheDirectory, Date.now(), "1.0.1")).runner)).toBe(0);
    });
  }, 60_000);

  it("ignores damaged, truncated, and foreign files, and repairs them", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      const file = await savedFile(cacheDirectory, ".tree");
      const good = await fs.readFile(file, "utf8");
      const other = path.join(path.dirname(cacheDirectory), "other");
      const otherCache = path.join(path.dirname(cacheDirectory), "other-cache");
      git("worktree", "add", "-q", other, "feature");
      await open(query(other), otherCache);
      const foreign = await fs.readFile(await savedFile(otherCache, ".tree"), "utf8");
      for (const bad of ["", "{}", good.slice(0, -20), good.replace('"files":3', '"files":4'), "null\nnull", foreign]) {
        expect(bad).not.toBe(good);
        await fs.writeFile(file, bad);
        expect(treeReads((await open(query(repo), cacheDirectory)).runner)).toBeGreaterThan(0);
        expect(treeReads((await open(query(repo), cacheDirectory)).runner)).toBe(0);
      }
    });
  }, 120_000);

  it("works when the cache folder cannot be written", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await fs.writeFile(cacheDirectory, "a file, not a folder");
      await open(query(repo), cacheDirectory);
      expect(await fs.readFile(cacheDirectory, "utf8")).toBe("a file, not a folder");
    });
  }, 30_000);

  it("keeps worktrees apart and survives sessions that write at once", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const other = path.join(path.dirname(repo), "other");
      git("worktree", "add", "-q", other, "feature");
      await Promise.all([repo, other, repo, other, repo].map((target) => open(query(target), cacheDirectory)));
      for (const target of [repo, other]) expect(treeReads((await open(query(target), cacheDirectory)).runner)).toBe(0);
      expect((await fs.readdir(cacheDirectory)).map((name) => name.slice(name.indexOf("."))).sort()).toEqual([".bin.gz", ".bin.gz", ".drift", ".drift", ".tree", ".tree"]);
    });
  }, 60_000);

  it("keeps a bounded number of files and stores no branch or author names", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      git("branch", "secret-project");
      await fs.mkdir(cacheDirectory);
      await Promise.all(Array.from({ length: 30 }, (_, index) => fs.writeFile(path.join(cacheDirectory, `${index}.tree`), "x")));
      await open(query(repo), cacheDirectory);
      expect((await fs.readdir(cacheDirectory)).filter((name) => name.endsWith(".tree"))).toHaveLength(20);
      expect(treeReads((await open(query(repo), cacheDirectory)).runner)).toBe(0);
      await fs.rm(cacheDirectory, { recursive: true });
      await open(query(repo), cacheDirectory);
      for (const extension of [".tree", ".drift"]) {
        expect(await fs.readFile(await savedFile(cacheDirectory, extension), "utf8")).not.toMatch(/secret-project|Githead Test|githead@example/);
      }
    });
  }, 30_000);

  it("saves nothing for a shallow clone, so deepening it shows the new drift", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      git("switch", "-q", "feature");
      await commit(repo, git, "f.txt", "f\n");
      git("switch", "-q", "main");
      const clone = path.join(path.dirname(repo), "clone");
      git("clone", "-q", "--depth=1", "--no-single-branch", pathToFileURL(repo).href, clone);
      await open(query(clone), cacheDirectory);
      expect((await fs.readdir(cacheDirectory)).every((name) => name.endsWith(".bin.gz"))).toBe(true);
      git("-C", clone, "fetch", "-q", "--unshallow");
      const full = await new RepositoryAnalyticsService(new NodeProcessRunner(), { cacheDirectory, appVersion }).getAnalytics(query(clone));
      expect(full.branches.branches).toContainEqual(expect.objectContaining({ name: "origin/feature", ahead: 1, behind: 1 }));
    });
  }, 60_000);

  it("does not save a tree with objects missing from a partial clone", async ({ skip }) => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      git("config", "uploadpack.allowFilter", "true");
      const clone = path.join(path.dirname(repo), "clone");
      git("clone", "-q", "--no-checkout", "--filter=blob:none", pathToFileURL(repo).href, clone);
      // Only the newest commit is read, so its blob is all that history needs.
      git("-C", clone, "show", "HEAD");
      // Some Git versions fail or download here instead of listing the size as BAD.
      const listing = spawnSync("git", ["-C", clone, "ls-tree", "-r", "-l", "HEAD"], { encoding: "utf8", env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
      skip(listing.status !== 0 || !/ BAD\t/u.test(listing.stdout), "This Git does not list missing objects.");
      const service = () => new RepositoryAnalyticsService(new NodeProcessRunner(), { cacheDirectory, appVersion, maxCommits: 1 }).getAnalytics(query(clone));
      expect((await service()).assets.lfsFiles).toBe(0);
      git("-C", clone, "checkout", "-q");
      expect((await service()).assets).toMatchObject({ treeFiles: 3, lfsFiles: 1, lfsBytes: 5_000_000 });
    });
  }, 60_000);

  it("uses the current time zone for saved data", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const zone = process.env.TZ;
      try {
        const starts: number[] = [];
        for (const next of ["America/Los_Angeles", "Asia/Tokyo"]) {
          process.env.TZ = next;
          starts.push((await open(query(repo), cacheDirectory)).result.ranges.d90.from);
        }
        expect(starts[0]).not.toBe(starts[1]);
      } finally {
        if (zone === undefined) delete process.env.TZ;
        else process.env.TZ = zone;
      }
    });
  }, 30_000);
});

describe("fileExtension", () => {
  it("normalizes extensions and dotfiles", () => {
    expect(fileExtension("Content/Hero.UASSET")).toBe(".uasset");
    expect(fileExtension("dir/.gitattributes")).toBe(".gitattributes");
    expect(fileExtension("Makefile")).toBe("");
  });
});

describe("analytics binary history cache encoding", () => {
  it("round-trips commits, typed arrays, LFS sizes, and UTF-8 metadata", () => {
    const history: AnalyticsHistory = {
      head: "a".repeat(40),
      truncated: true,
      paths: ["src/app.ts", "Content/Héllo/Hero.uasset"],
      identities: [{ name: "Ada Lovelace", email: "ada@example.test" }],
      commits: [
        {
          hash: "a".repeat(40),
          time: 1_700_000_000,
          tzOffsetMinutes: -420,
          identity: 0,
          merge: false,
          changes: new Int32Array([0, 12, 3, 0, 1, 0, 0, CHANGE_ADDED | CHANGE_LFS]),
          lfsSizes: new Float64Array([0, 5_000_000])
        },
        {
          hash: "b".repeat(40),
          time: -86_400,
          tzOffsetMinutes: 330,
          identity: 0,
          merge: true,
          changes: new Int32Array(0)
        }
      ]
    };

    const encoded = encodeStoredHistory("repo-key", history);
    const decoded = decodeStoredHistory(encoded, "repo-key");
    expect(decoded).toEqual(history);
    expect(decodeStoredHistory(encoded, "other-key")).toBeNull();
    expect(decodeStoredHistory(encoded.subarray(0, encoded.byteLength - 5), "repo-key")).toBeNull();
    expect(decodeStoredHistory(Buffer.from('{"version":2}'), "repo-key")).toBeNull();
  });

  it("cleans up legacy .json.gz cache files and skips cat-file for tiny non-LFS blobs", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await fs.mkdir(cacheDirectory, { recursive: true });
      const legacy = path.join(cacheDirectory, "legacy.json.gz");
      await fs.writeFile(legacy, "old-cache");
      await fs.writeFile(path.join(repo, "tiny.txt"), "hi\n");
      git("add", ".");
      git("commit", "-qm", "Tiny");

      const runner = new RecordingRunner();
      const service = new RepositoryAnalyticsService(runner, { cacheDirectory });
      const result = await service.getAnalytics({ repoPath: repo, excludePaths: false, excludedPathPatterns: [] });
      expect(result.assets.treeFiles).toBe(1);
      expect(runner.commands.some((args) => args.includes("cat-file") && args.includes("--batch"))).toBe(false);
      await expect(fs.access(legacy)).rejects.toThrow();
    });
  }, 30_000);
});
