import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { CommitHistoryScope, GitCommitGraphRow } from "../shared/types";
import { buildCommitGraphLayout } from "../renderer/commitGraph";
import { applyHistoryPage, historyReadRequest, planHistoryRead, type HistoryRead } from "../renderer/historyPaging";
import { HistoryCommitGraphSidecar } from "./gitHistoryCommitGraph";
import { GitService } from "./gitService";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";

const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" };

// Builds a history large enough for several renderer pages: a main line with
// regularly merged topic branches, an octopus merge, unmerged local and
// remote-tracking branches, tags, and commits that share timestamps.
function createHistoryStream(): string {
  const lines: string[] = [];
  let mark = 0;
  let time = 1_600_000_000;
  const commit = (ref: string, message: string, parents: number[], options: { sameTime?: boolean } = {}): number => {
    mark += 1;
    if (!options.sameTime) time += 60;
    lines.push(`commit ${ref}`, `mark :${mark}`, `author Githead Test <githead@example.test> ${time} +0000`, `committer Githead Test <githead@example.test> ${time} +0000`, `data ${Buffer.byteLength(message)}`, message);
    if (parents[0] !== undefined) lines.push(`from :${parents[0]}`);
    for (const parent of parents.slice(1)) lines.push(`merge :${parent}`);
    lines.push(`M 644 inline file-${mark % 7}.txt`, `data ${Buffer.byteLength(String(mark))}`, String(mark), "");
    return mark;
  };
  let main = commit("refs/heads/main", "root", []);
  for (let topic = 0; topic < 60; topic += 1) {
    const base = main;
    let side = base;
    for (let index = 0; index < 4; index += 1) side = commit(`refs/heads/topic-${topic}`, `topic ${topic} ${index}`, [side], { sameTime: index === 2 });
    for (let index = 0; index < 3; index += 1) main = commit("refs/heads/main", `main ${topic} ${index}`, [main]);
    main = commit("refs/heads/main", `merge topic ${topic}`, [main, side]);
    if (topic % 10 === 0) lines.push(`reset refs/tags/v${topic}`, `from :${main}`, "");
  }
  const octopusBase = main;
  const legs = [0, 1, 2].map((leg) => commit(`refs/heads/leg-${leg}`, `leg ${leg}`, [octopusBase], { sameTime: true }));
  main = commit("refs/heads/main", "octopus", [main, ...legs]);
  let unmerged = main;
  for (let index = 0; index < 40; index += 1) unmerged = commit("refs/heads/unmerged", `unmerged ${index}`, [unmerged]);
  let remote = octopusBase;
  for (let index = 0; index < 40; index += 1) remote = commit("refs/remotes/origin/remote-only", `remote ${index}`, [remote]);
  for (let index = 0; index < 20; index += 1) main = commit("refs/heads/main", `tail ${index}`, [main]);
  // A disconnected history only reachable from a tag.
  let orphan = commit("refs/tags/orphan", "orphan root", []);
  for (let index = 0; index < 10; index += 1) orphan = commit("refs/tags/orphan", `orphan ${index}`, [orphan]);
  return `${lines.join("\n")}\n`;
}

