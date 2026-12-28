import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import type { GitIntegrationExecuteRequest, GitIntegrationPreview, GitIntegrationPreviewRequest } from "../shared/types";
import { GitIntegrationService } from "./gitIntegrationService";
import { GitOperationRecoveryService } from "./gitOperationRecovery";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const TEMP_DIRECTORY_REMOVE_OPTIONS = {
  recursive: true,
  force: true,
  maxRetries: 5,
  retryDelay: 100
} as const;

describe("GitIntegrationService with real Git repositories", { timeout: 30_000 }, () => {
  it("fast-forwards, reports already-up-to-date, and rejects a stale source ref", async () => {
    await withRepo(async (repo) => {
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("feature.txt", "feature\n", "feature");
      const featureOid = await repo.oid("feature");
      await repo.checkout("main");

      const preview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      expect(preview).toMatchObject({ kind: "merge", canFastForward: true, behind: 1 });
      const merged = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "normal", expectedSnapshotId: preview.snapshotId });
      expect(merged).toMatchObject({ exitCode: 0, outcome: "completed", headOid: featureOid });

      const noOpPreview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      const noOp = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "normal", expectedSnapshotId: noOpPreview.snapshotId });
      expect(noOp).toMatchObject({ exitCode: 0, outcome: "no-op", message: "Already up to date." });

      await repo.checkout("feature");
      await repo.commit("later.txt", "later\n", "later");
      await repo.checkout("main");
      const stale = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "normal", expectedSnapshotId: noOpPreview.snapshotId });
      expect(stale).toMatchObject({ outcome: "stale", exitCode: -1 });
    });
  });

  it("exposes typed GitService preview/execution responses and streams activity output", async () => {
    await withRepo(async (repo) => {
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("feature.txt", "feature\n", "feature");
      await repo.checkout("main");
      const previewResult = await repo.gitService.getIntegrationPreview({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      expect(previewResult).toMatchObject({ outcome: "ready", preview: { kind: "merge" } });
      const output: string[] = [];
      const result = await repo.gitService.runIntegration({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "normal", expectedSnapshotId: previewResult.preview!.snapshotId }, (event) => output.push(event.text));
      expect(result).toMatchObject({ outcome: "completed", exitCode: 0 });
      expect(output.join("")).toContain("> git merge --no-edit");
    });
  });

  it("creates a forced merge commit and rejects ff-only when histories diverge", async () => {
    await withRepo(async (repo) => {
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("feature.txt", "feature\n", "feature");
      await repo.checkout("main");
      await repo.commit("main.txt", "main\n", "main");

      const ffPreview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      const rejected = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "ff-only", expectedSnapshotId: ffPreview.snapshotId });
      expect(rejected).toMatchObject({ outcome: "failed", exitCode: 128, operationState: null });

      const mergePreview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      const merged = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "no-ff", expectedSnapshotId: mergePreview.snapshotId });
      expect(merged).toMatchObject({ outcome: "completed", exitCode: 0 });
      expect((await repo.run(["rev-list", "--parents", "-n", "1", "HEAD"])).stdout.trim().split(/\s+/)).toHaveLength(3);
    });
  });

  it("stages a squash without moving HEAD", async () => {
    await withRepo(async (repo) => {
      const before = await repo.oid("HEAD");
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("space ü.txt", "unicode\n", "unicode path");
      await repo.checkout("main");
      const preview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      expect(preview.files).toContainEqual(expect.objectContaining({ path: "space ü.txt" }));
      const result = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "squash", expectedSnapshotId: preview.snapshotId });
      expect(result).toMatchObject({ outcome: "staged", headOid: before });
      expect((await repo.run(["diff", "--cached", "--name-only", "-z"])).stdout.split("\0")).toContain("space ü.txt");
    });
  });

  it("cherry-picks one or multiple commits in the supplied order and supports no-commit", async () => {
    await withRepo(async (repo) => {
      await repo.branch("source");
      await repo.checkout("source");
      const first = await repo.commit("one.txt", "one\n", "one");
      const second = await repo.commit("two.txt", "two\n", "two");
      await repo.checkout("main");
      const preview = await ready(repo, { kind: "cherry-pick", repoPath: repo.path, commitOids: [first, second] });
      expect(preview.commits.map((commit) => commit.oid)).toEqual([first, second]);
      const picked = await repo.service.execute({ kind: "cherry-pick", repoPath: repo.path, commitOids: [first, second], noCommit: false, expectedSnapshotId: preview.snapshotId });
      expect(picked).toMatchObject({ outcome: "completed", completedCommitOids: [first, second] });
      expect((await repo.run(["log", "-2", "--format=%s", "--reverse"])).stdout.trim().split("\n")).toEqual(["one", "two"]);

      await repo.run(["reset", "--hard", "HEAD~2"]);
      const stagedPreview = await ready(repo, { kind: "cherry-pick", repoPath: repo.path, commitOids: [first] });
      const staged = await repo.service.execute({ kind: "cherry-pick", repoPath: repo.path, commitOids: [first], noCommit: true, expectedSnapshotId: stagedPreview.snapshotId });
      expect(staged).toMatchObject({ outcome: "staged", previousHeadOid: staged.headOid });
      expect((await repo.run(["diff", "--cached", "--name-only"])).stdout.trim()).toBe("one.txt");
    });
  });

  it("blocks contained commits by default and can keep an allowed empty cherry-pick", async () => {
    await withRepo(async (repo) => {
      const containedOid = await repo.oid("HEAD");
      const blocked = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [containedOid]
      });
      expect(blocked).toMatchObject({
        outcome: "blocked",
        preview: { alreadyContainedCommitOids: [containedOid] }
      });
      expect(blocked.preview?.blockingReasons.join(" ")).toContain("already contained in the current branch");

      const preview = await ready(repo, {
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [containedOid],
        allowAlreadyContained: true
      });
      expect(preview.warnings.join(" ")).toContain("Git may stop");
      const execution = await repo.service.execute({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [containedOid],
        noCommit: false,
        allowAlreadyContained: true,
        expectedSnapshotId: preview.snapshotId
      });
      expect(execution).toMatchObject({
        outcome: "active",
        operationState: { kind: "cherry-pick", phase: "empty-commit" }
      });

      const kept = await repo.gitService.resolveRepositoryOperation({
        repoPath: repo.path,
        expectedKind: "cherry-pick",
        expectedStateId: execution.operationState!.stateId,
        action: "keep-empty"
      });
      expect(kept).toMatchObject({ outcome: "completed", state: null, exitCode: 0 });
      expect(await repo.oid("HEAD")).not.toBe(containedOid);
      expect((await repo.run(["show", "--format=", "--name-only", "HEAD"])).stdout.trim()).toBe("");
    });
  });

  it("rejects merge-commit cherry-picks without a mainline parent", async () => {
    await withRepo(async (repo) => {
      await repo.branch("side");
      await repo.checkout("side");
      await repo.commit("side.txt", "side\n", "side");
      await repo.checkout("main");
      await repo.commit("main.txt", "main\n", "main");
      await repo.run(["merge", "--no-ff", "--no-edit", "side"]);
      const mergeOid = await repo.oid("HEAD");
      const result = await repo.service.preview({ kind: "cherry-pick", repoPath: repo.path, commitOids: [mergeOid] });
      expect(result).toMatchObject({ outcome: "blocked", preview: { mergeCommitOids: [mergeOid] } });
      expect(result.preview?.blockingReasons.join(" ")).toContain("mainline parent");
    });
  });

  it("preserves merge, cherry-pick, and rebase conflict state for restart recovery and abort", async () => {
    for (const kind of ["merge", "cherry-pick", "rebase"] as const) {
      await withConflictRepo(kind, async (repo, request) => {
        const preview = await ready(repo, request);
        const execution = request.kind === "merge"
          ? { ...request, mode: "normal" as const, expectedSnapshotId: preview.snapshotId }
          : request.kind === "rebase"
            ? { ...request, preserveMerges: false, expectedSnapshotId: preview.snapshotId }
            : { ...request, noCommit: false, expectedSnapshotId: preview.snapshotId };
        const result = await repo.service.execute(execution);
        expect(result).toMatchObject({ outcome: "active", operationState: { kind, hasConflicts: true } });
        const restarted = new GitOperationRecoveryService(new NodeProcessRunner());
        const state = await restarted.detect(repo.path);
        expect(state).toMatchObject({ kind, hasConflicts: true });
        await expect(restarted.runAction({ repoPath: repo.path, expectedKind: kind, expectedStateId: state!.stateId, action: "abort" })).resolves.toMatchObject({ outcome: "completed" });
      });
    }
  });

  it.each(["squash merge", "cherry-pick without a commit"] as const)("says that a %s left conflicts without an operation to abort", async (operation) => {
    await withConflictRepo(operation === "squash merge" ? "merge" : "cherry-pick", async (repo, request) => {
      const { snapshotId: expectedSnapshotId } = await ready(repo, request);
      const head = await repo.oid("HEAD");
      const result = await repo.service.execute(request.kind === "merge"
        ? { ...request, mode: "squash", expectedSnapshotId }
        : { ...request, noCommit: true, expectedSnapshotId } as GitIntegrationExecuteRequest);

      expect((await repo.run(["status", "--porcelain"])).stdout).toBe("UU conflict.txt\n");
      expect(result).toMatchObject({ exitCode: 1, outcome: "conflicts", operationState: null, previousHeadOid: head, headOid: head });
      expect(result.message).toContain(`The ${operation} left conflicts in 1 file: conflict.txt.`);
      expect(result.message).toContain("no operation to continue or abort");
      expect(result.stderr).toContain(result.message);

      // The advice in the message works.
      await fs.writeFile(path.join(repo.path, "conflict.txt"), "resolved\n");
      await repo.run(["add", "conflict.txt"]);
      expect(await repo.gitService.commitChanges({ repoPath: repo.path, message: "Resolved" })).toMatchObject({ exitCode: 0 });
      expect((await repo.run(["status", "--porcelain"])).stdout).toBe("");
    });
  });

  it("reports partial multi-commit cherry-pick progress", async () => {
    await withRepo(async (repo) => {
      await repo.commit("conflict.txt", "base\n", "base conflict");
      await repo.branch("source");
      await repo.checkout("source");
      const first = await repo.commit("clean.txt", "clean\n", "clean first");
      const second = await repo.commit("conflict.txt", "source\n", "conflicting second");
      await repo.checkout("main");
      await repo.commit("conflict.txt", "main\n", "main conflict");
      const preview = await ready(repo, { kind: "cherry-pick", repoPath: repo.path, commitOids: [first, second] });
      const result = await repo.service.execute({ kind: "cherry-pick", repoPath: repo.path, commitOids: [first, second], noCommit: false, expectedSnapshotId: preview.snapshotId });
      expect(result).toMatchObject({ outcome: "active", completedCommitOids: [first], stoppedCommitOid: second, operationState: { kind: "cherry-pick" } });
    });
  });

  it("rebases successfully, warns for published branches, never pushes, and rejects detached HEAD", async () => {
    await withRepo(async (repo) => {
      const remotePath = await fs.mkdtemp(path.join(os.tmpdir(), "githead-integration-remote-"));
      const remoteRunner = new NodeProcessRunner();
      await remoteRunner.run("git", ["init", "--bare", remotePath]);
      try {
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("feature.txt", "feature\n", "feature");
      await repo.run(["remote", "add", "origin", remotePath]);
      await repo.run(["push", "-u", "origin", "feature"]);
      const publishedOid = await repo.oid("origin/feature");
      await repo.checkout("main");
      await repo.commit("main.txt", "main\n", "main");
      await repo.checkout("feature");
      const preview = await ready(repo, { kind: "rebase", repoPath: repo.path, newBase: { kind: "local", name: "main" } });
      expect(preview).toMatchObject({ kind: "rebase", published: true, expectedRewrittenCommitCount: 1 });
      expect(preview.warnings.join(" ")).toContain("force-with-lease");
      const result = await repo.service.execute({ kind: "rebase", repoPath: repo.path, newBase: { kind: "local", name: "main" }, preserveMerges: false, expectedSnapshotId: preview.snapshotId });
      expect(result).toMatchObject({ outcome: "completed", exitCode: 0, forceWithLease: { remoteName: "origin", remoteBranchName: "feature", expectedRemoteOid: publishedOid } });
      expect((await repo.run(["merge-base", "--is-ancestor", "main", "HEAD"], true)).exitCode).toBe(0);
      expect((await remoteRunner.run("git", ["--git-dir", remotePath, "rev-parse", "refs/heads/feature"])).stdout.trim()).toBe(publishedOid);
      const published = await repo.gitService.pushWithForceLease({ repoPath: repo.path, ...result.forceWithLease! });
      expect(published.exitCode).toBe(0);
      expect((await remoteRunner.run("git", ["--git-dir", remotePath, "rev-parse", "refs/heads/feature"])).stdout.trim()).toBe(result.headOid);

      await repo.run(["checkout", "--detach", "HEAD"]);
      const detached = await repo.service.preview({ kind: "rebase", repoPath: repo.path, newBase: { kind: "local", name: "main" } });
      expect(detached).toMatchObject({ outcome: "blocked" });
      expect(detached.preview?.blockingReasons.join(" ")).toContain("detached HEAD");
      } finally {
        await fs.rm(remotePath, TEMP_DIRECTORY_REMOVE_OPTIONS);
      }
    });
  });

  it("blocks dirty or staged working trees before any mutation", async () => {
    await withRepo(async (repo) => {
      await repo.branch("feature");
      await fs.writeFile(path.join(repo.path, "dirty.txt"), "dirty\n");
      await repo.run(["add", "dirty.txt"]);
      const result = await repo.service.preview({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      expect(result).toMatchObject({ outcome: "blocked", preview: { clean: false } });
    });
  });

  it("preserves merge state when a hook rejects the final commit", async () => {
    await withRepo(async (repo) => {
      await repo.branch("feature");
      await repo.checkout("feature");
      await repo.commit("feature.txt", "feature\n", "feature");
      await repo.checkout("main");
      const hooks = (await repo.run(["rev-parse", "--git-path", "hooks"])).stdout.trim();
      const hookPath = path.join(path.resolve(repo.path, hooks), "commit-msg");
      await fs.writeFile(hookPath, "#!/bin/sh\necho rejected-by-hook >&2\nexit 1\n");
      await fs.chmod(hookPath, 0o755);
      const preview = await ready(repo, { kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" } });
      const result = await repo.service.execute({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: "feature" }, mode: "no-ff", expectedSnapshotId: preview.snapshotId });
      expect(result).toMatchObject({ outcome: "active", operationState: { kind: "merge", phase: "ready-to-continue" } });
      expect(result.stderr).toContain("rejected-by-hook");
    });
  });

  it("accepts Unicode ref names", async () => {
    await withRepo(async (repo) => {
      const unicodeBranch = "fēature/東京";
      await repo.branch(unicodeBranch);
      const preview = await repo.service.preview({ kind: "merge", repoPath: repo.path, source: { kind: "local", name: unicodeBranch } });
      expect(preview.preview).toMatchObject({ source: { name: unicodeBranch } });
    });
  });

  it("batches multi-commit metadata and file reads across root, empty, rename, non-ASCII, and merge commits in requested order", async () => {
    await withRepo(async (repo) => {
      const rootOid = await repo.oid("HEAD");

      await repo.run(["commit", "--allow-empty", "-m", "empty commit"]);
      const emptyOid = await repo.oid("HEAD");

      await repo.commit("original.txt", "line 1\nline 2\nline 3\nline 4\n", "add original");
      await repo.run(["mv", "original.txt", "renamed 東京.txt"]);
      await fs.writeFile(path.join(repo.path, "a file ü.txt"), "unicode\n");
      await repo.run(["add", "-A"]);
      await repo.run(["commit", "-m", "rename and unicode"]);
      const renameOid = await repo.oid("HEAD");

      await repo.run(["checkout", "-b", "side", rootOid]);
      await repo.commit("side.txt", "side\n", "side work");
      await repo.checkout("main");
      await repo.run(["merge", "--no-ff", "--no-edit", "side"]);
      const mergeOid = await repo.oid("HEAD");

      const afterMergeOid = await repo.commit("after.txt", "after\n", "after merge");

      // Request out-of-order commits using a mix of full, short, and uppercase OIDs.
      const requested = [afterMergeOid.slice(0, 7), emptyOid.toUpperCase(), rootOid, mergeOid, renameOid];
      const result = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: requested,
        allowAlreadyContained: true
      });
      expect(result.outcome).toBe("blocked");
      expect(result.preview?.kind).toBe("cherry-pick");
      if (result.preview?.kind !== "cherry-pick") return;

      expect(result.preview.commitOids).toEqual([afterMergeOid, emptyOid, rootOid, mergeOid, renameOid]);
      expect(result.preview.commits.map((commit) => commit.oid)).toEqual([afterMergeOid, emptyOid, rootOid, mergeOid, renameOid]);

      const [afterCommit, emptyCommit, rootCommit, mergeCommit, renameCommit] = result.preview.commits;
      expect(afterCommit?.files).toEqual([{ path: "after.txt", status: "A", additions: 0, deletions: 0 }]);
      expect(emptyCommit?.files).toEqual([]);
      expect(emptyCommit?.parentOids).toEqual([rootOid]);
      expect(rootCommit?.parentOids).toEqual([]);
      expect(rootCommit?.files).toEqual([{ path: "README.md", status: "A", additions: 0, deletions: 0 }]);
      expect(mergeCommit?.parentOids).toHaveLength(2);
      expect(mergeCommit?.files).toEqual([]);
      expect(result.preview.mergeCommitOids).toEqual([mergeOid]);
      expect(renameCommit?.files).toEqual([
        { path: "a file ü.txt", status: "A", additions: 0, deletions: 0 },
        { path: "renamed 東京.txt", originalPath: "original.txt", status: "R100", additions: 0, deletions: 0 }
      ]);

      // execute() must still enforce merge-commit blocking without running full commit-file reads.
      const blockedExec = await repo.service.execute({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: requested,
        noCommit: false,
        allowAlreadyContained: true,
        expectedSnapshotId: result.preview.snapshotId
      });
      expect(blockedExec).toMatchObject({ outcome: "failed", exitCode: -1 });
      expect(blockedExec.message).toContain("mainline parent");
    });
  });

  it("validates batched cherry-pick OIDs with exact error messages and resolves annotated tags", async () => {
    await withRepo(async (repo) => {
      const headOid = await repo.oid("HEAD");
      const treeOid = (await repo.run(["rev-parse", "HEAD^{tree}"])).stdout.trim();
      await repo.run(["tag", "-a", "v1", "-m", "annotated tag"]);
      const tagOid = await repo.oid("v1");

      const invalidFormat = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [headOid, "not-a-hash"]
      });
      expect(invalidFormat).toMatchObject({ outcome: "failed", preview: null, message: "A selected commit hash is invalid." });

      const missing = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [headOid, "deadbeef"]
      });
      expect(missing).toMatchObject({ outcome: "failed", preview: null, message: "Commit deadbeef no longer exists." });

      const nonCommit = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [treeOid]
      });
      expect(nonCommit).toMatchObject({ outcome: "failed", preview: null, message: `Commit ${treeOid} no longer exists.` });

      const duplicate = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [headOid, headOid.slice(0, 7)]
      });
      expect(duplicate).toMatchObject({
        outcome: "failed",
        preview: null,
        message: "The cherry-pick selection contains the same commit more than once."
      });

      const fromTag = await repo.service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: [tagOid],
        allowAlreadyContained: true
      });
      expect(fromTag).toMatchObject({ outcome: "ready", preview: { commitOids: [headOid] } });
    });
  });

  it("keeps Git process spawn counts bounded for multi-commit previews and executions", async () => {
    await withRepo(async (repo) => {
      const commitCount = 15;
      await repo.branch("feature");
      await repo.checkout("feature");
      const featureOids: string[] = [];
      for (let index = 1; index <= commitCount; index += 1) {
        featureOids.push(await repo.commit(`f-${index}.txt`, `content ${index}\n`, `feature ${index}`));
      }
      await repo.checkout("main");
      const mainBase = await repo.commit("main-work.txt", "main\n", "main work");

      const spy = new RecordingProcessRunner();
      const service = new GitIntegrationService(spy, new GitOperationRecoveryService(spy));

      // 1. previewMerge should batch all 15 commits in a single `git log` call.
      spy.reset();
      const mergePreview = await service.preview({
        kind: "merge",
        repoPath: repo.path,
        source: { kind: "local", name: "feature" }
      });
      expect(mergePreview.outcome).toBe("ready");
      expect(mergePreview.preview?.commits).toHaveLength(commitCount);
      expect(spy.calls.length).toBeLessThanOrEqual(15);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);
      expect(spy.subcommands("log")).toHaveLength(1);

      // 2. execute("merge") should not re-read per-commit logs or diffs.
      spy.reset();
      const mergeExec = await service.execute({
        kind: "merge",
        repoPath: repo.path,
        source: { kind: "local", name: "feature" },
        mode: "no-ff",
        expectedSnapshotId: mergePreview.preview!.snapshotId
      });
      expect(mergeExec).toMatchObject({ outcome: "completed", exitCode: 0 });
      expect(spy.calls.length).toBeLessThanOrEqual(18);
      expect(spy.subcommands("log")).toHaveLength(0);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);
      expect(spy.subcommands("diff")).toHaveLength(0);

      // Reset main and check out feature for rebase.
      await repo.run(["reset", "--hard", mainBase]);
      await repo.checkout("feature");

      // 3. previewRebase should batch all 15 commits in a single `git log` call.
      spy.reset();
      const rebasePreview = await service.preview({
        kind: "rebase",
        repoPath: repo.path,
        newBase: { kind: "local", name: "main" }
      });
      expect(rebasePreview.outcome).toBe("ready");
      expect(rebasePreview.preview?.commits).toHaveLength(commitCount);
      expect(spy.calls.length).toBeLessThanOrEqual(16);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);
      expect(spy.subcommands("log")).toHaveLength(1);

      // 4. execute("rebase") should not re-read per-commit logs or diffs.
      spy.reset();
      const rebaseExec = await service.execute({
        kind: "rebase",
        repoPath: repo.path,
        newBase: { kind: "local", name: "main" },
        preserveMerges: false,
        expectedSnapshotId: rebasePreview.preview!.snapshotId
      });
      expect(rebaseExec).toMatchObject({ outcome: "completed", exitCode: 0 });
      expect(spy.calls.length).toBeLessThanOrEqual(18);
      expect(spy.subcommands("log")).toHaveLength(0);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);
      expect(spy.subcommands("diff")).toHaveLength(0);

      // 5. previewCherryPick should batch OID resolution via `cat-file` and commit reads via `log`.
      await repo.checkout("main");
      const pickOids = featureOids.slice(0, 10);
      spy.reset();
      const pickPreview = await service.preview({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: pickOids
      });
      expect(pickPreview.outcome).toBe("ready");
      expect(pickPreview.preview?.commits).toHaveLength(pickOids.length);
      expect(spy.subcommands("cat-file")).toHaveLength(1);
      expect(spy.subcommands("log")).toHaveLength(1);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);

      // 6. execute("cherry-pick") should skip full per-commit file reads.
      spy.reset();
      const pickExec = await service.execute({
        kind: "cherry-pick",
        repoPath: repo.path,
        commitOids: pickOids,
        noCommit: false,
        expectedSnapshotId: pickPreview.preview!.snapshotId
      });
      expect(pickExec).toMatchObject({ outcome: "completed", exitCode: 0, completedCommitOids: pickOids });
      expect(spy.subcommands("cat-file")).toHaveLength(1);
      expect(spy.subcommands("log")).toHaveLength(0);
      expect(spy.subcommands("show")).toHaveLength(0);
      expect(spy.subcommands("diff-tree")).toHaveLength(0);
    });
  });

  it("ignores log.showSignature=true when reading signed commits in batched previews", async () => {
    await withRepo(async (repo) => {
      await repo.run(["config", "log.showSignature", "true"]);
      const parentOid = await repo.oid("HEAD");
      const treeOid = (await repo.run(["rev-parse", "HEAD^{tree}"])).stdout.trim();
      const signedCommitPayload = [
        `tree ${treeOid}`,
        `parent ${parentOid}`,
        "author Githead Test <githead@example.test> 1700000000 +0000",
        "committer Githead Test <githead@example.test> 1700000000 +0000",
        "gpgsig -----BEGIN PGP SIGNATURE-----",
        " ",
        " iQEzBAABCAAdFiEEAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        " -----END PGP SIGNATURE-----",
        "",
        "signed commit",
        ""
      ].join("\n");
      const hashResult = await new NodeProcessRunner().run("git", ["-C", repo.path, "hash-object", "-t", "commit", "-w", "--stdin"], {
        stdin: signedCommitPayload
      });
      expect(hashResult.exitCode).toBe(0);
      const signedOid = hashResult.stdout.trim();
      await repo.run(["branch", "signed-branch", signedOid]);

      const preview = await ready(repo, {
        kind: "merge",
        repoPath: repo.path,
        source: { kind: "local", name: "signed-branch" }
      });
      expect(preview.commits).toHaveLength(1);
      expect(preview.commits[0]).toMatchObject({ oid: signedOid, subject: "signed commit" });
    });
  });
});

