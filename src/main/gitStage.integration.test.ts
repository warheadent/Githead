import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { GitService, STAGE_UPDATE_INDEX_MIN_PATHS } from "./gitService";
import { NodeProcessRunner, type ProcessRunner } from "./processRunner";

const posixOnly = process.platform === "win32" ? it.skip : it;
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env, stdio: ["pipe", "pipe", "pipe"] });
}

function tryGit(cwd: string, args: string[], input?: string): { exitCode: number; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env });
  return { exitCode: result.status ?? -1, stderr: result.stderr };
}

async function write(repo: string, filePath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repo, filePath)), { recursive: true });
  await fs.writeFile(path.join(repo, filePath), content);
}

async function initRepo(repo: string, files: Record<string, string>): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "user.name", "Githead Test"]);
  git(repo, ["config", "user.email", "githead@example.test"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  // git init enables ignorecase on Windows and macOS, which routes bulk stages
  // with new files to git add. Pin it so every platform exercises the same plan;
  // the ignorecase scenario turns it back on.
  git(repo, ["config", "core.ignorecase", "false"]);
  git(repo, ["config", "protocol.file.allow", "always"]);
  for (const [filePath, content] of Object.entries(files)) await write(repo, filePath, content);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "Initial"]);
}

/** Index entries with flags plus the staged diff. */
function snapshot(repo: string): string {
  return `${git(repo, ["ls-files", "-z", "--stage", "-v"])}\n${git(repo, ["diff", "--cached", "-z", "--name-status", "--no-renames"])}`;
}

interface Scenario {
  setup: (repo: string) => Promise<void>;
  paths: string[];
  /**
   * `update-index`: planned and succeeded. `add`: the planner chose git add.
   * `update-index, add`: update-index refused a path and git add reran.
   */
  method: "update-index" | "add" | "update-index, add";
  /** Paths `git add` receives in the reference repository, after submodule filtering. */
  referencePaths?: string[];
  /**
   * Adds enough new files to reach the bulk path, where update-index can be
   * used (default). Without it, small selections always use git add.
   */
  bulk?: boolean;
  /**
   * Tracked files under an ignored directory: `git add` stages them but also
   * exits 1 with "The following paths are ignored", while update-index exits
   * 0 quietly. The index must still match.
   */
  acceptIgnoredDirectoryWarning?: boolean;
}

const bulkPadding = Array.from({ length: STAGE_UPDATE_INDEX_MIN_PATHS }, (_value, index) => `zz-bulk/new-${index}.txt`);

