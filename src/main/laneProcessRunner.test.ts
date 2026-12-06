import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { GitService } from "./gitService";
import { LaneProcessRunner } from "./laneProcessRunner";
import type { ProcessResult, ProcessRunner } from "./processRunner";

const ok = (stdout: string): ProcessResult => ({ exitCode: 0, stdout, stderr: "" });

function createRunner(stdout: string): ProcessRunner & { run: ReturnType<typeof vi.fn>; runBinary: ReturnType<typeof vi.fn> } {
  return {
    run: vi.fn().mockResolvedValue(ok(stdout)),
    runBinary: vi.fn().mockResolvedValue({ exitCode: 0, stdout: Buffer.from(stdout), stderr: "" })
  };
}

describe("LaneProcessRunner", () => {
  it("routes commands outside a background scope to the foreground runner", async () => {
    const foreground = createRunner("foreground");
    const background = createRunner("background");
    const lanes = new LaneProcessRunner(foreground, background);

    await expect(lanes.run("git", ["diff"])).resolves.toMatchObject({ stdout: "foreground" });
    expect(background.run).not.toHaveBeenCalled();
    expect(lanes.isBackground).toBe(false);
  });

  it("keeps the background lane across awaits and nested work, then returns to the foreground", async () => {
    const foreground = createRunner("foreground");
    const background = createRunner("background");
    const lanes = new LaneProcessRunner(foreground, background);

    const results = await lanes.runInBackground(async () => {
      const first = await lanes.run("git", ["rev-parse"]);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const nested = await Promise.all([lanes.run("git", ["worktree"]), lanes.runBinary("git", ["show"], { maxBytes: 8 })]);
      return [first, ...nested];
    });

    expect(results.map((result) => typeof result.stdout === "string" ? result.stdout : Buffer.from(result.stdout).toString())).toEqual(["background", "background", "background"]);
    expect(foreground.run).not.toHaveBeenCalled();
    expect(foreground.runBinary).not.toHaveBeenCalled();
    await expect(lanes.run("git", ["diff"])).resolves.toMatchObject({ stdout: "foreground" });
  });

  it("does not leak the background lane into concurrent foreground work", async () => {
    const foreground = createRunner("foreground");
    let releaseBackground: () => void = () => {};
    const background: ProcessRunner = {
      run: vi.fn(() => new Promise<ProcessResult>((resolve) => { releaseBackground = () => resolve(ok("background")); }))
    };
    const lanes = new LaneProcessRunner(foreground, background);

    const pending = lanes.runInBackground(() => lanes.run("git", ["rev-list"]));
    await expect(lanes.run("git", ["diff"])).resolves.toMatchObject({ stdout: "foreground" });
    releaseBackground();
    await expect(pending).resolves.toMatchObject({ stdout: "background" });
  });

  it("keeps the background lane and the abort signal under a cancellable runner", async () => {
    const foreground = createRunner("foreground");
    const background = createRunner("background");
    const lanes = new LaneProcessRunner(foreground, background);
    const runner = new CancellableProcessRunner(lanes);
    const controller = new AbortController();

    await lanes.runInBackground(() => runner.runWithSignal(controller.signal, () => runner.run("git", ["rev-list"])));

    expect(background.run).toHaveBeenCalledWith("git", ["rev-list"], { signal: controller.signal });
    expect(foreground.run).not.toHaveBeenCalled();
  });

  it.each(["background first", "foreground first"])("routes Effect-scheduled Git commands to the lane that started them: %s", async (order) => {
    const recorder = (): ProcessRunner & { commands: string[] } => {
      const commands: string[] = [];
      return {
        commands,
        run: async (_command, args) => {
          commands.push(args.slice(2).join(" "));
          await new Promise((resolve) => setTimeout(resolve, 1));
          if (args.includes("--is-inside-work-tree")) return ok("true\n");
          if (args.includes("worktree")) return ok("worktree D:/Repo\0HEAD abc\0branch refs/heads/main\0\0");
          return ok("D:\\Repo\\.git\n");
        }
      };
    };
    const foreground = recorder();
    const background = recorder();
    const lanes = new LaneProcessRunner(foreground, background);
    const service = new GitService(lanes);

    const start = [
      () => lanes.runInBackground(() => service.getWorktrees("D:\\Repo")),
      () => service.getWorktreeAdminPaths("D:\\Repo")
    ];
    await Promise.all((order === "background first" ? start : start.reverse()).map((run) => run()));

    expect(foreground.commands.every((command) => command.startsWith("rev-parse --path-format=absolute --git-"))).toBe(true);
    expect(foreground.commands).toHaveLength(2);
    expect(background.commands).toEqual(expect.arrayContaining([expect.stringContaining("worktree list")]));
    expect(background.commands.some((command) => command.includes("--git-dir") && !command.includes("--is-inside-work-tree"))).toBe(false);
  });

  it("rejects binary reads when the selected runner cannot return binary output", async () => {
    const lanes = new LaneProcessRunner(createRunner("foreground"), { run: vi.fn() });

    await expect(lanes.runInBackground(() => lanes.runBinary("git", ["show"], { maxBytes: 8 })))
      .rejects.toThrow("Binary process output is unavailable.");
  });

  it("keeps foreground and background Effect-scheduled commands isolated in the same tick", async () => {
    const recorder = (): ProcessRunner & { commands: string[] } => {
      const commands: string[] = [];
      return {
        commands,
        run: async (_command, args) => {
          commands.push(args.slice(2).join(" "));
          await new Promise((resolve) => setTimeout(resolve, 1));
          return ok("D:\\Repo\\.git\n");
        }
      };
    };
    const foreground = recorder();
    const background = recorder();
    const lanes = new LaneProcessRunner(foreground, background);
    const service = new GitService(lanes);

    await Promise.all([
      lanes.runInBackground(() => service.getWorktreeAdminPaths("D:\\Repo")),
      service.getWorktreeAdminPaths("D:\\Repo"),
      lanes.runInBackground(() => service.getWorktreeAdminPaths("D:\\Repo")),
      service.getWorktreeAdminPaths("D:\\Repo")
    ]);

    expect(foreground.commands).toHaveLength(4);
    expect(background.commands).toHaveLength(4);
  });

  it("does not block a foreground read on an in-flight background validation for the same repo", async () => {
    // Read-context reuse is keyed by absolute paths, so use one that is absolute on every platform.
    const repoPath = path.resolve("D:/Repo");
    const gitDir = path.join(repoPath, ".git");
    const repoValidation = `true\n${repoPath}\n${gitDir}\n${gitDir}\n`;
    let releaseBackgroundValidation: () => void = () => {};
    const background: ProcessRunner = {
      run: vi.fn((_command, args) => {
        if (args.includes("--is-inside-work-tree")) {
          return new Promise<ProcessResult>((resolve) => {
            releaseBackgroundValidation = () => resolve(ok(repoValidation));
          });
        }
        return Promise.resolve(ok("0\t0\n"));
      })
    };
    const foreground: ProcessRunner & { run: ReturnType<typeof vi.fn> } = {
      run: vi.fn(async (_command, args) => {
        if (args.includes("--is-inside-work-tree")) return ok(repoValidation);
        if (args.includes("status")) return ok("");
        return ok("diff --git a/a.ts b/a.ts\n+change\n");
      })
    };
    const lanes = new LaneProcessRunner(foreground, background);
    const service = new GitService(lanes);

    const backgroundSync = lanes.runInBackground(() => service.getRepoSyncStatus(repoPath));
    const diff = await service.getFileDiff({ repoPath: repoPath, path: "a.ts", side: "staged" });

    expect(diff).toMatchObject({ kind: "text", text: "diff --git a/a.ts b/a.ts\n+change\n" });
    expect(foreground.run).toHaveBeenCalledWith("git", expect.arrayContaining(["--is-inside-work-tree"]), expect.anything());

    // Subsequent foreground reads reuse the settled cache without revalidating.
    foreground.run.mockClear();
    await service.getFileDiff({ repoPath: repoPath, path: "a.ts", side: "staged" });
    expect(foreground.run).not.toHaveBeenCalledWith("git", expect.arrayContaining(["--is-inside-work-tree"]), expect.anything());

    releaseBackgroundValidation();
    await expect(backgroundSync).resolves.toMatchObject({ isValid: true });
  });
});
