import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { CountingRunner, createRepositories, readBareHead, readHead, removeCommitRepositories, runGit, runner, stagedPaths, stageLocalChange, writeAndCommit } from "./commitAndPushTestHarness";
import { GitService, type GitPushExecutionOptions } from "./gitService";

afterEach(removeCommitRepositories);

describe("GitService commit and push after a passed check", { timeout: 30_000 }, () => {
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
});