describe("commit history pages with real Git", () => {
  let directory = "";
  let repo = "";
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: gitEnv }).trim();
  const service = new GitService(new NodeProcessRunner());

  beforeAll(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-pages-"));
    repo = path.join(directory, "repo");
    await fs.mkdir(repo);
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Githead Test");
    git("config", "user.email", "githead@example.test");
    execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input: createHistoryStream(), env: gitEnv });
    git("reset", "-q", "--hard", "main");
  }, 60_000);

  afterAll(async () => {
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
  });

  const readSingle = async (scope: CommitHistoryScope): Promise<GitCommitGraphRow[]> => {
    const page = await service.getCommitHistoryPage({ repoPath: repo, scope, limit: 100_000 });
    expect(page.tipsChanged).toBe(false);
    return page.rows;
  };

  // Mirrors the renderer: a first page, then load-more pages until the end.
  const readLikeRenderer = async (scope: CommitHistoryScope) => {
    let history: GitCommitGraphRow[] = [];
    let tipsToken: string | null = null;
    let hasMore = true;
    const reads: HistoryRead[] = [];
    while (hasMore) {
      const read = planHistoryRead(history, tipsToken, history.length > 0);
      reads.push(read);
      const page = await service.getCommitHistoryPage({ repoPath: repo, scope, ...historyReadRequest(read) });
      const applied = applyHistoryPage(history, hasMore, read, page);
      if (!applied) throw new Error(`Page ${reads.length} did not apply.`);
      ({ history, tipsToken, hasMore } = applied);
    }
    return { history, tipsToken, reads };
  };

  for (const scope of ["current", "all"] as const) {
    it(`appends ${scope}-scope pages that match one large read`, async () => {
      const single = await readSingle(scope);
      const paged = await readLikeRenderer(scope);

      expect(single.length).toBeGreaterThan(scope === "all" ? 500 : 400);
      expect(paged.reads.map((read) => read.kind)).toEqual(["full", ...paged.reads.slice(1).map(() => "append")]);
      expect(paged.history).toEqual(single);
      expect(buildCommitGraphLayout(paged.history)).toEqual(buildCommitGraphLayout(single));
      await expect(service.getCommitHistory({ repoPath: repo, scope, limit: 100_000 })).resolves.toEqual(single);
    }, 30_000);

    it(`matches one large read for arbitrary ${scope}-scope page sizes`, async () => {
      const single = await readSingle(scope);
      const first = await service.getCommitHistoryPage({ repoPath: repo, scope, limit: 7 });
      expect(first.tipsToken).toMatch(/^[h-][r-][0-9a-f]{64}$/);
      const rows = [...first.rows];
      const sizes = [1, 13, 2, 50, 3, 97];
      for (let index = 0; rows.length < single.length; index += 1) {
        const page = await service.getCommitHistoryPage({ repoPath: repo, scope, limit: sizes[index % sizes.length]!, skip: rows.length, tipsToken: first.tipsToken! });
        expect(page).toMatchObject({ tipsToken: first.tipsToken, tipsChanged: false });
        expect(page.rows.length).toBeGreaterThan(0);
        rows.push(...page.rows);
      }
      expect(rows).toEqual(single);
    }, 30_000);
  }

  // Reads every page in small steps, as load-more does.
  const readPages = async (pagedService: GitService, scope: CommitHistoryScope) => {
    const first = await pagedService.getCommitHistoryPage({ repoPath: repo, scope, limit: 37 });
    const rows = [...first.rows];
    for (;;) {
      const page = await pagedService.getCommitHistoryPage({ repoPath: repo, scope, limit: 37, skip: rows.length, tipsToken: first.tipsToken! });
      expect(page.tipsChanged).toBe(false);
      if (page.rows.length === 0) return rows;
      rows.push(...page.rows);
    }
  };

  it("serves identical pages from an app-owned commit-graph without touching the repository", async () => {
    const snapshotGitDir = async () => {
      const entries: string[] = [];
      const walk = async (dir: string): Promise<void> => {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          const stat = await fs.stat(full);
          entries.push(`${path.relative(repo, full)} ${stat.size} ${stat.mtimeMs}`);
          if (entry.isDirectory()) await walk(full);
        }
      };
      await walk(path.join(repo, ".git"));
      return entries.sort();
    };

    const sidecarRoot = path.join(directory, "sidecars");
    const sidecar = new HistoryCommitGraphSidecar({ rootDir: sidecarRoot, runner: new NodeProcessRunner(), minCommits: 1 });
    const graphService = new GitService(new NodeProcessRunner(), undefined, { historyCommitGraph: sidecar });
    const before = await snapshotGitDir();
    const commonDir = path.join(repo, ".git");

    await graphService.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10 });
    await sidecar.whenIdle();
    const graphEnv = await sidecar.readEnv(commonDir, gitEnv);
    expect(graphEnv.usesGraph).toBe(true);

    // Git reads generation numbers from the alternate: only the incremental
    // topological walk reports these statistics.
    const tracePath = path.join(directory, "trace2.txt");
    execFileSync("git", ["-C", repo, "log", "--topo-order", "-n", "3", "--oneline"], { env: { ...graphEnv.env, GIT_TRACE2_PERF: tracePath } });
    await expect(fs.readFile(tracePath, "utf8")).resolves.toContain("count_topo_walked");
    await fs.rm(tracePath);

    for (const scope of ["current", "all"] as const) {
      const plain = await readPages(new GitService(new NodeProcessRunner()), scope);
      const withGraph = await readPages(graphService, scope);
      expect(withGraph).toEqual(plain);
      expect(buildCommitGraphLayout(withGraph)).toEqual(buildCommitGraphLayout(plain));
    }
    expect(await snapshotGitDir()).toEqual(before);

    // Commits newer than the graph are parsed normally, so a stale graph still lists them in order.
    const head = git("rev-parse", "HEAD");
    try {
      execFileSync("git", ["-C", repo, "merge", "-q", "--no-ff", "-s", "ours", "-m", "merge after graph", "unmerged"], {
        env: { ...gitEnv, GIT_AUTHOR_DATE: "2021-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2021-01-01T00:00:00Z" }
      });
      for (const scope of ["current", "all"] as const) {
        const plain = await readPages(new GitService(new NodeProcessRunner()), scope);
        const withGraph = await readPages(new GitService(new NodeProcessRunner(), undefined, { historyCommitGraph: sidecar }), scope);
        expect(withGraph[0]!.subject).toBe("merge after graph");
        expect(withGraph).toEqual(plain);
      }
    } finally {
      git("reset", "-q", "--hard", head);
      await sidecar.whenIdle();
      await fs.rm(sidecarRoot, { recursive: true, force: true });
    }
  }, 60_000);

  it("keeps writing the sidecar when the history read that scheduled it is cancelled", async () => {
    const sidecarRoot = path.join(directory, "sidecars-cancel");
    const baseRunner = new NodeProcessRunner();
    // As in the app: reads run under a cancellable runner; the sidecar uses the runner below it.
    const readRunner = new CancellableProcessRunner(baseRunner);
    const sidecar = new HistoryCommitGraphSidecar({ rootDir: sidecarRoot, runner: baseRunner, minCommits: 1 });
    const cancellableService = new GitService(readRunner, undefined, { historyCommitGraph: sidecar });
    const controller = new AbortController();
    try {
      await readRunner.runWithSignal(controller.signal, () => cancellableService.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10 }));
      controller.abort();
      await sidecar.whenIdle();
      await expect(sidecar.readEnv(path.join(repo, ".git"), gitEnv)).resolves.toMatchObject({ usesGraph: true });
    } finally {
      await fs.rm(sidecarRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("drops a damaged sidecar and serves the history without it", async () => {
    const sidecarRoot = path.join(directory, "sidecars-corrupt");
    const sidecar = new HistoryCommitGraphSidecar({ rootDir: sidecarRoot, runner: new NodeProcessRunner(), minCommits: 1 });
    const graphService = new GitService(new NodeProcessRunner(), undefined, { historyCommitGraph: sidecar });
    const commonDir = path.join(repo, ".git");
    try {
      await graphService.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10 });
      await sidecar.whenIdle();
      // Point every parent in the commit data chunk past the end of the graph.
      const graphPath = path.join(sidecar.objectDir(commonDir), "info", "commit-graph");
      const graph = Buffer.from(await fs.readFile(graphPath));
      const chunkCount = graph[6]!;
      let commitData = -1;
      for (let index = 0; index < chunkCount; index += 1) {
        if (graph.toString("latin1", 8 + index * 12, 12 + index * 12) === "CDAT") commitData = Number(graph.readBigUInt64BE(12 + index * 12));
      }
      expect(commitData).toBeGreaterThan(0);
      const hashLength = 20;
      for (let offset = commitData; offset + hashLength + 16 <= graph.length && offset < commitData + 50 * (hashLength + 16); offset += hashLength + 16) {
        graph.writeUInt32BE(0x007f_ffff, offset + hashLength);
      }
      await fs.chmod(graphPath, 0o644);
      await fs.writeFile(graphPath, graph);
      const damaged = await sidecar.readEnv(commonDir, gitEnv);
      expect(() => execFileSync("git", ["-C", repo, "log", "--topo-order", "--parents", "-n", "200", "--format=%H"], { env: damaged.env, stdio: "pipe" })).toThrow();

      const plain = await readPages(new GitService(new NodeProcessRunner()), "current");
      await expect(readPages(graphService, "current")).resolves.toEqual(plain);
      await sidecar.whenIdle();
      // Dropped, and not rewritten until the failure backoff ends.
      await expect(fs.stat(sidecar.objectDir(commonDir))).rejects.toThrow();
    } finally {
      await fs.rm(sidecarRoot, { recursive: true, force: true });
    }
  }, 30_000);

  it("refreshes only the first page and keeps the loaded tail while history is unchanged", async () => {
    const loaded = await readLikeRenderer("all");
    const read = planHistoryRead(loaded.history, loaded.tipsToken, false);
    expect(read).toMatchObject({ kind: "refresh", limit: 200 });
    const page = await service.getCommitHistoryPage({ repoPath: repo, scope: "all", ...historyReadRequest(read) });
    expect(page.rows).toHaveLength(201);
    expect(applyHistoryPage(loaded.history, false, read, page)).toEqual({ history: loaded.history, hasMore: false, tipsToken: loaded.tipsToken });
  }, 30_000);

  it("reports moved history instead of appending rows from a different listing", async () => {
    for (const scope of ["current", "all"] as const) {
      const first = await service.getCommitHistoryPage({ repoPath: repo, scope, limit: 200 });
      const before = git("rev-parse", "HEAD");
      try {
        git("commit", "-q", "--allow-empty", "-m", "moved");
        const moved = await service.getCommitHistoryPage({ repoPath: repo, scope, limit: 200, skip: 200, tipsToken: first.tipsToken! });
        expect(moved).toEqual({ rows: [], tipsToken: expect.stringMatching(/^[h-][r-][0-9a-f]{64}$/), tipsChanged: true });
        expect(moved.tipsToken).not.toBe(first.tipsToken);
        expect(applyHistoryPage(first.rows, true, { kind: "append", limit: 200, skip: 200, tipsToken: first.tipsToken! }, moved)).toBeNull();
      } finally {
        git("reset", "-q", "--hard", before);
      }
      // Moving back restores the same listing and the same token.
      await expect(service.getCommitHistoryPage({ repoPath: repo, scope, limit: 1 })).resolves.toMatchObject({ tipsToken: first.tipsToken });
    }
  }, 30_000);

  it("treats ref-only changes as moved history because they change decorations", async () => {
    const first = await service.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10 });
    const checks = [
      () => git("branch", "decoration-only", "HEAD~3"),
      () => git("checkout", "-q", "--detach", "HEAD")
    ];
    try {
      for (const change of checks) {
        change();
        const page = await service.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10, skip: 10, tipsToken: first.tipsToken! });
        expect(page.tipsChanged).toBe(true);
      }
    } finally {
      git("checkout", "-q", "main");
      git("branch", "-q", "-D", "decoration-only");
    }
    await expect(service.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 10, skip: 10, tipsToken: first.tipsToken! }))
      .resolves.toMatchObject({ tipsChanged: false });
  }, 30_000);

  it("reuses read validation, ref tips, and unchanged first-page refreshes", async () => {
    const calls: string[][] = [];
    const baseRunner = new NodeProcessRunner();
    const countingRunner: ProcessRunner = {
      run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
        calls.push(args);
        return baseRunner.run(command, args, options);
      }
    };
    const countedService = new GitService(countingRunner);
    const single = await readSingle("all");

    const first = await countedService.getCommitHistoryPage({ repoPath: repo, scope: "all", limit: 100 });
    expect(first.tipsChanged).toBe(false);
    expect(first.tipsToken).toBeTruthy();

    // Unchanged skip=0 refresh hits the cached first page with zero Git spawns.
    const callsAfterFirst = calls.length;
    const refreshed = await countedService.getCommitHistoryPage({
      repoPath: repo,
      scope: "all",
      limit: 100,
      skip: 0,
      tipsToken: first.tipsToken!
    });
    expect(refreshed).toEqual(first);
    expect(calls.length).toBe(callsAfterFirst);

    const rows = [...first.rows];
    while (rows.length < single.length) {
      const page = await countedService.getCommitHistoryPage({
        repoPath: repo,
        scope: "all",
        limit: 100,
        skip: rows.length,
        tipsToken: first.tipsToken!
      });
      expect(page.tipsChanged).toBe(false);
      rows.push(...page.rows);
      if (page.rows.length < 100) break;
    }

    expect(rows).toEqual(single);
    // Validation and for-each-ref run only once across all pages.
    expect(calls.filter((args) => args.includes("--is-inside-work-tree"))).toHaveLength(1);
    expect(calls.filter((args) => args.includes("for-each-ref"))).toHaveLength(1);
  }, 30_000);

  it("keeps the same tips token across pack-refs storage repacking", async () => {
    const first = await service.getCommitHistoryPage({ repoPath: repo, scope: "all", limit: 50 });
    git("pack-refs", "--all");
    const second = await service.getCommitHistoryPage({
      repoPath: repo,
      scope: "all",
      limit: 50,
      skip: 50,
      tipsToken: first.tipsToken!
    });
    expect(second).toMatchObject({ tipsToken: first.tipsToken, tipsChanged: false });
    expect(second.rows).toHaveLength(50);
  }, 30_000);

  it("detects shallow boundary changes as moved history", async () => {
    const shallowDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-shallow-"));
    try {
      const shallowRepo = path.join(shallowDir, "repo");
      await fs.mkdir(shallowRepo);
      const runShallowGit = (...args: string[]) => execFileSync("git", ["-C", shallowRepo, ...args], { encoding: "utf8", env: gitEnv }).trim();
      runShallowGit("init", "-q", "-b", "main");
      runShallowGit("config", "user.name", "Githead Test");
      runShallowGit("config", "user.email", "githead@example.test");
      for (let i = 0; i < 6; i += 1) {
        runShallowGit("commit", "-q", "--allow-empty", "-m", `c${i}`);
      }
      const shallowService = new GitService(new NodeProcessRunner());
      const first = await shallowService.getCommitHistoryPage({ repoPath: shallowRepo, scope: "current", limit: 2 });
      const boundary = runShallowGit("rev-parse", "HEAD~2");
      await fs.writeFile(path.join(shallowRepo, ".git", "shallow"), `${boundary}\n`);

      const afterShallow = await shallowService.getCommitHistoryPage({
        repoPath: shallowRepo,
        scope: "current",
        limit: 2,
        skip: 2,
        tipsToken: first.tipsToken!
      });
      expect(afterShallow.tipsChanged).toBe(true);
      expect(afterShallow.tipsToken).not.toBe(first.tipsToken);
    } finally {
      await fs.rm(shallowDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }, 30_000);

  it("tracks linked worktree HEAD changes and revalidates when a repo is removed between pages", async () => {
    const worktreeRoot = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-worktree-"));
    const linked = path.join(worktreeRoot, "linked");
    let worktreeRemoved = false;
    try {
      git("worktree", "add", "-q", "-b", "wt-branch", linked, "HEAD~5");
      const wtService = new GitService(new NodeProcessRunner());
      const first = await wtService.getCommitHistoryPage({ repoPath: linked, scope: "current", limit: 5 });
      expect(first.rows).toHaveLength(5);

      execFileSync("git", ["-C", linked, "commit", "-q", "--allow-empty", "-m", "wt commit"], { env: gitEnv });
      const moved = await wtService.getCommitHistoryPage({
        repoPath: linked,
        scope: "current",
        limit: 5,
        skip: 5,
        tipsToken: first.tipsToken!
      });
      expect(moved.tipsChanged).toBe(true);

      // Removing the repository between cached pages must revalidate and throw.
      git("worktree", "remove", "--force", linked);
      worktreeRemoved = true;
      await expect(wtService.getCommitHistoryPage({
        repoPath: linked,
        scope: "current",
        limit: 5,
        skip: 5,
        tipsToken: moved.tipsToken!
      })).rejects.toThrow(/Repository folder does not exist|not a git repository/i);
    } finally {
      if (!worktreeRemoved) {
        try {
          git("worktree", "remove", "--force", linked);
        } catch {
          // Ignore if worktree creation failed.
        }
      }
      try {
        git("branch", "-q", "-D", "wt-branch");
      } catch {
        // Ignore if branch was never created.
      }
      await fs.rm(worktreeRoot, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }, 30_000);

  it("revalidates and invalidates cached history when a symlinked repo path is retargeted", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-symlink-"));
    const repoA = path.join(root, "repo-a");
    const repoB = path.join(root, "repo-b");
    const linkPath = path.join(root, "current-link");
    try {
      for (const [dir, label] of [[repoA, "repo-a"], [repoB, "repo-b"]] as const) {
        await fs.mkdir(dir);
        const run = (...args: string[]) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: gitEnv });
        run("init", "-q", "-b", "main");
        run("config", "user.name", "Githead Test");
        run("config", "user.email", "githead@example.test");
        for (let i = 0; i < 4; i += 1) {
          run("commit", "-q", "--allow-empty", "-m", `${label}-commit-${i}`);
        }
      }
      try {
        await fs.symlink(repoA, linkPath, process.platform === "win32" ? "junction" : "dir");
      } catch {
        return;
      }

      const symlinkService = new GitService(new NodeProcessRunner());
      const firstA = await symlinkService.getCommitHistoryPage({ repoPath: linkPath, scope: "current", limit: 2 });
      expect(firstA.rows.map((row) => row.subject)).toEqual(["repo-a-commit-3", "repo-a-commit-2"]);

      // Retarget the symlink from repo-a to repo-b.
      await fs.rm(linkPath, { recursive: true, force: true });
      await fs.symlink(repoB, linkPath, process.platform === "win32" ? "junction" : "dir");

      // Appending with repo-a's token must detect the changed repository instead of mixing repo-b rows.
      const appendAfterRetarget = await symlinkService.getCommitHistoryPage({
        repoPath: linkPath,
        scope: "current",
        limit: 2,
        skip: 2,
        tipsToken: firstA.tipsToken!
      });
      expect(appendAfterRetarget.tipsChanged).toBe(true);

      // Refreshing must return repo-b's commits, never repo-a's cached first page.
      const freshB = await symlinkService.getCommitHistoryPage({ repoPath: linkPath, scope: "current", limit: 2 });
      expect(freshB.rows.map((row) => row.subject)).toEqual(["repo-b-commit-3", "repo-b-commit-2"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }, 30_000);

  it("does not cache tips from an interrupted HEAD probe", async () => {
    const baseRunner = new NodeProcessRunner();
    let timeoutNextHeadProbe = true;
    let headProbeCalls = 0;
    const flakyService = new GitService({
      run: async (command, args, options) => {
        if (args.includes("--git-path") && args.includes("shallow")) {
          headProbeCalls += 1;
          if (timeoutNextHeadProbe) {
            timeoutNextHeadProbe = false;
            return {
              exitCode: -1,
              stdout: `${path.join(repo, ".git", "shallow")}\n`,
              stderr: "",
              terminationReason: "timedOut"
            };
          }
        }
        return baseRunner.run(command, args, options);
      }
    });

    const interrupted = await flakyService.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 5 });
    expect(interrupted.tipsToken).toBeNull();
    expect(interrupted.rows).toEqual([]);

    // Next healthy read must re-run the HEAD probe and return real commits instead of reusing an empty cached tip.
    const recovered = await flakyService.getCommitHistoryPage({ repoPath: repo, scope: "current", limit: 5 });
    expect(headProbeCalls).toBe(2);
    expect(recovered.tipsToken).toBeTruthy();
    expect(recovered.rows).toHaveLength(5);
  }, 30_000);

  it("supports reftable repositories and detects reftable updates", async () => {
    const reftableDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-reftable-"));
    try {
      const initResult = (() => {
        try {
          execFileSync("git", ["-C", reftableDir, "init", "-q", "-b", "main", "--ref-format=reftable"], { env: gitEnv });
          return true;
        } catch {
          return false;
        }
      })();
      if (!initResult) return;

      const runGit = (...args: string[]) => execFileSync("git", ["-C", reftableDir, ...args], { encoding: "utf8", env: gitEnv }).trim();
      runGit("config", "user.name", "Githead Test");
      runGit("config", "user.email", "githead@example.test");
      for (let i = 0; i < 8; i += 1) {
        runGit("commit", "-q", "--allow-empty", "-m", `rt-${i}`);
      }

      const calls: string[][] = [];
      const baseRunner = new NodeProcessRunner();
      const rtService = new GitService({
        run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
          calls.push(args);
          return baseRunner.run(command, args, options);
        }
      });

      const page1 = await rtService.getCommitHistoryPage({ repoPath: reftableDir, scope: "current", limit: 3 });
      const page2 = await rtService.getCommitHistoryPage({ repoPath: reftableDir, scope: "current", limit: 3, skip: 3, tipsToken: page1.tipsToken! });
      const page3 = await rtService.getCommitHistoryPage({ repoPath: reftableDir, scope: "current", limit: 3, skip: 6, tipsToken: page1.tipsToken! });
      expect(page2.tipsChanged).toBe(false);
      expect(page3.tipsChanged).toBe(false);
      expect([...page1.rows, ...page2.rows, ...page3.rows]).toHaveLength(8);
      expect(calls.filter((args) => args.includes("for-each-ref"))).toHaveLength(1);

      runGit("commit", "-q", "--allow-empty", "-m", "rt-moved");
      const moved = await rtService.getCommitHistoryPage({ repoPath: reftableDir, scope: "current", limit: 3, skip: 3, tipsToken: page1.tipsToken! });
      expect(moved.tipsChanged).toBe(true);
    } finally {
      await fs.rm(reftableDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    }
  }, 30_000);
});

describe("commit history pages in empty repositories", () => {
  it("returns empty pages with a token for unborn HEAD", async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-history-empty-"));
    try {
      execFileSync("git", ["-C", repo, "init", "-q"], { env: gitEnv });
      const service = new GitService(new NodeProcessRunner());
      for (const scope of ["current", "all"] as const) {
        await expect(service.getCommitHistoryPage({ repoPath: repo, scope, limit: 201 })).resolves.toEqual({
          rows: [],
          tipsToken: expect.stringMatching(/^[h-][r-][0-9a-f]{64}$/),
          tipsChanged: false
        });
      }
    } finally {
      await fs.rm(repo, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
    }
  });
});
