import { describe, expect, it, vi } from "vite-plus/test";
import type { GitOperationResult, GitOutputEvent } from "../shared/types";
import { ActivityLogStore } from "./activityLogStore";

function output(text: string): GitOutputEvent {
  return {
    runId: "run-1",
    action: "fetch",
    stream: "stdout",
    text,
    timestamp: "2026-01-01T00:00:00.000Z"
  };
}

describe("ActivityLogStore", () => {
  it("notifies only its subscribers when output changes", () => {
    const store = new ActivityLogStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.append(output("one\n"));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getRawText()).toBe("[stdout] one\n");

    unsubscribe();
    store.append(output("two\n"));
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getRawText()).toBe("[stdout] one\ntwo\n");
  });

  it("does not notify for empty output or an empty clear", () => {
    const store = new ActivityLogStore();
    const listener = vi.fn();
    store.subscribe(listener);

    store.append(output(""));
    store.clear();

    expect(listener).not.toHaveBeenCalled();
  });

  it("adds operation results and clears them", () => {
    const store = new ActivityLogStore();
    const result: GitOperationResult = {
      repoPath: "C:\\repo",
      exitCode: 0,
      stdout: "done",
      stderr: ""
    };

    store.appendOperationResult("Refresh", result);
    expect(store.getRawText()).toContain("Refresh exited with code 0.");

    store.clear();
    expect(store.getRawText()).toBe("");
  });

  it("tracks unread output without notifying on every chunk", () => {
    const store = new ActivityLogStore();
    const listener = vi.fn();
    store.subscribeAttention(listener);

    store.append(output("one\n"));
    store.append(output("two\n"));

    expect(store.getAttentionSnapshot()).toBe("unread");
    expect(listener).toHaveBeenCalledTimes(1);

    store.append({ ...output("failure\n"), stream: "stderr" });
    expect(store.getAttentionSnapshot()).toBe("unread");
    expect(listener).toHaveBeenCalledTimes(1);

    store.append({ ...output(""), stream: "system", exitCode: 1 });
    expect(store.getAttentionSnapshot()).toBe("error");
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("suppresses and clears attention while the log is being viewed", () => {
    const store = new ActivityLogStore();
    store.setViewing(true);
    store.append(output("visible\n"));
    expect(store.getAttentionSnapshot()).toBe("none");

    store.setViewing(false);
    store.append({ ...output(""), stream: "system", exitCode: 0 });
    expect(store.getAttentionSnapshot()).toBe("unread");

    store.setViewing(true);
    expect(store.getAttentionSnapshot()).toBe("none");
  });
});

it("uses completion status for stderr and retains an unrelated unread failure", () => {
  const store = new ActivityLogStore();
  store.append({ ...output("normal progress\n"), stream: "stderr" });
  store.append({ ...output(""), exitCode: 0 });
  expect(store.getAttentionSnapshot()).toBe("unread");
  store.append({ ...output(""), runId: "failed", exitCode: 1 });
  store.append({ ...output(""), runId: "successful", exitCode: 0 });
  expect(store.getAttentionSnapshot()).toBe("error");
});

it("isolates repository history, late output, unread state and clearing", () => {
  const store = new ActivityLogStore();
  store.setRepository("/repo/a");
  store.append({ ...output("first\n"), repoPath: "/repo/a" });
  store.setRepository("/repo/b");
  store.append({ ...output("second\n"), repoPath: "/repo/b", runId: "second" });
  store.setViewing(true);
  store.append({ ...output("late failure\n"), repoPath: "/repo/a", exitCode: 1 });
  expect(store.getRawText()).toBe("[stdout] second\n");
  expect(store.getAttentionSnapshot()).toBe("none");
  store.clear();
  store.setViewing(false);
  store.setRepository("/repo/a");
  expect(store.getRawText()).toBe("[stdout] first\n[stdout] late failure\n");
  expect(store.getAttentionSnapshot()).toBe("error");
});

