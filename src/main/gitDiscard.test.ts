import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";

const directories: string[] = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "githead-discard-"));
  directories.push(repoPath);
  const runner = new NodeProcessRunner();
  const git = async (...args: string[]) => {
    const result = await runner.run("git", ["-C", repoPath, ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result;
  };
  await git("init");
  await git("config", "core.autocrlf", "false");
  await fs.writeFile(path.join(repoPath, "file.txt"), "original\n");
  await git("add", ".");
  await git("commit", "-m", "initial");
  await fs.writeFile(path.join(repoPath, "file.txt"), "changed\n");
  return { repoPath, git, service: new GitService(runner), request: { repoPath, paths: ["file.txt"], side: "unstaged" as const } };
}

it("discards an unchanged selected file after unrelated activity", async () => {
  const { repoPath, service, request } = await fixture();
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  await fs.writeFile(path.join(repoPath, "unrelated.txt"), "activity\n");
  expect(await service.getDiscardSnapshot(request)).toBe(expectedSnapshot);
  expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).toBe(0);
  expect(await fs.readFile(path.join(repoPath, "file.txt"), "utf8")).toBe("original\n");
});

it("refuses new edits even if the status remains modified", async () => {
  const { repoPath, service, request } = await fixture();
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  await fs.writeFile(path.join(repoPath, "file.txt"), "new edits\n");
  expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).not.toBe(0);
  expect(await fs.readFile(path.join(repoPath, "file.txt"), "utf8")).toBe("new edits\n");
});

it("detects changed binary content", async () => {
  const { repoPath, git, service, request } = await fixture();
  await fs.writeFile(path.join(repoPath, "file.txt"), Buffer.from([0, 1, 2]));
  await git("add", ".");
  await git("commit", "-m", "binary");
  await fs.writeFile(path.join(repoPath, "file.txt"), Buffer.from([0, 3, 4]));
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  await fs.writeFile(path.join(repoPath, "file.txt"), Buffer.from([0, 5, 6]));
  expect(await service.getDiscardSnapshot(request)).not.toBe(expectedSnapshot);
  expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).not.toBe(0);
});

it("checks and discards a binary file whose patch exceeds the git output limit", async () => {
  const { repoPath, git, service } = await fixture();
  // A full binary patch of 4 MB of random bytes exceeds the 8 MB process output limit.
  await fs.writeFile(path.join(repoPath, "Hero.uasset"), randomBytes(4 * 1024 * 1024));
  await git("add", "Hero.uasset");
  await git("commit", "-m", "asset");
  const original = await fs.readFile(path.join(repoPath, "Hero.uasset"));
  await fs.writeFile(path.join(repoPath, "Hero.uasset"), randomBytes(4 * 1024 * 1024));
  const request = { repoPath, paths: ["Hero.uasset"], side: "unstaged" as const };
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  expect(await service.getDiscardSnapshot(request)).toBe(expectedSnapshot);

  const edited = randomBytes(4 * 1024 * 1024);
  await fs.writeFile(path.join(repoPath, "Hero.uasset"), edited);
  expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).not.toBe(0);
  expect((await fs.readFile(path.join(repoPath, "Hero.uasset"))).equals(edited)).toBe(true);

  const currentSnapshot = await service.getDiscardSnapshot(request);
  expect((await service.revertFileChanges({ ...request, expectedSnapshot: currentSnapshot })).exitCode).toBe(0);
  expect((await fs.readFile(path.join(repoPath, "Hero.uasset"))).equals(original)).toBe(true);
});

it("discards only the literal path when a file name looks like a glob", async () => {
  const { repoPath, git, service } = await fixture();
  // As a pathspec, `Tex[1].txt` also matches `Tex1.txt`.
  await fs.writeFile(path.join(repoPath, "Tex[1].txt"), "original\n");
  await fs.writeFile(path.join(repoPath, "Tex1.txt"), "original\n");
  await git("add", ".");
  await git("commit", "-m", "glob-like names");
  await fs.writeFile(path.join(repoPath, "Tex[1].txt"), "changed\n");
  await fs.writeFile(path.join(repoPath, "Tex1.txt"), "changed\n");
  const request = { repoPath, paths: ["Tex[1].txt"], side: "unstaged" as const };
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).toBe(0);
  expect(await fs.readFile(path.join(repoPath, "Tex[1].txt"), "utf8")).toBe("original\n");
  expect(await fs.readFile(path.join(repoPath, "Tex1.txt"), "utf8")).toBe("changed\n");
});

