import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { vi } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";
import { QuickCommitService } from "./quickCommitService";

export const runner = new NodeProcessRunner();
export const roots: string[] = [];
export async function removeQuickCommitRepositories(): Promise<void> {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
}

export async function git(repoPath: string, args: string[]): Promise<string> {
  const result = await runner.run("git", ["-C", repoPath, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

export async function fixture() {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "githead-quick-commit-"));
  roots.push(repoPath);
  await git(repoPath, ["init"]);
  await fs.writeFile(path.join(repoPath, "selected.txt"), "original\n");
  await git(repoPath, ["add", "."]);
  await git(repoPath, ["commit", "-m", "Initial"]);
  await fs.writeFile(path.join(repoPath, "selected.txt"), "selected change\n");
  await fs.writeFile(path.join(repoPath, "other.txt"), "unselected change\n");
  const generate = vi.fn(async (_request: { repoPath: string }, _diff: string) => ({ repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" }));
  const service = new QuickCommitService(new GitService(runner), { generateCommitMessageFromDiff: generate });
  const controller = new AbortController();
  return { repoPath, generate, service, controller, request: { repoPath, side: "unstaged" as const, paths: ["selected.txt"] } };
}