class RecordingProcessRunner implements ProcessRunner {
  readonly calls: string[][] = [];
  private readonly inner = new NodeProcessRunner();

  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push([command, ...args]);
    return this.inner.run(command, args, options);
  }

  reset(): void {
    this.calls.length = 0;
  }

  subcommands(name: string): string[][] {
    return this.calls.filter((call) => extractGitSubcommand(call) === name);
  }
}

function extractGitSubcommand(call: string[]): string | null {
  for (let index = 1; index < call.length; index += 1) {
    const arg = call[index]!;
    if (arg === "-C" || arg === "-c") {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    return arg;
  }
  return null;
}

interface RepoFixture {
  path: string;
  service: GitIntegrationService;
  gitService: GitService;
  run(args: string[], allowFailure?: boolean): Promise<ProcessResult>;
  branch(name: string): Promise<void>;
  checkout(name: string): Promise<void>;
  commit(file: string, contents: string, message: string): Promise<string>;
  oid(ref: string): Promise<string>;
}

async function withRepo(callback: (repo: RepoFixture) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-integration-"));
  const runner = new NodeProcessRunner();
  const run = async (args: string[], allowFailure = false): Promise<ProcessResult> => {
    const result = await runner.run("git", ["-C", root, ...args]);
    if (!allowFailure && result.exitCode !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`);
    return result;
  };
  try {
    await runner.run("git", ["init", "-b", "main", root]);
    const recovery = new GitOperationRecoveryService(runner);
    const fixture: RepoFixture = {
      path: root,
      service: new GitIntegrationService(runner, recovery),
      gitService: new GitService(runner, recovery),
      run,
      branch: async (name) => { await run(["branch", name]); },
      checkout: async (name) => { await run(["checkout", name]); },
      commit: async (file, contents, message) => {
        await fs.writeFile(path.join(root, file), contents);
        await run(["add", "--", file]);
        await run(["commit", "-m", message]);
        return (await run(["rev-parse", "HEAD"])).stdout.trim();
      },
      oid: async (ref) => (await run(["rev-parse", ref])).stdout.trim()
    };
    await fixture.commit("README.md", "base\n", "initial");
    await callback(fixture);
  } finally {
    await fs.rm(root, TEMP_DIRECTORY_REMOVE_OPTIONS);
  }
}

async function ready(repo: RepoFixture, request: GitIntegrationPreviewRequest): Promise<GitIntegrationPreview> {
  const result = await repo.service.preview(request);
  expect(result.outcome).toBe("ready");
  expect(result.preview).not.toBeNull();
  return result.preview!;
}

async function withConflictRepo(
  kind: "merge" | "cherry-pick" | "rebase",
  callback: (repo: RepoFixture, request: GitIntegrationPreviewRequest) => Promise<void>
): Promise<void> {
  await withRepo(async (repo) => {
    await repo.commit("conflict.txt", "base\n", "base conflict");
    await repo.branch("topic");
    await repo.checkout("topic");
    const topicOid = await repo.commit("conflict.txt", "topic\n", "topic conflict");
    await repo.checkout("main");
    await repo.commit("conflict.txt", "main\n", "main conflict");
    if (kind === "rebase") await repo.checkout("topic");
    const request: GitIntegrationPreviewRequest = kind === "merge"
      ? { kind, repoPath: repo.path, source: { kind: "local", name: "topic" } }
      : kind === "rebase"
        ? { kind, repoPath: repo.path, newBase: { kind: "local", name: "main" } }
        : { kind, repoPath: repo.path, commitOids: [topicOid] };
    await callback(repo, request);
  });
}
