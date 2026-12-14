import { describe, expect, it, vi } from "vite-plus/test";
import {
  GitIndexRefreshScheduler,
  observeWorkingTreeRewrites,
  workingTreeRewriteRepoPath
} from "./gitIndexRefresh";
import type { ProcessResult, ProcessRunner } from "./processRunner";

function createScheduler() {
  let now = 0;
  const pending: Array<{ repoPath: string; start: () => void; finish: () => void }> = [];
  const refresh = vi.fn((repoPath: string, onStart: () => void) => new Promise<void>((resolve) => {
    pending.push({ repoPath, start: onStart, finish: resolve });
  }));
  const scheduler = new GitIndexRefreshScheduler({ refresh, now: () => now, settleMs: 0, slowStatusReadMs: 200, minIntervalMs: 30_000, maxIntervalMs: 120_000 });
  const read = (repoPath: string, durationMs: number) => {
    const finish = scheduler.statusReadStarted(repoPath);
    now += durationMs;
    finish();
  };
  const runPending = async () => {
    await vi.waitFor(() => expect(pending.length).toBeGreaterThan(0));
    const next = pending.shift()!;
    next.start();
    now += 10;
    next.finish();
    // Let the scheduler record completion.
    await new Promise((resolve) => setImmediate(resolve));
  };
  return { scheduler, refresh, read, runPending, advance: (ms: number) => { now += ms; } };
}

describe("GitIndexRefreshScheduler", () => {
  it("refreshes after a slow status read but not after fast ones", async () => {
    const { refresh, read, runPending } = createScheduler();
    read("/repo", 50);
    read("/repo", 199);
    await Promise.resolve();
    expect(refresh).not.toHaveBeenCalled();
    read("/repo", 600);
    await runPending();
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(refresh.mock.calls[0]?.[0]).toBe("/repo");
  });

  it("rate-limits slow-read refreshes per repository and backs off when they do not help", async () => {
    const { refresh, read, runPending, advance } = createScheduler();
    read("/repo", 600);
    await runPending();
    // Still slow after the refresh: the interval doubles to 60 s.
    read("/repo", 600);
    advance(40_000);
    read("/repo", 600);
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
    advance(20_000);
    read("/repo", 600);
    await runPending();
    expect(refresh).toHaveBeenCalledTimes(2);
    // Another repository has its own budget.
    read("/other", 600);
    await runPending();
    expect(refresh).toHaveBeenCalledTimes(3);
    // A fast read after the refresh resets the interval.
    read("/repo", 20);
    advance(30_000);
    read("/repo", 600);
    await runPending();
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it("ignores status reads that overlap a refresh", async () => {
    const { scheduler, refresh, read, runPending } = createScheduler();
    const finishOverlapping = scheduler.statusReadStarted("/repo");
    read("/repo", 600);
    await runPending();
    finishOverlapping();
    // The overlapping read neither re-triggers nor counts as "did not help".
    read("/repo", 20);
    await Promise.resolve();
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("refreshes after every working-tree rewrite, coalescing queued requests", async () => {
    const { scheduler, refresh, read, runPending } = createScheduler();
    read("/repo", 600);
    await runPending();
    // Rewrites bypass the slow-read interval.
    scheduler.workingTreeRewritten("/repo");
    scheduler.workingTreeRewritten("/repo");
    await runPending();
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("waits out the racy window after the last rewrite before refreshing", async () => {
    vi.useFakeTimers();
    try {
      const refresh = vi.fn(async () => undefined);
      const scheduler = new GitIndexRefreshScheduler({ refresh });
      scheduler.workingTreeRewritten("/repo");
      await vi.advanceTimersByTimeAsync(1_000);
      scheduler.workingTreeRewritten("/repo");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refresh).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(refresh).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again when a rewrite lands while a refresh is pending", async () => {
    let start!: () => void;
    let finish!: () => void;
    const refresh = vi.fn((_repoPath: string, onStart: () => void) => new Promise<void>((resolve) => {
      start = onStart;
      finish = resolve;
    }));
    const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 0 });
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    start();
    scheduler.workingTreeRewritten("/repo");
    finish();
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("survives a failing refresh", async () => {
    const refresh = vi.fn(async () => { throw new Error("index.lock exists"); });
    const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 0 });
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    await new Promise((resolve) => setImmediate(resolve));
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });
});

describe("workingTreeRewriteRepoPath", () => {
  it.each([
    [["-C", "/repo", "switch", "--no-guess", "main"], "/repo"],
    [["-C", "/repo", "checkout", "--detach", "v1"], "/repo"],
    [["-C", "/repo", "-c", "core.editor=true", "cherry-pick", "--continue"], "/repo"],
    [["-C", "/repo", "pull", "--ff-only"], "/repo"],
    [["-C", "/repo", "merge", "--no-edit", "abc"], "/repo"],
    [["-C", "/repo", "rebase", "abc"], "/repo"],
    [["-C", "/repo", "reset", "--hard", "abc"], "/repo"],
    [["-C", "/repo", "stash", "pop", "stash@{0}"], "/repo"],
    [["-C", "/repo", "stash", "push", "-m", "x"], "/repo"],
    [["-C", "/repo", "reset", "--soft", "abc"], null],
    [["-C", "/repo", "stash", "list"], null],
    [["-C", "/repo", "--no-optional-locks", "status", "--porcelain=v2"], null],
    [["-C", "/repo", "update-index", "-q", "--refresh"], null],
    [["switch", "main"], null]
  ] as const)("classifies git %j", (args, expected) => {
    expect(workingTreeRewriteRepoPath("git", [...args])).toBe(expected);
  });

  it("ignores commands that use a temporary index and other executables", () => {
    expect(workingTreeRewriteRepoPath("git", ["-C", "/repo", "restore", "--staged", "."], { env: { GIT_INDEX_FILE: "/tmp/index" } })).toBeNull();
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
