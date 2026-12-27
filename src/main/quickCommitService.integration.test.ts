import fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner } from "./processRunner";
import { QuickCommitService } from "./quickCommitService";
import { fixture, git, removeQuickCommitRepositories, runner } from "./quickCommitTestHarness";

afterEach(removeQuickCommitRepositories);

describe("generated Quick Commit", { timeout: 30_000 }, () => {
  it("generates without staging and commits only selected files", async () => {
    const f = await fixture();
    f.generate.mockImplementation(async (_request, diff) => {
      expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
      expect(diff).toContain("selected change");
      expect(diff).not.toContain("unselected change");
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
    });
    const phases: string[] = [];
    const result = await f.service.generateAndCommit(f.request, f.controller.signal, undefined, undefined, (phase) => phases.push(phase));
    expect(result.exitCode).toBe(0);
    expect(phases).toEqual(["generating", "committing"]);
    expect(await git(f.repoPath, ["show", "--format=%s", "--name-only", "HEAD"])).toBe("Update selected file\n\nselected.txt");
    expect(await git(f.repoPath, ["status", "--porcelain"])).toBe("?? other.txt");
  });

  it("commits only the selected index version and keeps later edits and other staged files", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "."]);
    await fs.writeFile(path.join(f.repoPath, "selected.txt"), "later edit\n");
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged" }, f.controller.signal, undefined, 0);
    expect(result.exitCode, result.stderr).toBe(0);
    const prompt = f.generate.mock.calls[0]![1];
    expect(prompt).toContain("selected change");
    expect(prompt).not.toContain("later edit");
    expect(prompt).not.toContain("unselected change");
    expect(await git(f.repoPath, ["show", "HEAD:selected.txt"])).toBe("selected change");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
    expect(await git(f.repoPath, ["diff", "--name-only"])).toBe("selected.txt");
  });

  it("commits unstaged files without including unrelated staged files", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "other.txt"]);
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["show", "--format=", "--name-only", "HEAD"])).toBe("selected.txt");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
  });

  it("keeps hook edits in the index and leaves later working changes unstaged", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "."]);
    await fs.writeFile(path.join(f.repoPath, ".git", "hooks", "pre-commit"), [
      "#!/bin/sh",
      "echo formatted > selected.txt",
      "git add selected.txt",
      "echo later > selected.txt"
    ].join("\n"), { mode: 0o755 });
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged" }, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["show", "HEAD:selected.txt"])).toBe("formatted");
    expect(await git(f.repoPath, ["show", ":selected.txt"])).toBe("formatted");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
    expect(await fs.readFile(path.join(f.repoPath, "selected.txt"), "utf8")).toContain("later");
  });

  it("does not overwrite an independent staging change after a hook runs", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "."]);
    await fs.writeFile(path.join(f.repoPath, ".git", "hooks", "pre-commit"), [
      "#!/bin/sh",
      "echo separate > selected.txt",
      "unset GIT_INDEX_FILE",
      "git add selected.txt"
    ].join("\n"), { mode: 0o755 });
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged" }, f.controller.signal);
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain("Commit created. Review the staging area");
    expect(await git(f.repoPath, ["show", "HEAD:selected.txt"])).toBe("selected change");
    expect(await git(f.repoPath, ["show", ":selected.txt"])).toBe("separate");
  });

  it.each([false, true])("treats paths literally when staging and rolling back (hook rejects: %s)", async (reject) => {
    const f = await fixture();
    await fs.writeFile(path.join(f.repoPath, "[ab].txt"), "original\n");
    await git(f.repoPath, ["--literal-pathspecs", "add", "[ab].txt"]);
    await git(f.repoPath, ["commit", "-m", "Track bracketed path"]);
    await fs.writeFile(path.join(f.repoPath, "[ab].txt"), "selected\n");
    await fs.writeFile(path.join(f.repoPath, "a.txt"), "staged\n");
    await git(f.repoPath, ["add", "a.txt"]);
    await fs.writeFile(path.join(f.repoPath, "a.txt"), "later\n");
    if (reject) await fs.writeFile(path.join(f.repoPath, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const result = await f.service.generateAndCommit({ ...f.request, paths: ["[ab].txt"] }, f.controller.signal);
    expect(result.exitCode === 0, result.stderr).toBe(!reject);
    expect(f.generate.mock.calls[0]![1]).not.toContain("a/a.txt");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("a.txt");
    expect(await git(f.repoPath, ["show", ":a.txt"])).toBe("staged");
    if (!reject) expect(await git(f.repoPath, ["show", "HEAD:[ab].txt"])).toBe("selected");
  });

  it("commits a staged deletion while keeping a recreated file untracked", async () => {
    const f = await fixture();
    await git(f.repoPath, ["rm", "--cached", "selected.txt"]);
    const unstaged = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(unstaged.exitCode).not.toBe(0);
    expect(f.generate).not.toHaveBeenCalled();
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged" }, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["status", "--porcelain", "--", "selected.txt"])).toBe("?? selected.txt");
  });

  it("commits a file whose name starts with whitespace, not its trimmed namesake", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.repoPath, " selected.txt"), "different file\n");
    await git(f.repoPath, ["add", "."]);
    const result = await f.service.generateAndCommit({ repoPath: f.repoPath, side: "staged", paths: [" selected.txt"] }, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    // The helper trims output, so keep the subject line in front of the name.
    expect(await git(f.repoPath, ["show", "--format=%s", "--name-only", "HEAD"])).toBe("Update selected file\n\n selected.txt");
    expect(await git(f.repoPath, ["show", "HEAD: selected.txt"])).toBe("different file");
    expect(await git(f.repoPath, ["show", "HEAD:selected.txt"])).toBe("original");
  });

  it("includes both paths of a selected staged rename", async () => {
    const f = await fixture();
    await git(f.repoPath, ["mv", "selected.txt", "renamed.txt"]);
    await git(f.repoPath, ["add", "other.txt"]);
    const result = await f.service.generateAndCommit({ repoPath: f.repoPath, side: "staged", paths: ["renamed.txt"] }, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["ls-tree", "--name-only", "HEAD"])).toBe("renamed.txt");
    expect(await git(f.repoPath, ["show", "HEAD:renamed.txt"])).toBe("original");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
  });

  it.each(["staged", "unstaged"] as const)("keeps the original index when a hook rejects a %s selection", async (side) => {
    const f = await fixture();
    await git(f.repoPath, ["add", side === "staged" ? "." : "other.txt"]);
    const before = await git(f.repoPath, ["write-tree"]);
    await fs.writeFile(path.join(f.repoPath, ".git", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const result = await f.service.generateAndCommit({ ...f.request, side }, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(result.generatedMessage).toBe("Update selected file");
    expect(await git(f.repoPath, ["write-tree"])).toBe(before);
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
  });

  it("does not stage over a partial selection from the unstaged list", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "selected.txt"]);
    await fs.writeFile(path.join(f.repoPath, "selected.txt"), "later edit\n");
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(f.generate).not.toHaveBeenCalled();
    expect(await git(f.repoPath, ["show", ":selected.txt"])).toBe("selected change");
  });

  it("stops if the staged version changes during generation", async () => {
    const f = await fixture();
    await git(f.repoPath, ["add", "selected.txt"]);
    f.generate.mockImplementation(async () => {
      await fs.writeFile(path.join(f.repoPath, "selected.txt"), "replacement\n");
      await git(f.repoPath, ["add", "selected.txt"]);
      return { repoPath: f.repoPath, exitCode: 0, stdout: "First version", stderr: "" };
    });
    const result = await f.service.generateAndCommit({ ...f.request, side: "staged" }, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(result.generatedMessage).toBe("First version");
    expect(await git(f.repoPath, ["show", ":selected.txt"])).toBe("replacement");
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
  });

  it("leaves the index untouched when generation fails", async () => {
    const f = await fixture();
    f.generate.mockResolvedValue({ repoPath: f.repoPath, exitCode: 1, stdout: "", stderr: "Provider unavailable" });
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.stderr).toBe("Provider unavailable");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
  });

  it("stops when selected contents change during generation and retains the message", async () => {
    const f = await fixture();
    f.generate.mockImplementation(async () => {
      await fs.writeFile(path.join(f.repoPath, "selected.txt"), "changed again\n");
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
    });
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(result.generatedMessage).toBe("Update selected file");
    expect(result.stderr).toContain("selected changes changed");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
  });

  it("stops when a selected deletion is restored during generation", async () => {
    const f = await fixture();
    await fs.rm(path.join(f.repoPath, "selected.txt"));
    f.generate.mockImplementation(async () => {
      await fs.writeFile(path.join(f.repoPath, "selected.txt"), "restored\n");
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Delete selected file", stderr: "" };
    });
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("selected changes changed");
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
    expect(await git(f.repoPath, ["ls-files", "selected.txt"])).toBe("selected.txt");
  });

  it("does not commit after cancellation during generation", async () => {
    const f = await fixture();
    f.generate.mockImplementation(async () => {
      f.controller.abort();
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
    });
    await expect(f.service.generateAndCommit(f.request, f.controller.signal)).rejects.toThrow();
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("");
    expect(await git(f.repoPath, ["log", "-1", "--format=%s"])).toBe("Initial");
  });

  it("preserves externally staged files added during generation", async () => {
    const f = await fixture();
    f.generate.mockImplementation(async () => {
      await git(f.repoPath, ["add", "other.txt"]);
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
    });
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode).not.toBe(0);
    expect(result.generatedMessage).toBe("Update selected file");
    expect(await git(f.repoPath, ["diff", "--cached", "--name-only"])).toBe("other.txt");
  });

  // Good test: caught Quick Commit missing same-second edits (PR #154).
  it("batches multi-file tracked diffs and reuses initial status during Quick Commit", async () => {
    const f = await fixture();
    const batchPaths = Array.from({ length: 12 }, (_, index) => `batch-${index}.txt`);
    for (const filePath of batchPaths) {
      await fs.writeFile(path.join(f.repoPath, filePath), `v1 ${filePath}\n`);
    }
    await git(f.repoPath, ["add", ...batchPaths]);
    await git(f.repoPath, ["commit", "-m", "Add batch files"]);
    for (const filePath of batchPaths) {
      await fs.writeFile(path.join(f.repoPath, filePath), `v2 ${filePath}\n`);
    }

    const calls: string[][] = [];
    const stageTimeouts: Array<number | undefined> = [];
    const countingRunner = {
      run(command: string, args: string[], options?: Parameters<NodeProcessRunner["run"]>[2]) {
        calls.push([...args]);
        if (args.includes("add") || args.includes("update-index")) stageTimeouts.push(options?.timeoutMs);
        return runner.run(command, args, options);
      }
    };
    let preGenerateStatusCalls = 0;
    let preGenerateDiffCalls = 0;
    const generate = vi.fn(async (_request: { repoPath: string }, diff: string) => {
      preGenerateStatusCalls = calls.filter((args) => args.includes("status") && !args.includes("submodule")).length;
      preGenerateDiffCalls = calls.filter((args) => args.includes("diff") && args.includes("--full-index")).length;
      for (const filePath of batchPaths) {
        expect(diff).toContain(`File: ${filePath}`);
      }
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update batch files", stderr: "" };
    });
    const service = new QuickCommitService(new GitService(countingRunner), { generateCommitMessageFromDiff: generate });

    const result = await service.generateAndCommit(
      { repoPath: f.repoPath, side: "unstaged", paths: batchPaths },
      f.controller.signal
    );

    expect(result.exitCode, result.stderr).toBe(0);
    // Initial getRepoStatus is reused before generation, so only 1 git status and 1 batched diff run before AI.
    expect(preGenerateStatusCalls).toBe(1);
    expect(preGenerateDiffCalls).toBe(1);
    const diffCalls = calls.filter((args) => args.includes("diff") && args.includes("--full-index"));
    // One batched diff of the staged snapshot; the freshness check compares stat data instead.
    expect(diffCalls).toHaveLength(1);
    // Clean filters such as Git LFS can take minutes, so staging relies on the operation's signal.
    expect(stageTimeouts).toEqual([0]);
  });

  // Good test: added with the same-second edit fix it protects (PR #154).
  it("commits an edit of the same size made in the same second as the last staging", async () => {
    const f = await fixture();
    const file = path.join(f.repoPath, "selected.txt");
    const index = path.join(f.repoPath, ".git", "index");
    // Only the index's own time can reveal this edit: size and file time match the staged version.
    await git(f.repoPath, ["config", "core.trustctime", "false"]);
    const second = new Date(Math.floor(Date.now() / 1000) * 1000 - 60_000);
    await fs.writeFile(file, "v1\n");
    await fs.utimes(file, second, second);
    await git(f.repoPath, ["add", "selected.txt"]);
    await git(f.repoPath, ["commit", "-m", "Stage v1"]);
    // Save the tree in the index now. Otherwise Quick Commit's own write-tree rewrites the index and hides the problem.
    await git(f.repoPath, ["write-tree"]);
    await fs.writeFile(file, "v2\n");
    await fs.utimes(file, second, second);
    await fs.utimes(index, second, second);

    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["show", "HEAD:selected.txt"])).toBe("v2");
  });

  it("commits and syncs the index when the real index is rewritten during generation", async () => {
    const f = await fixture();
    await fs.writeFile(path.join(f.repoPath, "stable.txt"), "stable\n");
    await git(f.repoPath, ["add", "stable.txt", "other.txt"]);
    await git(f.repoPath, ["commit", "-m", "Track stable"]);
    await fs.writeFile(path.join(f.repoPath, "other.txt"), "staged\n");
    await git(f.repoPath, ["add", "other.txt"]);
    f.generate.mockImplementation(async () => {
      // A stat-only refresh rewrites the index without changing its tree.
      const future = new Date(Date.now() + 60_000);
      await fs.utimes(path.join(f.repoPath, "stable.txt"), future, future);
      await git(f.repoPath, ["update-index", "-q", "--refresh"]);
      return { repoPath: f.repoPath, exitCode: 0, stdout: "Update selected file", stderr: "" };
    });
    const result = await f.service.generateAndCommit(f.request, f.controller.signal);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(await git(f.repoPath, ["show", "--format=", "--name-only", "HEAD"])).toBe("selected.txt");
    expect(await git(f.repoPath, ["status", "--porcelain"])).toBe("M  other.txt");
  });
});
