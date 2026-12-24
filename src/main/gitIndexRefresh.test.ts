import { describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  GitIndexRefreshScheduler,
  indexChecksumUnusable,
  indexSkipHashEnabled,
  observeWorkingTreeRewrites,
  workingTreeRewriteRepoPath
} from "./gitIndexRefresh";
import type { ProcessResult, ProcessRunner } from "./processRunner";

function createScheduler() {
  let now = 0;
  const refresh = vi.fn(async (_repoPath: string): Promise<void> => {
    now += 10;
  });
  const scheduler = new GitIndexRefreshScheduler({
    refresh, now: () => now, settleMs: 1_100, slowStatusReadMs: 200, intervalMs: 30_000, baselineFactor: 1.5, baselineTtlMs: 600_000
  });
  const read = (repoPath: string, durationMs: number) => {
    const finish = scheduler.statusReadStarted(repoPath);
    now += durationMs;
    finish();
  };
  // Advances both the scheduler clock and the fake timers.
  const advance = async (ms: number) => {
    now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  return { scheduler, refresh, read, advance };
}

describe("GitIndexRefreshScheduler", () => {
  it("refreshes after a slow status read, once the racy window has passed", async () => {
    vi.useFakeTimers();
    try {
      const { refresh, read, advance } = createScheduler();
      read("/repo", 50);
      read("/repo", 199);
      await advance(5_000);
      expect(refresh).not.toHaveBeenCalled();
      read("/repo", 600);
      await advance(1_000);
      expect(refresh).not.toHaveBeenCalled();
      await advance(100);
      expect(refresh).toHaveBeenCalledWith("/repo");
    } finally {
      vi.useRealTimers();
    }
  });

  it("rate-limits slow-read refreshes per repository", async () => {
    vi.useFakeTimers();
    try {
      const { refresh, read, advance } = createScheduler();
      read("/repo", 600);
      await advance(1_100);
      read("/repo", 20);
      read("/repo", 600);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(1);
      read("/other", 600);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(2);
      await advance(30_000);
      read("/repo", 600);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not keep refreshing a repository that stays slow after a refresh", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, refresh, read, advance } = createScheduler();
      read("/repo", 1_000);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(1);
      // Many untracked files: a refresh does not make reads faster.
      for (let attempt = 0; attempt < 5; attempt++) {
        read("/repo", 1_000 + attempt * 50);
        await advance(31_100);
      }
      expect(refresh).toHaveBeenCalledTimes(1);
      // A rewrite still refreshes.
      scheduler.workingTreeRewritten("/repo");
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes a slow-at-baseline repository again when reads get markedly slower", async () => {
    vi.useFakeTimers();
    try {
      const { refresh, read, advance } = createScheduler();
      read("/repo", 900);
      await advance(1_100);
      read("/repo", 300);
      // Reads at the fresh-index cost do not trigger refreshes.
      for (let attempt = 0; attempt < 5; attempt++) {
        read("/repo", 320);
        await advance(31_100);
      }
      expect(refresh).toHaveBeenCalledTimes(1);
      // A terminal checkout or a tool touching files makes the index stale.
      read("/repo", 900);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("compares reads with the first read after a refresh, so a fast outlier does not lower the bar", async () => {
    vi.useFakeTimers();
    try {
      const { refresh, read, advance } = createScheduler();
      read("/repo", 900);
      await advance(1_100);
      read("/repo", 300);
      for (const durationMs of [250, 400, 420, 380, 440]) {
        read("/repo", durationMs);
        await advance(31_100);
      }
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("expires the baseline, so a refresh that did not write is retried later", async () => {
    vi.useFakeTimers();
    try {
      const { refresh, read, advance } = createScheduler();
      // The refresh found index.lock held, so the index stays stale.
      read("/repo", 800);
      await advance(1_100);
      for (let attempt = 0; attempt < 18; attempt++) {
        read("/repo", 800);
        await advance(31_100);
      }
      // About 9.6 minutes after the baseline read: still within its lifetime.
      expect(refresh).toHaveBeenCalledTimes(1);
      await advance(60_000);
      read("/repo", 800);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores status reads that overlap a refresh", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, refresh, read, advance } = createScheduler();
      read("/repo", 600);
      const finishOverlapping = scheduler.statusReadStarted("/repo");
      await advance(1_100);
      finishOverlapping();
      read("/repo", 20);
      await advance(60_000);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("refreshes after rewrites, bypassing the interval and restarting the settle delay", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, refresh, read, advance } = createScheduler();
      read("/repo", 600);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(1);
      scheduler.workingTreeRewritten("/repo");
      await advance(1_000);
      scheduler.workingTreeRewritten("/repo");
      await advance(1_000);
      expect(refresh).toHaveBeenCalledTimes(1);
      await advance(100);
      expect(refresh).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again when a rewrite lands while a refresh is running", async () => {
    let finish!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 0 });
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    scheduler.workingTreeRewritten("/repo");
    finish();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("survives a failing refresh", async () => {
    const refresh = vi.fn(async (): Promise<void> => { throw new Error("spawn failed"); });
    const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 0 });
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("starts nothing new after stop", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, refresh, read, advance } = createScheduler();
      scheduler.workingTreeRewritten("/repo");
      scheduler.stop();
      read("/other", 600);
      scheduler.workingTreeRewritten("/repo");
      await advance(10_000);
      expect(refresh).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("index.skipHash detection", () => {
  it.each([
    [{ exitCode: 0, stdout: "core.bare\nfalse\0" }, false],
    [{ exitCode: 0, stdout: "feature.manyfiles\ntrue\0" }, true],
    [{ exitCode: 0, stdout: "feature.manyfiles\nOff\0" }, false],
    [{ exitCode: 0, stdout: "feature.manyfiles\n\0" }, false],
    [{ exitCode: 0, stdout: "feature.manyfiles\0" }, true],
    [{ exitCode: 0, stdout: "feature.manyfiles\nyes\0index.skiphash\nfalse\0" }, false],
    [{ exitCode: 0, stdout: "index.skiphash\nno\0index.skiphash\n1k\0" }, true],
    [{ exitCode: 0, stdout: "index.skiphash\n0\0" }, false],
    [{ exitCode: 0, stdout: "index.skiphash\nmaybe\0" }, null],
    [{ exitCode: 128, stdout: "" }, null]
  ] as const)("reads %j", (result, expected) => {
    expect(indexSkipHashEnabled(result)).toBe(expected);
  });

  it("treats an index without a checksum, or one it cannot read, as unusable", async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "githead-index-trailer-"));
    try {
      const index = path.join(directory, "index");
      await fs.writeFile(index, Buffer.concat([Buffer.from("DIRC"), Buffer.alloc(40, 7), Buffer.alloc(20, 0)]));
      await expect(indexChecksumUnusable(index)).resolves.toBe(true);
      await fs.writeFile(index, Buffer.concat([Buffer.from("DIRC"), Buffer.alloc(40, 7), Buffer.alloc(20, 9)]));
      await expect(indexChecksumUnusable(index)).resolves.toBe(false);
      await expect(indexChecksumUnusable(path.join(directory, "missing"))).resolves.toBe(true);
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });
});

describe("workingTreeRewriteRepoPath", () => {
  it.each([
    [["-C", "/repo", "switch", "--no-guess", "main"], "/repo"],
    [["-C", "/repo", "switch", "--detach", "abc"], "/repo"],
    [["-C", "/repo", "switch", "-c", "pr", "FETCH_HEAD"], "/repo"],
    [["-C", "/repo", "switch", "-c", "feature", "--track", "origin/feature"], "/repo"],
    [["-C", "/repo", "switch", "--no-track", "-c", "tagged", "abc"], "/repo"],
    [["-C", "/repo", "checkout", "--", "file.txt"], "/repo"],
    [["-C", "/repo", "-c", "core.editor=true", "cherry-pick", "--continue"], "/repo"],
    [["-C", "/repo", "pull", "--ff-only"], "/repo"],
    [["-C", "/repo", "merge", "--no-edit", "abc"], "/repo"],
    [["-C", "/repo", "rebase", "abc"], "/repo"],
    [["-C", "/repo", "reset", "--hard", "abc"], "/repo"],
    [["-C", "/repo", "restore", "--worktree", "--pathspec-from-file=-"], "/repo"],
    [["-C", "/repo", "checkout-index", "--force", "--index", "-z", "--stdin"], "/repo"],
    [["-C", "/repo", "checkout-index", "--temp", "--", "file.txt"], null],
    [["-C", "/repo", "checkout-index", "--prefix=/tmp/export/", "--all"], null],
    [["-C", "/repo", "stash", "pop", "stash@{0}"], "/repo"],
    [["-C", "/repo", "stash", "push", "-m", "x"], "/repo"],
    [["-C", "/repo", "switch", "-c", "new"], null],
    [["-C", "/repo", "checkout", "-b", "new"], null],
    [["-C", "/repo", "switch", "--create=new"], null],
    [["-C", "/repo", "reset", "--soft", "abc"], null],
    [["-C", "/repo", "reset", "--mixed", "abc"], null],
    [["-C", "/repo", "--literal-pathspecs", "reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"], null],
    [["-C", "/repo", "restore", "--staged", "--pathspec-from-file=-"], null],
    [["-C", "/repo", "stash", "list"], null],
    [["-C", "/repo", "--no-optional-locks", "status", "--porcelain=v2"], null],
    [["-C", "/repo", "status", "--porcelain", "--untracked-files=no"], null],
    [["switch", "main"], null]
  ] as const)("classifies git %j", (args, expected) => {
    expect(workingTreeRewriteRepoPath("git", [...args])).toBe(expected);
  });

  it("ignores commands that use a temporary index and other executables", () => {
    expect(workingTreeRewriteRepoPath("git", ["-C", "/repo", "restore", "--worktree", "."], { env: { GIT_INDEX_FILE: "/tmp/index" } })).toBeNull();
    expect(workingTreeRewriteRepoPath("C:\\Git\\cmd\\git.exe", ["-C", "D:\\Repo", "switch", "main"])).toBe("D:\\Repo");
    expect(workingTreeRewriteRepoPath("lore", ["-C", "/repo", "switch", "main"])).toBeNull();
  });
});

describe("observeWorkingTreeRewrites", () => {
  it("reports completed rewrites but not failed spawns", async () => {
    const results: ProcessResult[] = [
      { exitCode: 1, stdout: "", stderr: "conflict" },
      { exitCode: -1, stdout: "", stderr: "", terminationReason: "spawnFailed" }
    ];
    const runner: ProcessRunner = { run: vi.fn(async () => results.shift()!) };
    const onRewrite = vi.fn();
    const observed = observeWorkingTreeRewrites(runner, onRewrite);
    await observed.run("git", ["-C", "/repo", "merge", "abc"]);
    await observed.run("git", ["-C", "/repo", "merge", "abc"]);
    expect(onRewrite).toHaveBeenCalledTimes(1);
    expect(onRewrite).toHaveBeenCalledWith("/repo");
    expect(observed.runBinary).toBeUndefined();
  });
});
