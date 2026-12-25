import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { DISCARD_LISTING_MIN_PATHS } from "./gitDiscardListing";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessRunner } from "./processRunner";

// The same code with fewer files, so that the tests stay fast.
vi.mock("./gitDiscardListing", async (importOriginal) => ({
  ...await importOriginal<typeof import("./gitDiscardListing")>(),
  DISCARD_LISTING_MIN_PATHS: 20
}));

const posix = process.platform !== "win32";
/** Enough modified files for the whole listings, sorted before and after the other files. */
const padding = Array.from({ length: DISCARD_LISTING_MIN_PATHS }, (_value, index) => `${index % 2 ? "zz" : "0"}-bulk/file ${index}.txt`);

function git(cwd: string, args: string[], input?: string): string {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
}

async function write(repo: string, filePath: string, content: string | Buffer): Promise<void> {
  await fs.mkdir(path.dirname(path.join(repo, filePath)), { recursive: true });
  await fs.writeFile(path.join(repo, filePath), content);
}

/** Every file, link and directory outside .git, with types, executable bits and bytes. */
async function worktree(repo: string): Promise<string[]> {
  const entries = await fs.readdir(repo, { recursive: true });
  const lines = await Promise.all(entries.filter((name) => !/^\.git(?:$|[\\/])/.test(name)).map(async (name) => {
    const absolute = path.join(repo, name);
    const stats = await fs.lstat(absolute);
    if (stats.isSymbolicLink()) return `${name} link ${await fs.readlink(absolute)}`;
    if (stats.isDirectory()) return `${name} dir`;
    return `${name} file ${stats.mode & 0o111 ? "x" : "-"} ${(await fs.readFile(absolute)).toString("hex")}`;
  }));
  return lines.sort();
}

type Files = Record<string, string | Buffer>;
interface Scenario {
  files?: Files;
  change?: (repo: string) => Promise<void>;
  /** Selected with the padding files. */
  paths?: string[];
  exitCode?: number;
}

