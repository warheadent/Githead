import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { parseConfigIncludePaths, REPO_PROBE_MAX_LOOSE_REFS, REPO_PROBE_UNSUPPORTED_TTL_MS, RepoProbeCache } from "./gitRepoProbeCache";
import { GitService } from "./gitService";
import { NodeProcessRunner, type ProcessResult, type ProcessRunner } from "./processRunner";

const canRestrictAccess = process.platform !== "win32" && process.getuid?.() !== 0;
const runner = new NodeProcessRunner();
let root = "";

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "githead-probe-")));
  const home = path.join(root, "home");
  await fs.mkdir(home);
  await fs.writeFile(path.join(home, ".gitconfig"), "[user]\n\tname = Probe\n\temail = probe@example.test\n[init]\n\tdefaultBranch = main\n");
  await fs.writeFile(path.join(root, "system.gitconfig"), "");
  vi.stubEnv("HOME", home);
  vi.stubEnv("XDG_CONFIG_HOME", path.join(home, ".config"));
  vi.stubEnv("GIT_CONFIG_SYSTEM", path.join(root, "system.gitconfig"));
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", undefined);
  vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
  // Files written moments ago always go to Git. Reading a minute later makes
  // the cache eligible right after each change, which is the harder case.
  const realNow = Date.now.bind(Date);
  vi.spyOn(Date, "now").mockImplementation(() => realNow() + 60_000);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runner.run("git", ["-C", cwd, ...args]);
  expect(result.exitCode, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
  return result.stdout.trim();
}

const commit = (repo: string, message: string) => git(repo, "commit", "-q", "--allow-empty", "-m", message);

/** `main` is two ahead of and one behind `origin/main`; `other` tracks it in sync. */
async function createRepo(name = "repo", initArgs: string[] = []): Promise<string> {
  const remote = path.join(root, `${name}.git`);
  const repo = path.join(root, name);
  await git(root, "init", "-q", "--bare", remote);
  await git(root, "init", "-q", ...initArgs, repo);
  await git(repo, "remote", "add", "origin", remote);
  await commit(repo, "base");
  await commit(repo, "remote work");
  await git(repo, "push", "-q", "-u", "origin", "main");
  await git(repo, "branch", "-q", "--track", "other", "origin/main");
  await git(repo, "reset", "-q", "--hard", "HEAD~1");
  await commit(repo, "local 1");
  await commit(repo, "local 2");
  return repo;
}

async function answers(service: GitService, repo: string) {
  return {
    sync: await service.getRepoSyncStatus(repo),
    worktrees: await service.getWorktrees(repo).catch((error: Error) => ({ error: error.message }))
  };
}

/** One long-lived service, compared with a new service that has nothing cached. */
function createProbe() {
  let spawns = 0;
  const counting: ProcessRunner = {
    run: (command, args, options) => {
      spawns += 1;
      return runner.run(command, args, options);
    }
  };
  const service = new GitService(counting);
  const count = async (operation: () => Promise<unknown>) => {
    const before = spawns;
    await operation();
    return spawns - before;
  };
  return {
    service,
    /** The first read of a repository never uses the cache; the second fills it. */
    async warm(repo: string) {
      await answers(service, repo);
      await answers(service, repo);
    },
    async expectFresh(repo: string, label: string) {
      const cached = await answers(service, repo);
      expect(cached, label).toEqual(await answers(new GitService(runner), repo));
      return cached;
    },
    syncSpawns: (repo: string) => count(() => service.getRepoSyncStatus(repo)),
    worktreeSpawns: (repo: string) => count(() => service.getWorktrees(repo))
  };
}

type Probe = ReturnType<typeof createProbe>;

/** Warms the cache, applies one event, and compares cached with uncached answers. */
async function applyEvent(probe: Probe, repo: string, label: string, event: () => Promise<unknown>) {
  await probe.warm(repo);
  await event();
  const result = await probe.expectFresh(repo, label);
  await probe.expectFresh(repo, `${label}, read again`);
  return result;
}

