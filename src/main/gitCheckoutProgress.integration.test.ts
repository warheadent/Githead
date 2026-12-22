import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import fs from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";
import { readGitProgress } from "../shared/gitProgress";
import type { GitOutputEvent } from "../shared/types";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessRunner } from "./processRunner";

describe("checkout progress", { timeout: 30_000 }, () => {
  const node = new NodeProcessRunner();
  const calls: string[][] = [];
  const runner: ProcessRunner = {
    run: (command, args, options) => { calls.push(args); return node.run(command, args, options); }
  };
  const service = new GitService(runner);
  let root: string;
  let repo: string;
  const git = async (...args: string[]): Promise<string> => {
    const result = await node.run("git", ["-C", repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trim();
  };

  beforeEach(async () => {
    calls.length = 0;
    root = await fs.mkdtemp(path.join(tmpdir(), "githead-checkout-progress-"));
    repo = path.join(root, "repo");
    await fs.mkdir(repo);
    await git("init", "-b", "main");
    await git("config", "user.name", "Checkout test");
    await git("config", "user.email", "checkout@example.test");
    await git("commit", "--allow-empty", "-m", "Start");
    await git("switch", "-c", "feature");
    for (let index = 0; index < 6; index += 1) await fs.writeFile(path.join(repo, `file-${index}.txt`), `${index}\n`);
    await fs.writeFile(path.join(repo, ".gitattributes"), "*.txt filter=slow\n");
    await git("add", ".");
    await git("commit", "-m", "Files");
    await git("switch", "main");
    // Each file takes long enough for Git to report progress.
    await git("config", "filter.slow.smudge", "sleep 0.4; cat");
  });
  afterEach(async () => { await fs.rm(root, { recursive: true, force: true }); });

  it("streams file progress and returns only Git's messages", async () => {
    const events: GitOutputEvent[] = [];
    const result = await service.switchBranch({ repoPath: repo, branchName: "feature" }, (event) => events.push(event));
    expect(result.exitCode).toBe(0);
    expect(await git("branch", "--show-current")).toBe("feature");
    expect(readGitProgress("", events.map((event) => event.text).join("")).progress).toMatchObject({ percent: 100, total: 7 });
    expect(events.length).toBeGreaterThan(1);
    expect(result.stderr).toContain("feature");
    expect(result.stderr).not.toContain("%");
  });

  it("uses several workers unless the user configured a count", async () => {
    const switchCall = (): string[] => calls.findLast((args) => args.includes("switch"))!;
    await service.switchBranch({ repoPath: repo, branchName: "feature" });
    expect(switchCall().some((argument) => argument.startsWith("checkout.workers="))).toBe(availableParallelism() > 1);
    await git("config", "checkout.workers", "1");
    await service.switchBranch({ repoPath: repo, branchName: "main" });
    expect(switchCall().some((argument) => argument.startsWith("checkout.workers="))).toBe(false);
  });
});