it("resets only the literal path when a file name looks like a glob", async () => {
  const { repoPath, git, service } = await fixture();
  // As a pathspec, `[id].ts` also matches `i.ts`.
  await fs.writeFile(path.join(repoPath, "i.ts"), "original\n");
  await git("add", ".");
  await git("commit", "-m", "sibling without the glob-like name");
  await fs.writeFile(path.join(repoPath, "i.ts"), "unsaved work\n");
  const hash = (await git("rev-parse", "HEAD")).stdout.trim();

  const missing = await service.resetFilesToCommit({ repoPath, hash, paths: ["[id].ts"] });

  expect(missing.exitCode).not.toBe(0);
  expect(await fs.readFile(path.join(repoPath, "i.ts"), "utf8")).toBe("unsaved work\n");
});

it("shows only the literal path's changes when a file name looks like a glob", async () => {
  const { repoPath, git, service } = await fixture();
  const names = ["Tex[1].txt", "Tex1.txt"];
  for (const name of names) await fs.writeFile(path.join(repoPath, name), "original\n");
  await git("add", ".");
  await git("commit", "-m", "glob-like names");
  for (const name of names) await fs.writeFile(path.join(repoPath, name), `changed ${name}\n`);

  const unstaged = await service.getFileDiff({ repoPath, path: "Tex[1].txt", side: "unstaged" });
  await git("add", ".");
  const staged = await service.getFileDiff({ repoPath, path: "Tex[1].txt", side: "staged" });
  await git("commit", "-m", "change both");
  const hash = (await git("rev-parse", "HEAD")).stdout.trim();
  const committed = await service.getCommitFileDiff({ repoPath, hash, path: "Tex[1].txt" });

  for (const diff of [unstaged, staged, committed]) {
    expect(diff.text).toContain("+changed Tex[1].txt");
    expect(diff.text).not.toContain("changed Tex1.txt");
  }
});

it("detects a deleted file", async () => {
  const { repoPath, service, request } = await fixture();
  const expectedSnapshot = await service.getDiscardSnapshot(request);
  await fs.rm(path.join(repoPath, "file.txt"));
  expect(await service.getDiscardSnapshot(request)).not.toBe(expectedSnapshot);
});

it("ignores external target edits but detects a changed symlink itself", async () => {
  const { repoPath, git, service } = await fixture();
  const external = await fs.mkdtemp(path.join(os.tmpdir(), "githead-discard-target-"));
  directories.push(external);
  await fs.writeFile(path.join(external, "target"), "original");
  await fs.symlink(path.join(external, "target"), path.join(repoPath, "link"));
  await git("add", "link");
  await git("commit", "-m", "symlink");
  const request = { repoPath, paths: ["link"], side: "unstaged" as const };
  const snapshot = await service.getDiscardSnapshot(request);
  await fs.writeFile(path.join(external, "target"), "unrelated edits");
  expect(await service.getDiscardSnapshot(request)).toBe(snapshot);
  await fs.unlink(path.join(repoPath, "link"));
  await fs.symlink(path.join(external, "other"), path.join(repoPath, "link"));
  expect(await service.getDiscardSnapshot(request)).not.toBe(snapshot);
});

it("refuses a changed index before discarding staged changes", async () => {
  const { repoPath, git, service, request } = await fixture();
  await git("add", "file.txt");
  const staged = { ...request, side: "staged" as const };
  const expectedSnapshot = await service.getDiscardSnapshot(staged);
  await fs.writeFile(path.join(repoPath, "file.txt"), "later staged edits\n");
  await git("add", "file.txt");
  expect((await service.revertFileChanges({ ...staged, expectedSnapshot })).exitCode).not.toBe(0);
});

it("checks every selected file before a bulk discard", async () => {
  const { repoPath, git, service, request } = await fixture();
  await fs.writeFile(path.join(repoPath, "second.txt"), "original\n");
  await git("add", "second.txt");
  await git("commit", "-m", "second file");
  await fs.writeFile(path.join(repoPath, "second.txt"), "changed\n");
  const bulk = { ...request, paths: ["file.txt", "second.txt"] };
  const expectedSnapshot = await service.getDiscardSnapshot(bulk);
  await fs.writeFile(path.join(repoPath, "second.txt"), "later edits\n");
  expect((await service.revertFileChanges({ ...bulk, expectedSnapshot })).exitCode).not.toBe(0);
  expect(await fs.readFile(path.join(repoPath, "file.txt"), "utf8")).toBe("changed\n");
  expect(await fs.readFile(path.join(repoPath, "second.txt"), "utf8")).toBe("later edits\n");
});

it("refuses incomplete snapshots", async () => {
  const service = new GitService({ run: async () => ({ exitCode: 0, stdout: "partial", stderr: "", stdoutTruncated: true }) });
  await expect(service.getDiscardSnapshot({ repoPath: "/unused", paths: ["file.txt"], side: "unstaged" })).rejects.toThrow("Unable to check");
});
