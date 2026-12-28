import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { createCommitPlanChanges } from "./commitPlanChanges";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessRunner } from "./processRunner";
import { QuickCommitService } from "./quickCommitService";

describe("commits that are stopped while Git runs", { timeout: 30_000 }, () => {
  const node = new NodeProcessRunner(100, 100);
  /** Lets a test replace the result of a command. Returning undefined runs the command. */
  let intercept: (args: string[]) => ReturnType<ProcessRunner["run"]> | undefined;
  let commands: string[][];
  const runner = new CancellableProcessRunner({
    run: (command, args, options) => {
      commands.push(args.slice(2));
      return intercept(args.slice(2)) ?? node.run(command, args, options);
    }
  });
  const service = new GitService(runner);
  const quickCommit = new QuickCommitService(service, {
    generateCommitMessageFromDiff: async () => ({ repoPath: repo, exitCode: 0, stdout: "Quick change", stderr: "" })
  });
  let root: string;
  let repo: string;

  const git = async (...args: string[]): Promise<string> => {
    const result = await node.run("git", ["-C", repo, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout.trimEnd();
  };
  const write = (name: string, text: string): Promise<void> => fs.writeFile(path.join(repo, name), text);
  const marker = (): string => path.join(repo, ".git", "hook-started");
  const addHook = (name: string, script: string): Promise<void> => fs.writeFile(path.join(repo, ".git", "hooks", name), `#!/bin/sh\n${script}`, { mode: 0o755 });
  /** The hook waits until it is stopped, or until its marker is removed. */
  const addSlowHook = (name: string, script = ""): Promise<void> => addHook(
    name,
    `${script}echo started > "${marker().replaceAll("\\", "/")}"\nwhile [ -e "${marker().replaceAll("\\", "/")}" ]; do sleep 0.05; done\n`
  );
  const interrupt = async <T>(operation: (signal: AbortSignal) => Promise<T>, reason = "AbortError"): Promise<T> => {
    const controller = new AbortController();
    const pending = runner.runWithSignal(controller.signal, () => operation(controller.signal));
    await expect.poll(() => fs.access(marker()).then(() => true, () => false), { timeout: 10_000 }).toBe(true);
    controller.abort(new DOMException("The operation was stopped.", reason));
    return pending;
  };
  const addRemote = async (): Promise<string> => {
    const remote = path.join(root, "remote.git");
    await node.run("git", ["init", "--bare", remote]);
    await git("remote", "add", "origin", remote);
    await git("push", "--set-upstream", "origin", "main");
    return remote;
  };

  beforeEach(async () => {
    intercept = () => undefined;
    commands = [];
    root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-interrupted-commit-"));
    repo = path.join(root, "repo");
    await node.run("git", ["init", "-b", "main", repo]);
    await fs.mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
    await write("file.txt", "one\n");
    await git("add", ".");
    await git("commit", "-m", "Initial");
    await write("file.txt", "two\n");
  });
  afterEach(async () => {
    await fs.rm(marker(), { force: true });
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it.each(["AbortError", "TimeoutError"])("reports a commit created before an %s", async (reason) => {
    await git("add", ".");
    await addSlowHook("post-commit");
    const result = await interrupt(() => service.commitChanges({ repoPath: repo, message: "Second" }), reason);

    expect(await git("log", "-1", "--format=%s")).toBe("Second");
    expect(result).toMatchObject({ exitCode: 0, interruptedCommit: "created", stderr: expect.stringContaining("The commit was created") });
    expect(result.errorKind).toBeUndefined();
  });

  it("reports the first commit of a repository", async () => {
    await git("checkout", "--orphan", "fresh");
    await git("add", ".");
    await addSlowHook("post-commit");
    const result = await interrupt(() => service.commitChanges({ repoPath: repo, message: "First" }));

    expect(await git("rev-list", "--count", "HEAD")).toBe("1");
    expect(result).toMatchObject({ exitCode: 0, interruptedCommit: "created" });
  });

  it("reports no commit when a hook that runs before it is stopped", async () => {
    await git("add", ".");
    await addSlowHook("pre-commit");
    const result = await interrupt(() => service.commitWithRemoteCheck({ repoPath: repo, message: "Second" }));

    expect(await git("log", "-1", "--format=%s")).toBe("Initial");
    expect(result).toMatchObject({ exitCode: -1, outcome: "commit-failed", commitCreated: false });
    expect(result.interruptedCommit).toBeUndefined();
  });

  it("reports a created commit from the commit with a remote check", async () => {
    await git("add", ".");
    await addSlowHook("post-commit");
    const result = await interrupt(() => service.commitWithRemoteCheck({ repoPath: repo, message: "Second" }));

    expect(await git("log", "-1", "--format=%s")).toBe("Second");
    expect(result).toMatchObject({ exitCode: 0, outcome: "committed", commitCreated: true });
  });

  it.each([
    ["HEAD cannot be read", (args: string[]) => args[0] === "rev-parse" && args.at(-1) === "HEAD"],
    ["the new commit cannot be read", (args: string[]) => args[0] === "show"]
  ])("says that the outcome is unknown when %s", async (_name, isFailing) => {
    await git("add", ".");
    await addSlowHook("post-commit");
    let committing = false;
    intercept = (args) => {
      committing ||= args[0] === "commit";
      return committing && isFailing(args) ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: unreadable" }) : undefined;
    };
    const result = await interrupt(() => service.commitWithRemoteCheck({ repoPath: repo, message: "Second" }));

    expect(result).toMatchObject({ exitCode: -1, outcome: "commit-unknown", commitCreated: false, interruptedCommit: "unknown" });
    expect(result.stderr).toContain("could not tell whether the commit was created");
  });

  it("recognizes its commit after a hook changed the message", async () => {
    await git("add", ".");
    await addHook("commit-msg", 'message=$(cat "$1")\nprintf \'ABC-1 %s\\n\\nReviewed-by: Hook\\n\' "$message" > "$1"\n');
    await addSlowHook("post-commit");
    const result = await interrupt(() => service.commitChanges({ repoPath: repo, message: "Second\n\nDetails" }));

    expect(await git("log", "-1", "--format=%s")).toBe("ABC-1 Second");
    expect(result).toMatchObject({ exitCode: 0, interruptedCommit: "created" });
  });

  it("does not claim a commit whose files a hook changed", async () => {
    await git("add", ".");
    await addHook("pre-commit", "echo formatted > file.txt\ngit add file.txt\n");
    await addSlowHook("post-commit");
    const result = await interrupt(() => service.commitChanges({ repoPath: repo, message: "Second" }));

    expect(await git("show", "HEAD:file.txt")).toBe("formatted");
    // A stopped process has exit code 1 on Windows and -1 elsewhere.
    expect(result.exitCode).not.toBe(0);
    expect(result).toMatchObject({ interruptedCommit: "unknown" });
  });

  describe("when a hook makes its own commit and then rejects the requested one", () => {
    const hookCommit = (tree: string, message = "Hook commit"): string => `git update-ref HEAD $(git commit-tree -p HEAD -m "${message}" ${tree})\n`;
    const commitFromHook = (tree: string): Promise<void> => addHook("pre-commit", `${hookCommit(tree)}exit 1\n`);

    it.each([["other files", "HEAD^{tree}"], ["the same files", "$(git write-tree)"]])("does not report a commit of %s as created", async (_name, tree) => {
      await git("add", ".");
      await commitFromHook(tree);
      const result = await service.commitWithRemoteCheck({ repoPath: repo, message: "Second" });

      expect(await git("log", "-1", "--format=%s")).toBe("Hook commit");
      expect(result).toMatchObject({ outcome: "commit-unknown", commitCreated: false, interruptedCommit: "unknown" });
    });

    it.each([
      ["a plain commit", hookCommit("HEAD^{tree}"), false],
      ["a reset index and a similar message", `git read-tree HEAD\n${hookCommit("HEAD^{tree}", "Backup: Quick change rejected")}`, false],
      ["a reset index and a similar message, and is stopped", `git read-tree HEAD\n${hookCommit("HEAD^{tree}", "Backup: Quick change rejected")}`, true]
    ])("keeps the staged version of a file that Quick Commit could not commit (%s)", async (_name, script, stopped) => {
      await git("add", ".");
      await write("file.txt", "three\n");
      if (stopped) await addSlowHook("pre-commit", script);
      else await addHook("pre-commit", `${script}exit 1\n`);
      const run = (signal: AbortSignal) => quickCommit.generateAndCommit({ repoPath: repo, side: "staged", paths: ["file.txt"], push: false }, signal);
      const result = stopped ? await interrupt(run) : await run(new AbortController().signal);

      expect(result).toMatchObject({ interruptedCommit: "unknown" });
      expect(result.exitCode).not.toBe(0);
      expect(await git("show", ":file.txt")).toBe("two");
      expect(await git("status", "--porcelain")).toBe("MM file.txt");
    });
  });

  it("does not start a commit after the operation was stopped", async () => {
    await git("add", ".");
    const controller = new AbortController();
    intercept = (args) => {
      if (args[0] === "rev-parse" && args.at(-1) === "HEAD") controller.abort();
      return undefined;
    };
    const result = await runner.runWithSignal(controller.signal, () => service.commitChanges({ repoPath: repo, message: "Second" }));

    expect(result.exitCode).not.toBe(0);
    expect(result.interruptedCommit).toBeUndefined();
    expect(await git("log", "-1", "--format=%s")).toBe("Initial");
  });

  it("keeps the commit and does not push when commit and push is stopped after the commit", async () => {
    const remote = await addRemote();
    const previousHeadOid = await git("rev-parse", "HEAD");
    await git("add", ".");
    await addSlowHook("post-commit");
    const result = await interrupt((signal) => service.commitAndPush({ repoPath: repo, message: "Second" }, undefined, { signal, tagPushBehavior: "none" }));

    const headOid = await git("rev-parse", "HEAD");
    expect(headOid).not.toBe(previousHeadOid);
    expect(result).toMatchObject({
      exitCode: -1,
      outcome: "push-failed",
      commitCreated: true,
      canUndoCommit: false,
      previousHeadOid,
      headOid,
      push: { branchSucceeded: false, partialSuccess: false, tagOutcome: "not-started" }
    });
    expect(result.stderr).toContain("The branch was not pushed.");
    expect(commands.filter((args) => args[0] === "push" && !args.includes("--dry-run"))).toEqual([]);
    expect((await node.run("git", ["--git-dir", remote, "rev-parse", "main"])).stdout.trim()).toBe(previousHeadOid);
  });

  describe("Quick Commit", () => {
    const run = (side: "staged" | "unstaged", push = false) => interrupt((signal) => quickCommit.generateAndCommit(
      { repoPath: repo, side, paths: ["file.txt"], push }, signal, undefined, undefined, undefined, undefined,
      push ? { signal, tagPushBehavior: "none" } : undefined
    ));

    it.each(["staged", "unstaged"] as const)("updates the staging area when a %s commit is stopped in a late hook", async (side) => {
      await write("other.txt", "other\n");
      await git("add", side === "staged" ? "." : "other.txt");
      await addSlowHook("post-commit");
      const result = await run(side);

      expect(result).toMatchObject({ exitCode: 0, interruptedCommit: "created", generatedMessage: "Quick change" });
      expect(await git("show", "--format=%s", "--name-only", "HEAD")).toBe("Quick change\n\nfile.txt");
      // Only the unselected file stays staged. The old index would show the commit's reversal as MM.
      expect(await git("status", "--porcelain")).toBe("A  other.txt");
    });

    it("updates the staging area and does not push when it is stopped after the commit", async () => {
      await addRemote();
      await addSlowHook("post-commit");
      const result = await run("unstaged", true);

      expect(result.commitAndPush).toMatchObject({ outcome: "push-failed", commitCreated: true, push: { branchSucceeded: false } });
      expect(result.stderr.match(/The commit was created/g)).toHaveLength(1);
      expect(await git("log", "-1", "--format=%s")).toBe("Quick change");
      expect(await git("status", "--porcelain")).toBe("");
    });
  });

  describe("commit plan", () => {
    const planned = async (kind: "file" | "hunk") => {
      const diffs = await service.getCommitPlanDiffs({ repoPath: repo, paths: ["file.txt"] });
      const changes = createCommitPlanChanges(diffs, kind).map(({ path: filePath, kind: changeKind, fingerprint }) => ({ path: filePath, kind: changeKind, fingerprint }));
      return { repoPath: repo, changes, message: "Planned" };
    };

    it.each(["file", "hunk"] as const)("unstages a %s when the commit is stopped before it exists, so that a retry works", async (kind) => {
      const request = await planned(kind);
      await addSlowHook("pre-commit");
      const result = await interrupt(() => service.quickCommitFiles(request));

      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).not.toContain("could not restore");
      expect(await git("status", "--porcelain")).toBe(" M file.txt");

      await fs.rm(path.join(repo, ".git", "hooks", "pre-commit"));
      const retry = await service.quickCommitFiles(request);
      expect(retry.exitCode, retry.stderr).toBe(0);
    });

    it.each(["file", "hunk"] as const)("keeps the commit of a %s that is stopped in a late hook", async (kind) => {
      const request = await planned(kind);
      await addSlowHook("post-commit");
      const result = await interrupt(() => service.quickCommitFiles(request));

      expect(result).toMatchObject({ exitCode: 0, interruptedCommit: "created" });
      expect(await git("log", "-1", "--format=%s")).toBe("Planned");
      expect(await git("status", "--porcelain")).toBe("");
    });

    it.each([["file", "add"], ["hunk", "apply"]] as const)("unstages a %s when the operation is stopped right after staging it", async (kind, command) => {
      const request = await planned(kind);
      const controller = new AbortController();
      intercept = (args) => {
        if (!args.includes(command) || args.includes("--check") || args.includes("--reverse")) return undefined;
        return node.run("git", ["-C", repo, ...args], { stdin: stagingInput }).then((result) => {
          expect(result.exitCode, result.stderr).toBe(0);
          controller.abort();
          return { ...result, exitCode: -1, error: "Command was cancelled.", terminationReason: "aborted" as const };
        });
      };
      const stagingInput = kind === "file" ? "file.txt\0" : createCommitPlanChanges(await service.getCommitPlanDiffs({ repoPath: repo, paths: ["file.txt"] }), "hunk")[0]!.patch ?? "";
      const result = await runner.runWithSignal(controller.signal, () => service.quickCommitFiles(request));

      expect(result.exitCode).not.toBe(0);
      expect(await git("status", "--porcelain")).toBe(" M file.txt");
    });

    it("leaves the changes staged when it cannot tell whether the commit exists", async () => {
      const request = await planned("hunk");
      await addSlowHook("post-commit");
      let committing = false;
      intercept = (args) => {
        committing ||= args[0] === "commit";
        return committing && args[0] === "show" ? Promise.resolve({ exitCode: 128, stdout: "", stderr: "fatal: unreadable" }) : undefined;
      };
      const result = await interrupt(() => service.quickCommitFiles(request));

      expect(result.exitCode).not.toBe(0);
      expect(result).toMatchObject({ interruptedCommit: "unknown", stderr: expect.stringContaining("left staged") });
      // The commit does exist here. Reversing the staged hunk would have staged its reversal.
      expect(await git("status", "--porcelain")).toBe("");
    });
  });
});
