import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { NodeProcessRunner } from "./processRunner";
import { GitService } from "./gitService";
import { findMainWorktreePath } from "./mainWorktree";
import { RepositoryAnalyticsSettingsService } from "./repositoryAnalyticsSettingsService";
import { RepositorySyncSettingsService } from "./repositorySyncSettingsService";
import { RepoTrustService } from "./repoTrustService";

const execute = promisify(execFile);
const git = (cwd: string, ...args: string[]) => execute("git", ["-C", cwd, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);

let dir: string;
let main: string;
let linked: string;
let userData: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "githead-main-worktree-")));
  main = path.join(dir, "Repo");
  linked = path.join(dir, "worktrees", "t3-0fd5f42d");
  userData = path.join(dir, "user-data");
  await Promise.all([main, userData, path.dirname(linked)].map((folder) => fs.mkdir(folder)));
  await git(main, "init", "-q", "-b", "main");
  await git(main, "commit", "-q", "--allow-empty", "-m", "Initial");
  await git(main, "worktree", "add", "-q", "-b", "feature", linked);
});

afterEach(() => fs.rm(dir, { recursive: true, force: true }));

describe("findMainWorktreePath", () => {
  it("finds the main checkout of a linked worktree only", async () => {
    expect(await findMainWorktreePath(linked)).toBe(main);
    expect(await findMainWorktreePath(main)).toBeNull();
    expect(await findMainWorktreePath(path.join(dir, "missing"))).toBeNull();
  });

  it("returns null for a worktree of a bare repository", async () => {
    const bare = path.join(dir, "bare.git");
    const bareLinked = path.join(dir, "bare-linked");
    await git(dir, "clone", "-q", "--bare", main, bare);
    await git(bare, "worktree", "add", "-q", bareLinked, "main");
    expect(await findMainWorktreePath(bareLinked)).toBeNull();

    const hiddenBare = path.join(dir, "project", ".git");
    const hiddenLinked = path.join(dir, "project", "linked");
    await git(dir, "clone", "-q", "--bare", main, hiddenBare);
    await git(hiddenBare, "worktree", "add", "-q", hiddenLinked, "main");
    expect(await findMainWorktreePath(hiddenLinked)).toBeNull();
    // Per-worktree configuration moves core.bare to another file.
    await git(hiddenLinked, "sparse-checkout", "set", "folder");
    expect(await findMainWorktreePath(hiddenLinked)).toBeNull();
  });
});

