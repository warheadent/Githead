import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";

describe("pull recovery after a rewritten upstream", { timeout: 30_000 }, () => {
  const node = new NodeProcessRunner(100, 100);
  let root: string;
  let writer: string;
  let work: string;
  let service: GitService;
  let baseOid: string;
  let oldUpstreamOid: string;
  let localHeadOid: string;

  const gitIn = async (directory: string, ...args: string[]): Promise<string> => {
    const result = await node.run("git", ["-C", directory, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const git = (...args: string[]): Promise<string> => gitIn(work, ...args);
  const commit = async (directory: string, name: string, text: string, message = name): Promise<string> => {
    await fs.writeFile(path.join(directory, name), text);
    await gitIn(directory, "add", name);
    await gitIn(directory, "commit", "-m", message);
    return gitIn(directory, "rev-parse", "HEAD");
  };
  /** Replaces the upstream with a new commit on the shared base. */
  const rewriteUpstream = async (name: string, text = `${name}\n`): Promise<string> => {
    await gitIn(writer, "reset", "--hard", baseOid);
    const oid = await commit(writer, name, text);
    await gitIn(writer, "push", "--force", "origin", "main");
    return oid;
  };
  const pull = async () => (await service.runGitAction({ repoPath: work, action: "pull" })).pullRecovery;
  const resolve = (action: "reapply" | "match" | "continue" | "abort", branchName = "main") =>
    service.resolvePullRecovery({ repoPath: work, branchName, action });
  const pendingRefs = (): Promise<string> => git("for-each-ref", "--format=%(refname:strip=2)", "refs/githead/pull-base", "refs/githead/pull-head");
  const rebasePreview = () => service.getIntegrationPreview({ kind: "rebase", repoPath: work, newBase: { kind: "local", name: "topic" } });

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-pull-recovery-"));
    writer = path.join(root, "writer");
    work = path.join(root, "work");
    service = new GitService(node);
    const remote = path.join(root, "remote.git");
    await node.run("git", ["init", "--bare", "-b", "main", remote]);
    await node.run("git", ["init", "-b", "main", writer]);
    await gitIn(writer, "config", "core.autocrlf", "false");
    baseOid = await commit(writer, "base.txt", "base\n");
    oldUpstreamOid = await commit(writer, "shared.txt", "old remote\n");
    await gitIn(writer, "remote", "add", "origin", remote);
    await gitIn(writer, "push", "--set-upstream", "origin", "main");
    await node.run("git", ["clone", "--config", "core.autocrlf=false", remote, work]);
    await git("config", "pull.ff", "only");
    await git("branch", "topic");
    localHeadOid = await commit(work, "local.txt", "local\n");
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); });

  it("reports the object ID of the new upstream", async () => {
    const newUpstreamOid = await rewriteUpstream("new.txt");
    expect(await pull()).toMatchObject({ phase: "ready", oldUpstreamOid, newUpstreamOid, originalHeadOid: localHeadOid });
    expect(await service.getPullRecovery(work)).toMatchObject({ newUpstreamOid });
  });

  it.each(["match", "reapply"] as const)("refuses to %s an upstream that moved after the review", async (action) => {
    const reviewedOid = await rewriteUpstream("reviewed.txt");
    expect(await pull()).toMatchObject({ newUpstreamOid: reviewedOid });
    const unreviewedOid = await rewriteUpstream("unreviewed.txt");
    await git("fetch");

    const refused = await resolve(action);
    expect(refused).toMatchObject({ outcome: "failed", recovery: { newUpstreamOid: unreviewedOid } });
    expect(refused.stderr).toContain("changed since you reviewed this");
    expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);

    expect(await resolve(action)).toMatchObject({ exitCode: 0, outcome: "complete", recovery: null });
    expect(await git("merge-base", "HEAD", unreviewedOid)).toBe(unreviewedOid);
    expect(await pendingRefs()).toBe("");
  });

  it("compares with the commits that the request names, not with a later background read", async () => {
    await rewriteUpstream("reviewed.txt");
    const { newUpstreamOid, originalHeadOid } = (await pull())!;
    const unreviewedOid = await rewriteUpstream("unreviewed.txt");
    await git("fetch");
    expect(await service.getPullRecovery(work)).toMatchObject({ newUpstreamOid: unreviewedOid });

    const request = { repoPath: work, branchName: "main", action: "match" as const };
    expect(await service.resolvePullRecovery({ ...request, reviewed: { newUpstreamOid, originalHeadOid } })).toMatchObject({ outcome: "failed" });
    expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
    expect(await service.resolvePullRecovery({ ...request, reviewed: { newUpstreamOid: unreviewedOid, originalHeadOid } })).toMatchObject({ outcome: "complete" });
    expect(await git("rev-parse", "HEAD")).toBe(unreviewedOid);
  });

  it("shows new local commits before it discards or reapplies them", async () => {
    await rewriteUpstream("new.txt");
    expect(await pull()).toMatchObject({ localCommitCount: 1 });
    const laterOid = await commit(work, "later.txt", "later\n");

    expect(await resolve("match")).toMatchObject({ outcome: "failed", recovery: { localCommitCount: 2, originalHeadOid: laterOid, canReapply: true } });
    expect(await git("rev-parse", "HEAD")).toBe(laterOid);
    expect(await resolve("reapply")).toMatchObject({ outcome: "complete" });
    expect(await git("log", "--format=%s", "origin/main..HEAD")).toBe("later.txt\nlocal.txt");
    expect(await git("rev-parse", "refs/githead/recovery/main")).toBe(laterOid);
  });

  describe("work that appears while Match runs", () => {
    /** Runs `change` once, before or after the first `command` of the recovery. */
    const matchDuring = async (when: "before" | "after", command: string, change: () => Promise<unknown>) => {
      await rewriteUpstream("new.txt");
      const { newUpstreamOid, originalHeadOid } = (await pull())!;
      let pending = true;
      const run = async (moment: string, args: string[]): Promise<void> => {
        if (!pending || moment !== when || args[2] !== command) return;
        pending = false;
        await change();
      };
      const racing = new GitService({
        run: async (name, args, options) => {
          await run("before", args);
          const result = await node.run(name, args, options);
          await run("after", args);
          return result;
        }
      });
      const result = await racing.resolvePullRecovery({ repoPath: work, branchName: "main", action: "match", reviewed: { newUpstreamOid, originalHeadOid } });
      expect(pending).toBe(false);
      return { result, newUpstreamOid };
    };

    it.each([["after", "for-each-ref"], ["before", "update-index"], ["before", "update-ref"]] as const)("keeps a commit made %s %s", async (when, command) => {
      let laterOid = "";
      const { result } = await matchDuring(when, command, async () => { laterOid = await commit(work, "later.txt", "later\n"); });
      expect(result).toMatchObject({ outcome: "failed", recovery: { originalHeadOid: laterOid, localCommitCount: 2 } });
      expect(result.stderr).toContain("changed since you reviewed this");
      expect(await git("rev-parse", "HEAD")).toBe(laterOid);
      expect(await git("status", "--porcelain")).toBe("");
      expect(await git("for-each-ref", "refs/githead/recovery")).toBe("");
    });

    it.each([["before", "symbolic-ref"], ["after", "symbolic-ref"]] as const)("keeps a commit made %s %s", async (when, command) => {
      let laterOid = "";
      await matchDuring(when, command, async () => { laterOid = await commit(work, "later.txt", "later\n"); });
      expect(await git("rev-parse", "main")).toBe(laterOid);
      expect(await fs.readFile(path.join(work, "later.txt"), "utf8")).toBe("later\n");
    });

    it.each([["before", "update-index"], ["before", "read-tree"], ["before", "update-ref"], ["after", "update-ref"], ["after", "symbolic-ref"]] as const)("keeps an edit made %s %s", async (when, command) => {
      const { result } = await matchDuring(when, command, () => fs.writeFile(path.join(work, "local.txt"), "unsaved edit\n"));
      expect(result).toMatchObject({ outcome: "failed", recovery: { workingFiles: "changed", originalHeadOid: localHeadOid } });
      expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
      expect(await git("status", "--porcelain")).toBe("M local.txt");
      expect(await fs.readFile(path.join(work, "local.txt"), "utf8")).toBe("unsaved edit\n");
    });

    it("notices a deleted file", async () => {
      const { result } = await matchDuring("before", "update-index", () => fs.rm(path.join(work, "local.txt")));
      expect(result).toMatchObject({ outcome: "failed", recovery: { workingFiles: "changed" } });
      expect(result.stderr).toContain("Your working files changed since you reviewed this. Nothing was changed.");
      expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
      expect(await git("status", "--porcelain")).toBe("D local.txt");
    });

    it("leaves a branch alone that another program reset to the remote", async () => {
      const { result, newUpstreamOid } = await matchDuring("before", "update-ref", () => git("reset", "--hard", "origin/main"));
      expect(result).toMatchObject({ outcome: "failed", recovery: null });
      expect(result.stderr).toContain("Githead changed nothing");
      expect(await git("rev-parse", "main")).toBe(newUpstreamOid);
      expect(await git("status", "--porcelain")).toBe("");
    });

    it("keeps an edit of a file that the remote did not change", async () => {
      const { result, newUpstreamOid } = await matchDuring("after", "symbolic-ref", () => fs.writeFile(path.join(work, "base.txt"), "unsaved edit\n"));
      expect(result).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await git("rev-parse", "main")).toBe(newUpstreamOid);
      expect(await git("status", "--porcelain")).toBe("M base.txt");
    });

    it.each([["before", "update-ref"], ["before", "symbolic-ref"]] as const)("does not touch another branch that is checked out %s %s", async (when, command) => {
      const topicOid = await git("rev-parse", "topic");
      const { result } = await matchDuring(when, command, () => git("symbolic-ref", "HEAD", "refs/heads/topic"));
      expect(result).toMatchObject({ outcome: "failed" });
      expect(result.stderr).toContain("Switch to main");
      expect(await git("rev-parse", "topic")).toBe(topicOid);
      expect(await git("rev-parse", "main")).toBe(localHeadOid);
      expect(await fs.readFile(path.join(work, "local.txt"), "utf8")).toBe("local\n");
    });
  });

  it.each(["match", "reapply"] as const)("does not %s over files that Git ignores", async (action) => {
    await fs.appendFile(path.join(work, ".git", "info", "exclude"), "ignored.txt\ncache\n");
    await fs.writeFile(path.join(work, "ignored.txt"), "only copy\n");
    await fs.writeFile(path.join(work, "cache"), "only copy\n");
    await gitIn(writer, "reset", "--hard", baseOid);
    await fs.mkdir(path.join(writer, "cache"));
    await commit(writer, "cache/entry.txt", "remote\n");
    await commit(writer, "ignored.txt", "remote\n");
    await gitIn(writer, "push", "--force", "origin", "main");
    expect(await pull()).toMatchObject({ workingFiles: "clean" });

    const refused = await resolve(action);
    expect(refused).toMatchObject({ outcome: "failed", recovery: { phase: "ready" } });
    expect(refused.stderr).toContain("your copies would be lost: cache, ignored.txt.");
    expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
    expect(await fs.readFile(path.join(work, "ignored.txt"), "utf8")).toBe("only copy\n");

    await fs.rm(path.join(work, "cache"));
    await fs.rm(path.join(work, "ignored.txt"));
    expect(await resolve(action)).toMatchObject({ exitCode: 0, outcome: "complete" });
    expect(await fs.readFile(path.join(work, "ignored.txt"), "utf8")).toBe("remote\n");
  });

  describe("files that Git does not track", () => {
    const ignore = (...patterns: string[]): Promise<void> => fs.appendFile(path.join(work, ".git", "info", "exclude"), `${patterns.join("\n")}\n`);

    it.each(["match", "reapply"] as const)("does not %s over an edit in an ignored nested repository", async (action) => {
      await ignore("nested");
      const nested = path.join(work, "nested");
      await fs.mkdir(nested);
      await node.run("git", ["init", "-b", "main", nested]);
      await commit(nested, "file.txt", "committed\n");
      await fs.writeFile(path.join(nested, "file.txt"), "only copy\n");
      await gitIn(writer, "reset", "--hard", baseOid);
      await fs.mkdir(path.join(writer, "nested"));
      await commit(writer, "nested/file.txt", "remote\n");
      await gitIn(writer, "push", "--force", "origin", "main");
      expect(await pull()).toMatchObject({ workingFiles: "clean" });

      expect((await resolve(action)).stderr).toContain("your copies would be lost: nested/file.txt.");
      expect(await fs.readFile(path.join(nested, "file.txt"), "utf8")).toBe("only copy\n");
      expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
    });

    it("does not reapply commits that would replace an ignored file on the way", async () => {
      await commit(work, "temp", "committed\n");
      await git("rm", "--quiet", "temp");
      await git("commit", "-m", "Remove temp");
      await git("commit", "--allow-empty", "-m", "Empty");
      await commit(work, "last.txt", "last\n");
      await ignore("temp");
      await fs.writeFile(path.join(work, "temp"), "only copy\n");
      await rewriteUpstream("new.txt");
      expect(await pull()).toMatchObject({ workingFiles: "clean", canReapply: true });

      expect((await resolve("reapply")).stderr).toContain("your copies would be lost: temp.");
      expect(await fs.readFile(path.join(work, "temp"), "utf8")).toBe("only copy\n");
      // The remote branch itself does not contain the file.
      expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(work, "temp"), "utf8")).toBe("only copy\n");
    });

    it.skipIf(process.platform !== "linux").each(["match", "reapply"] as const)("does not %s over a file whose name is not UTF-8", async (action) => {
      const name = Buffer.from([0x63, 0x61, 0x66, 0xe9]);
      const inside = (directory: string): Buffer => Buffer.concat([Buffer.from(`${directory}/`), name]);
      await ignore("caf*");
      await fs.writeFile(inside(work), "only copy\n");
      await gitIn(writer, "reset", "--hard", baseOid);
      await fs.writeFile(inside(writer), "remote\n");
      await gitIn(writer, "add", ".");
      await gitIn(writer, "commit", "-m", "Add a file");
      await gitIn(writer, "push", "--force", "origin", "main");
      expect(await pull()).toMatchObject({ workingFiles: "clean" });

      expect((await resolve(action)).stderr).toContain("your copies would be lost");
      expect(await fs.readFile(inside(work), "utf8")).toBe("only copy\n");
      await fs.rm(inside(work));
      expect(await resolve(action)).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(inside(work), "utf8")).toBe("remote\n");
    });

    it("matches a remote that adds a submodule at an ignored folder, and keeps its files", async () => {
      await ignore("module");
      await fs.mkdir(path.join(work, "module"));
      await fs.writeFile(path.join(work, "module", "notes.txt"), "only copy\n");
      await gitIn(writer, "reset", "--hard", baseOid);
      await gitIn(writer, "update-index", "--add", "--cacheinfo", `160000,${baseOid},module`);
      await gitIn(writer, "commit", "-m", "Add module");
      await gitIn(writer, "push", "--force", "origin", "main");
      expect(await pull()).toBeDefined();

      expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(work, "module", "notes.txt"), "utf8")).toBe("only copy\n");
    });

    it("matches a remote that replaces a tracked folder with a file, unless it holds an ignored file", async () => {
      await fs.mkdir(path.join(work, "folder"));
      await commit(work, "folder/tracked.txt", "local\n");
      await ignore("*.log");
      await fs.writeFile(path.join(work, "folder", "own.log"), "only copy\n");
      await rewriteUpstream("folder", "now a file\n");
      expect(await pull()).toBeDefined();

      expect((await resolve("match")).stderr).toContain("your copies would be lost: folder/own.log.");
      await fs.rm(path.join(work, "folder", "own.log"));
      expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(work, "folder"), "utf8")).toBe("now a file\n");
    });

    it.skipIf(process.platform !== "linux").each(["match", "reapply"] as const)("does not %s over an ignored folder that cannot be read by name", async (action) => {
      await ignore("cache");
      const folder = Buffer.concat([Buffer.from(`${work}/cache/`), Buffer.from([0xff])]);
      const file = Buffer.concat([folder, Buffer.from("/file")]);
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(file, "only copy\n");
      await rewriteUpstream("cache", "remote\n");
      expect(await pull()).toMatchObject({ workingFiles: "clean" });

      expect((await resolve(action)).stderr).toContain("your copies would be lost: cache/");
      expect(await fs.readFile(file, "utf8")).toBe("only copy\n");
    });

    it("does not reapply over an ignored folder where a commit had a file before a submodule", async () => {
      await commit(work, "cache", "a file\n");
      await git("update-index", "--cacheinfo", `160000,${baseOid},cache`);
      await git("commit", "-m", "Turn it into a submodule");
      await git("rm", "--quiet", "--cached", "cache");
      await git("commit", "-m", "Remove the submodule");
      await ignore("cache");
      await fs.rm(path.join(work, "cache"));
      await fs.mkdir(path.join(work, "cache"));
      await fs.writeFile(path.join(work, "cache", "only"), "only copy\n");
      await rewriteUpstream("new.txt");
      expect(await pull()).toMatchObject({ workingFiles: "clean", canReapply: true });

      expect((await resolve("reapply")).stderr).toContain("your copies would be lost: cache/only.");
      expect(await fs.readFile(path.join(work, "cache", "only"), "utf8")).toBe("only copy\n");
    });

    it.each(["match", "reapply"] as const)("does not %s over files in the folder of a submodule that becomes a file", async (action) => {
      await git("update-index", "--add", "--cacheinfo", `160000,${baseOid},module`);
      await git("commit", "-m", "Add module");
      await fs.mkdir(path.join(work, "module"), { recursive: true });
      await fs.writeFile(path.join(work, "module", "notes.txt"), "only copy\n");
      await rewriteUpstream("module", "now a file\n");
      expect(await pull()).toMatchObject({ workingFiles: "clean" });

      expect((await resolve(action)).stderr).toContain("your copies would be lost: module/notes.txt.");
      expect(await fs.readFile(path.join(work, "module", "notes.txt"), "utf8")).toBe("only copy\n");
      expect(await git("rev-parse", "HEAD")).not.toBe(await git("rev-parse", "origin/main"));
    });

    it.skipIf(process.platform === "win32")("matches a remote that replaces a tracked link with a folder", async () => {
      await fs.symlink(".", path.join(work, "dir"));
      await git("add", "dir");
      await git("commit", "-m", "Add a link");
      await gitIn(writer, "reset", "--hard", baseOid);
      await fs.mkdir(path.join(writer, "dir"));
      await commit(writer, "dir/base.txt", "remote\n");
      await gitIn(writer, "push", "--force", "origin", "main");
      expect(await pull()).toBeDefined();

      expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(work, "base.txt"), "utf8")).toBe("base\n");
      expect(await fs.readFile(path.join(work, "dir", "base.txt"), "utf8")).toBe("remote\n");
    });

    it("reapplies the deletion of a file that the remote deleted too, and keeps an ignored copy", async () => {
      await git("rm", "--quiet", "shared.txt");
      await git("commit", "-m", "Remove shared.txt");
      await ignore("shared.txt");
      await fs.writeFile(path.join(work, "shared.txt"), "only copy\n");
      await rewriteUpstream("new.txt");
      expect(await pull()).toMatchObject({ workingFiles: "clean", canReapply: true });

      expect(await resolve("reapply")).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(work, "shared.txt"), "utf8")).toBe("only copy\n");
    });

    it("finds them when a subfolder or a linked worktree is open", async () => {
      const linked = path.join(root, "linked");
      await git("switch", "--quiet", "topic");
      await git("worktree", "add", "--quiet", linked, "main");
      await ignore("sp ace");
      await fs.mkdir(path.join(linked, "sub"));
      await fs.writeFile(path.join(linked, "sp ace"), "only copy\n");
      await rewriteUpstream("sp ace", "remote\n");
      const opened = path.join(linked, "sub");
      await service.runGitAction({ repoPath: opened, action: "pull" });

      const refused = await service.resolvePullRecovery({ repoPath: opened, branchName: "main", action: "match" });
      expect(refused.stderr).toContain("your copies would be lost: sp ace.");
      await fs.rm(path.join(linked, "sp ace"));
      expect(await service.resolvePullRecovery({ repoPath: opened, branchName: "main", action: "match" })).toMatchObject({ exitCode: 0, outcome: "complete" });
      expect(await fs.readFile(path.join(linked, "sp ace"), "utf8")).toBe("remote\n");
    });
  });

  it("names the index lock instead of the working files when another Git command holds it", async () => {
    await rewriteUpstream("new.txt");
    expect(await pull()).toBeDefined();
    await fs.writeFile(path.join(work, ".git", "index.lock"), "");
    const refused = await resolve("match");
    expect(refused.stderr).not.toContain("working files changed");
    expect(refused.stderr).toContain("index.lock");
    expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
  });

  describe("Match that ends early", () => {
    it.each(["update-index", "update-ref", "symbolic-ref"])("restores everything when it is cancelled after %s", async (command) => {
      await rewriteUpstream("shared.txt", "new remote\n");
      expect(await pull()).toBeDefined();
      const controller = new AbortController();
      const runner = new CancellableProcessRunner({
        run: async (name, args, options) => {
          const result = await node.run(name, args, options);
          if (args[2] === command) controller.abort();
          return result;
        }
      });
      const cancelled = new GitService(runner);
      const { newUpstreamOid, originalHeadOid } = (await service.getPullRecovery(work))!;
      const result = await runner.runWithSignal(controller.signal, () =>
        cancelled.resolvePullRecovery({ repoPath: work, branchName: "main", action: "match", reviewed: { newUpstreamOid, originalHeadOid } }));

      expect(controller.signal.aborted).toBe(true);
      expect(result).toMatchObject({ outcome: "failed", recovery: { phase: "ready", workingFiles: "clean", originalHeadOid: localHeadOid } });
      expect(result.stderr).not.toContain("Switch to");
      expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
      expect(await git("status", "--porcelain")).toBe("");
    });

    it("says that files can be missing when Git failed between two files", async () => {
      await rewriteUpstream("shared.txt", "new remote\n");
      expect(await pull()).toBeDefined();
      await fs.writeFile(path.join(work, ".git", "info", "attributes"), "shared.txt filter=broken\n");
      await git("config", "filter.broken.smudge", "exit 1");
      await git("config", "filter.broken.clean", "cat");
      await git("config", "filter.broken.required", "true");

      const result = await resolve("match");
      expect(result).toMatchObject({ outcome: "failed", recovery: { workingFiles: "changed", originalHeadOid: localHeadOid } });
      expect(result.stderr).toContain("some files can be missing");
      expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);

      await git("config", "--remove-section", "filter.broken");
      await git("restore", ".");
      expect(await git("status", "--porcelain")).toBe("");
      expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete" });
    });
  });

  it("matches files whose timestamps changed, and saves the local commit", async () => {
    const newUpstreamOid = await rewriteUpstream("shared.txt", "new remote\n");
    expect(await pull()).toBeDefined();
    await fs.utimes(path.join(work, "shared.txt"), 1, 1);
    expect(await resolve("match")).toMatchObject({ exitCode: 0, outcome: "complete", recoveryRef: "refs/githead/recovery/main" });
    expect(await git("rev-parse", "HEAD")).toBe(newUpstreamOid);
    expect(await git("status", "--porcelain")).toBe("");
    expect(await fs.readFile(path.join(work, "shared.txt"), "utf8")).toBe("new remote\n");
    expect(await git("rev-parse", "refs/githead/recovery/main")).toBe(localHeadOid);
    expect(await git("reflog", "-1", "--format=%gs")).toBe(`reset: moving to ${newUpstreamOid}`);
  });

  it.each(["match", "reapply"] as const)("does not %s when Git cannot check the working files", async (action) => {
    await rewriteUpstream("new.txt");
    expect(await pull()).toMatchObject({ workingFiles: "clean" });
    await fs.writeFile(path.join(work, "local.txt"), "unsaved edit\n");
    await git("config", "status.showUntrackedFiles", "invalid");

    const refused = await resolve(action);
    expect(refused).toMatchObject({ outcome: "failed", recovery: { workingFiles: "unknown" } });
    expect(refused.stderr).toContain("could not check the working files");
    expect(await git("rev-parse", "HEAD")).toBe(localHeadOid);
    expect(await fs.readFile(path.join(work, "local.txt"), "utf8")).toBe("unsaved edit\n");
  });

  it("ends when the user resets the branch to the new upstream", async () => {
    const newUpstreamOid = await rewriteUpstream("new.txt");
    expect(await pull()).toBeDefined();
    await git("tag", "v1.0.0");
    expect((await rebasePreview()).outcome).toBe("blocked");

    expect((await service.resetBranchToCommit({ repoPath: work, hash: newUpstreamOid, mode: "hard" })).exitCode).toBe(0);
    expect(await pendingRefs()).toBe("");
    expect(await service.getPullRecovery(work)).toBeNull();
    expect((await rebasePreview()).outcome).toBe("ready");
    const tag = await service.checkoutTag({ repoPath: work, tagName: "v1.0.0", expectedObjectId: await git("rev-parse", "v1.0.0") });
    expect(tag.exitCode, tag.stderr).toBe(0);
  });

  it("does not block or change anything after a reset outside Githead", async () => {
    await rewriteUpstream("new.txt");
    expect(await pull()).toBeDefined();
    await git("reset", "--hard", "origin/main");
    const head = await git("rev-parse", "HEAD");

    expect(await service.getPullRecovery(work)).toBeNull();
    expect((await rebasePreview()).outcome).toBe("ready");
    expect(await resolve("reapply")).toMatchObject({ outcome: "failed", recovery: null });
    expect(await git("rev-parse", "HEAD")).toBe(head);
    expect(await pendingRefs()).toBe("");
  });

  it("does not return, block or clear the recovery of another branch", async () => {
    await rewriteUpstream("new.txt");
    expect(await pull()).toBeDefined();
    const refs = await pendingRefs();

    await git("switch", "topic");
    await commit(work, "shared.txt", "topic\n");
    await git("branch", "other", "HEAD~1");
    await git("switch", "other");
    await commit(work, "shared.txt", "other\n");
    expect(await service.getPullRecovery(work)).toBeNull();
    expect((await rebasePreview()).outcome).toBe("ready");

    // Outside Githead, the user starts a rebase of this branch that stops on a conflict.
    await git("rebase", "topic").catch(() => undefined);
    expect(await service.getPullRecovery(work)).toBeNull();
    await fs.writeFile(path.join(work, "shared.txt"), "resolved\n");
    await git("add", ".");
    const state = (await service.getRepositoryOperationState(work))!;
    expect(state).toMatchObject({ kind: "rebase", originalBranch: "other" });
    const continued = await service.resolveRepositoryOperation({ repoPath: work, expectedKind: "rebase", expectedStateId: state.stateId, action: "continue" });
    expect(continued.outcome, continued.stderr).toBe("completed");

    expect(await pendingRefs()).toBe(refs);
    await git("switch", "main");
    expect(await service.getPullRecovery(work)).toMatchObject({ branchName: "main", phase: "ready" });
  });

  it.each(["recovery dialog", "operation banner"])("finds the branch during a rebase conflict and ends after Continue in the %s", async (place) => {
    await rewriteUpstream("local.txt", "remote\n");
    expect(await pull()).toBeDefined();
    expect(await resolve("reapply")).toMatchObject({ outcome: "conflicts", recovery: { phase: "rebase-conflicts" } });
    expect(await git("branch", "--show-current")).toBe("");
    // A restarted app has only what is on disk.
    service = new GitService(node);
    expect(await service.getPullRecovery(work)).toMatchObject({ branchName: "main", phase: "rebase-conflicts", originalHeadOid: localHeadOid });

    await fs.writeFile(path.join(work, "local.txt"), "resolved\n");
    await git("add", ".");
    if (place === "recovery dialog") {
      expect(await resolve("continue")).toMatchObject({ exitCode: 0, outcome: "complete", recovery: null });
    } else {
      const state = (await service.getRepositoryOperationState(work))!;
      expect(await service.resolveRepositoryOperation({ repoPath: work, expectedKind: "rebase", expectedStateId: state.stateId, action: "continue" }))
        .toMatchObject({ outcome: "completed" });
    }
    expect(await pendingRefs()).toBe("");
    expect(await service.getPullRecovery(work)).toBeNull();
  });

  it("keeps the recovery when the user pulls again", async () => {
    const newUpstreamOid = await rewriteUpstream("new.txt");
    expect(await pull()).toBeDefined();
    expect(await pull()).toMatchObject({ oldUpstreamOid, newUpstreamOid, localCommitCount: 1, phase: "ready" });
    expect(await resolve("reapply")).toMatchObject({ outcome: "complete" });
  });

  it("offers no recovery for a conflict in an ordinary rebasing pull", async () => {
    await git("config", "pull.ff", "false");
    await git("config", "pull.rebase", "true");
    await commit(writer, "local.txt", "remote\n");
    await gitIn(writer, "push");

    const result = await service.runGitAction({ repoPath: work, action: "pull" });
    expect(result.exitCode).not.toBe(0);
    expect(await service.getRepositoryOperationState(work)).toMatchObject({ kind: "rebase", phase: "conflicts" });
    expect(result.pullRecovery).toBeUndefined();
    expect(await pendingRefs()).toBe("");
  });

  it("reads a record that an earlier version left behind", async () => {
    const newUpstreamOid = await rewriteUpstream("new.txt");
    await git("fetch");
    await git("update-ref", "refs/githead/pull-base/main", oldUpstreamOid);
    await git("update-ref", "refs/githead/pull-head/main", localHeadOid);

    expect(await service.getPullRecovery(work)).toMatchObject({ phase: "ready", oldUpstreamOid, newUpstreamOid, originalHeadOid: localHeadOid });
    expect(await resolve("match")).toMatchObject({ outcome: "complete" });
    expect(await git("rev-parse", "HEAD")).toBe(newUpstreamOid);
  });

  it("removes the record of a pull that was cancelled before the upstream changed", async () => {
    const controller = new AbortController();
    const runner = new CancellableProcessRunner({
      run: (command, args, options) => {
        if (args[2] === "pull") controller.abort();
        return node.run(command, args, options);
      }
    });
    const cancelled = new GitService(runner);
    await runner.runWithSignal(controller.signal, () => cancelled.runGitAction({ repoPath: work, action: "pull" }));
    expect(await pendingRefs()).toBe("");
  });
});
