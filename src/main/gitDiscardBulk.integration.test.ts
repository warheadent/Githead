import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { GitOperationResult } from "../shared/types";
import { DISCARD_BULK_MIN_PATHS } from "./gitDiscardPlan";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessRunner, type ProcessRunOptions } from "./processRunner";

const posixOnly = process.platform === "win32" ? it.skip : it;
const linuxOnly = process.platform === "linux" ? it : it.skip;
// Directory permissions do not stop root.
const permissionTest = process.platform === "win32" || process.getuid?.() === 0 ? it.skip : it;
const env = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
  GIT_AUTHOR_NAME: "Githead Test",
  GIT_AUTHOR_EMAIL: "githead@example.test",
  GIT_COMMITTER_NAME: "Githead Test",
  GIT_COMMITTER_EMAIL: "githead@example.test",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z"
};
const STALE = "The selected files changed. Review the files and try discarding again.";

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, env, stdio: ["pipe", "pipe", "pipe"] });
}

async function write(repo: string, filePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repo, filePath)), { recursive: true });
  await fs.writeFile(path.join(repo, filePath), content);
}

/** Enough modified files to reach the bulk path, sorted before and after the scenario's own files. */
const padding = Array.from({ length: DISCARD_BULK_MIN_PATHS }, (_value, index) => `${index % 2 ? "zz" : "0"}-bulk/file ${index}.txt`);

