import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { GitService, type GitPushExecutionOptions } from "./gitService";
import { COMMIT_REMOTE_CHECK_TIMEOUT_MS } from "./operationTimeouts";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const runner = new NodeProcessRunner();
const roots: string[] = [];

class CountingRunner implements ProcessRunner {
  readonly calls: string[][] = [];
  private readonly delegate = new NodeProcessRunner();

  constructor(private readonly interceptFetch?: (options?: ProcessRunOptions) => ProcessResult) {}

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push(args);
    if (this.interceptFetch && args.includes("fetch")) return this.interceptFetch(options);
    return this.delegate.run(command, args, options);
  }

  fetchCount(): number {
    return this.calls.filter((args) => args.includes("fetch")).length;
  }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

describe("GitService safe commit and push", { timeout: 30_000 }, () => {
  it("reuses one remote check across several protected commits", async () => {
    const repo = await createRepositories();
    const countingRunner = new CountingRunner();
    const service = new GitService(countingRunner);

    await stageLocalChange(repo.local);
    const first = await service.commitWithRemoteCheck({ repoPath: repo.local, message: "First local change" }, undefined, 120_000);
    await fs.writeFile(path.join(repo.local, "second.txt"), "second\n", "utf8");
    await runGit(repo.local, ["add", "second.txt"]);
    const second = await service.commitWithRemoteCheck({ repoPath: repo.local, message: "Second local change" }, undefined, 120_000);

    expect(first.outcome).toBe("committed");
    expect(second.outcome).toBe("committed");
    expect(countingRunner.fetchCount()).toBe(1);
  });

  it("invalidates a lease when the fetched upstream ref changes", async () => {
    const repo = await createRepositories();
    const countingRunner = new CountingRunner();
    const service = new GitService(countingRunner);
    await stageLocalChange(repo.local);
    await service.commitWithRemoteCheck({ repoPath: repo.local, message: "First local change" }, undefined, 120_000);

    await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
    await runGit(repo.other, ["push"]);
    await runGit(repo.local, ["fetch", "origin"]);
    await fs.writeFile(path.join(repo.local, "second.txt"), "second\n", "utf8");
    await runGit(repo.local, ["add", "second.txt"]);
    const result = await service.commitWithRemoteCheck({ repoPath: repo.local, message: "Local change" }, undefined, 120_000);

    expect(result.outcome).toBe("diverged");
    expect(countingRunner.fetchCount()).toBe(2);
  });

  it("checks the remote before Quick Commit stages selected files", async () => {
    const repo = await createRepositories();
    await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
    await runGit(repo.other, ["push"]);
    await fs.writeFile(path.join(repo.local, "quick.txt"), "quick\n", "utf8");

    const result = await new GitService(runner).quickCommitFiles(
      { repoPath: repo.local, paths: ["quick.txt"], message: "Quick local change" },
      undefined,
      120_000
    );

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("No commit was created");
    expect(await stagedPaths(repo.local)).toEqual([]);
  });

  it("checks the remote and stops an ordinary commit when the remote is ahead", async () => {
    const repo = await createRepositories();
    await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
    await runGit(repo.other, ["push"]);
    await stageLocalChange(repo.local);
    const previousHead = await readHead(repo.local);

    const result = await new GitService(runner).commitWithRemoteCheck({
      repoPath: repo.local,
      message: "Local staged change"
    });

    expect(result).toMatchObject({
      exitCode: -1,
      outcome: "remote-ahead",
      commitCreated: false,
      ahead: 0,
      behind: 1
    });
    expect(await readHead(repo.local)).toBe(previousHead);
    expect(await stagedPaths(repo.local)).toEqual(["local.txt"]);
  });

  it.each(["pre-commit", "post-commit"])("pushes nothing when a %s hook switches to another branch", async (hook) => {
    const repo = await createRepositories();
    await runGit(repo.local, ["branch", "private"]);
    await runGit(repo.local, ["push", "--set-upstream", "origin", "private"]);
    await stageLocalChange(repo.local);
    await fs.writeFile(path.join(repo.local, ".git", "hooks", hook), "#!/bin/sh\ngit symbolic-ref HEAD refs/heads/private\n", { mode: 0o755 });
    const remoteRefs = await runGit(repo.remote, ["for-each-ref"]);

    const result = await new GitService(runner).commitAndPush({ repoPath: repo.local, message: "Local staged change" });
    expect(result).toMatchObject({ outcome: "push-failed", commitCreated: true, canUndoCommit: false, headOid: null, push: { branchSucceeded: false } });
    expect(result.stderr).toContain("master is no longer checked out, so nothing was pushed");
    expect(await runGit(repo.remote, ["for-each-ref"])).toEqual(remoteRefs);
  });

  describe("a commit that is repeated after the author was missing", () => {
    const attempt = async () => {
      const repo = await createRepositories();
      await stageLocalChange(repo.local);
      await runGit(repo.local, ["config", "user.name", ""]);
      await runGit(repo.local, ["config", "user.email", ""]);
      const service = new GitService(runner);
      const request = { repoPath: repo.local, message: "Local staged change" };
      const failed = await service.commitAndPush(request);
      expect(failed).toMatchObject({ outcome: "commit-failed", errorKind: "missing-author-identity", commitTargetId: expect.any(String) });
      expect((await service.commitWithRemoteCheck(request)).commitTargetId).toBe(failed.commitTargetId);
      expect((await service.commitChanges(request)).commitTargetId).toBe(failed.commitTargetId);
      await runGit(repo.local, ["config", "user.name", "Ada"]);
      await runGit(repo.local, ["config", "user.email", "ada@example.test"]);
      return { ...repo, service, request: { ...request, expectedTargetId: failed.commitTargetId! } };
    };

    it("refuses a file that was staged right after the failure", async () => {
      const repo = await createRepositories();
      await stageLocalChange(repo.local);
      await runGit(repo.local, ["config", "user.name", ""]);
      await runGit(repo.local, ["config", "user.email", ""]);
      const service = new GitService({
        run: async (command, args, options) => {
          const result = await runner.run(command, args, options);
          if (args[2] === "commit" && result.exitCode !== 0) {
            await fs.writeFile(path.join(repo.local, "extra.txt"), "extra\n", "utf8");
            await runGit(repo.local, ["add", "extra.txt"]);
          }
          return result;
        }
      });
      const failed = await service.commitAndPush({ repoPath: repo.local, message: "Local staged change" });
      await runGit(repo.local, ["config", "user.name", "Ada"]);
      await runGit(repo.local, ["config", "user.email", "ada@example.test"]);
      const remoteHead = await readHead(repo.remote);

      const retried = await service.commitAndPush({ repoPath: repo.local, message: "Local staged change", expectedTargetId: failed.commitTargetId! });
      expect(retried).toMatchObject({ outcome: "preflight-failed", commitCreated: false });
      expect(await readHead(repo.remote)).toBe(remoteHead);
      expect(await stagedPaths(repo.local)).toEqual(["extra.txt", "local.txt"]);
    });

    it("commits and pushes what was staged", async () => {
      const { local, remote, service, request } = await attempt();
      expect(await service.commitAndPush(request)).toMatchObject({ exitCode: 0, outcome: "pushed" });
      expect(await readHead(remote)).toBe(await readHead(local));
    });

    it.each([
      ["another branch is checked out", ["switch", "-c", "other"]],
      ["HEAD moved", ["-c", "user.name=B", "-c", "user.email=b@example.test", "commit", "--allow-empty", "--only", "-m", "Elsewhere"]],
      ["other files are staged", ["rm", "--cached", "--quiet", "local.txt"]]
    ])("refuses when %s", async (_name, change) => {
      const { local, remote, service, request } = await attempt();
      await runGit(local, change);
      const localHead = await readHead(local);
      const remoteHead = await readHead(remote);

      expect(await service.commitAndPush(request)).toMatchObject({ outcome: "preflight-failed", commitCreated: false, stderr: expect.stringContaining("changed since you started") });
      expect(await service.commitWithRemoteCheck(request)).toMatchObject({ outcome: "preflight-failed", commitCreated: false });
      expect((await service.commitChanges(request)).exitCode).not.toBe(0);
      expect(await readHead(local)).toBe(localHead);
      expect(await readHead(remote)).toBe(remoteHead);
    });
  });

  it("allows an ordinary local commit when the branch has no remote upstream", async () => {
    const repo = await createRepositories();
    await runGit(repo.local, ["branch", "--unset-upstream"]);
    await stageLocalChange(repo.local);

    const result = await new GitService(runner).commitWithRemoteCheck({
      repoPath: repo.local,
      message: "Local staged change"
    });

    expect(result).toMatchObject({
      exitCode: 0,
      outcome: "committed",
      commitCreated: true,
      branchName: "master",
      ahead: null,
      behind: null
    });
    expect(await stagedPaths(repo.local)).toEqual([]);
  });

  it("fetches only the tracked branch before an ordinary commit", async () => {
    const repo = await createRepositories();
    await runGit(repo.other, ["push", "origin", "HEAD:refs/heads/unrelated", "HEAD:refs/tags/unrelated"]);
    await stageLocalChange(repo.local);

    const result = await new GitService(runner).commitWithRemoteCheck({ repoPath: repo.local, message: "Local staged change" });

    expect(result.outcome, result.stderr).toBe("committed");
    const refs = (await runGit(repo.local, ["for-each-ref", "--format=%(refname)"])).stdout;
    expect(refs).not.toContain("unrelated");
  });

  it("allows an ordinary commit on a detached HEAD but not Commit and Push", async () => {
    const repo = await createRepositories();
    await runGit(repo.local, ["checkout", "--detach"]);
    await stageLocalChange(repo.local);
    const service = new GitService(runner);

    const push = await service.commitAndPush({ repoPath: repo.local, message: "Detached" });
    expect(push).toMatchObject({ outcome: "preflight-failed", commitCreated: false });
    const result = await service.commitWithRemoteCheck({ repoPath: repo.local, message: "Detached" });
    expect(result, result.stderr).toMatchObject({ outcome: "committed", branchName: null, ahead: null, behind: null });
  });

  it("allows an ordinary commit after its upstream branch is deleted on the remote", async () => {
    const repo = await createRepositories();
    await runGit(repo.local, ["checkout", "-b", "merged"]);
    await runGit(repo.local, ["push", "--set-upstream", "origin", "merged"]);
    await runGit(repo.other, ["push", "origin", "--delete", "merged"]);
    await stageLocalChange(repo.local);

    const result = await new GitService(runner).commitWithRemoteCheck({ repoPath: repo.local, message: "Local staged change" });

    expect(result, result.stderr).toMatchObject({ outcome: "committed", ahead: null, behind: null });
    expect(result.remoteCheckWarning).toBeUndefined();
    expect((await runGit(repo.local, ["branch", "--remotes"])).stdout).not.toContain("origin/merged");
  });

  it("commits with a warning when the remote is unreachable, but does not commit and push", async () => {
    const repo = await createRepositories();
    await fs.rename(repo.remote, `${repo.remote}.offline`);
    await stageLocalChange(repo.local);
    const service = new GitService(runner);

    const push = await service.commitAndPush({ repoPath: repo.local, message: "Offline" });
    expect(push).toMatchObject({ outcome: "fetch-failed", commitCreated: false });
    const result = await service.commitWithRemoteCheck({ repoPath: repo.local, message: "Offline" }, undefined, 120_000);
    expect(result, result.stderr).toMatchObject({ outcome: "committed", ahead: 0, behind: 0 });
    expect(result.remoteCheckWarning).toContain("could not check origin");

    await fs.writeFile(path.join(repo.local, "quick.txt"), "quick\n", "utf8");
    const quick = await service.quickCommitFiles({ repoPath: repo.local, paths: ["quick.txt"], message: "Quick" }, undefined, 120_000);
    expect(quick.exitCode, quick.stderr).toBe(0);
    expect(quick.remoteCheckWarning).toContain("could not check origin");
  });

  it("still stops an offline commit when the last fetched upstream is ahead", async () => {
    const repo = await createRepositories();
    await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
    await runGit(repo.other, ["push"]);
    await runGit(repo.local, ["fetch", "origin"]);
    await fs.rename(repo.remote, `${repo.remote}.offline`);
    await stageLocalChange(repo.local);

    const result = await new GitService(runner).commitWithRemoteCheck({ repoPath: repo.local, message: "Offline" });
    expect(result).toMatchObject({ outcome: "remote-ahead", commitCreated: false, behind: 1 });
  });

  it("limits how long a stalled remote can hold up a commit", async () => {
    const repo = await createRepositories();
    await stageLocalChange(repo.local);
    let timeoutMs: number | undefined;
    const stalled = new CountingRunner((options) => {
      timeoutMs = options?.timeoutMs;
      return { exitCode: -1, stdout: "", stderr: "", error: "Command timed out.", terminationReason: "timedOut" };
    });

    const result = await new GitService(stalled).commitWithRemoteCheck({ repoPath: repo.local, message: "Stalled" });
    expect(timeoutMs).toBe(COMMIT_REMOTE_CHECK_TIMEOUT_MS);
    expect(result.outcome, result.stderr).toBe("committed");
    expect(result.remoteCheckWarning).toBeDefined();
  });

  it("does not commit when the remote check is cancelled", async () => {
    const repo = await createRepositories();
    await stageLocalChange(repo.local);
    const previousHead = await readHead(repo.local);
    const cancelled = new CountingRunner(() => ({
      exitCode: -1, stdout: "", stderr: "", error: "Command was cancelled.", terminationReason: "aborted"
    }));

    const result = await new GitService(cancelled).commitWithRemoteCheck({ repoPath: repo.local, message: "Cancelled" });
    expect(result).toMatchObject({ outcome: "fetch-failed", commitCreated: false });
    expect(await readHead(repo.local)).toBe(previousHead);
  });

  it("fetches and stops before creating a commit when the remote is ahead", async () => {
    const repo = await createRepositories();
    await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
    await runGit(repo.other, ["push"]);
    await stageLocalChange(repo.local);
    const previousHead = await readHead(repo.local);

    const result = await new GitService(runner).commitAndPush(
      { repoPath: repo.local, message: "Local staged change" },
      undefined,
      { tagPushBehavior: "none" }
    );

    expect(result).toMatchObject({
      exitCode: -1,
      outcome: "remote-ahead",
      commitCreated: false,
      ahead: 0,
      behind: 1,
      canUndoCommit: false
    });
    expect(result.stderr).toContain("No commit was created");
    expect(await readHead(repo.local)).toBe(previousHead);
    expect(await stagedPaths(repo.local)).toEqual(["local.txt"]);
  });

  it("commits and pushes only after the remote safety check passes", async () => {
    const repo = await createRepositories();
    await stageLocalChange(repo.local);

    const result = await new GitService(runner).commitAndPush(
      { repoPath: repo.local, message: "Local staged change" },
      undefined,
      { tagPushBehavior: "none" }
    );

    expect(result).toMatchObject({
      exitCode: 0,
      outcome: "pushed",
      commitCreated: true,
      ahead: 0,
      behind: 0,
      canUndoCommit: false,
      push: { branchSucceeded: true }
    });
    expect(await readHead(repo.local)).toBe(await readBareHead(repo.remote));
    expect(await stagedPaths(repo.local)).toEqual([]);
  });

  describe("with a remote check to reuse", () => {
    const pushOptions = { tagPushBehavior: "none", remoteCheckLeaseDurationMs: 120_000 } as const;

    async function pushOnce() {
      const repo = await createRepositories();
      const counting = new CountingRunner();
      const service = new GitService(counting);
      const commitAndPush = async (options: GitPushExecutionOptions = pushOptions) => {
        await fs.appendFile(path.join(repo.local, "local.txt"), "more\n", "utf8");
        await runGit(repo.local, ["add", "local.txt"]);
        return service.commitAndPush({ repoPath: repo.local, message: "Local change" }, undefined, options);
      };
      expect((await commitAndPush()).outcome).toBe("pushed");
      expect(counting.fetchCount()).toBe(1);
      return { repo, counting, commitAndPush };
    }

    it("fetches once for repeated runs, and every time when the duration is zero", async () => {
      const { repo, counting, commitAndPush } = await pushOnce();
      expect((await commitAndPush()).outcome).toBe("pushed");
      expect(counting.fetchCount()).toBe(1);
      expect(await readHead(repo.local)).toBe(await readBareHead(repo.remote));

      await commitAndPush({ ...pushOptions, remoteCheckLeaseDurationMs: 0 });
      expect(counting.fetchCount()).toBe(2);
    });

    it.each(["refs/heads/*:refs/heads/*", "+refs/heads/*:refs/heads/*"])("commits nothing when the remote moved after the check, pushing %s", async (refspec) => {
      const { repo, counting, commitAndPush } = await pushOnce();
      await runGit(repo.local, ["config", "remote.origin.push", refspec]);
      await runGit(repo.other, ["pull"]);
      await writeAndCommit(repo.other, "remote.txt", "remote\n", "Remote advance");
      await runGit(repo.other, ["push"]);
      const previousHead = await readHead(repo.local);

      expect(await commitAndPush()).toMatchObject({ outcome: "remote-ahead", commitCreated: false, behind: 1 });
      expect(counting.fetchCount()).toBe(2);
      expect(await readHead(repo.local)).toBe(previousHead);
      expect(await stagedPaths(repo.local)).toEqual(["local.txt"]);
    });

    it("does not create a branch again that was deleted on the remote after the check", async () => {
      const { repo, commitAndPush } = await pushOnce();
      await runGit(repo.local, ["checkout", "-b", "topic"]);
      await runGit(repo.local, ["push", "--set-upstream", "origin", "topic"]);
      expect((await commitAndPush()).outcome).toBe("pushed");
      await runGit(repo.other, ["push", "origin", "--delete", "topic"]);

      expect(await commitAndPush()).toMatchObject({ outcome: "preflight-failed", commitCreated: false });
      expect((await runGit(repo.other, ["ls-remote", "origin"])).stdout).not.toContain("topic");
    });

    it("keeps fetching when the push goes to another branch than the upstream", async () => {
      const { repo, counting, commitAndPush } = await pushOnce();
      await runGit(repo.local, ["config", "push.default", "current"]);
      await runGit(repo.local, ["checkout", "-b", "topic", "--track", "origin/master"]);
      expect((await commitAndPush()).outcome).toBe("pushed");
      expect((await commitAndPush()).outcome).toBe("pushed");
      expect(counting.fetchCount()).toBe(3);
    });
  });

  it("offers a guarded soft reset when the remote advances after preflight", async () => {
    const repo = await createRepositories();
    await writeAndCommit(repo.other, "racing.txt", "race\n", "Race remote advance");
    await stageLocalChange(repo.local);
    const previousHead = await readHead(repo.local);
    const hookPath = path.join(repo.local, ".git", "hooks", "pre-push");
    await fs.writeFile(hookPath, `#!/bin/sh\ngit -C "${repo.other}" push origin master\n`, { mode: 0o755 });

    const service = new GitService(runner);
    const result = await service.commitAndPush(
      { repoPath: repo.local, message: "Local staged change" },
      undefined,
      { tagPushBehavior: "none" }
    );

    expect(result).toMatchObject({
      outcome: "push-failed",
      commitCreated: true,
      branchName: "master",
      previousHeadOid: previousHead
    });
    expect(result.canUndoCommit, result.stderr).toBe(true);
    expect(result.headOid).toMatch(/^[0-9a-f]{40}$/);

    const undo = await service.undoCommitAndKeepStaged({
      repoPath: repo.local,
      branchName: result.branchName!,
      expectedHeadOid: result.headOid!,
      previousHeadOid: result.previousHeadOid!
    });

    expect(undo).toMatchObject({ exitCode: 0, stdout: "Commit undone. Its changes remain staged." });
    expect(await readHead(repo.local)).toBe(previousHead);
    expect(await stagedPaths(repo.local)).toEqual(["local.txt"]);
  });
});

