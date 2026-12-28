import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };

describe("push commit count with real Git", () => {
  it("counts the commits a push would add to an existing or new remote branch", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-push-count-"));
    const remote = path.join(directory, "remote.git");
    const repo = path.join(directory, "repo");
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv }).trim();
    const commit = (message: string) => git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "-q", "--allow-empty", "-m", message);
    const service = new GitService(new NodeProcessRunner());
    const count = (destinationBranch: string | null, remoteName = "origin") =>
      service.getPushCommitCount({ repoPath: repo, remoteName, destinationBranch });
    try {
      execFileSync("git", ["init", "-q", "--bare", remote], { env: gitEnv });
      execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
      git("remote", "add", "origin", remote);
      git("remote", "add", "empty", remote);
      await expect(count(null), "unborn branch").resolves.toBeNull();

      commit("base");
      git("push", "-q", "origin", "main", "main:release/next");
      await expect(count("release/next")).resolves.toEqual({ ahead: 0, behind: 0 });

      git("checkout", "-q", "-b", "other");
      commit("release only");
      git("push", "-q", "origin", "other:release/next");
      git("checkout", "-q", "main");
      commit("local 1");
      git("push", "-q", "origin", "main");
      commit("local 2");
      // A local branch with the same name as the remote-tracking ref must not be compared instead.
      git("branch", "origin/release/next");

      await expect(count("release/next"), "diverged").resolves.toEqual({ ahead: 2, behind: 1 });
      await expect(count("main")).resolves.toEqual({ ahead: 1, behind: 0 });
      await expect(count(null), "new branch").resolves.toEqual({ ahead: 1, behind: 0 });
      await expect(count(null, "empty"), "remote with no fetched branches").resolves.toEqual({ ahead: 3, behind: 0 });
      await expect(count("missing")).resolves.toBeNull();
      await expect(count("main", "missing")).resolves.toBeNull();
    } finally {
      await fs.rm(directory, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  }, 30_000);
});