async function initRepo(repo: string, files: Record<string, string | Buffer>, configure?: (repo: string) => void): Promise<void> {
  await fs.mkdir(repo, { recursive: true });
  git(repo, ["init", "-q", "-b", "main"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  configure?.(repo);
  for (const filePath of padding) await write(repo, filePath, `${filePath}\n`);
  for (const [filePath, content] of Object.entries(files)) await write(repo, filePath, content);
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-qm", "Initial"]);
  for (const filePath of padding) await write(repo, filePath, "changed\n");
}

/** Every file, link and directory outside .git, with types, executable bits and bytes. */
async function worktree(repo: string): Promise<string[]> {
  const entries = await fs.readdir(repo, { recursive: true });
  const lines = await Promise.all(entries.filter((name) => name !== ".git" && !name.startsWith(`.git${path.sep}`)).map(async (name) => {
    const absolute = path.join(repo, name);
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return `${name} link ${await fs.readlink(absolute)}`;
    if (stats.isDirectory()) return `${name} dir`;
    return `${name} file ${stats.mode & 0o111 ? "x" : "-"} ${(await fs.readFile(absolute)).toString("hex")}`;
  }));
  return lines.sort();
}

async function exists(filePath: string): Promise<boolean> {
  return fs.lstat(filePath).then(() => true, () => false);
}

interface Scenario {
  files?: Record<string, string | Buffer>;
  configure?: (repo: string) => void;
  /** Runs after the commit, and prepares the changes. */
  change: (repo: string) => Promise<void>;
  /** Selected with the padding files. */
  paths: string[];
  /**
   * `bulk`: checkout-index writes all but one file. `restore`: git restore writes every file, without
   * the status check. `paths`: today's commands for unusual selections, status check included.
   */
  method: "bulk" | "restore" | "paths";
  exitCode?: number;
}

// Each scenario builds twin repositories with 100+ files; Windows process spawns are slow.
describe("bulk discard with real Git", { timeout: 60_000 }, () => {
  let directory = "";
  let counter = 0;
  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-discard-bulk-"));
  });
  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  interface Command { name: string; args: string[]; input: string }
  const createService = (commands: Command[] = [], intercept?: (args: string[], options: ProcessRunOptions) => ProcessRunOptions, version?: string) => {
    const actual = new NodeProcessRunner();
    const runner: ProcessRunner = {
      run: async (command, args, options) => {
        const name = args.slice(2).find((argument) => !argument.startsWith("-"))!;
        commands.push({ name, args, input: options?.stdin?.toString() ?? "" });
        if (name === "version" && version !== undefined) return { exitCode: 0, stdout: `${version}\n`, stderr: "" };
        const merged = { ...options, env: { ...env, ...options?.env } };
        return actual.run(command, args, intercept ? intercept(args, merged) : merged);
      }
    };
    return new GitService(runner);
  };

  const discard = async (repoPath: string, paths: string[], commands: Command[] = []) => {
    const service = createService(commands);
    const request = { repoPath, paths, side: "unstaged" as const };
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    return service.revertFileChanges({ ...request, expectedSnapshot });
  };

  /**
   * Discards through the bulk path and, in an identical repository, through the per-path commands,
   * which a request without a snapshot always uses. Files, index, status and result must match.
   */
  async function expectSameAsRestore(scenario: Scenario): Promise<{ repo: string; result: GitOperationResult }> {
    counter += 1;
    const repos = [path.join(directory, `${counter}-bulk`), path.join(directory, `${counter}-paths`)] as const;
    const paths = [...scenario.paths, ...padding];
    const commands: Command[] = [];
    const states = [];
    let bulkResult: GitOperationResult | undefined;
    for (const repo of repos) {
      await initRepo(repo, scenario.files ?? {}, scenario.configure);
      await write(repo, "unselected.txt", "committed\n");
      git(repo, ["add", "unselected.txt"]);
      await write(repo, "unselected.txt", "keep this edit\n");
      await scenario.change(repo);
      const result = repo === repos[0]
        ? bulkResult = await discard(repo, paths, commands)
        : await createService().revertFileChanges({ repoPath: repo, paths, side: "unstaged" });
      states.push({
        // For files it could not write, git restore exits 255 and checkout-index 1. The message is the same.
        exitCode: result.exitCode === 255 ? 1 : result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr.replaceAll(repo, "<repo>"),
        errorKind: result.errorKind,
        files: await worktree(repo),
        index: git(repo, ["ls-files", "-z", "--stage", "-v"]).split("\0"),
        // Plumbing does not refresh, so files whose index stat data was not updated show up too.
        ...(result.exitCode === 0 ? { staleStat: git(repo, ["diff-files", "--name-only"]) } : {}),
        status: git(repo, ["--no-optional-locks", "status", "--porcelain", "-uall"]).split("\n"),
        locked: await exists(path.join(repo, ".git", "index.lock"))
      });
    }
    expect(states[0]).toEqual(states[1]);
    expect(states[0]!.locked).toBe(false);
    expect(bulkResult!.exitCode, bulkResult!.stderr).toBe(scenario.exitCode ?? 0);
    expect(await fs.readFile(path.join(repos[0], "unselected.txt"), "utf8")).toBe("keep this edit\n");
    const steps = commands.map(({ name, args }) => name === "status" && args.includes("--") ? "status --" : name)
      .filter((name) => ["checkout-index", "restore", "status --"].includes(name));
    expect([...new Set(steps)]).toEqual({
      bulk: ["checkout-index", "restore"],
      restore: ["restore"],
      paths: scenario.exitCode === -1 ? ["status --"] : ["status --", "restore"]
    }[scenario.method]);
    if (scenario.method === "bulk") expect(commands.at(-1)!.input.split("\0")).toHaveLength(2);
    return { repo: repos[0], result: bulkResult! };
  }

  it("restores edits, deletions, binary files, missing parents and files replaced by directories", async () => {
    const { repo } = await expectSameAsRestore({
      method: "bulk",
      files: { "a.txt": "a\n", "bin.dat": Buffer.from([0, 1, 2, 255]), "deep/er/gone.txt": "gone\n", "kept/a.txt": "a\n", "was-file": "file\n", "empty.txt": "" },
      paths: ["a.txt", "bin.dat", "deep/er/gone.txt", "was-file", "empty.txt"],
      change: async (repo) => {
        await write(repo, "a.txt", "changed\n");
        await write(repo, "bin.dat", Buffer.from([0, 9]));
        await fs.rm(path.join(repo, "deep"), { recursive: true });
        await fs.rm(path.join(repo, "was-file"));
        await write(repo, "was-file/inside.txt", "inside\n");
        await write(repo, "empty.txt", "not empty\n");
        await write(repo, "kept/a.txt", "unselected edit\n");
      }
    });
    expect(await fs.readFile(path.join(repo, "deep/er/gone.txt"), "utf8")).toBe("gone\n");
    expect(await fs.readFile(path.join(repo, "kept/a.txt"), "utf8")).toBe("unselected edit\n");
  });

  it("restores a file whose parent directory became a file", async () => {
    await expectSameAsRestore({
      method: "bulk",
      files: { "dir/a.txt": "a\n" },
      paths: ["dir/a.txt"],
      change: async (repo) => {
        await fs.rm(path.join(repo, "dir"), { recursive: true });
        await write(repo, "dir", "a file now\n");
      }
    });
  });

  posixOnly("restores executable bits, symlinks and type changes without following links", async () => {
    const outside = path.join(directory, "outside");
    await write(outside, "a.txt", "outside\n");
    await expectSameAsRestore({
      method: "bulk",
      files: { "run.sh": "run\n", "plain.txt": "plain\n", "linked/a.txt": "a\n", "to-link": "file\n" },
      paths: ["run.sh", "plain.txt", "linked/a.txt", "to-link", "link", "dead"],
      change: async (repo) => {
        await fs.symlink("plain.txt", path.join(repo, "link"));
        await fs.symlink("nowhere", path.join(repo, "dead"));
        git(repo, ["add", "link", "dead"]);
        await fs.chmod(path.join(repo, "run.sh"), 0o755);
        await fs.rm(path.join(repo, "to-link"));
        await fs.symlink("plain.txt", path.join(repo, "to-link"));
        await fs.rm(path.join(repo, "link"));
        await write(repo, "link", "a file now\n");
        await fs.rm(path.join(repo, "dead"));
        await fs.symlink("elsewhere", path.join(repo, "dead"));
        await fs.rm(path.join(repo, "linked"), { recursive: true });
        await fs.symlink(outside, path.join(repo, "linked"));
        await write(repo, "plain.txt", "changed\n");
      }
    });
    expect(await fs.readFile(path.join(outside, "a.txt"), "utf8")).toBe("outside\n");
  });

  it("restores the index version, not HEAD, of partly staged and newly added files", async () => {
    const { repo } = await expectSameAsRestore({
      method: "bulk",
      files: { "a.txt": "head\n" },
      paths: ["a.txt", "new.txt"],
      change: async (repo) => {
        await write(repo, "a.txt", "staged\n");
        await write(repo, "new.txt", "staged new\n");
        git(repo, ["add", "a.txt", "new.txt"]);
        await write(repo, "a.txt", "unstaged\n");
        await write(repo, "new.txt", "unstaged\n");
      }
    });
    expect(await fs.readFile(path.join(repo, "a.txt"), "utf8")).toBe("staged\n");
    expect(await fs.readFile(path.join(repo, "new.txt"), "utf8")).toBe("staged new\n");
  });

  it("takes names literally", async () => {
    const names = ["Tex[1].txt", " lead.txt", "ä ö.txt", "-dash.txt", "#hash", ...(process.platform === "win32" ? [] : ["a*.txt", ":(top)x", "new\nline.txt", "tab\t.txt", "trail ", "quote\".txt", "back\\slash.txt"])];
    await expectSameAsRestore({
      method: "bulk",
      files: Object.fromEntries([...names, "Tex1.txt", "ab.txt", "lead.txt"].map((name) => [name, `${name}\n`])),
      paths: names,
      change: async (repo) => {
        for (const name of [...names, "Tex1.txt", "ab.txt", "lead.txt"]) await write(repo, name, "changed\n");
      }
    });
  });

  linuxOnly("keeps names that differ only in case apart", async () => {
    await expectSameAsRestore({
      method: "bulk",
      files: { "Case.txt": "upper\n", "case.txt": "lower\n" },
      paths: ["Case.txt"],
      change: async (repo) => {
        await write(repo, "Case.txt", "changed\n");
        await write(repo, "case.txt", "changed\n");
      }
    });
  });

  it("applies line ending attributes, autocrlf and ident", async () => {
    const { repo } = await expectSameAsRestore({
      method: "bulk",
      configure: (repo) => { git(repo, ["config", "core.autocrlf", "true"]); },
      files: { ".gitattributes": "*.lf text eol=lf\n*.id ident\n*.raw -text\n", "a.txt": "a\nb\n", "a.lf": "a\nb\n", "a.id": "$Id$\n", "a.raw": "a\nb\n" },
      paths: ["a.txt", "a.lf", "a.id", "a.raw"],
      change: async (repo) => {
        for (const name of ["a.txt", "a.lf", "a.id", "a.raw"]) await write(repo, name, "changed\n");
      }
    });
    expect(await fs.readFile(path.join(repo, "a.txt"), "utf8")).toBe("a\r\nb\r\n");
    expect(await fs.readFile(path.join(repo, "a.lf"), "utf8")).toBe("a\nb\n");
  });

  it("leaves a selection with filtered files to git restore", async () => {
    const { repo } = await expectSameAsRestore({
      method: "restore",
      configure: (repo) => {
        git(repo, ["config", "filter.upper.smudge", "tr a-z A-Z"]);
        git(repo, ["config", "filter.upper.clean", "tr A-Z a-z"]);
      },
      files: { ".gitattributes": "*.up filter=upper\n", "a.up": "abc\n", "b.up": "def\n", "c.txt": "c\n" },
      paths: ["a.up", "b.up", "c.txt"],
      change: async (repo) => {
        for (const name of ["a.up", "b.up", "c.txt"]) await write(repo, name, "changed\n");
      }
    });
    expect(await fs.readFile(path.join(repo, "a.up"), "utf8")).toBe("ABC\n");
  });

  it("reports a failing required filter like git restore", async () => {
    await expectSameAsRestore({
      method: "restore",
      exitCode: 128,
      configure: (repo) => {
        git(repo, ["config", "filter.broken.smudge", "exit 1"]);
        git(repo, ["config", "filter.broken.clean", "cat"]);
        git(repo, ["config", "filter.broken.required", "true"]);
      },
      files: { ".gitattributes": "*.up filter=broken\n", "a.up": "abc\n" },
      paths: ["a.up"],
      change: (repo) => write(repo, "a.up", "changed\n")
    });
  });

  it("runs the post-checkout hook once, after every file is restored, and reports its exit code", async () => {
    const { repo } = await expectSameAsRestore({
      method: "bulk",
      exitCode: 3,
      paths: [],
      change: async (repo) => {
        await write(repo, ".git/hooks/post-checkout", "#!/bin/sh\necho hook output\necho \"$@\" >> .git/hook.log\ngit diff --name-only >> .git/hook.log\nexit 3\n");
        await fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755);
      }
    });
    const head = git(repo, ["rev-parse", "HEAD"]).trim();
    expect(await fs.readFile(path.join(repo, ".git/hook.log"), "utf8")).toBe(`${head} ${head} 0\nunselected.txt\n`);
  });

  it.each<[string, Scenario]>([
    ["attributes files", {
      method: "restore",
      files: { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "a\n" },
      paths: [".gitattributes", "a.txt"],
      change: async (repo) => {
        await write(repo, ".gitattributes", "*.txt -text\n");
        await write(repo, "a.txt", "changed\n");
      }
    }],
    ["intent-to-add files", {
      method: "paths",
      paths: ["new.txt"],
      change: async (repo) => {
        await write(repo, "new.txt", "new\n");
        git(repo, ["add", "-N", "new.txt"]);
      }
    }],
    ["untracked files, which are refused", {
      method: "paths",
      exitCode: -1,
      paths: ["new.txt"],
      change: (repo) => write(repo, "new.txt", "new\n")
    }],
    ["unknown paths", { method: "paths", exitCode: 1, paths: ["missing.txt"], change: async () => {} }],
    ["unchanged files", { method: "paths", files: { "same.txt": "same\n" }, paths: ["same.txt"], change: async () => {} }],
    ["a directory path", {
      method: "paths",
      files: { "dir/a.txt": "a\n" },
      paths: ["dir"],
      change: (repo) => write(repo, "dir/a.txt", "changed\n")
    }],
    ["assume-unchanged files", {
      method: "paths",
      files: { "a.txt": "a\n" },
      paths: ["a.txt"],
      change: async (repo) => {
        git(repo, ["update-index", "--assume-unchanged", "a.txt"]);
        await write(repo, "a.txt", "changed\n");
      }
    }],
    ["skip-worktree files", {
      method: "paths",
      exitCode: 1,
      files: { "a.txt": "a\n" },
      paths: ["a.txt"],
      change: async (repo) => {
        git(repo, ["update-index", "--skip-worktree", "a.txt"]);
        await write(repo, "a.txt", "changed\n");
      }
    }],
    ["sparse checkouts", {
      method: "paths",
      files: { "in/a.txt": "a\n", "out/b.txt": "b\n" },
      paths: ["in/a.txt"],
      change: async (repo) => {
        git(repo, ["sparse-checkout", "set", "--no-cone", "/*", "!/out/"]);
        await write(repo, "in/a.txt", "changed\n");
      }
    }],
    ["conflicts", {
      method: "paths",
      exitCode: 1,
      files: { "a.txt": "a\n" },
      paths: ["a.txt"],
      change: async (repo) => {
        const blob = git(repo, ["hash-object", "-w", "--stdin"], "other\n").trim();
        git(repo, ["update-index", "--index-info"], [
          `0 ${"0".repeat(40)}\ta.txt`, ...[1, 2, 3].map((stage) => `100644 ${blob} ${stage}\ta.txt`), ""
        ].join("\n"));
      }
    }]
  ])("falls back to git restore for %s", async (_name, scenario) => {
    await expectSameAsRestore(scenario);
  });

  it("falls back for a selected submodule and leaves an unselected one alone", async () => {
    const library = path.join(directory, "library");
    await initRepo(library, { "lib.txt": "lib\n" });
    const change = async (repo: string) => {
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "--quiet", "add", library, "vendor"]);
      git(repo, ["commit", "-qm", "submodule", "--", ".gitmodules", "vendor"]);
      await write(repo, "vendor/lib.txt", "changed\n");
      git(path.join(repo, "vendor"), ["commit", "-qam", "moved"]);
    };
    await expectSameAsRestore({ method: "paths", paths: ["vendor"], change });
    await expectSameAsRestore({ method: "bulk", paths: [], change });
  });

  it("falls back for a sparse index", async () => {
    await expectSameAsRestore({
      method: "paths",
      files: { "out/b.txt": "b\n" },
      paths: [],
      change: async (repo) => { git(repo, ["sparse-checkout", "set", "--cone", "--sparse-index", "0-bulk", "zz-bulk"]); }
    });
  });

  permissionTest("reports files that cannot be written, restores the others and still runs the hook", async () => {
    const { repo, result } = await expectSameAsRestore({
      method: "bulk",
      exitCode: 1,
      files: { "locked/a.txt": "a\n" },
      paths: ["locked/a.txt"],
      change: async (repo) => {
        await write(repo, "locked/a.txt", "changed\n");
        await fs.chmod(path.join(repo, "locked"), 0o555);
        await write(repo, ".git/hooks/post-checkout", "#!/bin/sh\necho ran >> .git/hook.log\n");
        await fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755);
      }
    });
    expect(result.stderr).toContain("locked/a.txt");
    expect(await fs.readFile(path.join(repo, ".git/hook.log"), "utf8")).toBe("ran\n");
    for (const name of await fs.readdir(directory)) await fs.chmod(path.join(directory, name, "locked"), 0o755).catch(() => {});
  });

  async function changedRepo(files: Record<string, string> = {}): Promise<string> {
    counter += 1;
    const repo = path.join(directory, `${counter}-single`);
    await initRepo(repo, { "a.txt": "a\n", ...files });
    await write(repo, "a.txt", "changed\n");
    return repo;
  }

  /** Removes or damages the committed original of `filePath`. */
  async function damageOriginal(repo: string, filePath: string, content?: string): Promise<void> {
    const oid = git(repo, ["rev-parse", `:${filePath}`]).trim();
    const object = path.join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
    await fs.rm(object, { force: true });
    if (content !== undefined) await fs.writeFile(object, content);
  }

  it.each<[string, { files?: Record<string, string>; extra?: string[]; damage?: string; change?: (repo: string) => Promise<void> }]>([
    ["a missing original", {}],
    ["a damaged original", { damage: "junk" }],
    ["a missing original in a selection with filtered files", {
      files: { ".gitattributes": "*.up filter=copy\n", "b.up": "b\n" },
      extra: ["b.up"],
      change: async (repo) => {
        git(repo, ["config", "filter.copy.smudge", "cat"]);
        await write(repo, "b.up", "changed\n");
      }
    }],
    ["a missing original in a selection that uses the per-path commands", {
      extra: ["new.txt"],
      change: async (repo) => {
        await write(repo, "new.txt", "new\n");
        git(repo, ["add", "-N", "new.txt"]);
      }
    }]
  ])("refuses, and keeps every edit, with %s", async (_name, { files, extra = [], damage, change }) => {
    const repo = await changedRepo(files);
    await change?.(repo);
    const service = createService();
    const request = { repoPath: repo, paths: ["a.txt", ...extra, ...padding], side: "unstaged" as const };
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    await damageOriginal(repo, "a.txt", damage);
    const before = await worktree(repo);
    await expect(service.getDiscardSnapshot(request)).rejects.toThrow();
    // Damage found only on confirm must refuse too.
    expect((await service.revertFileChanges({ ...request, expectedSnapshot })).exitCode).toBe(-1);
    expect(await worktree(repo)).toEqual(before);
  });

  it.each(["bulk", "filter"])("refuses, and keeps every edit, when only git status reads the damaged original (%s)", async (route) => {
    counter += 1;
    const repo = path.join(directory, `${counter}-status`);
    const text = `${"line\n".repeat(200)}`;
    const crlf = text.replaceAll("\n", "\r\n");
    await initRepo(repo, { ".gitattributes": "*.up filter=copy\n", "a.txt": text, "b.up": "b\n" });
    git(repo, ["config", "core.autocrlf", "true"]);
    git(repo, ["config", "diff.autoRefreshIndex", "false"]);
    git(repo, ["config", "filter.copy.smudge", "cat"]);
    // The index records the size of the file with CRLF endings, and the edit keeps that size.
    await write(repo, "a.txt", crlf);
    git(repo, ["add", "a.txt"]);
    await write(repo, "a.txt", crlf.replace("line", "EDIT"));
    // An edit in the same second as the index write would be compared by every command.
    await fs.utimes(path.join(repo, "a.txt"), 1, 1);
    await write(repo, "b.up", "changed\n");
    const oid = git(repo, ["rev-parse", ":a.txt"]).trim();
    const object = path.join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
    const content = await fs.readFile(object);
    await fs.rm(object, { force: true });
    await fs.writeFile(object, content.subarray(0, content.length - 8));
    const before = await worktree(repo);
    const service = createService();
    const request = { repoPath: repo, paths: ["a.txt", ...route === "filter" ? ["b.up"] : [], ...padding], side: "unstaged" as const };
    // With this setting `git diff` does not read the original, so the dialog check passes.
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    await expect(service.revertFileChanges({ ...request, expectedSnapshot })).rejects.toThrow("corrupt");
    expect(await worktree(repo)).toEqual(before);
  });

  it.each<[string, string, string[]]>([
    ["merge.conflictStyle", "zdiff3", ["checkout-index", "restore"]],
    ["submodule.recurse", "true", ["checkout-index", "restore"]],
    ["merge.conflictStyle", "bogus", ["restore"]],
    ["submodule.recurse", "bogus", ["restore"]],
    ["checkout.guess", "bogus", ["restore"]]
  ])("lets git restore check %s=%s before any file changes", async (key, value, expected) => {
    const repo = await changedRepo();
    git(repo, ["config", key, value]);
    const before = await worktree(repo);
    const commands: Command[] = [];
    const result = await discard(repo, ["a.txt", ...padding], commands);
    expect(commands.map(({ name }) => name).filter((name) => name === "checkout-index" || name === "restore")).toEqual(expected);
    if (value === "bogus") {
      expect(result.exitCode).toBe(128);
      expect(await worktree(repo)).toEqual(before);
    } else {
      expect(result).toMatchObject({ exitCode: 0 });
    }
  });

  it("refuses when git status rejects a setting", async () => {
    const repo = await changedRepo();
    git(repo, ["config", "status.showUntrackedFiles", "bogus"]);
    const before = await worktree(repo);
    await expect(discard(repo, ["a.txt", ...padding])).rejects.toThrow("bogus");
    expect(await worktree(repo)).toEqual(before);
  });

  it("still discards when only an unselected file's original is missing", async () => {
    const repo = await changedRepo();
    await damageOriginal(repo, "a.txt");
    expect(await discard(repo, padding)).toMatchObject({ exitCode: 0 });
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("M a.txt");
  });

  it("limits the diff to the selected files when many others look changed", async () => {
    const others = Array.from({ length: DISCARD_BULK_MIN_PATHS + 5 }, (_value, index) => `others/${index}.txt`);
    const repo = await changedRepo(Object.fromEntries(others.map((name) => [name, "other\n"])));
    for (const name of others) await fs.utimes(path.join(repo, name), 1, 1);
    const commands: Command[] = [];
    expect(await discard(repo, padding, commands)).toMatchObject({ exitCode: 0 });
    expect(commands.map(({ name }) => name)).not.toContain("checkout-index");
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("M a.txt");
  });

  it.each(["HEAD", "HEAD^{tree}"])("discards nothing when the object of %s is missing", async (revision) => {
    const repo = await changedRepo();
    const oid = git(repo, ["rev-parse", revision]).trim();
    await fs.rm(path.join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2)), { force: true });
    const before = await worktree(repo);
    await expect(discard(repo, ["a.txt", ...padding])).rejects.toThrow();
    expect(await worktree(repo)).toEqual(before);
  });

  it("discards on a branch without commits", async () => {
    const repo = await changedRepo();
    git(repo, ["update-ref", "-d", "HEAD"]);
    expect(await discard(repo, ["a.txt", ...padding])).toMatchObject({ exitCode: 0, stderr: "" });
    expect(await fs.readFile(path.join(repo, "a.txt"), "utf8")).toBe("a\n");
  });

  it("does not run the filters of unselected files", async () => {
    const repo = await changedRepo({ ".gitattributes": "*.up filter=log\n", "other.up": "other\n" });
    git(repo, ["config", "filter.log.clean", "echo ran >> .git/clean.log; cat"]);
    await write(repo, "other.up", "edited\n");
    const commands: Command[] = [];
    expect(await discard(repo, ["a.txt", ...padding], commands)).toMatchObject({ exitCode: 0 });
    expect(await exists(path.join(repo, ".git/clean.log"))).toBe(false);
    expect(commands.map(({ name }) => name)).not.toContain("checkout-index");
    expect(await fs.readFile(path.join(repo, "other.up"), "utf8")).toBe("edited\n");
  });

  it.each([["extensions.partialClone", "origin"], ["remote.origin.promisor", "true"]])("reads only the selected files in a partial clone (%s)", async (key, value) => {
    const repo = await changedRepo();
    git(repo, ["config", "core.repositoryformatversion", "1"]);
    git(repo, ["config", "remote.origin.url", "file:///nonexistent"]);
    git(repo, ["config", key, value]);
    const diffs: string[][] = [];
    const service = createService([], (args, options) => {
      if (args.includes("diff") && !args.includes("--cached")) diffs.push(args);
      return options;
    });
    const request = { repoPath: repo, paths: padding, side: "unstaged" as const };
    expect(await service.revertFileChanges({ ...request, expectedSnapshot: await service.getDiscardSnapshot(request) })).toMatchObject({ exitCode: 0 });
    expect(diffs.length).toBeGreaterThan(0);
    for (const args of diffs) expect(args).toContain(padding[0]);
  });

  it("keeps the snapshot when the index is refreshed between the dialog and the confirmation", async () => {
    const others = Array.from({ length: DISCARD_BULK_MIN_PATHS + 5 }, (_value, index) => `others/${index}.txt`);
    const repo = await changedRepo(Object.fromEntries(others.map((name) => [name, "other\n"])));
    for (const name of others) await fs.utimes(path.join(repo, name), 1, 1);
    const commands: Command[] = [];
    const service = createService(commands);
    const request = { repoPath: repo, paths: ["a.txt", ...padding], side: "unstaged" as const };
    const perPath = await service.getDiscardSnapshot(request);
    git(repo, ["update-index", "-q", "--really-refresh", "--", ...others]);
    commands.length = 0;
    expect(await service.revertFileChanges({ ...request, expectedSnapshot: perPath })).toMatchObject({ exitCode: 0 });
    expect(commands.map(({ name }) => name)).toContain("checkout-index");
  });

  it.each(["git version 2.29.3", "git version 2.35.8", "git version 2.25.1.windows.1", "unexpected"])("uses one git restore when checkout-index is not safe enough (%s)", async (version) => {
    const repo = await changedRepo();
    const commands: Command[] = [];
    const service = createService(commands, undefined, version);
    const request = { repoPath: repo, paths: ["a.txt", ...padding], side: "unstaged" as const };
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    expect(await service.revertFileChanges({ ...request, expectedSnapshot })).toMatchObject({ exitCode: 0 });
    expect(commands.map(({ name }) => name)).not.toContain("checkout-index");
    expect(commands.at(-1)!.input.split("\0")).toHaveLength(padding.length + 2);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });

  it("changes nothing while another process holds the index lock", async () => {
    const repo = await changedRepo();
    await write(repo, ".git/index.lock", "");
    const before = await worktree(repo);
    const result = await discard(repo, ["a.txt", ...padding]);
    expect(result).toMatchObject({ exitCode: 128 });
    expect(result.stderr).toContain("index.lock");
    expect(await worktree(repo)).toEqual(before);
    expect(await exists(path.join(repo, ".git/index.lock"))).toBe(true);
  });

  it("stops when cancelled midway, without the hook or a leftover lock", async () => {
    const repo = await changedRepo();
    await write(repo, ".git/hooks/post-checkout", "#!/bin/sh\necho ran >> .git/hook.log\n");
    await fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755);
    const paths = ["a.txt", ...padding];
    const commands: Command[] = [];
    const controller = new AbortController();
    const service = createService(commands, (args, options) => {
      if (!args.includes("checkout-index")) return { ...options, signal: controller.signal };
      // Git restores each path as it is read, so it stays busy while the rest of the list is withheld.
      const { stdin, ...rest } = options;
      return { ...rest, signal: controller.signal, onInputReady: (input) => {
        const list = stdin!.toString();
        input.write(list.slice(0, list.indexOf("\0") + 1));
        void (async () => {
          while (await exists(path.join(repo, ".git/index.lock")) === false) await new Promise((resolve) => setTimeout(resolve, 5));
          controller.abort();
        })();
      } };
    });
    const request = { repoPath: repo, paths, side: "unstaged" as const };
    const result = await service.revertFileChanges({ ...request, expectedSnapshot: await service.getDiscardSnapshot(request) });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("cancelled");
    expect(commands.at(-1)!.name).toBe("checkout-index");
    expect(await exists(path.join(repo, ".git/hook.log"))).toBe(false);
    if (process.platform !== "win32") expect(await exists(path.join(repo, ".git/index.lock"))).toBe(false);
    expect(await fs.readFile(path.join(repo, "zz-bulk/file 99.txt"), "utf8")).toBe("changed\n");
  });

  it.each<[string, (repo: string) => Promise<void>]>([
    ["an edit that keeps size and times", async (repo) => {
      const file = path.join(repo, "a.txt");
      const { atime, mtime } = await fs.stat(file);
      await fs.writeFile(file, "CHANGED\n");
      await fs.utimes(file, atime, mtime);
    }],
    ["a deletion", (repo) => fs.rm(path.join(repo, "a.txt"))],
    ["a type change", async (repo) => {
      await fs.rm(path.join(repo, "a.txt"));
      await fs.mkdir(path.join(repo, "a.txt"));
    }],
    ["a staged change", async (repo) => {
      const blob = git(repo, ["hash-object", "-w", "--stdin"], "other\n").trim();
      git(repo, ["update-index", "--cacheinfo", `100644,${blob},a.txt`]);
    }],
    ["a mode change in the index", async (repo) => { git(repo, ["update-index", "--chmod=+x", "a.txt"]); }],
    ["removal from the index", async (repo) => { git(repo, ["rm", "-q", "--cached", "a.txt"]); }]
  ])("refuses the whole selection after %s", async (_name, change) => {
    const repo = await changedRepo();
    const service = createService();
    const request = { repoPath: repo, paths: ["a.txt", ...padding], side: "unstaged" as const };
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    await write(repo, "unrelated.txt", "activity\n");
    expect(await service.getDiscardSnapshot(request)).toBe(expectedSnapshot);
    await change(repo);
    const before = await worktree(repo);
    expect(await service.revertFileChanges({ ...request, expectedSnapshot })).toMatchObject({ exitCode: -1, stderr: STALE });
    expect(await worktree(repo)).toEqual(before);
  });

  posixOnly("refuses the whole selection after an executable bit or symlink target changes", async () => {
    const repo = await changedRepo();
    await fs.rm(path.join(repo, padding[0]!));
    await fs.symlink("one", path.join(repo, padding[0]!));
    const service = createService();
    const request = { repoPath: repo, paths: ["a.txt", ...padding], side: "unstaged" as const };
    const first = await service.getDiscardSnapshot(request);
    await fs.chmod(path.join(repo, "a.txt"), 0o755);
    const second = await service.getDiscardSnapshot(request);
    expect(second).not.toBe(first);
    await fs.rm(path.join(repo, padding[0]!));
    await fs.symlink("two", path.join(repo, padding[0]!));
    expect(await service.getDiscardSnapshot(request)).not.toBe(second);
  });

  it("detects index and HEAD changes in a staged selection, including staged deletions", async () => {
    const repo = await changedRepo({ "gone.txt": "gone\n" });
    git(repo, ["rm", "-q", "gone.txt"]);
    git(repo, ["add", "-A"]);
    const service = createService();
    const request = { repoPath: repo, paths: ["a.txt", "gone.txt", ...padding], side: "staged" as const };
    const first = await service.getDiscardSnapshot(request);
    git(repo, ["commit", "-qm", "gone", "--", "gone.txt"]);
    const second = await service.getDiscardSnapshot(request);
    expect(second).not.toBe(first);
    await write(repo, "a.txt", "changed again\n");
    expect(await service.getDiscardSnapshot(request)).toBe(second);
    git(repo, ["add", "a.txt"]);
    expect(await service.getDiscardSnapshot(request)).not.toBe(second);
  });

  it("runs the same few commands however many files are selected", async () => {
    counter += 1;
    const repo = path.join(directory, `${counter}-many`);
    // Long names, so that the paths would fill several command lines.
    const many = Array.from({ length: 400 }, (_value, index) => `many/${"long-name-".repeat(6)}${index}.txt`);
    await initRepo(repo, Object.fromEntries(many.map((name) => [name, "original\n"])));
    for (const name of many) await write(repo, name, "changed\n");
    const commands: Command[] = [];
    const service = createService(commands);
    const request = { repoPath: repo, paths: [...many, ...padding], side: "unstaged" as const };
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    expect(commands.map(({ name }) => name).sort()).toEqual(["config", "diff", "diff-files", "ls-files"]);
    commands.length = 0;
    expect(await service.revertFileChanges({ ...request, expectedSnapshot })).toMatchObject({ exitCode: 0, stderr: "" });
    expect(commands.map(({ name }) => name).sort()).toEqual(["check-attr", "checkout-index", "config", "config", "config", "diff", "diff-files", "ls-files", "restore", "rev-parse", "status", "version"]);
    expect(commands.at(-1)!.input.split("\0")).toHaveLength(2);
    expect(git(repo, ["status", "--porcelain"])).toBe("");
  });
});
