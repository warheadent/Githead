import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vite-plus/test";
import { NodeProcessRunner } from "./processRunner";
import { RepositoryAnalyticsService } from "./repositoryAnalyticsService";
import { pointer, RecordingRunner, withRepository } from "./repositoryAnalyticsTestHarness";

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
  const compute = (request: ReturnType<typeof query>, now: number) =>
    new RepositoryAnalyticsService(new NodeProcessRunner(), { now: () => now }).getAnalytics(request);
  /**
   * Opens analytics in a new session and checks it against a computation without
   * any cache. Pass `expected` when the repository has not changed since the last
   * one: each computation starts many Git processes, which is slow on Windows.
   */
  const open = async (request: ReturnType<typeof query>, cacheDirectory: string, now = Date.now(), version = appVersion, expected = compute(request, now)) => {
    const runner = new RecordingRunner();
    const [result, fresh] = await Promise.all([
      new RepositoryAnalyticsService(runner, { cacheDirectory, now: () => now, appVersion: version }).getAnalytics(request),
      expected
    ]);
    expect(result).toEqual(fresh);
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

  it("reuses the tree and the branch drift in a new session, also on a later day, until the app is updated", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const now = Date.now();
      const first = await open(query(repo), cacheDirectory, now);
      expect(treeReads(first.runner)).toBeGreaterThan(0);
      expect(driftReads(first.runner)).toHaveLength(1);
      for (const time of [now, now + 86_400_000]) {
        const { runner, result } = await open(query(repo), cacheDirectory, time);
        expect(treeReads(runner)).toBe(0);
        expect(driftReads(runner)).toHaveLength(0);
        expect(result.generatedAt).toBe(Math.floor(time / 1000));
        expect(result.branches.branches).toEqual([expect.objectContaining({ name: "feature", ahead: 0, behind: 1 })]);
      }
      for (const extension of [".tree", ".drift"]) {
        expect(await fs.readFile(await savedFile(cacheDirectory, extension), "utf8")).not.toMatch(/feature|Githead Test|@example/);
      }
      const updated = await open(query(repo), cacheDirectory, now, "1.0.1");
      expect(treeReads(updated.runner)).toBeGreaterThan(0);
      expect(driftReads(updated.runner)).toHaveLength(1);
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
        ["tag that shadows a branch name", () => git("tag", "other")],
        ["remote default branch", () => {
          git("update-ref", "refs/remotes/origin/main", "main~1");
          git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
        }],
        ["fetched remote branch", () => git("update-ref", "refs/remotes/origin/main", "main")],
        ["pointer replaced by content", () => commit(repo, git, "Hero.uasset", Buffer.alloc(300, 1))],
        ["gitattributes and pointer", async () => {
          await fs.writeFile(path.join(repo, ".gitattributes"), "*.bin -text\n");
          await commit(repo, git, "New.bin", pointer(42));
        }],
        ["orphan branch", () => { git("switch", "-q", "--orphan", "empty"); }]
      ];
      for (const [, change] of steps) {
        await change();
        await open(query(repo), cacheDirectory);
      }
    });
  }, 120_000);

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

  it("ignores damaged, truncated, and foreign files, and repairs them", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      const now = Date.now();
      await open(query(repo), cacheDirectory, now);
      const file = await savedFile(cacheDirectory, ".tree");
      const good = await fs.readFile(file, "utf8");
      const other = path.join(path.dirname(cacheDirectory), "other");
      const otherCache = path.join(path.dirname(cacheDirectory), "other-cache");
      git("worktree", "add", "-q", other, "feature");
      await open(query(other), otherCache);
      const foreign = await fs.readFile(await savedFile(otherCache, ".tree"), "utf8");
      const expected = compute(query(repo), now);
      for (const bad of [good.slice(0, -20), good.replace('"files":3', '"files":4'), foreign]) {
        expect(bad).not.toBe(good);
        await fs.writeFile(file, bad);
        expect(treeReads((await open(query(repo), cacheDirectory, now, appVersion, expected)).runner)).toBeGreaterThan(0);
        expect(treeReads((await open(query(repo), cacheDirectory, now, appVersion, expected)).runner)).toBe(0);
      }
    });
  }, 120_000);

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

  it("ignores saved values where the same commit id can stand for something else", async () => {
    await withRepository(async (repo, git, cacheDirectory) => {
      await seed(repo, git);
      await open(query(repo), cacheDirectory);
      const usesSaved = async () => {
        const runner = new RecordingRunner();
        await new RepositoryAnalyticsService(runner, { cacheDirectory, appVersion }).getAnalytics(query(repo));
        return [treeReads(runner) === 0, driftReads(runner).length === 0];
      };
      expect(await usesSaved()).toEqual([true, true]);
      git("replace", "main~1", "main~2");
      expect(await usesSaved()).toEqual([false, false]);
      git("replace", "-d", git("rev-parse", "main~1").trim());
      expect(await usesSaved()).toEqual([true, true]);
      await fs.writeFile(path.join(repo, ".git", "shallow"), `${git("rev-parse", "main~1").trim()}\n`);
      expect(await usesSaved()).toEqual([false, false]);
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
});