describe("worktree trust", () => {
  it("trusts a linked worktree through its main checkout, but not the reverse", async () => {
    const trust = new RepoTrustService(userData);
    await trust.trustRepo(linked);
    expect(await trust.isTrusted(linked)).toBe(true);
    expect(await trust.isTrusted(main)).toBe(false);

    const sibling = path.join(dir, "worktrees", "sibling");
    await git(main, "worktree", "add", "-q", "-b", "sibling", sibling);
    expect(await trust.isTrusted(sibling)).toBe(false);
    await trust.trustRepo(main);
    expect(await trust.isTrusted(sibling)).toBe(true);
  });

  it("does not trust a folder that only claims to be a worktree of a trusted repository", async () => {
    const trust = new RepoTrustService(userData);
    await trust.trustRepo(main);
    const evil = path.join(dir, "evil");
    await fs.mkdir(evil);

    // Reuses the record of a real worktree.
    await fs.copyFile(path.join(linked, ".git"), path.join(evil, ".git"));
    expect(await trust.isTrusted(evil)).toBe(false);

    // Brings its own record that names the trusted repository as the shared directory.
    const record = path.join(evil, "record", "worktrees", "evil");
    await fs.mkdir(record, { recursive: true });
    await fs.writeFile(path.join(record, "commondir"), `${path.join(main, ".git")}\n`);
    await fs.writeFile(path.join(record, "gitdir"), `${path.join(evil, ".git")}\n`);
    await fs.writeFile(path.join(evil, ".git"), `gitdir: ${record}\n`);
    expect(await trust.isTrusted(evil)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("does not follow a .git symlink to a real worktree", async () => {
    const trust = new RepoTrustService(userData);
    await trust.trustRepo(main);
    const evil = path.join(dir, "evil");
    await fs.mkdir(evil);
    await fs.symlink(path.join(linked, ".git"), path.join(evil, ".git"));
    expect(await trust.isTrusted(evil)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("resolves a .git pointer through symlinks like Git does", async () => {
    const trust = new RepoTrustService(userData);
    await trust.trustRepo(main);
    // The folder of a registered worktree is replaced by one that brings its own repository.
    const name = path.basename(linked);
    await fs.rm(linked, { recursive: true });
    const own = path.join(linked, "Repo");
    await fs.mkdir(path.join(linked, "real", "sub", "deep"), { recursive: true });
    await fs.mkdir(path.join(own, ".git", "worktrees", name), { recursive: true });
    await fs.symlink(path.join("real", "sub", "deep"), path.join(linked, "link"));
    // As text this leads to the trusted repository, and through the link to a folder inside this one.
    const pointer = `${linked}/link/../../../Repo/.git/worktrees/${name}`;
    expect(path.resolve(pointer)).toBe(path.join(main, ".git", "worktrees", name));
    await fs.writeFile(path.join(linked, ".git"), `gitdir: ${pointer}\n`);
    expect(await fs.realpath(pointer)).toBe(path.join(own, ".git", "worktrees", name));
    expect(await trust.isTrusted(linked)).toBe(false);
  });

  it.skipIf(process.platform !== "linux")("rejects a .git pointer whose bytes are not the path that its text names", async () => {
    const trust = new RepoTrustService(userData);
    await trust.trustRepo(main);
    const record = path.join(main, ".git", "worktrees", path.basename(linked));
    // Decoding turns the invalid byte into U+FFFD, which names this link instead of the one Git opens.
    await fs.symlink(record, path.join(linked, "x\uFFFD"));
    await fs.writeFile(path.join(linked, ".git"), Buffer.concat([Buffer.from(`gitdir: ${linked}/x`), Buffer.from([0xff, 0x0a])]));
    expect(await trust.isTrusted(linked)).toBe(false);
  });
});

describe("worktree settings", () => {
  it("shares auto-fetch settings between a repository's worktrees", async () => {
    const service = new RepositorySyncSettingsService(userData);
    await service.saveSettings({ repoPath: linked, enabled: true, autoFetchIntervalMinutes: 25 });
    expect(await service.getSettings(main)).toEqual({ repoPath: main, enabled: true, autoFetchIntervalMinutes: 25 });
    await service.saveSettings({ repoPath: main, enabled: false, autoFetchIntervalMinutes: 25 });
    expect(await service.getSettings(linked)).toMatchObject({ repoPath: linked, enabled: false });
  });

  it("turns auto-fetch off in a worktree that has its own older entry", async () => {
    const file = path.join(userData, "repository-sync-settings.json");
    await fs.writeFile(file, JSON.stringify({ version: 1, repositories: [{ repoPath: linked, enabled: true, autoFetchIntervalMinutes: 7 }] }));
    const service = new RepositorySyncSettingsService(userData);
    await service.saveSettings({ repoPath: main, enabled: false, autoFetchIntervalMinutes: 10 });
    expect(await service.getSettings(linked)).toMatchObject({ enabled: false });
  });

  it("keeps settings that were saved for one worktree until they are saved again", async () => {
    const file = path.join(userData, "repository-sync-settings.json");
    await fs.writeFile(file, JSON.stringify({ version: 1, repositories: [{ repoPath: linked, enabled: true, autoFetchIntervalMinutes: 7 }] }));
    const service = new RepositorySyncSettingsService(userData);
    expect(await service.getSettings(linked)).toMatchObject({ enabled: true, autoFetchIntervalMinutes: 7 });
    await service.saveSettings({ repoPath: linked, enabled: false, autoFetchIntervalMinutes: 7 });
    expect(await service.getSettings(linked)).toMatchObject({ enabled: false });
  });

  it("shares analytics exclusions between a repository's worktrees", async () => {
    const service = new RepositoryAnalyticsSettingsService(userData);
    await service.saveSettings({ repoPath: main, excludedPaths: ["vendor/**"] });
    expect(await service.getSettings(linked)).toEqual({ repoPath: linked, excludedPaths: ["vendor/**"] });
  });
});

describe("GitService with linked worktrees", () => {
  it("reports the main checkout of a worktree and that a deleted worktree's folder is missing", async () => {
    const service = new GitService(new NodeProcessRunner());
    await expect(service.getRepoIdentity({ repoPath: linked, generation: 1 })).resolves.toMatchObject({ isValid: true, branch: "feature", mainWorktreePath: main });
    expect(await service.getRepoIdentity({ repoPath: main, generation: 1 })).not.toHaveProperty("mainWorktreePath");

    await fs.rm(linked, { recursive: true });
    await expect(service.getRepoIdentity({ repoPath: linked, generation: 1 })).resolves.toMatchObject({ isValid: false, folderMissing: true });
    // A folder that exists but is not a repository is not reported as missing.
    expect(await service.getRepoIdentity({ repoPath: userData, generation: 1 })).not.toHaveProperty("folderMissing");
  });

  it("does not offer to clear a worktree that only lost its .git file", async () => {
    const service = new GitService(new NodeProcessRunner());
    await fs.rm(path.join(linked, ".git"));
    await expect(service.checkWorktreeRemoval({ repoPath: main, worktreePath: linked })).resolves.toMatchObject({
      canRemove: false, canForceRemove: false, reason: expect.stringContaining("The folder still exists")
    });
  });

  it("does not delete a folder when the user confirmed clearing a missing one", async () => {
    const service = new GitService(new NodeProcessRunner());
    await expect(service.removeWorktree({ repoPath: main, worktreePath: linked, recordOnly: true })).resolves.toMatchObject({ exitCode: -1, stderr: expect.stringContaining("exists again") });
    await fs.stat(linked);
  });

  it("reports the missing folder of a locked worktree", async () => {
    const service = new GitService(new NodeProcessRunner());
    await git(main, "worktree", "lock", linked);
    expect((await service.getWorktrees(main)).worktrees[1]).not.toHaveProperty("folderMissing");
    await fs.rm(linked, { recursive: true });
    expect((await service.getWorktrees(main)).worktrees[1]).toMatchObject({ locked: true, prunable: false, folderMissing: true });
    await expect(service.checkWorktreeRemoval({ repoPath: main, worktreePath: linked })).resolves.toMatchObject({ canRemove: false, reason: "Worktree is locked.", folderMissing: true });
  });

  it("clears the record of a worktree whose folder was deleted, which frees its branch", async () => {
    const service = new GitService(new NodeProcessRunner());
    await fs.rm(linked, { recursive: true });
    await expect(git(main, "switch", "feature")).rejects.toThrow();

    await expect(service.checkWorktreeRemoval({ repoPath: main, worktreePath: linked })).resolves.toMatchObject({ canRemove: true, canForceRemove: false, folderMissing: true });
    await expect(service.removeWorktree({ repoPath: main, worktreePath: linked })).resolves.toMatchObject({ exitCode: 0 });
    expect((await service.getWorktrees(main)).worktrees).toHaveLength(1);
    await git(main, "switch", "-q", "feature");
  });
});
