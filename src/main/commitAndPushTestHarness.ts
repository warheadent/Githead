import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect } from "vite-plus/test";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

export const runner = new NodeProcessRunner();
const roots: string[] = [];

export class CountingRunner implements ProcessRunner {
  readonly calls: string[][] = [];
  private readonly delegate = new NodeProcessRunner();

  constructor(private readonly interceptFetch?: (options?: ProcessRunOptions) => ProcessResult) {}

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push(args);
    if (this.interceptFetch && args.includes("fetch")) return this.interceptFetch(options);
    return this.delegate.run(command, args, options);
  }

  fetchCount(): number {
    return this.calls.filter((args) => args.includes("fetch")).length;
  }
}

export async function removeCommitRepositories(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
}

export async function createRepositories(): Promise<{ root: string; remote: string; local: string; other: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-safe-commit-"));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const local = path.join(root, "local");
  const other = path.join(root, "other");
  await runGit(root, ["init", "--bare", remote]);
  await runGit(root, ["clone", remote, local]);
  await writeAndCommit(local, "seed.txt", "seed\n", "Initial commit");
  await runGit(local, ["push", "--set-upstream", "origin", "master"]);
  await runGit(root, ["clone", remote, other]);
  return { root, remote, local, other };
}

export async function writeAndCommit(repoPath: string, fileName: string, contents: string, message: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, fileName), contents, "utf8");
  await runGit(repoPath, ["add", fileName]);
  await runGit(repoPath, ["commit", "-m", message]);
}

export async function stageLocalChange(repoPath: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, "local.txt"), "local\n", "utf8");
  await runGit(repoPath, ["add", "local.txt"]);
}

export async function readHead(repoPath: string): Promise<string> {
  return (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
}

export async function readBareHead(repoPath: string): Promise<string> {
  const result = await runner.run("git", ["--git-dir", repoPath, "rev-parse", "refs/heads/master"]);
  expect(result.exitCode).toBe(0);
  return result.stdout.trim();
}

export async function stagedPaths(repoPath: string): Promise<string[]> {
  const result = await runGit(repoPath, ["diff", "--cached", "--name-only"]);
  return result.stdout.trim().split(/\r?\n/).filter(Boolean);
}

export async function runGit(repoPath: string, args: string[]): Promise<{ stdout: string }> {
  const result = await runner.run("git", ["-C", repoPath, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.error || `git ${args.join(" ")} failed`);
  return result;
}
