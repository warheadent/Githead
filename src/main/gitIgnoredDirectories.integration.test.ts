import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

describe("ignored directories with real Git", () => {
  it("lists only directories matched by ignore rules that hold no tracked files", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-ignored-dirs-"));
    const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" }
    });
    const write = async (relativePath: string, content = "x\n") => {
      await fs.mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true });
      await fs.writeFile(path.join(repo, relativePath), content);
    };
    try {
      git(["init", "-q"]);
      await write(".gitignore", "node_modules/\ndist/\n*.log\nforced/\n");
      await write("src/index.ts");
      await write("node_modules/pkg/index.js");
      await write("packages/a/node_modules/dep/index.js");
      await write("packages/b/debug.log");
      await write("forced/tracked.txt");
      await write("forced/other.txt");
      await fs.mkdir(path.join(repo, "dist"));
      git(["add", ".gitignore", "src/index.ts"]);
      git(["add", "-f", "forced/tracked.txt"]);

      const calls: Array<{ args: string[]; options: ProcessRunOptions | undefined }> = [];
      const actual = new NodeProcessRunner();
      const runner: ProcessRunner = { run: async (command, args, options) => {
        calls.push({ args, options });
        return actual.run(command, args, options);
      } };
      const directories = await new GitService(runner).getIgnoredDirectories(repo);

      // `packages/` and `packages/b/` only contain ignored files, but no rule
      // matches them, so new files there must still be watched.
      expect(directories.sort()).toEqual(["dist", "node_modules", "packages/a/node_modules"]);
      const statusCall = calls.find((call) => call.args.includes("status"));
      expect(statusCall?.args).toContain("--no-optional-locks");
      expect(statusCall?.options?.streamStdout).toBe(true);

      // Paths stay relative to a watched subdirectory.
      await expect(new GitService(runner).getIgnoredDirectories(path.join(repo, "packages"))).resolves.toEqual(["a/node_modules"]);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("bounds the number of returned directories", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-ignored-dirs-limit-"));
    try {
      execFileSync("git", ["-C", repo, "init", "-q"]);
      await fs.writeFile(path.join(repo, ".gitignore"), "cache/\n");
      for (const name of ["a", "b", "c"]) await fs.mkdir(path.join(repo, name, "cache"), { recursive: true });

      const directories = await new GitService(new NodeProcessRunner()).getIgnoredDirectories(repo, { maxEntries: 2 });

      expect(directories).toHaveLength(2);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("filters candidate directories with check-ignore and ls-files without running git status", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-ignored-candidates-"));
    const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" }
    });
    const write = async (relativePath: string, content = "x\n") => {
      await fs.mkdir(path.dirname(path.join(repo, relativePath)), { recursive: true });
      await fs.writeFile(path.join(repo, relativePath), content);
    };
    try {
      git(["init", "-q"]);
      await write(".gitignore", "node_modules/\ndist/\n*.log\nforced/\nfoo\\[1\\]/\n-dashdir/\nmy build dir/\n");
      await write("src/index.ts");
      await write("node_modules/pkg/index.js");
      await write("packages/a/node_modules/dep/index.js");
      await write("packages/b/debug.log");
      await write("forced/tracked.txt");
      await fs.mkdir(path.join(repo, "forced/sub"), { recursive: true });
      await fs.mkdir(path.join(repo, "dist"), { recursive: true });
      await fs.mkdir(path.join(repo, "foo[1]"), { recursive: true });
      await fs.mkdir(path.join(repo, "-dashdir"), { recursive: true });
      await fs.mkdir(path.join(repo, "my build dir"), { recursive: true });
      git(["add", ".gitignore", "src/index.ts"]);
      git(["add", "-f", "forced/tracked.txt"]);

      const calls: Array<{ args: string[]; options: ProcessRunOptions | undefined }> = [];
      const actual = new NodeProcessRunner();
      const runner: ProcessRunner = {
        run: async (command, args, options) => {
          calls.push({ args, options });
          return actual.run(command, args, options);
        }
      };
      const service = new GitService(runner);

      const ignored = await service.filterIgnoredDirectories(repo, [
        "src",
        "node_modules",
        "packages",
        "packages/a/node_modules/",
        "packages/b",
        "forced",
        "forced/sub",
        "./dist",
        "foo[1]",
        "-dashdir",
        "my build dir",
        "../outside",
        ""
      ]);

      expect(ignored.sort()).toEqual([
        "-dashdir",
        "dist",
        "foo[1]",
        "forced/sub",
        "my build dir",
        "node_modules",
        "packages/a/node_modules"
      ]);
      expect(calls.some((call) => call.args.includes("status"))).toBe(false);
      const checkIgnoreCall = calls.find((call) => call.args.includes("check-ignore"));
      expect(checkIgnoreCall?.args).toContain("--no-optional-locks");
      expect(checkIgnoreCall?.args).toContain("-z");
      expect(checkIgnoreCall?.args).toContain("--stdin");
      const lsFilesCall = calls.find((call) => call.args.includes("ls-files"));
      expect(lsFilesCall?.args).toContain("--no-optional-locks");
      expect(lsFilesCall?.args).toContain("--literal-pathspecs");
      expect(lsFilesCall?.options?.streamStdout).toBe(true);

      // Subdirectory repoPath keeps candidates relative to the watched directory.
      await expect(
        service.filterIgnoredDirectories(path.join(repo, "packages"), ["a/node_modules", "b"])
      ).resolves.toEqual(["a/node_modules"]);

      // Non-ignored candidates skip ls-files entirely.
      calls.length = 0;
      await expect(service.filterIgnoredDirectories(repo, ["src", "packages/b"])).resolves.toEqual([]);
      expect(calls.map((call) => call.args.find((arg) => arg === "check-ignore" || arg === "ls-files" || arg === "status"))).toEqual([
        "check-ignore"
      ]);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("never ignores a matched candidate directory that contains tracked files", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-ignored-tracked-guard-"));
    const git = (args: string[]) => execFileSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" }
    });
    try {
      git(["init", "-q"]);
      await fs.writeFile(path.join(repo, ".gitignore"), "forced/\ndist/\n");
      await fs.mkdir(path.join(repo, "forced/nested"), { recursive: true });
      await fs.writeFile(path.join(repo, "forced/nested/tracked.txt"), "keep\n");
      await fs.mkdir(path.join(repo, "dist"), { recursive: true });
      git(["add", ".gitignore"]);
      git(["add", "-f", "forced/nested/tracked.txt"]);

      // Force check-ignore to report `forced` and `forced/nested` alongside `dist`
      // so the real `git ls-files` safety verification is exercised directly.
      const actual = new NodeProcessRunner();
      const runner: ProcessRunner = {
        run: async (command, args, options) => {
          if (args.includes("check-ignore")) {
            return { exitCode: 0, stdout: "forced\0forced/nested\0dist\0", stderr: "" };
          }
          return actual.run(command, args, options);
        }
      };

      const ignored = await new GitService(runner).filterIgnoredDirectories(repo, ["forced", "forced/nested", "dist"]);
      expect(ignored).toEqual(["dist"]);
    } finally {
      await fs.rm(repo, { recursive: true, force: true });
    }
  });

  it("ignores colon-prefixed pathspec-magic candidates and surfaces submodule check-ignore errors for fallback", async () => {
    const parent = await fs.mkdtemp(path.join(os.tmpdir(), "githead-ignored-submodule-"));
    const sub = path.join(parent, "sub-origin");
    const repo = path.join(parent, "repo");
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null"
    };
    const git = (cwd: string, args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", env });
    try {
      await fs.mkdir(sub, { recursive: true });
      git(sub, ["init", "-q"]);
      git(sub, ["config", "user.name", "Test"]);
      git(sub, ["config", "user.email", "test@example.com"]);
      await fs.writeFile(path.join(sub, "README.md"), "sub\n");
      git(sub, ["add", "README.md"]);
      git(sub, ["commit", "-qm", "init sub"]);

      await fs.mkdir(repo, { recursive: true });
      git(repo, ["init", "-q"]);
      git(repo, ["config", "user.name", "Test"]);
      git(repo, ["config", "user.email", "test@example.com"]);
      await fs.writeFile(path.join(repo, ".gitignore"), "dist/\n");
      git(repo, ["add", ".gitignore"]);
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "mod"]);
      git(repo, ["commit", "-qm", "init repo"]);

      await fs.mkdir(path.join(repo, "dist"), { recursive: true });
      await fs.mkdir(path.join(repo, "mod/newdir"), { recursive: true });

      const service = new GitService(new NodeProcessRunner());

      // Colon-prefixed pathspec magic candidates are skipped rather than passed to check-ignore.
      await expect(service.filterIgnoredDirectories(repo, [":(top)dist", "dist"])).resolves.toEqual(["dist"]);

      // A candidate inside a submodule causes check-ignore to fail so RepoWatchService falls back to getIgnoredDirectories.
      await expect(service.filterIgnoredDirectories(repo, ["mod/newdir", "dist"])).rejects.toThrow();
      await expect(service.getIgnoredDirectories(repo)).resolves.toEqual(["dist"]);
    } finally {
      await fs.rm(parent, { recursive: true, force: true });
    }
  });
});