describe("discard listings with real Git", () => {
  let directory = "";
  let counter = 0;
  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-discard-listing-"));
  });
  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });

  async function createRepo({ files = {}, change }: Scenario = {}): Promise<string> {
    counter += 1;
    const repo = path.join(directory, String(counter));
    await fs.mkdir(repo, { recursive: true });
    git(repo, ["init", "-q", "-b", "main"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    const originals: Files = { "a.txt": "a\n", "unselected.txt": "unselected\n", ...Object.fromEntries(padding.map((name) => [name, `${name}\n`])), ...files };
    for (const [filePath, content] of Object.entries(originals)) await write(repo, filePath, content);
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-qm", "Initial"]);
    for (const filePath of ["a.txt", ...padding]) await write(repo, filePath, "changed\n");
    await write(repo, "unselected.txt", "keep this edit\n");
    await change?.(repo);
    return repo;
  }

  const createService = (commands: string[][] = []) => {
    const actual = new NodeProcessRunner();
    const runner: ProcessRunner = { run: (command, args, options) => {
      commands.push(args.slice(2).filter((argument) => !argument.startsWith("--")));
      return actual.run(command, args, options);
    } };
    return new GitService(runner);
  };
  const requestFor = (repoPath: string, paths: string[] = []) => ({ repoPath, paths: ["a.txt", ...paths, ...padding], side: "unstaged" as const });

  async function discard(repo: string, paths?: string[], commands?: string[][]) {
    const service = createService(commands);
    const request = requestFor(repo, paths);
    return service.revertFileChanges({ ...request, expectedSnapshot: await service.getDiscardSnapshot(request) });
  }

  /** Stops the discard and leaves every file alone, both when the dialog opens and when it is confirmed. */
  async function expectRefusal(repo: string, paths: string[], message: string): Promise<void> {
    const before = await worktree(repo);
    await expect(discard(repo, paths)).rejects.toThrow(message);
    expect(await worktree(repo)).toEqual(before);
  }

  /** Removes or shortens the committed original of `filePath`. */
  async function damageOriginal(repo: string, revision: string, keep?: (content: Buffer) => Buffer): Promise<void> {
    const oid = git(repo, ["rev-parse", revision]).trim();
    const object = path.join(repo, ".git/objects", oid.slice(0, 2), oid.slice(2));
    const content = await fs.readFile(object);
    await fs.rm(object, { force: true });
    if (keep) await fs.writeFile(object, keep(content));
  }

  it("runs the same few commands however many files are selected, and one git restore", async () => {
    const repo = await createRepo();
    const commands: string[][] = [];
    const service = createService(commands);
    const request = requestFor(repo);
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    expect(commands.map(([name]) => name).sort()).toEqual(["diff", "diff-files", "ls-files"]);
    commands.length = 0;
    expect(await service.revertFileChanges({ ...request, expectedSnapshot })).toMatchObject({ exitCode: 0, stderr: "" });
    expect(commands.map(([name]) => name).sort()).toEqual(["diff", "diff-files", "ls-files", "restore", "rev-parse", "status"]);
    // The status check is given the selected paths, as for every discard.
    expect(commands.find(([name]) => name === "status")).toContain("a.txt");
    expect(git(repo, ["status", "--porcelain"]).trim()).toBe("M unselected.txt");
  });

  const names = [" lead.txt", "ä ö.txt", "#hash", "Tex[1].txt", ...(posix ? ["a*.txt", ":(top)x", "new\nline.txt", "tab\t.txt", "back\\slash.txt", "trail "] : [])];
  // A request without a snapshot always uses the per-path status check, so it is the reference.
  it.each<[string, Scenario]>([
    ["edits, deletions, directories, filters and odd names", {
      files: {
        ".gitattributes": "*.up filter=upper\n*.lf text eol=crlf\n", "a.up": "abc\n", "a.lf": "a\nb\n",
        "bin.dat": Buffer.from([0, 1, 255]), "deep/er/gone.txt": "gone\n", "was-file": "file\n", "partly.txt": "head\n",
        // As patterns, these names would match some of the odd ones or the other way round.
        ...Object.fromEntries([...names, "Tex1.txt", "ab.txt", "lead.txt"].map((name) => [name, `${name}\n`]))
      },
      paths: ["a.up", "a.lf", "bin.dat", "deep/er/gone.txt", "was-file", "partly.txt", ...names],
      change: async (repo) => {
        git(repo, ["config", "filter.upper.smudge", "tr a-z A-Z"]);
        // Without a clean filter that undoes the smudge filter, the restored file would differ from the
        // index, and Git would notice only when it wrote both in the same second.
        git(repo, ["config", "filter.upper.clean", "tr A-Z a-z"]);
        for (const name of ["a.up", "a.lf", ...names, "Tex1.txt", "ab.txt", "lead.txt"]) await write(repo, name, "changed\n");
        await write(repo, "bin.dat", Buffer.from([0, 9]));
        await fs.rm(path.join(repo, "deep"), { recursive: true });
        await fs.rm(path.join(repo, "was-file"));
        await write(repo, "was-file/inside.txt", "inside\n");
        await write(repo, "partly.txt", "staged\n");
        git(repo, ["add", "partly.txt"]);
        await write(repo, "partly.txt", "unstaged\n");
      }
    }],
    ["odd names that are not selected", {
      files: Object.fromEntries([...names, "Tex1.txt", "ab.txt"].map((name) => [name, `${name}\n`])),
      paths: ["Tex1.txt", "ab.txt"],
      change: async (repo) => { for (const name of [...names, "Tex1.txt", "ab.txt"]) await write(repo, name, "changed\n"); }
    }],
    ["an intent-to-add file", {
      paths: ["new.txt"],
      change: async (repo) => {
        await write(repo, "new.txt", "new\n");
        git(repo, ["add", "-N", "new.txt"]);
      }
    }],
    ["a conflict", {
      exitCode: 1,
      change: async (repo) => {
        const blob = git(repo, ["hash-object", "-w", "--stdin"], "other\n").trim();
        git(repo, ["update-index", "--index-info"], [`0 ${"0".repeat(40)}\ta.txt`, ...[1, 2, 3].map((stage) => `100644 ${blob} ${stage}\ta.txt`), ""].join("\n"));
      }
    }],
    ["an untracked file", { exitCode: -1, paths: ["new.txt"], change: (repo) => write(repo, "new.txt", "new\n") }],
    ["a failing post-checkout hook", {
      exitCode: 3,
      change: async (repo) => {
        await write(repo, ".git/hooks/post-checkout", "#!/bin/sh\necho hook output\nexit 3\n");
        await fs.chmod(path.join(repo, ".git/hooks/post-checkout"), 0o755);
      }
    }]
  ])("matches the per-path commands for %s", async (_name, scenario) => {
    const states = [];
    for (const snapshot of [true, false]) {
      const repo = await createRepo(scenario);
      const result = snapshot ? await discard(repo, scenario.paths) : await createService().revertFileChanges(requestFor(repo, scenario.paths));
      states.push({
        exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr,
        files: await worktree(repo),
        index: git(repo, ["ls-files", "--stage", "-v"]),
        staleStat: git(repo, ["diff-files", "--name-only"])
      });
    }
    expect(states[0]).toEqual(states[1]);
    expect(states[0]!.exitCode, states[0]!.stderr).toBe(scenario.exitCode ?? 0);
  });

  it("leaves the filters and originals of unselected files alone", async () => {
    const repo = await createRepo({
      files: { ".gitattributes": "*.up filter=log\n", "other.up": "other\n" },
      change: async (repo) => {
        git(repo, ["config", "filter.log.clean", "echo ran >> .git/clean.log; cat"]);
        await write(repo, "other.up", "edited\n");
        await damageOriginal(repo, ":unselected.txt");
      }
    });
    const commands: string[][] = [];
    expect(await discard(repo, [], commands)).toMatchObject({ exitCode: 0 });
    expect(commands.filter(([name]) => name === "diff")).toHaveLength(2);
    await expect(fs.access(path.join(repo, ".git/clean.log"))).rejects.toThrow();
    expect(await fs.readFile(path.join(repo, "unselected.txt"), "utf8")).toBe("keep this edit\n");
  });

  it("does not rewrite a selected file that was only touched", async () => {
    const repo = await createRepo({ change: async (repo) => {
      // Git sees no change, because it would store the LF endings it already has.
      git(repo, ["config", "core.autocrlf", "true"]);
      await write(repo, "a.txt", "a\n");
      await fs.utimes(path.join(repo, "a.txt"), 1, 1);
    } });
    expect(await discard(repo)).toMatchObject({ exitCode: 0 });
    expect(await fs.readFile(path.join(repo, "a.txt"), "utf8")).toBe("a\n");
    expect(await fs.readFile(path.join(repo, padding[0]!), "utf8")).toBe(`${padding[0]}\r\n`);
  });

  it("refuses when Git cannot read an original", async () => {
    await expectRefusal(await createRepo({ change: (repo) => damageOriginal(repo, ":a.txt") }), [], "unable to read");
  });

  it("refuses when only git status reads the damaged original", async () => {
    const text = "line\r\n".repeat(200);
    const repo = await createRepo({ files: { "b.txt": "b\n" }, change: async (repo) => {
      git(repo, ["config", "core.autocrlf", "true"]);
      git(repo, ["config", "diff.autoRefreshIndex", "false"]);
      await write(repo, "b.txt", text);
      git(repo, ["add", "b.txt"]);
      await write(repo, "b.txt", text.replace("line", "EDIT"));
      // An edit in the same second as the index write would be compared by every command.
      await fs.utimes(path.join(repo, "b.txt"), 1, 1);
      await damageOriginal(repo, ":b.txt", (content) => content.subarray(0, content.length - 8));
    } });
    await expectRefusal(repo, ["b.txt"], "corrupt");
  });

  it("refuses when git status needs a missing original to detect renames", async () => {
    const pair = (index: number) => [`${"moved-from-".repeat(5)}${index}.txt`, `${"moved-to-".repeat(6)}${index}.txt`] as const;
    const pairs = Array.from({ length: 100 }, (_value, index) => pair(index));
    const text = (index: number) => `text ${index}\n`.repeat(30);
    const repo = await createRepo({ files: Object.fromEntries(pairs.map(([from], index) => [from, text(index)])), change: async (repo) => {
      git(repo, ["config", "diff.renameLimit", "60"]);
      for (const [index, [from, to]] of pairs.entries()) {
        await fs.rm(path.join(repo, from));
        await write(repo, to, `${text(index)}moved\n`);
      }
      git(repo, ["add", "-N", ...pairs.map(([, to]) => to)]);
      await damageOriginal(repo, `:${pairs[3]![0]}`);
    } });
    // One status for the whole repository has too many files to look for renames, so it would allow the discard.
    git(repo, ["status", "--porcelain"]);
    await expectRefusal(repo, pairs.flat(), "unable to read");
  });

  it("checks a selected file inside a path that is also in conflict", async () => {
    const repo = await createRepo({ files: { "dir/b.txt": "b\n" }, change: async (repo) => {
      const blob = git(repo, ["hash-object", "-w", "--stdin"], "dir\n").trim();
      git(repo, ["update-index", "--index-info"], `100644 ${blob} 2\tdir\n`);
      await write(repo, "dir/b.txt", "changed\n");
      await damageOriginal(repo, ":dir/b.txt");
    } });
    await expectRefusal(repo, ["dir/b.txt"], "unable to read");
  });

  it("refuses when git status fails on HEAD or on a setting", async () => {
    await expectRefusal(await createRepo({ change: (repo) => damageOriginal(repo, "HEAD") }), [], "HEAD");
    await expectRefusal(await createRepo({ change: async (repo) => { git(repo, ["config", "status.showUntrackedFiles", "bogus"]); } }), [], "bogus");
  });

  it("gives the same snapshot whichever commands read it", async () => {
    const others = Array.from({ length: 100 }, (_value, index) => `others/${"long-name-".repeat(10)}${index}.txt`);
    const repo = await createRepo({ files: Object.fromEntries(others.map((name) => [name, "other\n"])) });
    for (const name of others) await fs.utimes(path.join(repo, name), 1, 1);
    const commands: string[][] = [];
    const service = createService(commands);
    const request = requestFor(repo);
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    // Too many other files look changed, so the diff was limited to the selected paths.
    expect(commands.find(([name]) => name === "diff")).toContain("a.txt");
    git(repo, ["update-index", "-q", "--really-refresh"]);
    commands.length = 0;
    expect(await service.getDiscardSnapshot(request)).toBe(expectedSnapshot);
    expect(commands.find(([name]) => name === "diff")).toContain(".");
  });

  it.each<[string, (repo: string) => Promise<unknown>]>([
    ["an edit that keeps size and times", async (repo) => {
      const { atime, mtime } = await fs.stat(path.join(repo, "a.txt"));
      await write(repo, "a.txt", "CHANGED\n");
      await fs.utimes(path.join(repo, "a.txt"), atime, mtime);
    }],
    ["removal from the index", async (repo) => git(repo, ["rm", "-q", "--cached", "a.txt"])]
  ])("refuses the whole selection after %s", async (_name, change) => {
    const repo = await createRepo();
    const service = createService();
    const request = requestFor(repo);
    const expectedSnapshot = await service.getDiscardSnapshot(request);
    await write(repo, "unselected.txt", "more activity\n");
    expect(await service.getDiscardSnapshot(request)).toBe(expectedSnapshot);
    await change(repo);
    const before = await worktree(repo);
    expect(await service.revertFileChanges({ ...request, expectedSnapshot })).toMatchObject({ exitCode: -1, stderr: expect.stringContaining("The selected files changed.") });
    expect(await worktree(repo)).toEqual(before);
  });

  it("detects index and HEAD changes in a staged selection, including staged deletions", async () => {
    const repo = await createRepo({ files: { "gone.txt": "gone\n" } });
    git(repo, ["rm", "-q", "gone.txt"]);
    git(repo, ["add", "-A"]);
    for (const paths of [[], ["gone.txt"]]) {
      const service = createService();
      const request = { ...requestFor(repo, paths), side: "staged" as const };
      const first = await service.getDiscardSnapshot(request);
      await write(repo, "a.txt", `${paths.length} later\n`);
      expect(await service.getDiscardSnapshot(request)).toBe(first);
      git(repo, ["add", "a.txt"]);
      expect(await service.getDiscardSnapshot(request)).not.toBe(first);
    }
  });
});
