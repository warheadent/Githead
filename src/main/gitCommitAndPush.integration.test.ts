import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CountingRunner, createRepositories, readHead, removeCommitRepositories, runGit, runner, stagedPaths, stageLocalChange, writeAndCommit } from "./commitAndPushTestHarness";
import { GitService } from "./gitService";
import { COMMIT_REMOTE_CHECK_TIMEOUT_MS } from "./operationTimeouts";

afterEach(removeCommitRepositories);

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