async function createRepositories(): Promise<{ root: string; remote: string; local: string; other: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-safe-commit-"));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const local = path.join(root, "local");
  const other = path.join(root, "other");
  await runGit(root, ["init", "--bare", remote]);
  await runGit(root, ["clone", remote, local]);
  await writeAndCommit(local, "seed.txt", "seed\n", "Initial commit");
  await runGit(local, ["push", "--set-upstream", "origin", "master"]);
  await runGit(root, ["clone", remote, other]);
  return { root, remote, local, other };
}

async function writeAndCommit(repoPath: string, fileName: string, contents: string, message: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, fileName), contents, "utf8");
  await runGit(repoPath, ["add", fileName]);
  await runGit(repoPath, ["commit", "-m", message]);
}

async function stageLocalChange(repoPath: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, "local.txt"), "local\n", "utf8");
  await runGit(repoPath, ["add", "local.txt"]);
}

async function readHead(repoPath: string): Promise<string> {
  return (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
}

async function readBareHead(repoPath: string): Promise<string> {
  const result = await runner.run("git", ["--git-dir", repoPath, "rev-parse", "refs/heads/master"]);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
}

async function stagedPaths(repoPath: string): Promise<string[]> {
  const result = await runGit(repoPath, ["diff", "--cached", "--name-only"]);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean);
}

async function runGit(repoPath: string, args: string[]): Promise<{ stdout: string }> {
  const result = await runner.run("git", ["-C", repoPath, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.error || `git ${args.join(" ")} failed`);
  return result;
}
