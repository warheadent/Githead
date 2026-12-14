import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";
import { createCommitPlanChanges } from "./commitPlanChanges";

class RecordingRunner implements ProcessRunner {
  calls: { command: string; args: string[] }[] = [];
  constructor(private readonly inner: ProcessRunner) {}
  run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    this.calls.push({ command, args: [...args] });
    return this.inner.run(command, args, options);
  }
}

async function withRepository(test: (repoPath: string, service: GitService, run: (args: string[]) => Promise<string>) => Promise<void>): Promise<void> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "githead-plan-"));
  const runner = new NodeProcessRunner();
  const run = async (args: string[]): Promise<string> => {
    const result = await runner.run("git", ["-C", repoPath, ...args]);
    if (result.exitCode !== 0) throw new Error(result.stderr);
    return result.stdout;
  };
  try {
    await run(["init"]);
    await run(["config", "user.name", "Plan Test"]);
    await run(["config", "user.email", "plan@example.test"]);
    await run(["config", "commit.gpgsign", "false"]);
    await run(["config", "core.hooksPath", path.join(repoPath, "no-hooks")]);
    await run(["commit", "--allow-empty", "-m", "Initial"]);
    await test(repoPath, new GitService(runner), run);
  } finally {
    await fs.rm(repoPath, { recursive: true, force: true });
  }
}

