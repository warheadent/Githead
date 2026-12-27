import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { fixture, git, removeQuickCommitRepositories, roots } from "./quickCommitTestHarness";

afterEach(removeQuickCommitRepositories);

describe("generated Quick Commit with filters and push", { timeout: 30_000 }, () => {
  // Logs each clean-filter run, standing in for Git LFS, which hashes and copies every file it cleans.
  async function filteredAssetsFixture() {
    const f = await fixture();
    const log = path.join(f.repoPath, ".git", "clean.log");
    const filter = path.join(f.repoPath, ".git", "clean.sh");
    await fs.writeFile(filter, `#!/bin/sh\necho "$1" >> '${log}'\ncat\n`, { mode: 0o755 });
    await git(f.repoPath, ["config", "filter.counted.clean", `'${filter}' %f`]);
    await git(f.repoPath, ["config", "filter.counted.required", "true"]);
    await fs.writeFile(path.join(f.repoPath, ".gitattributes"), "*.bin filter=counted\n");
    // Old timestamps keep Git's racy-clean check from re-reading the files.
    const write = async (name: string, text: string, secondsAgo: number) => {
      const past = new Date(Date.now() - secondsAgo * 1000);
      await fs.writeFile(path.join(f.repoPath, name), text);
      await fs.utimes(path.join(f.repoPath, name), past, past);
    };
    // c.bin stays unchanged and must never be filtered again.
    for (const asset of ["a.bin", "b.bin", "c.bin"]) await write(asset, `v1 ${asset}\n`, 120);
    await git(f.repoPath, ["add", ".gitattributes", "a.bin", "b.bin", "c.bin"]);
    await git(f.repoPath, ["commit", "-m", "Add assets"]);
    for (const asset of ["a.bin", "b.bin"]) await write(asset, `v2 ${asset}\n`, 60);
    await fs.rm(log);
    const filtered = async () => (await fs.readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).sort();
    return { ...f, filtered, assets: ["a.bin", "b.bin"] };
  }

  it("runs each selected file's clean filter once and leaves committed files clean", async () => {
    const f = await filteredAssetsFixture();
    let beforeGenerate: string[] = [];
    f.generate.mockImplementation(async (_request, diff) => {
      beforeGenerate = await f.filtered();
      expect(diff).toContain("v2 a.bin");
      expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update assets", stderr: "" };
    });

    const result = await f.service.generateAndCommit({ ...f.request, paths: f.assets }, f.controller.signal);

    expect(result.exitCode, result.stderr).toBe(0);
    // One run per file from the initial status read and one from staging.
    expect(beforeGenerate).toEqual(["a.bin", "a.bin", "b.bin", "b.bin"]);
    expect(await f.filtered()).toEqual(beforeGenerate);
    expect(await git(f.repoPath, ["show", "HEAD:b.bin"])).toBe("v2 b.bin");
    // The real index adopted the snapshot's stat data, so status does not filter again.
    expect(await git(f.repoPath, ["status", "--porcelain"])).toBe("M selected.txt\n?? other.txt");
    expect(await f.filtered()).toEqual(beforeGenerate);
  });

  it("does not filter unselected files when committing a staged selection", async () => {
    const f = await filteredAssetsFixture();
    await git(f.repoPath, ["add", ...f.assets]);
    const staged = await f.filtered();
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged", paths: ["a.bin"] }, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    // Only b.bin, staged but not selected, returns to its HEAD version in the commit index.
    expect(await f.filtered()).toEqual([...staged, "b.bin"].sort());
    expect(await git(f.repoPath, ["show", "--format=", "--name-only", "HEAD"])).toBe("a.bin");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("b.bin");
  });

  describe("with push", () => {
    const pushOptions = { tagPushBehavior: "none" as const };

    async function pushFixture() {
      const f = await fixture();
      const remote = await fs.mkdtemp(path.join(os.tmpdir(), "githead-quick-commit-remote-"));
      roots.push(remote);
      await git(remote, ["init", "--bare"]);
      await git(f.repoPath, ["remote", "add", "origin", remote]);
      await git(f.repoPath, ["push", "--set-upstream", "origin", "HEAD"]);
      const branch = await git(f.repoPath, ["branch", "--show-current"]);
      const run = (side: "staged" | "unstaged", phases: string[] = []) => f.service.generateAndCommit(
        { ...f.request, side, push: true }, f.controller.signal, undefined, 0, (phase) => phases.push(phase), undefined, pushOptions
      );
      return { ...f, remote, branch, run };
    }

    /** Publishes a commit from elsewhere, so the local branch is behind the remote. */
    async function advanceRemote(remote: string, branch: string): Promise<void> {
      const tree = await git(remote, ["rev-parse", `${branch}^{tree}`]);
      const commit = await git(remote, ["-c", "user.name=Other", "-c", "user.email=other@example.test", "commit-tree", tree, "-p", branch, "-m", "Remote advance"]);
      await git(remote, ["update-ref", `refs/heads/${branch}`, commit]);
    }

    it.each(["staged", "unstaged"] as const)("commits and pushes only the %s selection", async (side) => {
      const f = await pushFixture();
      await git(f.repoPath, ["add", side === "staged" ? "." : "other.txt"]);
      const phases: string[] = [];
      const result = await f.run(side, phases);
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.commitAndPush?.outcome).toBe("pushed");
      expect(phases).toEqual(["generating", "committing", "pushing"]);
      expect(await git(f.remote, ["show", "--format=%s", "--name-only", f.branch])).toBe("Update selected file\n\nselected.txt");
      expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
    });

    it("creates no commit and keeps the message when the remote is ahead", async () => {
      const f = await pushFixture();
      await advanceRemote(f.remote, f.branch);
      const head = await git(f.repoPath, ["rev-parse", "HEAD"]);
      const phases: string[] = [];
      const result = await f.run("unstaged", phases);
      expect(result.exitCode).not.toBe(0);
      expect(result.commitAndPush).toMatchObject({ outcome: "remote-ahead", commitCreated: false });
      expect(result.generatedMessage).toBe("Update selected file");
      expect(phases).not.toContain("pushing");
      expect(await git(f.repoPath, ["rev-parse", "HEAD"])).toBe(head);
      expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
    });

    // Good test: caught a branch check that always failed Quick Commit.
    it("does not commit or push another branch checked out during generation", async () => {
      const f = await pushFixture();
      await git(f.repoPath, ["branch", "other"]);
      await git(f.repoPath, ["push", "--set-upstream", "origin", "other"]);
      const head = await git(f.repoPath, ["rev-parse", "HEAD"]);
      f.generate.mockImplementation(async () => {
        await git(f.repoPath, ["switch", "other"]);
        return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
      });
      const result = await f.run("unstaged");
      expect(result.commitAndPush).toMatchObject({ commitCreated: false, stderr: "The current branch changed. No commit was created." });
      expect(await git(f.repoPath, ["rev-parse", "other"])).toBe(head);
      expect(await git(f.remote, ["rev-parse", "other"])).toBe(head);
    });

    it("offers undo when the remote advances between the commit and the push", async () => {
      const f = await pushFixture();
      const previousHead = await git(f.repoPath, ["rev-parse", "HEAD"]);
      const hook = path.join(f.repoPath, ".git", "hooks", "post-commit");
      await fs.mkdir(path.dirname(hook), { recursive: true });
      const remote = f.remote.replaceAll("\\", "/");
      await fs.writeFile(hook, `#!/bin/sh
unset GIT_DIR GIT_INDEX_FILE GIT_WORK_TREE
cd "${remote}" || exit 1
commit=$(git -c user.name=Other -c user.email=other@example.test commit-tree "${f.branch}^{tree}" -p "${f.branch}" -m "Remote advance")
git update-ref "refs/heads/${f.branch}" "$commit"
`, { mode: 0o755 });
      const result = await f.run("unstaged");
      expect(result.commitAndPush).toMatchObject({ outcome: "push-failed", commitCreated: true, canUndoCommit: true, previousHeadOid: previousHead });
      expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Update selected file");
    });
  });
});
