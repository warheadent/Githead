import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { planRemoteBranchDeletion } from "./gitPushPlan";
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

interface Fixture {
  repo: string;
  base: string;
  git: (...args: string[]) => string;
}

// Remote-tracking short names are derived in JS instead of Git's costly
// %(refname:short). They must still match Git's disambiguation, because they
// are compared with `@{upstream}` and used as start points.
describe("remote branch listing with real Git", () => {
  const service = new GitService(new NodeProcessRunner());
  const directories: string[] = [];

  afterEach(async () => {
    await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  });

  // Each test builds its own repository so results do not depend on test order.
  async function createFixture(): Promise<Fixture> {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-remote-branches-"));
    directories.push(directory);
    const repo = path.join(directory, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo], { env: gitEnv });
    const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv }).trim();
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
    // Ambiguous at both levels: strict mode falls back to the full ref name.
    git("update-ref", "refs/heads/origin/shadow-both", base);
    git("update-ref", "refs/tags/remotes/origin/shadow-both", base);
    // A local origin/main at HEAD would shadow the default branch in `origin/main..HEAD`.
    git("update-ref", "refs/heads/origin/main", head);
    return { repo, base, git };
  }

  async function createPushFixture() {
    const fixture = await createFixture();
    const { git, repo } = fixture;
    const remote = path.join(path.dirname(repo), "fork.git");
    git("init", "-q", "--bare", "-b", "main", remote);
    git("remote", "set-url", "team/fork", remote);
    git("branch", "topic");
    git("tag", "topic");
    git("push", "-q", "team/fork", "main", "refs/heads/topic", "refs/tags/topic", "HEAD:refs/heads/feature/plain");
    git("remote", "set-head", "team/fork", "main");
    return { ...fixture, remote, request: { repoPath: repo, remoteName: "team/fork", branchNames: ["feature/plain", "topic"] } };
  }

  it("deletes only the selected remote heads and preserves local branches, tags and other remotes", async () => {
    const { git, remote, request } = await createPushFixture();
    const result = await service.deleteRemoteBranches(request);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(git("-C", remote, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main\nrefs/tags/topic");
    expect(git("rev-parse", "refs/heads/topic")).toBe(git("rev-parse", "HEAD"));
    expect(git("branch", "-r")).toContain("origin/feature/plain");
    expect(git("branch", "-r")).not.toContain("team/fork/topic");
  });

  it("does not treat a nested remote's branches as fetched on its parent", async () => {
    const { git, remote, request } = await createPushFixture();
    git("config", "remote.team.url", remote);
    const result = await service.deleteRemoteBranches({ ...request, remoteName: "team", branchNames: ["fork/topic"] });
    expect(result.stderr).toContain("only fetched branches");
  });

  it("refuses oversized Windows commands instead of splitting an atomic deletion", () => {
    const names = Array.from({ length: 300 }, (_, index) => `feature/issue-${index}`);
    const tips = new Map(names.map((name) => [name, "a".repeat(40)]));
    expect(planRemoteBranchDeletion("C:/repo", "origin", names, tips, "win32")).toMatchObject({ error: expect.stringContaining("Select fewer branches") });
    expect(planRemoteBranchDeletion("C:/repo", "origin", names.slice(0, 10), tips, "win32")).toHaveProperty("args");
  });

  it("keeps the whole selection if a remote tip moved since fetch", async () => {
    const { git, remote, request, base } = await createPushFixture();
    git("-C", remote, "update-ref", "refs/heads/topic", base);
    const result = await service.deleteRemoteBranches(request);
    expect(result.exitCode).not.toBe(0);
    expect(git("-C", remote, "rev-parse", "refs/heads/topic")).toBe(base);
    expect(git("-C", remote, "rev-parse", "refs/heads/feature/plain")).toBe(git("rev-parse", "HEAD"));
  });

  it("refuses unknown remotes, unfetched names, symbolic refs, default branches and multiple push targets", async () => {
    const { git, remote, request } = await createPushFixture();
    expect((await service.deleteRemoteBranches({ ...request, remoteName: remote })).exitCode).not.toBe(0);
    for (const branch of ["missing", "HEAD", "main", "topic:refs/tags/topic", ""]) {
      expect((await service.deleteRemoteBranches({ ...request, branchNames: ["topic", branch] })).exitCode).not.toBe(0);
    }
    git("remote", "set-url", "--add", "--push", "team/fork", remote);
    git("remote", "set-url", "--add", "--push", "team/fork", remote + ".other");
    expect((await service.deleteRemoteBranches(request)).exitCode).not.toBe(0);
    expect(git("-C", remote, "rev-parse", "refs/heads/topic")).toBe(git("rev-parse", "HEAD"));
  });

  function gitShortNames({ git }: Fixture): string[] {
    return git("for-each-ref", "--format=%(refname:short)%09%(symref)", "refs/remotes")
      .split("\n")
      .filter((line) => line && !line.split("\t")[1])
      .map((line) => line.split("\t")[0]!)
      .sort((left, right) => left.localeCompare(right));
  }

  it("matches Git's disambiguated short names", async () => {
    const fixture = await createFixture();
    const { git, repo } = fixture;
    git("branch", "-q", "--set-upstream-to=refs/remotes/origin/shadow-head", "main");

    const metadata = await service.getRepoMetadata({ repoPath: repo, generation: 1 });

    expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(gitShortNames(fixture));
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
    // The default branch keeps the plain name that commit decorations use,
    // while the ahead count still measures against the remote-tracking ref.
    expect(metadata.defaultRemoteBranch).toEqual({ name: "origin/main", remote: "origin", branch: "main" });
    expect(metadata.commitsAheadOfDefaultBranch).toBe(2);
  });

  it("follows core.warnAmbiguousRefs=false like Git", async () => {
    const fixture = await createFixture();
    const { git, repo } = fixture;
    git("config", "core.warnAmbiguousRefs", "false");
    git("branch", "-q", "--set-upstream-to=refs/remotes/origin/shadow-both", "main");

    const metadata = await service.getRepoMetadata({ repoPath: repo, generation: 1 });

    expect(metadata.remoteBranches.map((branch) => branch.name)).toEqual(gitShortNames(fixture));
    expect(metadata.remoteBranches.map((branch) => branch.name)).toContain("remotes/origin/shadow-both");
    expect(metadata.upstream).toBe("remotes/origin/shadow-both");
    expect(metadata.remoteBranches.some((branch) => branch.name === metadata.upstream)).toBe(true);
  });

  it("sets an upstream and checks out a remote branch by its disambiguated name", async () => {
    const { git, repo, base } = await createFixture();
    const remoteBranch = "remotes/origin/shadow-head";

    const upstreamResult = await service.setBranchUpstream({ repoPath: repo, branchName: "main", upstream: remoteBranch });
    expect(upstreamResult.exitCode).toBe(0);
    expect(git("rev-parse", "--symbolic-full-name", "main@{upstream}")).toBe("refs/remotes/origin/shadow-head");

    const checkoutResult = await service.checkoutRemoteBranch({ repoPath: repo, branchName: "shadow-head", remoteBranch });
    expect(checkoutResult.exitCode).toBe(0);
    expect(git("branch", "--show-current")).toBe("shadow-head");
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(git("rev-parse", "--symbolic-full-name", "shadow-head@{upstream}")).toBe("refs/remotes/origin/shadow-head");

    // Checking out again finds the existing branch through its upstream abbreviation.
    git("switch", "-q", "main");
    const repeatResult = await service.checkoutRemoteBranch({ repoPath: repo, branchName: "shadow-head", remoteBranch });
    expect(repeatResult.exitCode).toBe(0);
    expect(git("branch", "--show-current")).toBe("shadow-head");
  });
});
