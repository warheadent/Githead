import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import type { GitIntegrationPreviewRequest, GitOperationResult } from "../shared/types";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { runCoordinatedRepositoryOperation } from "./coordinatedRepositoryOperation";
import { GitService } from "./gitService";
import { LOCAL_OPERATION_TIMEOUT_MS } from "./operationTimeouts";
import { DEFAULT_PROCESS_TIMEOUT_MS, NodeProcessRunner, type ProcessRunner } from "./processRunner";
import { RepositoryOperationCoordinator } from "./repositoryOperationCoordinator";

// Deadlines for `git commit` run at 1/40 speed: the 60 second default becomes
// 1.5 seconds and the 10 minute local limit becomes 15 seconds.
const TIME_SCALE = 40;
const HOOK_SECONDS = 3;

describe("Git operations that run hooks", { timeout: 30_000 }, () => {
  const node = new NodeProcessRunner();
  const calls: Array<{ args: string[]; timeoutMs: number | undefined }> = [];
  const runner = new CancellableProcessRunner({
    run: (command, args, options) => {
      calls.push({ args: args.slice(2), timeoutMs: options?.timeoutMs });
      return node.run(command, args, args[2] === "commit"
        ? { ...options, timeoutMs: (options?.timeoutMs ?? DEFAULT_PROCESS_TIMEOUT_MS) / TIME_SCALE }
        : options);
    }
  } satisfies ProcessRunner);
  const service = new GitService(runner);
  let repo: string;

  const git = async (...args: string[]): Promise<string> => {
    const result = await node.run("git", ["-C", repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };
  const commitFile = async (name: string, text: string, message: string): Promise<void> => {
    await fs.writeFile(path.join(repo, name), text);
    await git("add", ".");
    await git("commit", "-m", message);
  };
  const stageWithSlowHook = async (): Promise<void> => {
    await fs.writeFile(path.join(repo, "file.txt"), "staged\n");
    await git("add", ".");
    await fs.writeFile(
      path.join(repo, ".git", "hooks", "pre-commit"),
      `#!/bin/sh\necho started > .git/hook-started\nsleep ${HOOK_SECONDS}\necho finished > .git/hook-finished\n`,
      { mode: 0o755 }
    );
  };
  const exists = (name: string): Promise<boolean> => fs.access(path.join(repo, ".git", name)).then(() => true, () => false);

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-hook-timeout-"));
    await git("init", "-b", "main");
    await commitFile("file.txt", "one\n", "First");
    await commitFile("file.txt", "two\n", "Second");
  });
  afterEach(async () => { await fs.rm(repo, { recursive: true, force: true, maxRetries: 3 }); });

  it("commits when a hook outlasts the default process deadline", async () => {
    await stageWithSlowHook();
    const result = await service.commitChanges({ repoPath: repo, message: "Slow hook" });
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await exists("hook-finished")).toBe(true);
    expect(await git("log", "-1", "--format=%s")).toBe("Slow hook");
  });

  it("stops the commit and its hook when the operation is cancelled", async () => {
    await stageWithSlowHook();
    const coordinator = new RepositoryOperationCoordinator();
    const commit = runCoordinatedRepositoryOperation(
      coordinator,
      runner,
      { operationId: "commit", ownerId: "window", repoPath: repo, timeoutMs: LOCAL_OPERATION_TIMEOUT_MS },
      () => service.commitChanges({ repoPath: repo, message: "Cancelled" }),
      () => { throw new Error("busy"); }
    );
    const cancelled = expect(commit).rejects.toMatchObject({ name: "AbortError" });
    await expect.poll(() => exists("hook-started"), { timeout: 10_000 }).toBe(true);
    expect(coordinator.cancel("commit", "window")).toEqual({ accepted: true, state: "cancelling" });
    await cancelled;

    // Outlast the hook, so one that survived the cancellation would finish.
    await new Promise((resolve) => setTimeout(resolve, HOOK_SECONDS * 1_000));
    expect(await exists("hook-finished")).toBe(false);
    expect(await git("log", "-1", "--format=%s")).toBe("Second");
    expect(await git("diff", "--cached", "--name-only")).toBe("file.txt");
  });

  const integrate = async (request: GitIntegrationPreviewRequest): Promise<GitOperationResult> => {
    const { preview } = await service.getIntegrationPreview(request);
    const expectedSnapshotId = preview!.snapshotId;
    if (request.kind === "merge") return service.runIntegration({ ...request, mode: "no-ff", expectedSnapshotId });
    if (request.kind === "rebase") return service.runIntegration({ ...request, preserveMerges: false, expectedSnapshotId });
    return service.runIntegration({ ...request, noCommit: false, expectedSnapshotId });
  };
  const diverge = async (file: string): Promise<void> => {
    await git("switch", "-c", "side");
    await commitFile(file, "side\n", "Side");
    await git("switch", "main");
    await commitFile("main.txt", "main\n", "Main");
    if (file === "file.txt") await commitFile(file, "main\n", "Conflict");
  };
  const stash = async (): Promise<void> => {
    await fs.writeFile(path.join(repo, "file.txt"), "stashed\n");
    await git("stash", "push");
  };
  const amend = async (): Promise<GitOperationResult> => {
    const { preview } = await service.getAmendPreview({ repoPath: repo, source: "history", mode: "message-only" });
    return service.amendLastCommit({
      repoPath: repo, source: "history", mode: "message-only", message: "Amended", expectedSnapshotId: preview!.snapshotId
    });
  };

  const operations: Array<[name: string, command: string, run: () => Promise<GitOperationResult>]> = [
    ["stash push", "stash push", async () => {
      await fs.writeFile(path.join(repo, "file.txt"), "stashed\n");
      return service.createStash({ repoPath: repo, message: "", scope: "all", paths: [], includeUntracked: false, keepIndex: false });
    }],
    ["stash pop", "stash pop", async () => { await stash(); return service.popStash({ repoPath: repo, stashRef: "stash@{0}" }); }],
    ["stash branch", "stash branch", async () => {
      await stash();
      return service.createBranchFromStash({ repoPath: repo, stashRef: "stash@{0}", branchName: "from-stash" });
    }],
    ["reset", "reset --hard", async () => service.resetBranchToCommit({ repoPath: repo, hash: await git("rev-parse", "HEAD~1"), mode: "hard" })],
    ["undo commit", "reset --soft", async () => service.undoCommitAndKeepStaged({
      repoPath: repo, branchName: "main", expectedHeadOid: await git("rev-parse", "HEAD"), previousHeadOid: await git("rev-parse", "HEAD~1")
    })],
    ["revert, applying", "revert --no-commit", async () => service.revertCommit({ repoPath: repo, hash: await git("rev-parse", "HEAD") })],
    ["revert, committing", "commit --message", async () => service.revertCommit({ repoPath: repo, hash: await git("rev-parse", "HEAD") })],
    ["amend", "commit --amend", amend],
    ["restore an amended commit", "reset --soft", async () => {
      await amend();
      const { preview } = await service.getAmendPreview({ repoPath: repo, source: "history" });
      const point = preview!.recoveryPoints[0]!;
      return service.restoreAmendRecovery({ repoPath: repo, recoveryRef: point.ref, expectedRestoreToken: point.restoreToken });
    }],
    ["merge", "merge --no-edit", async () => {
      await diverge("side.txt");
      return integrate({ kind: "merge", repoPath: repo, source: { kind: "local", name: "side" } });
    }],
    ["rebase", "rebase", async () => {
      await diverge("side.txt");
      return integrate({ kind: "rebase", repoPath: repo, newBase: { kind: "local", name: "side" } });
    }],
    ["cherry-pick", "cherry-pick", async () => {
      await diverge("side.txt");
      return integrate({ kind: "cherry-pick", repoPath: repo, commitOids: [await git("rev-parse", "side")] });
    }],
    ["continue a merge", "-c core.editor=true merge --continue", async () => {
      await diverge("file.txt");
      await git("merge", "side").catch(() => undefined);
      await fs.writeFile(path.join(repo, "file.txt"), "resolved\n");
      await git("add", ".");
      const state = await service.getRepositoryOperationState(repo);
      return service.resolveRepositoryOperation({
        repoPath: repo, expectedKind: state!.kind, expectedStateId: state!.stateId, action: "continue"
      });
    }]
  ];

  it.each(operations)("gives %s the local operation limit", async (_name, command, run) => {
    calls.length = 0;
    const result = await run();
    expect(result.exitCode, result.stderr).toBe(0);
    const matching = calls.filter(({ args }) => `${args.join(" ")} `.startsWith(`${command} `));
    expect(matching.map(({ timeoutMs }) => timeoutMs)).toEqual([LOCAL_OPERATION_TIMEOUT_MS]);
  });
});
