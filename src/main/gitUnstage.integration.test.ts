import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { GitService, UNSTAGE_UPDATE_INDEX_MIN_PATHS } from "./gitService";
import { NodeProcessRunner, type ProcessRunner, type ProcessRunOptions } from "./processRunner";

const posixOnly = process.platform === "win32" ? it.skip : it;
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};
const restoreArgs = ["restore", "--staged"];
const removeArgs = ["rm", "--cached", "-r"];

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env, stdio: ["pipe", "pipe", "pipe"] });
}

async function write(repo: string, filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repo, filePath)), { recursive: true });
  await fs.writeFile(path.join(repo, filePath), content);
}

async function initRepo(repo: string, files: Record<string, string>, initArgs: string[] = []): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main", ...initArgs]);
  for (const [key, value] of [["user.name", "Githead Test"], ["user.email", "githead@example.test"], ["core.autocrlf", "false"]]) git(repo, ["config", key!, value!]);
  for (const [filePath, content] of Object.entries(files)) await write(repo, filePath, content);
}

function commitAll(repo: string): void {
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "Commit"]);
}

/** Entries with flags and cached stat data, the staged diff, and status. */
function snapshot(repo: string): string {
  return [
    ["ls-files", "-z", "--stage", "-v"],
    ["ls-files", "--stage", "--debug"],
    ["diff", "--cached", "-z", "--raw", "--no-abbrev", "--no-renames"],
    ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all"]
  ].map((args) => git(repo, args)).join("\n");
}

const half = UNSTAGE_UPDATE_INDEX_MIN_PATHS / 2;
const trackedPadding = Array.from({ length: half }, (_value, index) => `zz-bulk/tracked-${index}.txt`);
const newPadding = Array.from({ length: half }, (_value, index) => `zz-bulk/new-${index}.txt`);
const padding = [...trackedPadding, ...newPadding];

/** Stages paths without worktree files, which is much faster than writing a thousand files per scenario. */
function stageBlob(repo: string, paths: string[], content: string): void {
  const oid = git(repo, ["hash-object", "-w", "--stdin"], content).trim();
  git(repo, ["update-index", "-z", "--index-info"], paths.map((filePath) => `100644 ${oid}\t${filePath}\0`).join(""));
}

interface Scenario {
  /** Runs before the first commit. */
  files?: Record<string, string>;
  initArgs?: string[];
  /** Runs after the first commit and before the padding is staged. */
  setup?: (repo: string) => Promise<void> | void;
  paths?: string[];
  method: string;
  bulk?: boolean;
  noHead?: boolean;
}