describe("saved repository probe cache with real Git", () => {
  it("scans unchanged repositories without starting Git", async () => {
    const repo = await createRepo();
    const probe = createProbe();
    const first = await probe.expectFresh(repo, "first scan");
    expect(first.sync).toMatchObject({ isValid: true, ahead: 2, behind: 1 });
    // The first scan starts nothing but the probes, so the second one fills the cache.
    expect(await probe.syncSpawns(repo)).toBeGreaterThan(0);
    expect(await probe.worktreeSpawns(repo)).toBe(1);
    expect(await probe.syncSpawns(repo)).toBe(0);
    expect(await probe.worktreeSpawns(repo)).toBe(0);

    // Callers get their own copy, and other spellings of the path share it.
    (await probe.service.getWorktrees(repo)).worktrees.length = 0;
    expect((await probe.service.getWorktrees(repo)).worktrees).toHaveLength(1);
    await expect(probe.service.getRepoSyncStatus(`${repo}${path.sep}`)).resolves.toMatchObject({ repoPath: `${repo}${path.sep}`, ahead: 2 });

    // Working-tree edits do not decide either answer.
    await fs.writeFile(path.join(repo, "file.txt"), "content\n");
    expect(await probe.syncSpawns(repo)).toBe(0);
  }, 30_000);

  it("matches Git after commits, branch, upstream, and remote changes", async () => {
    const repo = await createRepo();
    const probe = createProbe();
    const step = (label: string, ...args: string[]) => applyEvent(probe, repo, label, () => git(repo, ...args));

    expect((await step("commit", "commit", "-q", "--allow-empty", "-m", "local 3")).sync.ahead).toBe(3);
    await step("amend", "commit", "-q", "--amend", "--allow-empty", "-m", "amended");
    expect((await step("reset", "reset", "-q", "--hard", "HEAD~2")).sync.ahead).toBe(1);
    expect((await step("checkout", "checkout", "-q", "other")).sync).toMatchObject({ ahead: 0, behind: 0 });
    expect((await step("checkout back", "checkout", "-q", "main")).sync).toMatchObject({ ahead: 1, behind: 1 });
    await applyEvent(probe, repo, "fetch", async () => {
      const clone = path.join(root, "clone");
      await git(root, "clone", "-q", path.join(root, "repo.git"), clone);
      await commit(clone, "from elsewhere");
      await git(clone, "push", "-q");
      await git(repo, "fetch", "-q");
    }).then(({ sync }) => expect(sync.behind).toBe(2));
    expect((await step("push", "push", "-q", "--force", "origin", "main")).sync).toMatchObject({ ahead: 0, behind: 0 });
    await step("unset upstream", "branch", "--unset-upstream");
    await step("set upstream", "branch", "-q", "--set-upstream-to=origin/main");
    await step("change upstream", "branch", "-q", "--set-upstream-to=other");
    await step("rename upstream branch", "branch", "-m", "other", "renamed-upstream");
    await step("rename current branch", "branch", "-m", "main", "trunk");
    await step("change refspec", "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/elsewhere/*");
    await step("detach", "checkout", "-q", "--detach");
    await step("unborn branch", "checkout", "-q", "--orphan", "empty");
    await step("return", "checkout", "-q", "-f", "trunk");
    await step("delete upstream", "update-ref", "-d", "refs/heads/renamed-upstream");
  }, 60_000);

  it("matches Git after ref storage, history rewriting, and shallow changes", async () => {
    const repo = await createRepo();
    const probe = createProbe();
    const step = (label: string, ...args: string[]) => applyEvent(probe, repo, label, () => git(repo, ...args));
    const [head, parent, upstream] = await Promise.all(["HEAD", "HEAD~1", "origin/main"].map((name) => git(repo, "rev-parse", name)));

    await step("pack refs", "pack-refs", "--all");
    await step("gc", "gc", "-q", "--prune=now");
    const packed = path.join(repo, ".git", "packed-refs");
    await applyEvent(probe, repo, "same-size, same-mtime packed-refs rewrite", async () => {
      const stats = await fs.stat(packed);
      const text = await fs.readFile(packed, "utf8");
      await fs.writeFile(packed, text.replaceAll(`${upstream} refs/remotes/origin/main`, `${parent} refs/remotes/origin/main`));
      await fs.utimes(packed, stats.atime, stats.mtime);
    }).then(({ sync }) => expect(sync).toMatchObject({ ahead: 1, behind: 0 }));

    const loose = path.join(repo, ".git", "refs", "remotes", "origin", "main");
    const old = new Date(Date.now() - 3_600_000);
    await applyEvent(probe, repo, "loose upstream with an old mtime", async () => {
      await fs.mkdir(path.dirname(loose), { recursive: true });
      await fs.writeFile(loose, `${upstream}\n`);
      await fs.utimes(loose, old, old);
    });
    await applyEvent(probe, repo, "same-size, same-mtime loose ref rewrite", async () => {
      await fs.writeFile(loose, `${head}\n`);
      await fs.utimes(loose, old, old);
    }).then(({ sync }) => expect(sync).toMatchObject({ ahead: 0, behind: 0 }));
    await git(repo, "update-ref", "refs/remotes/origin/main", upstream!);

    await step("replace ref", "replace", "--graft", head!);
    await step("delete replace ref", "replace", "-d", head!);
    const grafts = path.join(repo, ".git", "info", "grafts");
    await applyEvent(probe, repo, "graft", () => fs.writeFile(grafts, `${head}\n`));
    await applyEvent(probe, repo, "remove graft", () => fs.rm(grafts));

    const shallow = path.join(root, "shallow");
    await git(root, "clone", "-q", "--depth=1", `file://${path.join(root, "repo.git").replaceAll("\\", "/")}`, shallow);
    await commit(shallow, "on shallow");
    await applyEvent(probe, shallow, "deepen", () => git(shallow, "fetch", "-q", "--deepen=1"));
    await applyEvent(probe, shallow, "new history", () => git(shallow, "commit", "-q", "--allow-empty", "-m", "more"));
    await applyEvent(probe, shallow, "unshallow", () => git(shallow, "fetch", "-q", "--unshallow"));
  }, 60_000);

  it("matches Git in a reftable repository", async () => {
    const supported = await runner.run("git", ["init", "-q", "--ref-format=reftable", path.join(root, "check")]);
    if (supported.exitCode !== 0) return;
    const repo = await createRepo("reftable", ["--ref-format=reftable"]);
    const probe = createProbe();
    await probe.warm(repo);
    expect(await probe.syncSpawns(repo)).toBe(0);
    const step = (label: string, ...args: string[]) => applyEvent(probe, repo, label, () => git(repo, ...args));
    expect((await step("commit", "commit", "-q", "--allow-empty", "-m", "local 3")).sync.ahead).toBe(3);
    expect((await step("checkout", "checkout", "-q", "other")).sync.ahead).toBe(0);
    await step("push", "push", "-q", "--force", "origin", "main");
    await step("compact", "pack-refs", "--all");
    await step("detach", "checkout", "-q", "--detach");
  }, 30_000);

  it("matches Git after configuration changes anywhere", async () => {
    const repo = await createRepo();
    const home = path.join(root, "home");
    const globalConfig = path.join(home, ".gitconfig");
    const initial = await fs.readFile(globalConfig, "utf8");
    const probe = createProbe();
    const track = (merge: string) => `[branch "main"]\n\tremote = origin\n\tmerge = refs/heads/${merge}\n`;
    const write = (label: string, file: string, text: string) => applyEvent(probe, repo, label, async () => {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, text);
    });
    await git(repo, "branch", "--unset-upstream");
    await git(repo, "update-ref", "refs/remotes/origin/sync", "HEAD");
    const ahead = async (result: ReturnType<typeof applyEvent>, expected: number) => expect((await result).sync.ahead).toBe(expected);

    await ahead(write("global upstream", globalConfig, initial + track("main")), 2);
    await ahead(write("same-size global change", globalConfig, initial + track("sync")), 0);
    await ahead(write("global reset", globalConfig, initial), 0);
    await ahead(write("XDG upstream", path.join(home, ".config", "git", "config"), track("main")), 2);
    await ahead(write("XDG reset", path.join(home, ".config", "git", "config"), ""), 0);
    await ahead(write("system upstream", path.join(root, "system.gitconfig"), track("main")), 2);
    await ahead(write("system reset", path.join(root, "system.gitconfig"), ""), 0);

    // The included files change without touching the file that names them.
    await write("missing include", globalConfig, `${initial}[include]\n\tpath = ~/work.inc\n`);
    await ahead(write("included file created", path.join(home, "work.inc"), "[Include] PATH = \"nested/deep.inc\" ; note\n"), 0);
    await ahead(write("nested include", path.join(home, "nested", "deep.inc"), track("main")), 2);
    await ahead(write("nested include edited", path.join(home, "nested", "deep.inc"), track("sync")), 0);
    expect(await probe.syncSpawns(repo)).toBe(0);
    await fs.writeFile(globalConfig, initial);

    const gitDirPattern = `${repo.replaceAll("\\", "/")}/`;
    await write("conditional include", path.join(repo, ".git", "extra.inc"), "");
    await applyEvent(probe, repo, "includeIf added", () => git(repo, "config", `includeIf.gitdir:${gitDirPattern}.path`, "extra.inc"));
    await ahead(write("includeIf target edited", path.join(repo, ".git", "extra.inc"), track("main")), 2);
    await write("includeIf target cleared", path.join(repo, ".git", "extra.inc"), "");
    await git(repo, "config", "includeIf.onbranch:topic.path", "topic.inc");
    await fs.writeFile(path.join(repo, ".git", "topic.inc"), "[branch \"topic\"]\n\tremote = origin\n\tmerge = refs/heads/main\n");
    await ahead(applyEvent(probe, repo, "onbranch include", () => git(repo, "checkout", "-q", "-b", "topic")), 2);
    await git(repo, "checkout", "-q", "main");

    await git(repo, "config", "extensions.worktreeConfig", "true");
    await ahead(applyEvent(probe, repo, "worktree configuration", async () => {
      await git(repo, "config", "--worktree", "branch.main.remote", "origin");
      await git(repo, "config", "--worktree", "branch.main.merge", "refs/heads/main");
    }), 2);
  }, 60_000);

  it("matches Git after worktree changes and never caches a list with linked worktrees", async () => {
    const repo = await createRepo();
    const linked = path.join(root, "linked");
    const moved = path.join(root, "moved");
    const probe = createProbe();
    const step = (label: string, ...args: string[]) => applyEvent(probe, repo, label, () => git(repo, ...args));

    expect((await step("add", "worktree", "add", "-q", linked, "other")).worktrees).toMatchObject({ worktrees: [{}, { branch: "other" }] });
    expect(await probe.worktreeSpawns(repo)).toBe(1);
    // A linked worktree's own sync status still reuses its answer.
    await probe.warm(linked);
    await probe.expectFresh(linked, "linked worktree");
    expect(await probe.syncSpawns(linked)).toBe(0);
    await applyEvent(probe, linked, "commit in linked worktree", () => commit(linked, "linked work"))
      .then(({ sync }) => expect(sync.ahead).toBe(1));
    await probe.expectFresh(repo, "main after linked commit");
    await applyEvent(probe, linked, "detach linked worktree", () => git(linked, "checkout", "-q", "--detach"));
    await step("lock", "worktree", "lock", "--reason", "busy", linked);
    await step("unlock", "worktree", "unlock", linked);
    await step("move", "worktree", "move", linked, moved);
    const deleted = await applyEvent(probe, repo, "folder deleted by hand", () => fs.rm(moved, { recursive: true, force: true }));
    expect(deleted.worktrees).toMatchObject({ worktrees: [{}, { prunable: true }] });
    expect((await step("prune", "worktree", "prune")).worktrees).toMatchObject({ worktrees: [{}] });
    expect(await probe.worktreeSpawns(repo)).toBe(0);
    await step("add again", "worktree", "add", "-q", linked, "other");
    await step("remove", "worktree", "remove", linked);
  }, 60_000);

  it("matches Git after a repository is moved, replaced, deleted, or redirected", async () => {
    const repo = await createRepo();
    const replacement = await createRepo("replacement");
    await commit(replacement, "local 3");
    const probe = createProbe();
    const aside = path.join(root, "aside");

    const gone = await applyEvent(probe, repo, "moved", () => fs.rename(repo, aside));
    expect(gone.sync.isValid).toBe(false);
    await applyEvent(probe, repo, "moved back", () => fs.rename(aside, repo));
    expect((await applyEvent(probe, repo, "replaced", async () => {
      await fs.rename(repo, aside);
      await fs.rename(replacement, repo);
    })).sync.ahead).toBe(3);

    // `.git` becomes a file that points at another repository, which then changes.
    await applyEvent(probe, repo, "redirected", async () => {
      await fs.rm(path.join(repo, ".git"), { recursive: true, force: true });
      await fs.writeFile(path.join(repo, ".git"), `gitdir: ${path.join(aside, ".git")}\n`);
    });
    expect((await applyEvent(probe, repo, "commit after redirect", () => commit(repo, "redirected"))).sync.ahead).toBe(3);

    // Git finds the nearest repository, so one created in between takes over.
    const deep = path.join(repo, "between", "deep");
    await fs.mkdir(deep, { recursive: true });
    await probe.warm(deep);
    await git(root, "init", "-q", path.dirname(deep));
    expect(await probe.service.getRepoSyncStatus(deep)).toEqual(await new GitService(runner).getRepoSyncStatus(deep));

    const inner = path.join(repo, "inner");
    await fs.mkdir(inner);
    await applyEvent(probe, inner, "repository created in a subfolder", () => git(root, "init", "-q", inner));
    await applyEvent(probe, repo, "metadata deleted", () => fs.rm(path.join(repo, ".git"), { recursive: true, force: true }));
    await applyEvent(probe, aside, "folder deleted", () => fs.rm(aside, { recursive: true, force: true }));
    await applyEvent(probe, aside, "folder recreated", () => git(root, "init", "-q", aside));
  }, 60_000);

  it.runIf(canRestrictAccess)("reports lost access instead of an earlier answer", async () => {
    const repo = await createRepo();
    await git(repo, "repack", "-adq");
    const probe = createProbe();
    for (const target of [repo, ".git", ".git/HEAD", ".git/config", ".git/refs", ".git/objects", ".git/objects/pack"].map((name) => path.resolve(repo, name))) {
      const { mode } = await fs.stat(target);
      await applyEvent(probe, repo, `no access to ${target}`, () => fs.chmod(target, 0));
      await applyEvent(probe, repo, `access to ${target} restored`, () => fs.chmod(target, mode));
    }
    expect((await probe.service.getRepoSyncStatus(repo)).ahead).toBe(2);
  }, 60_000);

  it("asks Git when the fingerprint cannot cover the repository", async () => {
    const repo = await createRepo();
    const gitDir = path.join(repo, ".git");
    const probe = createProbe();
    await probe.warm(repo);
    const expectGit = async (label: string) => {
      await probe.expectFresh(repo, label);
      expect(await probe.syncSpawns(repo), label).toBeGreaterThan(0);
    };
    const refs = path.join(gitDir, "refs", "tags", "many");
    const head = await git(repo, "rev-parse", "HEAD");
    await fs.mkdir(refs);
    await Promise.all(Array.from({ length: REPO_PROBE_MAX_LOOSE_REFS + 1 }, (_, index) => fs.writeFile(path.join(refs, `t${index}`), `${head}\n`)));
    await expectGit("too many loose refs");
    await fs.rm(refs, { recursive: true });
    // The count is not repeated on every scan.
    await expectGit("recently had too many loose refs");
    const now = Date.now();
    vi.mocked(Date.now).mockImplementation(() => now + REPO_PROBE_UNSUPPORTED_TTL_MS);
    await probe.expectFresh(repo, "refs counted again");
    expect(await probe.syncSpawns(repo)).toBe(0);

    await fs.writeFile(path.join(gitDir, "refs", "heads", "x.lock"), "");
    await expectGit("ref lock");
    await fs.rm(path.join(gitDir, "refs", "heads", "x.lock"));

    await git(repo, "config", "include.path", "%(prefix)/etc/none");
    await expectGit("include path only Git can expand");
    await git(repo, "config", "--unset", "include.path");

    const lender = path.join(root, "repo.git", "objects");
    await fs.writeFile(path.join(gitDir, "objects", "info", "alternates"), `${lender}\n`);
    await expectGit("borrowed objects");
    await fs.rm(path.join(gitDir, "objects", "info", "alternates"));

    vi.stubEnv("GIT_CONFIG_COUNT", "0");
    await expectGit("configuration from the environment");
    vi.stubEnv("GIT_CONFIG_COUNT", undefined);

    await probe.expectFresh(repo, "supported again");
    expect(await probe.syncSpawns(repo)).toBe(0);
  }, 60_000);

  it("does not keep failures, interrupted reads, or answers that raced a change", async () => {
    const repo = await createRepo();
    let intercept: ((args: string[], result: ProcessResult) => Promise<ProcessResult>) | undefined;
    const service = new GitService({
      run: async (command, args, options) => {
        const result = await runner.run(command, args, options);
        return intercept && args.includes("rev-list") ? intercept(args, result) : result;
      }
    });
    await service.getRepoSyncStatus(repo);
    intercept = async (_args, result) => ({ ...result, exitCode: 128, stderr: "fatal: broken" });
    await expect(service.getRepoSyncStatus(repo)).resolves.toMatchObject({ isValid: false, error: "fatal: broken" });
    intercept = async (_args, result) => ({ ...result, stdout: "9\t9\n", terminationReason: "timedOut" });
    await service.getRepoSyncStatus(repo);
    intercept = undefined;
    await expect(service.getRepoSyncStatus(repo)).resolves.toMatchObject({ ahead: 2, behind: 1 });
    // Make the next read miss, so it reaches Git.
    await commit(repo, "local 3");
    // The branch switches while Git runs, then switches back.
    intercept = async (_args, result) => {
      await git(repo, "checkout", "-q", "other");
      return { ...result, stdout: "7\t7\n" };
    };
    await service.getRepoSyncStatus(repo);
    await git(repo, "checkout", "-q", "main");
    intercept = undefined;
    await expect(service.getRepoSyncStatus(repo)).resolves.toMatchObject({ isValid: true, ahead: 3, behind: 1 });

    // The upstream exists only while Git runs and is deleted later.
    const upstream = await git(repo, "rev-parse", "origin/main");
    await git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    intercept = async () => {
      await git(repo, "update-ref", "refs/remotes/origin/main", upstream);
      return { exitCode: 0, stdout: "5\t5\n", stderr: "" };
    };
    await service.getRepoSyncStatus(repo);
    intercept = undefined;
    await git(repo, "update-ref", "-d", "refs/remotes/origin/main");
    await expect(service.getRepoSyncStatus(repo)).resolves.toMatchObject({ isValid: true, ahead: 0, behind: 0 });
  }, 30_000);

  it("asks Git while a deciding file was written moments ago", async () => {
    const repo = await createRepo();
    const probe = createProbe();
    vi.mocked(Date.now).mockRestore();
    await probe.warm(repo);
    expect(await probe.syncSpawns(repo)).toBe(1);
    const refTime = (await fs.stat(path.join(repo, ".git", "refs", "heads", "main"))).ctimeMs;
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, refTime + 2_700 - Date.now())));
    await probe.expectFresh(repo, "settled");
    expect(await probe.syncSpawns(repo)).toBe(0);
  }, 30_000);

  it("disables itself when Git cannot name its configuration files", async () => {
    const repo = await createRepo();
    let spawns = 0;
    const service = new GitService({
      run: async (command, args, options) => {
        spawns += 1;
        const result = await runner.run(command, args, options);
        return args[0] === "var" ? { ...result, exitCode: 129, stdout: "" } : result;
      }
    });
    await service.getRepoSyncStatus(repo);
    await service.getRepoSyncStatus(repo);
    spawns = 0;
    await expect(service.getRepoSyncStatus(repo)).resolves.toMatchObject({ ahead: 2, behind: 1 });
    expect(spawns).toBe(1);
  }, 30_000);
});

describe("probe cache building blocks", () => {
  it("evicts the least recently used answer beyond its bound", () => {
    const cache = new RepoProbeCache(2);
    cache.set("sync", "a", "1", { ahead: 1 });
    cache.set("sync", "b", "1", { ahead: 2 });
    expect(cache.get("sync", "a", "1")).toEqual({ ahead: 1 });
    cache.set("worktrees", "a", "1", []);
    expect(cache.size).toBe(2);
    expect(cache.get("sync", "b", "1")).toBeUndefined();
    expect(cache.get("sync", "a", "2")).toBeUndefined();
  });

  it("reads include paths the way Git does, or gives up", () => {
    expect(parseConfigIncludePaths("[credential]\n\tpath = x\n")).toEqual([]);
    expect(parseConfigIncludePaths("[include]\n\tpath = a b  # note\n[INCLUDEIF \"gitdir:/x\"] Path=\"C:\\\\d#e\" ; c\r\n")).toEqual(["a b", "C:\\d#e"]);
    expect(parseConfigIncludePaths("[include]\npath = \"open\n")).toBeNull();
    expect(parseConfigIncludePaths("[include]\npath = a\\\nb\n")).toBeNull();
  });
});