it("keeps completed runs and exports one run without clearing previous output", () => {
  const store = new ActivityLogStore();
  const result = { repoPath: "/repo", action: "fetch", exitCode: 0, stdout: "done", stderr: "", startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z" };
  store.completeRun({ ...result, runId: "first" });
  store.completeRun({ ...result, runId: "second", stdout: "another" });
  expect(store.getSnapshot().runs).toHaveLength(2);
  expect(store.getRawText("first")).toContain("done");
  expect(store.getRawText("first")).not.toContain("another");
  const listener = vi.fn();
  store.subscribe(listener);
  store.completeRun({ ...result, runId: "second", stdout: "another" });
  expect(listener).not.toHaveBeenCalled();
});

it("preserves partial ANSI state when the log is cleared during a run", () => {
  const store = new ActivityLogStore();
  store.append(output("\u001b[3"));
  store.clear();
  store.append(output("1mred\u001b[0m"));
  expect(store.getSnapshot().blocks[0]?.html).toContain("ansi-red-fg");
});

it("does not mark another repository as read when switching away from the log", () => {
  const store = new ActivityLogStore();
  store.setRepository("/repo/a", true);
  store.append({ ...output("failed\n"), repoPath: "/repo/b", exitCode: 1 });
  store.setRepository("/repo/b", false);
  expect(store.getAttentionSnapshot()).toBe("error");
});

it("does not duplicate output when an IPC result arrives before its stream events", () => {
  const store = new ActivityLogStore();
  store.completeRun({
    repoPath: "/repo", runId: "run-1", action: "fetch", exitCode: 0, stdout: "done\n", stderr: "", outputStreamed: true,
    startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T00:00:02Z"
  });
  store.append({ ...output("done\n"), repoPath: "/repo" });
  expect(store.getRawText()).toBe("[stdout] done\n");
  expect(store.getSnapshot().runs[0]?.exitCode).toBe(0);
});

it("does not rerender the current repository for another repository's output", () => {
  const store = new ActivityLogStore();
  store.setRepository("/repo/a");
  store.append(output("visible"));
  const snapshot = store.getSnapshot();
  const listener = vi.fn();
  store.subscribe(listener);
  store.append({ ...output("background"), repoPath: "/repo/b", runId: "background" });
  expect(store.getSnapshot()).toBe(snapshot);
  expect(listener).not.toHaveBeenCalled();
});

it("batches rapid streamed chunk notifications and flushes immediately on completion", () => {
  vi.useFakeTimers();
  try {
    const store = new ActivityLogStore();
    const listener = vi.fn();
    const unsubscribe = store.subscribe(listener);

    store.append(output("chunk-1\n"));
    expect(listener).toHaveBeenCalledTimes(1);

    store.append(output("chunk-2\n"));
    store.append(output("chunk-3\n"));
    store.append(output("chunk-4\n"));
    // Snapshot and raw text stay immediately readable while rapid notifications coalesce.
    expect(listener).toHaveBeenCalledTimes(1);
    expect(store.getRawText()).toBe("[stdout] chunk-1\nchunk-2\nchunk-3\nchunk-4\n");

    vi.advanceTimersByTime(16);
    expect(listener).toHaveBeenCalledTimes(2);

    // Another burst followed immediately by completion flushes synchronously without extra trailing calls.
    store.append(output("chunk-5\n"));
    expect(listener).toHaveBeenCalledTimes(2);
    store.append({ ...output(""), stream: "system", exitCode: 0 });
    expect(listener).toHaveBeenCalledTimes(3);

    vi.advanceTimersByTime(64);
    expect(listener).toHaveBeenCalledTimes(3);
    unsubscribe();
  } finally {
    vi.useRealTimers();
  }
});

it("updates multi-repo snapshots incrementally for active repo chunks and reflects trimming", () => {
  const store = new ActivityLogStore();
  store.setRepository("/repo/a");
  store.append({ ...output("a-1\n"), repoPath: "/repo/a", runId: "run-a" });
  store.append({ ...output("b-1\n"), repoPath: "/repo/b", runId: "run-b" });
  store.append({ ...output("a-2\n"), repoPath: "/repo/a", runId: "run-a" });
  store.append({ ...output("a-err\n"), repoPath: "/repo/a", runId: "run-a", stream: "stderr" });

  expect(store.getRawText()).toBe("[stdout] a-1\n[stdout] a-2\n[stderr] a-err\n");
  expect(store.getSnapshot().rawTextLength).toBe("a-1\n".length + "a-2\n".length + "a-err\n".length);

  store.setRepository("/repo/b");
  expect(store.getRawText()).toBe("[stdout] b-1\n");
  expect(store.getSnapshot().rawTextLength).toBe("b-1\n".length);
});

it("keeps multi-repo snapshots accurate through steady-state trimming from active and other repos", () => {
  const store = new ActivityLogStore();
  store.setRepository("/repo/a");
  store.append({ ...output("b-seed\n"), repoPath: "/repo/b", runId: "run-b" });

  // Exceed the 2 MiB retention limit while filtering on /repo/a with another repo present.
  const chunk = `${"x".repeat(4_095)}\n`;
  for (let index = 0; index < 700; index += 1) {
    store.append({ ...output(chunk), repoPath: "/repo/a", runId: "run-a" });
  }

  const afterActiveTrim = store.getSnapshot();
  expect(afterActiveTrim.trimmed).toBe(true);
  const expectedActiveBytes = afterActiveTrim.blocks
    .reduce((sum, block) => sum + block.rawText.length, 0);
  expect(afterActiveTrim.rawTextLength).toBe(expectedActiveBytes);
  expect(afterActiveTrim.rawTextLength).toBeLessThanOrEqual(2 * 1024 * 1024);

  // Output from another repository that evicts /repo/a's oldest blocks must also refresh /repo/a's snapshot.
  const beforeOtherRepoCount = afterActiveTrim.blocks.length;
  for (let index = 0; index < 100; index += 1) {
    store.append({ ...output(chunk), repoPath: "/repo/b", runId: "run-b-2" });
  }
  const afterOtherTrim = store.getSnapshot();
  expect(afterOtherTrim.blocks.length).toBeLessThan(beforeOtherRepoCount);
  const expectedAfterOther = afterOtherTrim.blocks
    .reduce((sum, block) => sum + block.rawText.length, 0);
  expect(afterOtherTrim.rawTextLength).toBe(expectedAfterOther);
});
