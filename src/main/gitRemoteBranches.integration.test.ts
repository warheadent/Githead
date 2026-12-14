import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";

const gitEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_NAME: "Githead Test",
  GIT_AUTHOR_EMAIL: "githead@example.test",
  GIT_COMMITTER_NAME: "Githead Test",
  GIT_COMMITTER_EMAIL: "githead@example.test"
};

// Remote-tracking short names are derived in JS instead of Git's costly
// %(refname:short). They must still match Git's disambiguation exactly,
// because they are compared with `@{upstream}` and used as start points.
describe("remote branch listing with real Git", () => {
  let directory = "";
  let repo = "";
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv }).trim();
  const service = new GitService(new NodeProcessRunner());
  const gitShortNames = () => git("for-each-ref", "--format=%(refname:short)%09%(symref)", "refs/remotes")
    .split("\n")
    .filter((line) => line && !line.split("\t")[1])
    .map((line) => line.split("\t")[0])
    .sort((left, right) => left!.localeCompare(right!));

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-remote-branches-"));
    repo = path.join(directory, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
    git("commit", "-q", "--allow-empty", "-m", "base");
    const base = git("rev-parse", "HEAD");
    git("remote", "add", "origin", "https://example.test/repo.git");
    git("remote", "add", "team/fork", "https://example.test/fork.git");
    for (const branch of ["main", "feature/plain", "shadow-head", "shadow-tag", "shadow-namespace", "shadow-both"]) {
      git("update-ref", `refs/remotes/origin/${branch}`, base);
    }
    git("update-ref", "refs/remotes/team/fork/topic", base);
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

    git("commit", "-q", "--allow-empty", "-m", "ahead 1");
    git("commit", "-q", "--allow-empty", "-m", "ahead 2");
    const head = git("rev-parse", "HEAD");
    // A local branch, tag, and refs/<remote>/ ref that collide with remote short names.
    git("update-ref", "refs/heads/origin/shadow-head", base);
    git("update-ref", "refs/tags/origin/shadow-tag", base);
    git("update-ref", "refs/origin/shadow-namespace", base);
    // Ambiguous at both levels, so Git falls back to the full ref name.
    git("update-ref", "refs/heads/origin/shadow-both", base);
    git("update-ref", "refs/tags/remotes/origin/shadow-both", base);
    // A local origin/main at HEAD would shadow the default branch in `origin/main..HEAD`.
    git("update-ref", "refs/heads/origin/main", head);
    git("branch", "-q", "--set-upstream-to=refs/remotes/origin/shadow-head", "main");
  });

  afterAll(async () => {
    if (directory) await fs.rm(directory, { recursive: true, force: true });
  });

  for (const packed of [false, true]) {
    it(`matches Git's disambiguated short names with ${packed ? "packed" : "loose"} refs`, async () => {
      if (packed) git("pack-refs", "--all");

      const metadata = await service.getRepoMetadata({ repoPath: repo, generation: 1 });

      expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(gitShortNames());
      expect(metadata.remoteBranches.map(({ name, remote, branch }) => ({ name, remote, branch }))).toEqual([
        { name: "origin/feature/plain", remote: "origin", branch: "feature/plain" },
        { name: "refs/remotes/origin/shadow-both", remote: "origin", branch: "shadow-both" },
        { name: "remotes/origin/main", remote: "origin", branch: "main" },
        { name: "remotes/origin/shadow-head", remote: "origin", branch: "shadow-head" },
        { name: "remotes/origin/shadow-namespace", remote: "origin", branch: "shadow-namespace" },
        { name: "remotes/origin/shadow-tag", remote: "origin", branch: "shadow-tag" },
        { name: "team/fork/topic", remote: "team/fork", branch: "topic" }
      ]);
      expect(metadata.remoteBranches.every((branch) => typeof branch.lastCommitAt === "number")).toBe(true);
      // The upstream abbreviation Git reports must name one of the listed remote branches.
      expect(metadata.upstream).toBe("remotes/origin/shadow-head");
      expect(metadata.remoteBranches.some((branch) => branch.name === metadata.upstream)).toBe(true);
      expect(metadata.defaultRemoteBranch).toEqual({ name: "remotes/origin/main", remote: "origin", branch: "main" });
      expect(metadata.commitsAheadOfDefaultBranch).toBe(2);
      // Each listed name resolves to the remote-tracking ref it describes.
      for (const branch of metadata.remoteBranches) {
        expect(git("rev-parse", "--symbolic-full-name", branch.name)).toBe(`refs/remotes/${branch.remote}/${branch.branch}`);
      }
    });
  }
});