// Each scenario builds twin repositories with 100+ files; Windows process spawns are slow.
describe("stageFiles with real Git", { timeout: 60_000 }, () => {
  let directory = "";
  let counter = 0;
  const service = (commands: string[][]) => {
    const actual = new NodeProcessRunner();
    const runner: ProcessRunner = { run: (command, args, options) => {
      commands.push(args);
      return actual.run(command, args, { ...options, env: { ...env, ...options?.env } });
    } };
    return new GitService(runner);
  };

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-stage-real-"));
  });
  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  /** Stages through GitService and through plain `git add` in an identical repository, then compares the indexes. */
  async function expectSameAsGitAdd(scenario: Scenario): Promise<void> {
    counter += 1;
    const actualRepo = path.join(directory, `${counter}-service`);
    const referenceRepo = path.join(directory, `${counter}-git-add`);
    const padding = scenario.bulk === false ? [] : bulkPadding;
    for (const repo of [actualRepo, referenceRepo]) {
      await scenario.setup(repo);
      for (const filePath of padding) await write(repo, filePath, `${filePath}\n`);
    }

    const commands: string[][] = [];
    const result = await service(commands).stageFiles({ repoPath: actualRepo, paths: [...scenario.paths, ...padding] });
    const referencePaths = [...scenario.referencePaths ?? scenario.paths, ...padding];
    const reference = tryGit(referenceRepo, ["--literal-pathspecs", "add", "--pathspec-from-file=-", "--pathspec-file-nul"], `${referencePaths.join("\0")}\0`);

    expect(snapshot(actualRepo)).toBe(snapshot(referenceRepo));
    if (scenario.acceptIgnoredDirectoryWarning) {
      expect(reference.exitCode).toBe(1);
      expect(reference.stderr).toContain("The following paths are ignored");
      expect(result).toMatchObject({ exitCode: 0, stderr: "" });
    } else {
      expect(result.exitCode === 0, result.stderr).toBe(reference.exitCode === 0);
      expect(result.stderr).toBe(reference.stderr);
    }
    const methods = commands
      .map((args) => args.includes("update-index") ? "update-index" : args.includes("add") ? "add" : null)
      .filter(Boolean);
    expect(methods.join(", ")).toBe(scenario.method);
  }

  it.each([false, true])("stages names with leading or trailing whitespace verbatim (bulk: %s)", async (bulk) => {
    // Windows forbids trailing spaces in file names, so only the leading case runs there.
    const names = [" lead.txt", "dir/ inner.txt", ...(process.platform === "win32" ? [] : ["trail.txt ", "both "])];
    await expectSameAsGitAdd({
      method: bulk ? "update-index" : "add",
      bulk,
      paths: [...names, "lead.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "lead.txt": "namesake\n", " lead.txt": "tracked\n" });
        for (const name of names) await write(repo, name, `${name} changed\n`);
      }
    });
  });

  it("stages small selections with git add", async () => {
    await expectSameAsGitAdd({
      method: "add",
      bulk: false,
      paths: ["a.txt", "gone.txt", "new.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n", "gone.txt": "gone\n" });
        await write(repo, "a.txt", "a2\n");
        await fs.rm(path.join(repo, "gone.txt"));
        await write(repo, "new.txt", "new\n");
      }
    });
  });

  it("keeps the index case for new files with core.ignorecase", async () => {
    const files = Object.fromEntries(Array.from({ length: STAGE_UPDATE_INDEX_MIN_PATHS }, (_value, index) => [`src/f${index}.txt`, `${index}\n`]));
    const ignoreCase = async (repo: string) => {
      await initRepo(repo, files);
      git(repo, ["config", "core.ignorecase", "true"]);
      for (const filePath of Object.keys(files)) await write(repo, filePath, "changed\n");
    };
    const caseFolded = async (repo: string) => {
      await ignoreCase(repo);
      // Only the directory's on-disk case differs from the index.
      await fs.rename(path.join(repo, "src"), path.join(repo, "SRC"));
    };
    await expectSameAsGitAdd({
      method: "add",
      paths: ["SRC/new.txt"],
      setup: async (repo) => {
        await caseFolded(repo);
        await write(repo, "SRC/new.txt", "new\n");
      }
    });
    // A case-sensitive filesystem cannot fold tracked paths, so this only
    // checks that core.ignorecase alone keeps tracked-only bulk stages on
    // update-index. Selected tracked paths are index paths, so update-index
    // finds the existing entries just as `git add` does.
    await expectSameAsGitAdd({
      method: "update-index",
      bulk: false,
      paths: Object.keys(files),
      setup: ignoreCase
    });
  });

  it("stages modifications, deletions, and new files with unusual names through update-index", async () => {
    const names = [
      "new dir/ünï [x].txt", "-dash.txt", "sp ace.txt", "#hash.txt", ".gitignore", "git~", ".github/ci.yml",
      // Not valid Windows file names.
      ...(process.platform === "win32" ? [] : ["glob *?.txt", ":(top)magic.txt"])
    ];
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["a.txt", "gone.txt", "src/nested/b.txt", "src/nested/gone.txt", ...names],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n", "gone.txt": "gone\n", "src/nested/b.txt": "b\n", "src/nested/gone.txt": "g\n", "keep.txt": "keep\n" });
        await write(repo, "a.txt", "a2\n");
        await write(repo, "src/nested/b.txt", "b2\n");
        await fs.rm(path.join(repo, "gone.txt"));
        await fs.rm(path.join(repo, "src/nested/gone.txt"));
        for (const name of names) await write(repo, name, `# ${name}\n`);
        await write(repo, "keep.txt", "unselected\n");
        await write(repo, "unselected.txt", "unselected\n");
      }
    });
  });

  it("reads whole listings for large selections and still matches git add", async () => {
    const files = Object.fromEntries(Array.from({ length: 60 }, (_value, index) => [`src/m${index % 4}/f${index}.txt`, `${index}\n`]));
    const modified = Object.keys(files).slice(0, 40);
    const added = Array.from({ length: 10 }, (_value, index) => `src/m${index % 4}/new ${index}.txt`);
    await expectSameAsGitAdd({
      method: "update-index",
      paths: [...modified, ...added, "src/m0/f20.txt"],
      setup: async (repo) => {
        await initRepo(repo, { ...files, ".gitignore": "*.log\n" });
        for (const filePath of modified) await write(repo, filePath, "changed\n");
        for (const filePath of added) await write(repo, filePath, "new\n");
        await fs.rm(path.join(repo, "src/m0/f20.txt"));
        await write(repo, "noise.log", "ignored\n");
        await write(repo, "src/m1/unselected.txt", "unselected\n");
      }
    });
    await expectSameAsGitAdd({
      method: "add",
      paths: [...modified, "noise.log"],
      setup: async (repo) => {
        await initRepo(repo, { ...files, ".gitignore": "*.log\n" });
        for (const filePath of modified) await write(repo, filePath, "changed\n");
        await write(repo, "noise.log", "ignored\n");
      }
    });
  });

  it("applies clean filters and end-of-line normalization like git add", async () => {
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["upper.up", "crlf.txt", "bin.dat"],
      setup: async (repo) => {
        await initRepo(repo, { "crlf.txt": "one\n", ".gitattributes": "*.up filter=upper\n" });
        git(repo, ["config", "filter.upper.clean", "tr a-z A-Z"]);
        git(repo, ["config", "filter.upper.smudge", "cat"]);
        await write(repo, ".gitattributes", "*.up filter=upper\n*.txt text eol=lf\n*.dat -text\n");
        await write(repo, "upper.up", "make me loud\n");
        await write(repo, "crlf.txt", "one\r\ntwo\r\n");
        await write(repo, "bin.dat", "raw\r\n\0bytes");
      }
    });
    // An irreversible conversion makes update-index exit before writing the
    // index, and git add then reports the same refusal.
    await expectSameAsGitAdd({
      method: "update-index, add",
      paths: ["mixed.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "mixed.txt": "one\n" });
        git(repo, ["config", "core.safecrlf", "true"]);
        git(repo, ["config", "core.autocrlf", "input"]);
        await write(repo, "mixed.txt", "one\r\ntwo\n");
      }
    });
  });

  it("stages selections that include an attributes file through git add", async () => {
    // A deleted .gitattributes falls back to its index copy, so update-index
    // would still apply the filter to the files listed before it.
    const files = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`f${index}.up`, "original\n"]));
    await expectSameAsGitAdd({
      method: "add",
      paths: [...Object.keys(files), ".gitattributes"],
      setup: async (repo) => {
        await initRepo(repo, { ...files, ".gitattributes": "*.up filter=upper\n" });
        git(repo, ["config", "filter.upper.clean", "tr a-z A-Z"]);
        git(repo, ["config", "filter.upper.smudge", "cat"]);
        await fs.rm(path.join(repo, ".gitattributes"));
        for (const name of Object.keys(files)) await write(repo, name, "changed\n");
      }
    });
  });

  it("stages with git add under core.ignoreStat", async () => {
    // git add only marks an unchanged entry assume-unchanged when its stat
    // data is racy, which depends on timestamp timing, so the selection holds
    // changed files only and the scenario pins the git add route.
    await expectSameAsGitAdd({
      method: "add",
      paths: ["changed.txt", "also-changed.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "changed.txt": "a\n", "also-changed.txt": "b\n", "unchanged.txt": "c\n" });
        git(repo, ["config", "core.ignoreStat", "true"]);
        await write(repo, "changed.txt", "changed\n");
        await write(repo, "also-changed.txt", "changed too\n");
      }
    });
  });

  it("stages tracked files under an ignored directory through update-index without git add's warning", async () => {
    await expectSameAsGitAdd({
      method: "update-index",
      acceptIgnoredDirectoryWarning: true,
      bulk: false,
      paths: Array.from({ length: STAGE_UPDATE_INDEX_MIN_PATHS }, (_value, index) => `src/f${index}.txt`),
      setup: async (repo) => {
        const files = Object.fromEntries(Array.from({ length: STAGE_UPDATE_INDEX_MIN_PATHS }, (_value, index) => [`src/f${index}.txt`, `${index}\n`]));
        await initRepo(repo, files);
        await write(repo, ".gitignore", "src/\n");
        for (const filePath of Object.keys(files)) await write(repo, filePath, "changed\n");
      }
    });
  });

  it("stages intent-to-add entries through update-index", async () => {
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["intent.txt", "intent-gone.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        await write(repo, "intent.txt", "later\n");
        await write(repo, "intent-gone.txt", "later\n");
        git(repo, ["add", "-N", "intent.txt", "intent-gone.txt"]);
        await write(repo, "intent.txt", "content\n");
        await fs.rm(path.join(repo, "intent-gone.txt"));
      }
    });
  });

  /**
   * Commits `files` (plus anything `base` creates), then applies `change` on
   * two branches and merges them, leaving conflicts.
   */
  async function conflictedRepo(
    repo: string,
    files: Record<string, string>,
    change: (repo: string, side: "main" | "other") => Promise<void>,
    base?: (repo: string) => Promise<void>
  ): Promise<void> {
    await initRepo(repo, files);
    if (base) {
      await base(repo);
      git(repo, ["add", "-A"]);
      git(repo, ["commit", "-qm", "Base"]);
    }
    git(repo, ["checkout", "-qb", "other"]);
    await change(repo, "other");
    git(repo, ["commit", "-qam", "Other"]);
    git(repo, ["checkout", "-q", "main"]);
    await change(repo, "main");
    git(repo, ["commit", "-qam", "Main"]);
    tryGit(repo, ["merge", "-q", "other"]);
  }

  it("resolves conflicts through git add", async () => {
    await expectSameAsGitAdd({
      method: "add",
      paths: ["conflict.txt", "conflict-gone.txt", "conflict-removed.txt", "conflict-kept.txt"],
      setup: async (repo) => {
        const base = { "conflict.txt": "base\n", "conflict-gone.txt": "base\n", "conflict-removed.txt": "base\n", "conflict-kept.txt": "base\n" };
        await conflictedRepo(repo, base, async (target, side) => {
          if (side === "other") {
            for (const filePath of Object.keys(base)) await write(target, filePath, "other\n");
            return;
          }
          await write(target, "conflict.txt", "main\n");
          await write(target, "conflict-removed.txt", "main\n");
          git(target, ["rm", "-q", "conflict-gone.txt", "conflict-kept.txt"]);
        });
        await write(repo, "conflict.txt", "resolved\n");
        // Unmerged entries whose worktree files are missing stage as deletions.
        await fs.rm(path.join(repo, "conflict-gone.txt"));
        await fs.rm(path.join(repo, "conflict-removed.txt"));
      }
    });
  });

  posixOnly("keeps conflicted executable bits and symlink types with core.fileMode and core.symlinks off", async () => {
    // `git add` takes the mode from the stage-2 entry when the filesystem
    // cannot be trusted; update-index would record plain 100644 files.
    await expectSameAsGitAdd({
      method: "add",
      paths: ["run.sh", "link"],
      setup: async (repo) => {
        await conflictedRepo(repo, { "run.sh": "base\n" }, async (target, side) => {
          await write(target, "run.sh", `${side}\n`);
          await fs.rm(path.join(target, "link"));
          await fs.symlink(`${side}-target`, path.join(target, "link"));
        }, async (target) => {
          await fs.chmod(path.join(target, "run.sh"), 0o755);
          await fs.symlink("base-target", path.join(target, "link"));
        });
        expect(git(repo, ["ls-files", "--unmerged", "--", "run.sh", "link"])).toMatch(/^100755 .* 2\trun\.sh$/mu);
        expect(git(repo, ["ls-files", "--unmerged", "--", "run.sh", "link"])).toMatch(/^120000 .* 2\tlink$/mu);
        git(repo, ["config", "core.fileMode", "false"]);
        git(repo, ["config", "core.symlinks", "false"]);
        // Resolve as a checkout without exec bits or symlinks would leave them.
        await write(repo, "run.sh", "resolved\n");
        await fs.chmod(path.join(repo, "run.sh"), 0o644);
        await fs.rm(path.join(repo, "link"));
        await write(repo, "link", "resolved-target");
      }
    });
  });

  it("stages deletions of tracked files replaced by empty or ignored-only directories through update-index", async () => {
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["empty", "ignored-only"],
      setup: async (repo) => {
        await initRepo(repo, { empty: "file\n", "ignored-only": "file\n", ".gitignore": "*.log\n" });
        await fs.rm(path.join(repo, "empty"));
        await fs.rm(path.join(repo, "ignored-only"));
        await fs.mkdir(path.join(repo, "empty"));
        await write(repo, "ignored-only/debug.log", "ignored\n");
      }
    });
  });

  posixOnly("stages executable bits, symlinks, and control-character names like git add", async () => {
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["run.sh", "link", "tab\tname.txt", "new\nline.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "run.sh": "echo\n" });
        await fs.chmod(path.join(repo, "run.sh"), 0o755);
        await fs.symlink("run.sh", path.join(repo, "link"));
        await write(repo, "tab\tname.txt", "tab\n");
        await write(repo, "new\nline.txt", "newline\n");
      }
    });
    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["run.sh"],
      setup: async (repo) => {
        await initRepo(repo, { "run.sh": "echo\n" });
        git(repo, ["config", "core.fileMode", "false"]);
        await fs.chmod(path.join(repo, "run.sh"), 0o755);
        await write(repo, "run.sh", "echo changed\n");
      }
    });
  });

  it.each<[string, Omit<Scenario, "method">]>([
    ["ignored files", {
      paths: ["ignored.log", "build/out.txt", "good.txt"],
      setup: async (repo) => {
        await initRepo(repo, { ".gitignore": "*.log\nbuild/\n!keep.log\n" });
        await write(repo, "ignored.log", "x\n");
        await write(repo, "build/out.txt", "x\n");
        await write(repo, "good.txt", "x\n");
      }
    }],
    ["missing untracked paths", {
      paths: ["missing.txt", "a.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        await write(repo, "a.txt", "a2\n");
      }
    }],
    ["a tracked file replaced by a directory", {
      paths: ["a"],
      setup: async (repo) => {
        await initRepo(repo, { a: "file\n" });
        await fs.rm(path.join(repo, "a"));
        await write(repo, "a/inner.txt", "inner\n");
      }
    }],
    ["directory paths", {
      paths: ["dir", "other/"],
      setup: async (repo) => {
        await initRepo(repo, { "dir/a.txt": "a\n" });
        await write(repo, "dir/a.txt", "a2\n");
        await write(repo, "dir/new.txt", "new\n");
        await write(repo, "other/new.txt", "new\n");
      }
    }],
    ["files inside nested repositories", {
      paths: ["nested/file.txt", "nested/new.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        await initRepo(path.join(repo, "nested"), { "file.txt": "inner\n" });
        await write(path.join(repo, "nested"), "file.txt", "inner2\n");
        await write(path.join(repo, "nested"), "new.txt", "new\n");
      }
    }],
    ["nested repository paths", {
      paths: ["nested", "nested-dir/"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        await initRepo(path.join(repo, "nested"), { "file.txt": "inner\n" });
        await initRepo(path.join(repo, "nested-dir"), { "file.txt": "inner\n" });
      }
    }],
    ["a tracked file replaced by a nested repository", {
      paths: ["lib"],
      setup: async (repo) => {
        await initRepo(repo, { lib: "file\n" });
        await fs.rm(path.join(repo, "lib"));
        await initRepo(path.join(repo, "lib"), { "file.txt": "inner\n" });
      }
    }],
    ["skip-worktree and assume-unchanged entries", {
      paths: ["skip.txt", "skip-gone.txt", "assume.txt", "assume-gone.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "skip.txt": "s\n", "skip-gone.txt": "s\n", "assume.txt": "a\n", "assume-gone.txt": "a\n" });
        git(repo, ["update-index", "--skip-worktree", "skip.txt", "skip-gone.txt"]);
        git(repo, ["update-index", "--assume-unchanged", "assume.txt", "assume-gone.txt"]);
        await write(repo, "skip.txt", "changed\n");
        await write(repo, "assume.txt", "changed\n");
        await fs.rm(path.join(repo, "skip-gone.txt"));
        await fs.rm(path.join(repo, "assume-gone.txt"));
      }
    }],
    ["new files in a sparse checkout", {
      paths: ["outside/new.txt", "inside/new.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "inside/a.txt": "a\n", "outside/b.txt": "b\n" });
        git(repo, ["sparse-checkout", "set", "inside"]);
        await write(repo, "outside/new.txt", "new\n");
        await write(repo, "inside/new.txt", "new\n");
      }
    }],
    ...(["--cone", "--no-cone"] as const).map((mode): [string, Omit<Scenario, "method">] => [`tracked files outside a ${mode.slice(2)} sparse checkout`, {
      paths: ["outside/b.txt", "inside/a.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "inside/a.txt": "a\n", "outside/b.txt": "b\n" });
        git(repo, ["sparse-checkout", "set", mode, mode === "--cone" ? "inside" : "/inside/"]);
        await write(repo, "outside/b.txt", "changed\n");
        await write(repo, "inside/a.txt", "changed\n");
        // Git clears skip-worktree for files present on disk.
        git(repo, ["update-index", "--no-skip-worktree", "outside/b.txt"]);
        expect(git(repo, ["ls-files", "-t", "outside/b.txt"])).toBe("H outside/b.txt\n");
      }
    }]),
    ["names Git refuses to track", {
      paths: ["git~1", ".GIT.", "dir/.git /x", "ok.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        // On Windows, git~1 is the 8.3 short name of the .git directory itself.
        for (const name of ["ok.txt", ...(process.platform === "win32" ? [] : ["git~1", ".GIT.", "dir/.git /x"])]) await write(repo, name, "x\n");
      }
    }]
  ])("stages %s through git add", async (_name, scenario) => {
    await expectSameAsGitAdd({ ...scenario, method: "add" });
  });

  it("stages a new file where a deleted tracked file was through git add", async () => {
    // `ls-files --killed` reports the file/directory conflict, so the planner
    // chooses git add before update-index can refuse the path.
    await expectSameAsGitAdd({
      method: "add",
      paths: ["a/inner.txt"],
      setup: async (repo) => {
        await initRepo(repo, { a: "file\n" });
        await fs.rm(path.join(repo, "a"));
        await write(repo, "a/inner.txt", "inner\n");
      }
    });
  });

  posixOnly("stages a symlinked .gitmodules through git add", async () => {
    await expectSameAsGitAdd({
      method: "add",
      paths: [".gitmodules", "ok.txt"],
      setup: async (repo) => {
        await initRepo(repo, { "a.txt": "a\n" });
        await fs.symlink("a.txt", path.join(repo, ".gitmodules"));
        await write(repo, "ok.txt", "x\n");
      }
    });
  });

  it("drops submodules with only internal changes and stages submodule commits with git add", async () => {
    const child = path.join(directory, "child");
    await initRepo(child, { "inner.txt": "inner\n" });
    const withSubmodule = async (repo: string) => {
      await initRepo(repo, { "a.txt": "a\n" });
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", child, "vendor/lib"]);
      git(repo, ["commit", "-qm", "Add submodule"]);
    };

    await expectSameAsGitAdd({
      method: "update-index",
      paths: ["vendor/lib", "a.txt"],
      referencePaths: ["a.txt"],
      setup: async (repo) => {
        await withSubmodule(repo);
        await write(repo, "vendor/lib/inner.txt", "dirty\n");
        await write(repo, "a.txt", "a2\n");
      }
    });

    const onlyInternal = path.join(directory, "internal-only");
    await withSubmodule(onlyInternal);
    await write(onlyInternal, "vendor/lib/inner.txt", "dirty\n");
    const before = snapshot(onlyInternal);
    await expect(service([]).stageFiles({ repoPath: onlyInternal, paths: ["vendor/lib"] })).resolves.toMatchObject({
      exitCode: -1,
      stderr: "Internal submodule changes must be staged from the submodule repository."
    });
    expect(snapshot(onlyInternal)).toBe(before);

    await expectSameAsGitAdd({
      method: "add",
      paths: ["vendor/lib", "a.txt"],
      setup: async (repo) => {
        await withSubmodule(repo);
        git(path.join(repo, "vendor/lib"), ["-c", "user.name=T", "-c", "user.email=t@example.test", "commit", "-q", "--allow-empty", "-m", "Move"]);
        await write(repo, "a.txt", "a2\n");
      }
    });
  });
});
