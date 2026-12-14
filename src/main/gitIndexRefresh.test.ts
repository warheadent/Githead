import { describe, expect, it, vi } from "vite-plus/test";
import {
  GitIndexRefreshScheduler,
  observeWorkingTreeRewrites,
  workingTreeRewriteRepoPath,
  type GitIndexRefreshOutcome
} from "./gitIndexRefresh";
import type { ProcessResult, ProcessRunner } from "./processRunner";

function createScheduler(outcome: GitIndexRefreshOutcome = "refreshed") {
  let now = 0;
  const refresh = vi.fn(async (_repoPath: string): Promise<GitIndexRefreshOutcome> => {
    now += 10;
    return outcome;
  });
  const scheduler = new GitIndexRefreshScheduler({
    refresh, now: () => now, settleMs: 1_100, slowStatusReadMs: 200, intervalMs: 30_000, maxUnhelpfulRefreshes: 3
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

  it("stops after refreshes that do not help until the working tree is rewritten", async () => {
    vi.useFakeTimers();
    try {
      const { scheduler, refresh, read, advance } = createScheduler();
      for (let attempt = 0; attempt < 6; attempt++) {
        read("/repo", 600);
        await advance(31_100);
      }
      // Three refreshes, each followed by a read that was still slow.
      expect(refresh).toHaveBeenCalledTimes(3);
      scheduler.workingTreeRewritten("/repo");
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(4);
      await advance(30_000);
      read("/repo", 600);
      await advance(1_100);
      expect(refresh).toHaveBeenCalledTimes(5);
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

  it("retries while an operation holds the worktree", async () => {
    vi.useFakeTimers();
    try {
      const outcomes: GitIndexRefreshOutcome[] = ["busy", "busy", "refreshed"];
      const refresh = vi.fn(async () => outcomes.shift()!);
      const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 1_100 });
      scheduler.workingTreeRewritten("/repo");
      await vi.advanceTimersByTimeAsync(10_000);
      expect(refresh).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again when a rewrite lands while a refresh is running", async () => {
    let finish!: (outcome: GitIndexRefreshOutcome) => void;
    const refresh = vi.fn(() => new Promise<GitIndexRefreshOutcome>((resolve) => { finish = resolve; }));
    const scheduler = new GitIndexRefreshScheduler({ refresh, settleMs: 0 });
    scheduler.workingTreeRewritten("/repo");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    scheduler.workingTreeRewritten("/repo");
    finish("refreshed");
    await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
  });

  it("survives a failing refresh", async () => {
    const refresh = vi.fn(async (): Promise<GitIndexRefreshOutcome> => { throw new Error("spawn failed"); });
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