describe("unstageFiles with real Git", { timeout: 60_000 }, () => {
  let directory = "";
  let counter = 0;
  const service = (commands: string[][], intercept?: (args: string[], options: ProcessRunOptions | undefined) => Promise<ProcessRunOptions | undefined>) => {
    const actual = new NodeProcessRunner();
    const runner: ProcessRunner = { run: async (command, args, options) => {
      commands.push(args);
      const adjusted = intercept ? await intercept(args, options) : options;
      return actual.run(command, args, { ...adjusted, env: { ...env, ...adjusted?.env } });
    } };
    return new GitService(runner);
  };
  const methods = (commands: string[][]): string => commands
    .map((args) => ["update-index", "restore", "rm", "hook"].find((name) => args.includes(name)))
    .filter(Boolean).join(", ");

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-unstage-real-"));
  });
  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function prepare(scenario: Omit<Scenario, "method">): Promise<{ repo: string; paths: string[] }> {
    counter += 1;
    const repo = path.join(directory, `repo-${counter}`);
    await initRepo(repo, scenario.files ?? { "a.txt": "a\n" }, scenario.initArgs);
    git(repo, ["add", "-A"]);
    if (!scenario.noHead) {
      if (scenario.bulk !== false) stageBlob(repo, trackedPadding, "old\n");
      git(repo, ["commit", "-qm", "Initial"]);
    }
    await scenario.setup?.(repo);
    if (scenario.bulk !== false) stageBlob(repo, padding, "new\n");
    return { repo, paths: [...scenario.paths ?? [], ...scenario.bulk === false ? [] : padding] };
  }

  /**
   * Unstages through GitService, puts the original index back, and runs the
   * original command in the same worktree, so cached stat data must match too.
   */
  async function expectSameAsBefore(scenario: Scenario): Promise<string> {
    const { repo, paths } = await prepare(scenario);
    const indexPath = path.join(repo, ".git", "index");
    const hookLog = path.join(repo, ".git", "hook-log");
    const original = await fs.readFile(indexPath);
    const { atime, mtime } = await fs.stat(indexPath);
    const readHookLog = async () => fs.readFile(hookLog, "utf8").catch(() => "");
    await fs.rm(hookLog, { force: true });

    const commands: string[][] = [];
    const result = await service(commands).unstageFiles({ repoPath: repo, paths });
    const actual = snapshot(repo);
    const actualHooks = await readHookLog();

    await fs.writeFile(indexPath, original);
    await fs.utimes(indexPath, atime, mtime);
    await fs.rm(hookLog, { force: true });
    const reference = spawnSync("git", [
      "-C", repo, "--literal-pathspecs", ...(scenario.noHead ? removeArgs : restoreArgs), "--pathspec-from-file=-", "--pathspec-file-nul"
    ], { encoding: "utf8", input: `${paths.join("\0")}\0`, env });

    expect(actual).toBe(snapshot(repo));
    expect(actualHooks).toBe(await readHookLog());
    expect(result).toMatchObject({ exitCode: reference.status, stdout: reference.stdout, stderr: reference.stderr });
    expect(methods(commands)).toBe(scenario.method);
    return actual;
  }

  /**
   * Logs what the hook can observe. It logs its folder by file ID, because
   * Git for Windows can name one folder in two ways: `git restore` enters the
   * worktree by its long path, while `git hook run` keeps the path it was
   * given, which may use 8.3 short names.
   */
  const writeHook = async (repo: string, name: string, exitCode = 0) => {
    await fs.mkdir(path.join(repo, ".git", "hooks"), { recursive: true });
    await fs.writeFile(path.join(repo, ".git", "hooks", name), `#!/bin/sh\n{ echo "${name} $*"; ls -di .; env | grep '^GIT_' | sort; git diff --cached --name-only; } >> .git/hook-log\necho out\necho err >&2\nexit ${exitCode}\n`, { mode: 0o755 });
  };

  it("unstages modifications, additions, deletions, renames, and unusual names through update-index", async () => {
    const odd = process.platform === "win32" ? ["-dash", "ünï [x].txt"] : ["-dash", "*.txt", "tab\tname", "line\nbreak", " lead", "trail ", "quote\"'", "ünï [x].txt", "back\\slash"];
    const result = await expectSameAsBefore({
      method: "update-index",
      files: { "a.txt": "a\n", "gone.txt": "gone\n", "from.txt": "renamed content\n", "other.txt": "o\n", ...Object.fromEntries(odd.map((name) => [name, "old\n"])) },
      paths: ["a.txt", "gone.txt", "from.txt", "to.txt", "staged-then-edited.txt", "staged-then-deleted.txt", ...odd],
      setup: async (repo) => {
        await write(repo, "a.txt", "a2\n");
        await write(repo, "other.txt", "stays staged\n");
        await write(repo, "stays-new.txt", "stays staged\n");
        await fs.rm(path.join(repo, "gone.txt"));
        await fs.rename(path.join(repo, "from.txt"), path.join(repo, "to.txt"));
        for (const name of [...odd, "staged-then-edited.txt", "staged-then-deleted.txt"]) await write(repo, name, "new\n");
        git(repo, ["add", "-A"]);
        await write(repo, "staged-then-edited.txt", "edited again\n");
        await fs.rm(path.join(repo, "staged-then-deleted.txt"));
      }
    });
    // Only the unselected changes are still staged.
    expect(result).toContain("M\0other.txt\0");
    expect(result).toContain("A\0stays-new.txt\0");
  });

  it("runs the same few commands however many files are selected", async () => {
    const run = async (extra: number) => {
      const files = Array.from({ length: extra }, (_value, index) => `zz-extra/${index}.txt`);
      const { repo, paths } = await prepare({ paths: files, setup: async (root) => {
        for (const filePath of files) await write(root, filePath, "extra\n");
        git(root, ["add", "-A"]);
      } });
      const commands: string[][] = [];
      await expect(service(commands).unstageFiles({ repoPath: repo, paths })).resolves.toMatchObject({ exitCode: 0 });
      return commands.map((args) => args.slice(2).join(" ").replaceAll(git(repo, ["rev-parse", "HEAD"]).trim(), "<head>")).sort();
    };
    const commands = await run(0);
    // Two repository checks, three config and hook reads, two listings, one write, and the HEAD check.
    expect(commands).toHaveLength(9);
    // No command receives a path: matching pathspecs is what made this slow.
    expect(commands.some((command) => command.includes("zz-") || command.includes("pathspec-from-file"))).toBe(false);
    expect(await run(300)).toEqual(commands);
  });

  it("keeps cached stat data for selected files that already match HEAD", async () => {
    const result = await expectSameAsBefore({ method: "update-index", paths: ["a.txt"] });
    const stat = /a\.txt\n\s+ctime: (\d+)/u.exec(result);
    expect(Number(stat?.[1])).toBeGreaterThan(0);
  });

  it("unstages intent-to-add entries through update-index", async () => {
    await expectSameAsBefore({
      method: "update-index",
      files: { "a.txt": "a\n", "again.txt": "again\n" },
      paths: ["intent.txt", "again.txt"],
      setup: async (repo) => {
        await write(repo, "intent.txt", "intent\n");
        await write(repo, "other-intent.txt", "intent\n");
        git(repo, ["update-index", "--force-remove", "again.txt"]);
        git(repo, ["add", "-N", "intent.txt", "other-intent.txt", "again.txt"]);
      }
    });
  });

  it("uses git restore when an entry may be intent-to-add over an empty file", async () => {
    await expectSameAsBefore({
      method: "restore",
      files: { "empty.txt": "" },
      paths: ["empty.txt"],
      setup: (repo) => {
        git(repo, ["update-index", "--force-remove", "empty.txt"]);
        git(repo, ["add", "-N", "empty.txt"]);
      }
    });
  });

  posixOnly("unstages mode changes, symlinks, and type changes through update-index", async () => {
    await expectSameAsBefore({
      method: "update-index",
      files: { "run.sh": "run\n", "to-link": "file\n", "from-link": "placeholder\n" },
      paths: ["run.sh", "to-link", "from-link", "new-link"],
      setup: async (repo) => {
        await fs.rm(path.join(repo, "from-link"));
        await fs.symlink("run.sh", path.join(repo, "from-link"));
        commitAll(repo);
        await fs.chmod(path.join(repo, "run.sh"), 0o755);
        await fs.rm(path.join(repo, "to-link"));
        await fs.symlink("run.sh", path.join(repo, "to-link"));
        await fs.rm(path.join(repo, "from-link"));
        await write(repo, "from-link", "file\n");
        await fs.symlink("run.sh", path.join(repo, "new-link"));
        git(repo, ["add", "-A"]);
      }
    });
  });

  it("unstages .gitattributes and works with core.ignorecase through update-index", async () => {
    await expectSameAsBefore({
      method: "update-index",
      paths: [".gitattributes", "Case.txt"],
      setup: async (repo) => {
        git(repo, ["config", "core.ignorecase", "true"]);
        await write(repo, ".gitattributes", "*.txt text eol=crlf\n");
        await write(repo, "Case.txt", "case\n");
        git(repo, ["add", "-A"]);
      }
    });
  });

  it("unstages through update-index in SHA-256 repositories", async () => {
    await expectSameAsBefore({ method: "update-index", initArgs: ["--object-format=sha256"] });
  });

  it("restores a file under a path that is an unselected staged file through update-index", async () => {
    await expectSameAsBefore({
      method: "update-index",
      files: { "dir/inner.txt": "inner\n" },
      paths: ["dir/inner.txt"],
      setup: async (repo) => {
        await fs.rm(path.join(repo, "dir"), { recursive: true });
        await write(repo, "dir", "file\n");
        git(repo, ["add", "-A"]);
      }
    });
  });

  it.each<[string, Omit<Scenario, "method">]>([
    ["selections below the bulk size", { bulk: false, paths: ["a.txt"], setup: async (repo) => { await write(repo, "a.txt", "a2\n"); git(repo, ["add", "-A"]); } }],
    ["a path Git does not know", { paths: ["missing.txt"] }],
    ["a file replaced by a directory", {
      files: { swap: "file\n" },
      paths: ["swap", "swap/inner.txt"],
      setup: async (repo) => {
        await fs.rm(path.join(repo, "swap"));
        await write(repo, "swap/inner.txt", "inner\n");
        git(repo, ["add", "-A"]);
      }
    }],
    ["only the file side of a directory replaced by a file", {
      files: { "swap/inner.txt": "inner\n" },
      paths: ["swap"],
      setup: async (repo) => {
        await fs.rm(path.join(repo, "swap"), { recursive: true });
        await write(repo, "swap", "file\n");
        git(repo, ["add", "-A"]);
      }
    }],
    ["a directory path", { files: { "dir/a.txt": "a\n" }, paths: ["dir"], setup: async (repo) => { await write(repo, "dir/a.txt", "a2\n"); git(repo, ["add", "-A"]); } }],
    ["conflicted entries", {
      files: { "conflict.txt": "base\n" },
      paths: ["conflict.txt"],
      setup: (repo) => {
        const oid = git(repo, ["rev-parse", "HEAD:conflict.txt"]).trim();
        git(repo, ["update-index", "--force-remove", "conflict.txt"]);
        git(repo, ["update-index", "--index-info"], [1, 2, 3].map((stage) => `100644 ${oid} ${stage}\tconflict.txt\n`).join(""));
      }
    }],
    ["skip-worktree and assume-unchanged entries", {
      files: { "skip.txt": "s\n", "assume.txt": "a\n" },
      paths: ["skip.txt", "assume.txt"],
      setup: async (repo) => {
        for (const name of ["skip.txt", "assume.txt"]) await write(repo, name, "changed\n");
        git(repo, ["add", "-A"]);
        git(repo, ["update-index", "--skip-worktree", "skip.txt"]);
        git(repo, ["update-index", "--assume-unchanged", "assume.txt"]);
      }
    }],
    ["a sparse checkout", {
      files: { "inside/a.txt": "a\n", "outside/b.txt": "b\n" },
      paths: ["inside/a.txt"],
      setup: async (repo) => {
        await write(repo, "inside/a.txt", "a2\n");
        git(repo, ["add", "-A"]);
        git(repo, ["config", "core.sparseCheckout", "true"]);
        await fs.mkdir(path.join(repo, ".git", "info"), { recursive: true });
        await fs.writeFile(path.join(repo, ".git", "info", "sparse-checkout"), "/inside/\n/zz-bulk/\n");
      }
    }],
    ["core.ignoreStat", { setup: (repo) => { git(repo, ["config", "core.ignoreStat", "true"]); } }],
    ["a submodule", {
      paths: ["vendor/lib"],
      setup: (repo) => { git(repo, ["update-index", "--add", "--cacheinfo", `160000,${git(repo, ["rev-parse", "HEAD"]).trim()},vendor/lib`]); }
    }],
    // Git 2.54 and later run these; older versions ignore the settings.
    ...["post-index-change", "post-checkout"].map((event): [string, Omit<Scenario, "method">] => [`a config-based ${event} hook`, {
      setup: (repo) => {
        git(repo, ["config", "hook.example.command", `echo "${event}" >> .git/hook-log; echo out; echo err >&2; true`]);
        git(repo, ["config", "hook.example.event", event]);
      }
    }]),
    ["a post-checkout hook disabled by config", {
      setup: async (repo) => {
        await writeHook(repo, "post-checkout");
        git(repo, ["config", "hook.post-checkout.enabled", "false"]);
      }
    }]
  ])("unstages %s through git restore", async (_name, scenario) => {
    await expectSameAsBefore({ ...scenario, method: "restore" });
  });

  it.each([0, 3])("runs post-checkout once with the same input and result as git restore (exit %s)", async (exitCode) => {
    await expectSameAsBefore({ method: "update-index, hook", setup: (repo) => writeHook(repo, "post-checkout", exitCode) });
  });

  it("runs post-checkout from core.hooksPath", async () => {
    await expectSameAsBefore({
      method: "update-index, hook",
      setup: async (repo) => {
        await writeHook(repo, "post-checkout");
        await fs.rename(path.join(repo, ".git", "hooks"), path.join(repo, ".git", "custom-hooks"));
        git(repo, ["config", "core.hooksPath", ".git/custom-hooks"]);
      }
    });
  });

  it("uses git restore with a post-index-change hook", async () => {
    await expectSameAsBefore({ method: "restore", setup: (repo) => writeHook(repo, "post-index-change") });
  });

  it("unstages before the first commit through update-index", async () => {
    await expectSameAsBefore({
      method: "update-index",
      noHead: true,
      paths: ["a.txt", "deleted.txt"],
      files: { "a.txt": "a\n", "deleted.txt": "d\n", "stays.txt": "s\n" },
      setup: async (repo) => {
        await fs.rm(path.join(repo, "deleted.txt"));
        // post-checkout does not run for git rm.
        await writeHook(repo, "post-checkout");
      }
    });
  });

  it.each([
    ["a file edited after staging", async (repo: string) => { await write(repo, "a.txt", "edited after staging\n"); }],
    ["a file touched after staging", async (repo: string) => { await fs.utimes(path.join(repo, "a.txt"), 1_000_000, 1_000_000); }],
    ["an intent-to-add file", async (repo: string) => { git(repo, ["update-index", "--force-remove", "a.txt"]); git(repo, ["add", "-N", "a.txt"]); }]
  ])("leaves %s before the first commit to git rm", async (_name, setup) => {
    await expectSameAsBefore({ method: "rm", noHead: true, paths: ["a.txt"], setup });
  });

  it("uses git restore from a subdirectory, where pathspecs are relative", async () => {
    const { repo } = await prepare({
      setup: async (root) => {
        await write(root, "sub/file.txt", "nested\n");
        stageBlob(root, padding.map((filePath) => `sub/${filePath}`), "nested\n");
      }
    });
    const commands: string[][] = [];
    await expect(service(commands).unstageFiles({ repoPath: path.join(repo, "sub"), paths: padding })).resolves.toMatchObject({ exitCode: 0 });
    expect(methods(commands)).toBe("restore");
    expect(git(repo, ["diff", "--cached", "--name-only"]).trim().split("\n").sort()).toEqual([...padding].sort());
  });

  it("applies the new HEAD when a commit lands while unstaging", async () => {
    const { repo, paths } = await prepare({});
    const commands: string[][] = [];
    const result = await service(commands, async (args, options) => {
      if (args.includes("update-index")) git(repo, ["commit", "-qm", "Concurrent"]);
      return options;
    }).unstageFiles({ repoPath: repo, paths });
    expect(result.exitCode).toBe(0);
    expect(methods(commands)).toBe("update-index, restore");
    expect(git(repo, ["diff", "--cached", "--name-only"])).toBe("");
  });

  it("reports a locked index once and changes nothing", async () => {
    const { repo, paths } = await prepare({});
    const before = snapshot(repo);
    const lock = path.join(repo, ".git", "index.lock");
    await fs.writeFile(lock, "");
    const commands: string[][] = [];
    const result = await service(commands).unstageFiles({ repoPath: repo, paths });
    expect(result.exitCode).toBe(128);
    expect(result.stderr).toContain("index.lock': File exists");
    expect(methods(commands)).toBe("update-index");
    await fs.rm(lock);
    expect(snapshot(repo)).toBe(before);
  });

  // Windows ends processes forcibly, so Git cannot remove its lock there, as with git restore.
  posixOnly("leaves no index.lock and an unchanged index when cancelled", async () => {
    const { repo, paths } = await prepare({});
    const before = snapshot(repo);
    const lock = path.join(repo, ".git", "index.lock");
    const exists = () => fs.access(lock).then(() => true, () => false);
    const controller = new AbortController();
    let sawLock = false;
    const operation = service([], async (args, options) => {
      if (!args.includes("update-index")) return { ...options, signal: controller.signal };
      const { stdin: _stdin, ...rest } = options ?? {};
      // Hold stdin open so update-index waits with the lock taken.
      return { ...rest, signal: controller.signal, onInputReady: () => {
        void (async () => {
          for (let attempt = 0; attempt < 500 && !sawLock; attempt++) {
            sawLock = await exists();
            if (!sawLock) await new Promise((resolve) => setTimeout(resolve, 10));
          }
          controller.abort();
        })();
      } };
    }).unstageFiles({ repoPath: repo, paths });
    const outcome = await operation.catch(() => ({ exitCode: -1 }));
    expect(outcome.exitCode).not.toBe(0);
    expect(sawLock).toBe(true);
    expect(await exists()).toBe(false);
    expect(snapshot(repo)).toBe(before);
  });
});