describe("commit plan content validation", { timeout: 20_000 }, () => {
  for (const tracked of [false, true]) {
    it(`rejects changed ${tracked ? "tracked" : "untracked"} binary content with the same diff description`, async () => {
      await withRepository(async (repoPath, service, run) => {
        const file = path.join(repoPath, "asset.bin");
        await fs.writeFile(file, Buffer.from([0, 1, 2, 3]));
        if (tracked) {
          await run(["add", "asset.bin"]);
          await run(["commit", "-m", "Add asset"]);
          await fs.writeFile(file, Buffer.from([0, 1, 2, 4]));
        }
        const before = await service.getCommitPlanDiffs({ repoPath, paths: ["asset.bin"] });
        expect(before[0]?.kind).toBe("binary");
        expect(before[0]?.text).toMatch(/index [a-f0-9]{40}\.\.[a-f0-9]{40}/);
        const changes = createCommitPlanChanges(before, "file");
        await fs.writeFile(file, Buffer.from([0, 1, 2, 5]));
        const result = await service.quickCommitFiles({ repoPath, changes, message: "Use reviewed binary" });
        expect(result.exitCode).not.toBe(0);
        expect(await run(["diff", "--cached", "--name-only"])).toBe("");
        expect(await fs.readFile(file)).toEqual(Buffer.from([0, 1, 2, 5]));
      });
    });
  }

  it("preserves a large text diff, rejects a stale tail, and accepts a fresh snapshot", async () => {
    await withRepository(async (repoPath, service, run) => {
      const file = path.join(repoPath, "large.txt");
      const prefix = "unchanged prefix line\n".repeat(20_000);
      await fs.writeFile(file, prefix + "first tail\n");
      const before = await service.getCommitPlanDiffs({ repoPath, paths: ["large.txt"] });
      expect(before[0]?.kind).toBe("text");
      expect(before[0]?.truncated).toBeUndefined();
      expect(before[0]?.text).toContain("+first tail\n");
      const changes = createCommitPlanChanges(before, "file");
      await fs.writeFile(file, prefix + "second tail\n");
      const stale = await service.quickCommitFiles({ repoPath, changes, message: "Use old tail" });
      expect(stale.exitCode).not.toBe(0);
      expect(await run(["diff", "--cached", "--name-only"])).toBe("");
      const after = await service.getCommitPlanDiffs({ repoPath, paths: ["large.txt"] });
      expect(after[0]?.text).toContain("+second tail\n");
      const fresh = createCommitPlanChanges(after, "file");
      const committed = await service.quickCommitFiles({ repoPath, changes: fresh, message: "Use new tail" });
      expect(committed.exitCode, committed.stderr).toBe(0);
      expect(await run(["status", "--porcelain"])).toBe("");
    });
  });

  it("batches tracked commit-plan diffs across special paths, binaries, untracked files, and submodules", async () => {
    const subSource = await fs.mkdtemp(path.join(os.tmpdir(), "githead-plan-sub-"));
    try {
      await withRepository(async (repoPath, _service, run) => {
        const inner = new NodeProcessRunner();
        const runIn = async (cwd: string, args: string[]): Promise<string> => {
          const result = await inner.run("git", ["-C", cwd, ...args]);
          if (result.exitCode !== 0) throw new Error(result.stderr);
          return result.stdout;
        };

        await runIn(subSource, ["init"]);
        await runIn(subSource, ["config", "user.name", "Plan Test"]);
        await runIn(subSource, ["config", "user.email", "plan@example.test"]);
        await runIn(subSource, ["config", "commit.gpgsign", "false"]);
        await fs.writeFile(path.join(subSource, "lib.txt"), "v1\n");
        await runIn(subSource, ["add", "."]);
        await runIn(subSource, ["commit", "-m", "Sub init"]);

        await fs.mkdir(path.join(repoPath, "dir with spaces"), { recursive: true });
        await fs.mkdir(path.join(repoPath, "weird b"), { recursive: true });
        await fs.writeFile(path.join(repoPath, "dir with spaces/file one.txt"), "old space\n");
        await fs.writeFile(path.join(repoPath, "weird b/name.txt"), "old prefix\n");
        await fs.writeFile(path.join(repoPath, "café file.txt"), "old unicode\n");
        await fs.writeFile(path.join(repoPath, "[ab].txt"), "old bracket\n");
        await fs.writeFile(path.join(repoPath, "tracked.bin"), Buffer.from([0, 1, 2, 3]));
        await fs.writeFile(path.join(repoPath, "unchanged.txt"), "same\n");
        await fs.writeFile(path.join(repoPath, "empty-del.txt"), "");
        await run(["--literal-pathspecs", "add", "."]);
        await run(["-c", "protocol.file.allow=always", "submodule", "add", subSource, "libs/dirty-sub"]);
        await run(["-c", "protocol.file.allow=always", "submodule", "add", subSource, "libs/untracked-sub"]);
        await run(["commit", "-m", "Add fixtures"]);

        await fs.writeFile(path.join(repoPath, "dir with spaces/file one.txt"), "new space\n");
        await fs.writeFile(path.join(repoPath, "weird b/name.txt"), "new prefix\n");
        await fs.writeFile(path.join(repoPath, "café file.txt"), "new unicode\n");
        await fs.writeFile(path.join(repoPath, "[ab].txt"), "new bracket\n");
        await fs.writeFile(path.join(repoPath, "tracked.bin"), Buffer.from([0, 1, 2, 9]));
        await fs.rm(path.join(repoPath, "empty-del.txt"));
        await fs.writeFile(path.join(repoPath, "libs/dirty-sub/lib.txt"), "v2 dirty\n");
        await fs.writeFile(path.join(repoPath, "libs/untracked-sub/extra.txt"), "untracked inside sub\n");
        await fs.writeFile(path.join(repoPath, "brand new.txt"), "hello untracked\n");

        const paths = [
          "brand new.txt",
          "dir with spaces/file one.txt",
          "libs/untracked-sub",
          "weird b/name.txt",
          "tracked.bin",
          "café file.txt",
          "unchanged.txt",
          "[ab].txt",
          "empty-del.txt",
          "libs/dirty-sub"
        ];

        const recorder = new RecordingRunner(inner);
        const recordedService = new GitService(recorder);
        const diffs = await recordedService.getCommitPlanDiffs({ repoPath, paths });

        expect(diffs.map((diff) => diff.path)).toEqual(paths);
        const byPath = new Map(diffs.map((diff) => [diff.path, diff]));
        expect(byPath.get("brand new.txt")).toMatchObject({ kind: "text" });
        expect(byPath.get("brand new.txt")?.text).toContain("+hello untracked");
        expect(byPath.get("dir with spaces/file one.txt")?.text).toContain("+new space");
        expect(byPath.get("weird b/name.txt")?.text).toContain("+new prefix");
        expect(byPath.get("café file.txt")?.text).toContain("+new unicode");
        expect(byPath.get("[ab].txt")?.text).toContain("+new bracket");
        expect(byPath.get("tracked.bin")?.kind).toBe("binary");
        expect(byPath.get("tracked.bin")?.text).toMatch(/index [a-f0-9]{40}\.\.[a-f0-9]{40}/);
        expect(byPath.get("unchanged.txt")?.kind).toBe("empty");
        expect(byPath.get("empty-del.txt")?.kind).toBe("text");
        expect(byPath.get("empty-del.txt")?.text).toContain("deleted file mode");
        expect(byPath.get("libs/dirty-sub")?.kind).toBe("text");
        expect(byPath.get("libs/dirty-sub")?.text).toContain("-dirty");
        expect(byPath.get("libs/untracked-sub")).toMatchObject({
          kind: "text",
          text: "This submodule contains internal working-tree changes. Open the submodule repository to inspect, stage, or commit them."
        });

        const trackedDiffCalls = recorder.calls.filter((call) => call.args.includes("diff") && !call.args.includes("--no-index"));
        const untrackedDiffCalls = recorder.calls.filter((call) => call.args.includes("--no-index"));
        expect(trackedDiffCalls).toHaveLength(1);
        expect(trackedDiffCalls[0]?.args).toContain("--no-optional-locks");
        expect(trackedDiffCalls[0]?.args).toContain("--no-renames");
        expect(untrackedDiffCalls).toHaveLength(1);
      });
    } finally {
      await fs.rm(subSource, { recursive: true, force: true });
    }
  });

  it("keeps both paths of a staged rename distinct in one batched diff and handles diff.noprefix=true", async () => {
    await withRepository(async (repoPath, _service, run) => {
      await fs.mkdir(path.join(repoPath, "src"), { recursive: true });
      await fs.writeFile(path.join(repoPath, "src/a.ts"), "nested v1\n");
      await fs.writeFile(path.join(repoPath, "a.ts"), "root v1\n");
      await fs.writeFile(path.join(repoPath, "old.txt"), "moved body\n");
      await run(["add", "."]);
      await run(["commit", "-m", "Seed"]);

      await run(["mv", "old.txt", "new.txt"]);
      await fs.writeFile(path.join(repoPath, "src/a.ts"), "nested v2\n");
      await fs.writeFile(path.join(repoPath, "a.ts"), "root v2\n");
      await run(["config", "diff.noprefix", "true"]);

      const recorder = new RecordingRunner(new NodeProcessRunner());
      const recordedService = new GitService(recorder);

      const stagedDiffs = await recordedService.getCommitPlanDiffs({
        repoPath,
        paths: ["new.txt", "old.txt"],
        side: "staged"
      });
      expect(stagedDiffs).toHaveLength(2);
      expect(stagedDiffs[0]).toMatchObject({ path: "new.txt", kind: "text" });
      expect(stagedDiffs[0]?.text).toContain("new file mode");
      expect(stagedDiffs[1]).toMatchObject({ path: "old.txt", kind: "text" });
      expect(stagedDiffs[1]?.text).toContain("deleted file mode");
      expect(recorder.calls.filter((call) => call.args.includes("diff"))).toHaveLength(1);

      recorder.calls = [];
      const unstagedDiffs = await recordedService.getCommitPlanDiffs({
        repoPath,
        paths: ["src/a.ts", "a.ts"]
      });
      expect(unstagedDiffs[0]).toMatchObject({ path: "src/a.ts", kind: "text" });
      expect(unstagedDiffs[0]?.text).toContain("+nested v2");
      expect(unstagedDiffs[1]).toMatchObject({ path: "a.ts", kind: "text" });
      expect(unstagedDiffs[1]?.text).toContain("+root v2");
      expect(recorder.calls.filter((call) => call.args.includes("diff"))).toHaveLength(1);
    });
  });
});
