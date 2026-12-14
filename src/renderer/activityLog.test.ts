import { AnsiUp } from "ansi_up";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GitOutputEvent } from "../shared/types";
import {
  ACTIVITY_LOG_MAX_BLOCKS,
  ACTIVITY_LOG_MAX_RAW_CHARS,
  ACTIVITY_LOG_SEGMENT_CHARS,
  ACTIVITY_LOG_SEGMENT_MAX_CHARS,
  appendActivityLogEvent,
  appendActivityOperationResult,
  createActivityLogState,
  formatActivityAction,
  formatOutcome,
  getActivityLogRawText,
  hasActivityLogOutput,
  isActivityLogRunFailed,
  type ActivityLogRun
} from "./activityLog";

function output(overrides: Partial<GitOutputEvent> = {}): GitOutputEvent {
  return {
    runId: "run-1",
    action: "fetch",
    stream: "stdout",
    text: "output\n",
    timestamp: "2026-06-20T10:00:00.000Z",
    ...overrides
  };
}

describe("activityLog", () => {
  it("converts only incoming text, including hyperlinks and output beyond the retention limit", () => {
    let state = createActivityLogState();
    const text = "\u001b]8;;https://example.test\u0007link\u001b]8;;\u0007\n" + "build output\n".repeat(100);
    const convert = AnsiUp.prototype.ansi_to_html;
    let convertedChars = 0;
    const spy = vi.spyOn(AnsiUp.prototype, "ansi_to_html").mockImplementation(function (this: AnsiUp, chunk) {
      convertedChars += chunk.length;
      return convert.call(this, chunk);
    });
    try {
      for (let index = 0; index < 2_000; index++) state = appendActivityLogEvent(state, output({ text }));
    } finally {
      spy.mockRestore();
    }
    expect(state.trimmed).toBe(true);
    expect(state.blocks.at(-1)?.html).not.toContain("<a ");
    expect(getActivityLogRawText(state)).toContain("build output");
    expect(convertedChars).toBeLessThanOrEqual(2_000 * text.length);
  });

  it("preserves hyperlink filtering at every chunk boundary", () => {
    const text = "before \u001B]8;;https://example.test\u0007link\u001B]8;;\u0007 after";
    const expected = appendActivityLogEvent(createActivityLogState(), output({ text }));

    for (let split = 1; split < text.length; split += 1) {
      let state = appendActivityLogEvent(createActivityLogState(), output({ text: text.slice(0, split) }));
      state = appendActivityLogEvent(state, output({ text: text.slice(split) }));
      expect(state.blocks[0]?.html).toBe(expected.blocks[0]?.html);
      expect(state.blocks[0]?.rawText).toBe(text);
    }

    let state = createActivityLogState();
    for (const character of text) state = appendActivityLogEvent(state, output({ text: character }));
    expect(state.blocks[0]?.html).toBe(expected.blocks[0]?.html);
  });

  it("groups adjacent stream chunks and labels raw output once", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({ text: "one " }));
    state = appendActivityLogEvent(state, output({ text: "two\n" }));

    expect(state.blocks).toHaveLength(1);
    expect(state.blocks[0]?.rawText).toBe("one two\n");
    expect(getActivityLogRawText(state)).toBe("[stdout] one two\n");
  });

  it("closes segments only at line boundaries when chunks end mid-line", () => {
    let state = createActivityLogState();
    const lines: string[] = [];
    for (let index = 0; index < 500; index++) lines.push(`[${index}/500] Compile [x64] Module.Example.${index}.cpp\n`);
    const text = lines.join("");
    // Uneven chunks that rarely end at a newline, like a build tool's piped output.
    for (let offset = 0; offset < text.length; offset += 37) state = appendActivityLogEvent(state, output({ text: text.slice(offset, offset + 37) }));

    expect(state.blocks.length).toBeGreaterThan(1);
    for (const block of state.blocks.slice(0, -1)) expect(block.rawText.endsWith("\n")).toBe(true);
    expect(state.blocks.slice(1).every((block) => block.continuation)).toBe(true);
    expect(state.blocks.map((block) => block.rawText).join("")).toBe(text);
    expect(getActivityLogRawText(state)).toBe(`[stdout] ${text}`);
  });

  it("splits a single line only beyond the hard segment cap", () => {
    const line = `${"a".repeat(ACTIVITY_LOG_SEGMENT_CHARS * 2)}\n`;
    let state = appendActivityLogEvent(createActivityLogState(), output({ text: line }));
    expect(state.blocks.map((block) => block.rawText)).toEqual([line]);

    state = appendActivityLogEvent(createActivityLogState(), output({ text: "b".repeat(ACTIVITY_LOG_SEGMENT_MAX_CHARS + 10) }));
    expect(state.blocks.map((block) => block.rawText.length)).toEqual([ACTIVITY_LOG_SEGMENT_MAX_CHARS, 10]);
  });

  it("starts a new block when the stream changes", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({ stream: "stdout", text: "ok\n" }));
    state = appendActivityLogEvent(state, output({ stream: "stderr", text: "warning\n" }));

    expect(state.blocks.map((block) => block.stream)).toEqual([
      "stdout",
      "stderr"
    ]);
    expect(getActivityLogRawText(state)).toBe("[stdout] ok\n[stderr] warning\n");
  });

  it("keeps interleaved runs in chronological, run-specific blocks", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({ runId: "run-build", action: "Build", text: "build one\n" }));
    state = appendActivityLogEvent(state, output({ runId: "run-test", action: "Test", text: "test one\n" }));
    state = appendActivityLogEvent(state, output({ runId: "run-build", action: "Build", text: "build two\n" }));

    expect(state.blocks.map((block) => [block.runId, block.action, block.rawText])).toEqual([
      ["run-build", "Build", "build one\n"],
      ["run-test", "Test", "test one\n"],
      ["run-build", "Build", "build two\n"]
    ]);
    expect(getActivityLogRawText(state)).toBe(
      "[stdout] build one\n[stdout] test one\n[stdout] build two\n"
    );
  });

  it("converts split ANSI sequences and escapes HTML", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({ text: "\u001B[3" }));
    state = appendActivityLogEvent(state, output({ text: "2mgreen <script>\u001B[39m\n" }));

    expect(state.blocks[0]?.html).toContain("ansi-green-fg");
    expect(state.blocks[0]?.html).toContain("green &lt;script&gt;");
    expect(state.blocks[0]?.html).not.toContain("<script>");
  });

  it("does not emit terminal hyperlinks from OSC URL sequences", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({
      text: "\u001B]8;;https://example.test\u0007link\u001B]8;;\u0007\n"
    }));

    expect(state.blocks[0]?.html).toContain("link");
    expect(state.blocks[0]?.html).not.toContain("<a ");
  });

  it("formats operation results into grouped output blocks", () => {
    const state = appendActivityOperationResult(createActivityLogState(), "Generating commit message", {
      repoPath: "D:\\Githead",
      exitCode: 1,
      stdout: "partial",
      stderr: "failed"
    });

    expect(state.blocks.map((block) => block.stream)).toEqual([
      "system",
      "stdout",
      "stderr",
      "system"
    ]);
    expect(getActivityLogRawText(state)).toContain("> Generating commit message\n");
    expect(getActivityLogRawText(state)).toContain("[stdout] partial\n");
    expect(getActivityLogRawText(state)).toContain("[stderr] failed\n");
    expect(getActivityLogRawText(state)).toContain("Generating commit message exited with code 1.");
  });

  it("reports output and clears by creating a fresh state", () => {
    const state = appendActivityLogEvent(createActivityLogState(), output());

    expect(hasActivityLogOutput(state)).toBe(true);
    expect(hasActivityLogOutput(createActivityLogState())).toBe(false);
  });

  it("trims old blocks when block cap is exceeded", () => {
    let state = createActivityLogState();

    for (let index = 0; index < ACTIVITY_LOG_MAX_BLOCKS + 1; index += 1) {
      state = appendActivityLogEvent(state, output({
        runId: "run-many-blocks",
        stream: index % 2 ? "stderr" : "stdout",
        text: `${index}\n`
      }));
    }

    expect(state.trimmed).toBe(true);
    expect(state.blocks[0]?.kind).toBe("notice");
    expect(getActivityLogRawText(state)).toContain("older output trimmed");
    expect(state.blocks.some((block) => block.rawText === "0\n")).toBe(false);
  });

  it("trims old blocks when raw character cap is exceeded", () => {
    let state = createActivityLogState();

    state = appendActivityLogEvent(state, output({
      runId: "run-large-1",
      text: "a".repeat(ACTIVITY_LOG_MAX_RAW_CHARS)
    }));
    state = appendActivityLogEvent(state, output({
      runId: "run-large-2",
      text: "b".repeat(100)
    }));

    expect(state.trimmed).toBe(true);
    expect(state.blocks[0]?.kind).toBe("notice");
    expect(getActivityLogRawText(state)).toContain("b".repeat(100));
  });

  it("preserves the latest output from a single oversized block", () => {
    const state = appendActivityLogEvent(createActivityLogState(), output({
      text: `${"a".repeat(ACTIVITY_LOG_MAX_RAW_CHARS)}tail\n`
    }));

    expect(state.trimmed).toBe(true);
    expect(state.rawTextLength).toBeLessThanOrEqual(ACTIVITY_LOG_MAX_RAW_CHARS);
    expect(getActivityLogRawText(state)).toContain("tail\n");
  });

  it("keeps state immutable while reusing unchanged runs and parser caches", () => {
    const first = appendActivityLogEvent(createActivityLogState(), output({ text: "one\n" }));
    const second = appendActivityLogEvent(first, output({ text: "two\n" }));

    expect(first.blocks).toHaveLength(1);
    expect(first.blocks[0]?.rawText).toBe("one\n");
    expect(second.blocks[0]?.rawText).toBe("one\ntwo\n");
    expect(second.runs).toBe(first.runs);
    expect(second.parsers).toBe(first.parsers);

    const third = appendActivityLogEvent(second, output({ stream: "stderr", text: "err\n" }));
    expect(second.parsers.size).toBe(1);
    expect(third.parsers.size).toBe(2);
    expect(third.parsers).not.toBe(second.parsers);

    const done = appendActivityLogEvent(third, output({ text: "", exitCode: 0 }));
    expect(done.blocks).toBe(third.blocks);
    expect(done.runs).not.toBe(third.runs);
    expect(third.runs[0]?.exitCode).toBeNull();
    expect(done.runs[0]?.exitCode).toBe(0);
  });
});

it("bounds segments and preserves ANSI state across interleaved streams and trimming", () => {
  let state = createActivityLogState();
  state = appendActivityLogEvent(state, output({ text: "\u001b[31m" + "a".repeat(ACTIVITY_LOG_MAX_RAW_CHARS) }));
  state = appendActivityLogEvent(state, output({ stream: "stderr", text: "progress\n" }));
  state = appendActivityLogEvent(state, output({ text: "red tail\u001b[0m\n" }));
  expect(state.blocks.every((block) => block.rawText.length <= ACTIVITY_LOG_SEGMENT_MAX_CHARS)).toBe(true);
  expect(state.blocks.at(-1)?.html).toContain("ansi-red-fg");
  expect(state.blocks.at(-1)?.html).toContain("red tail");
  expect(state.rawTextLength).toBeLessThanOrEqual(ACTIVITY_LOG_MAX_RAW_CHARS);
});

it("does not add stream labels or newlines at segment boundaries", () => {
  const text = "long line ".repeat(2000);
  const state = appendActivityLogEvent(createActivityLogState(), output({ text }));
  expect(state.blocks.length).toBeGreaterThan(1);
  expect(getActivityLogRawText(state)).toBe(`[stdout] ${text}`);
});

it.each(["\u0007", "\u001b\\"])("filters hyperlinks split at every boundary with terminator %j", (end) => {
  const text = `before \u001b]8;;https://example.test${end}label\u001b]8;;${end} after`;
  for (let split = 1; split < text.length; split++) {
    let state = appendActivityLogEvent(createActivityLogState(), output({ text: text.slice(0, split) }));
    state = appendActivityLogEvent(state, output({ text: text.slice(split) }));
    expect(state.blocks.map((block) => block.html).join("")).toBe("before label after");
  }
});

it("records quiet completion and bounds recent command history", () => {
  let state = createActivityLogState();
  for (let index = 0; index < 120; index++) {
    state = appendActivityLogEvent(state, output({ runId: `run-${index}`, text: "", exitCode: index % 2 }));
  }
  expect(state.runs).toHaveLength(100);
  expect(state.runs[0]?.id).toBe("run-20");
  expect(state.runs.at(-1)?.exitCode).toBe(1);
  expect(state.runs.at(-1)?.endedAt).toBe(output().timestamp);
});

it("bounds incomplete terminal control sequences and resumes after their terminator", () => {
  let state = appendActivityLogEvent(createActivityLogState(), output({ text: "\u001b[" }));
  for (let index = 0; index < 100; index++) state = appendActivityLogEvent(state, output({ text: "1".repeat(4096) }));
  expect([...state.parsers.values()].every((parser) => parser.ansiPending.length <= 256)).toBe(true);
  state = appendActivityLogEvent(state, output({ text: "mvisible\n" }));
  expect(state.blocks.at(-1)?.html).toContain("visible");
});

describe("formatOutcome", () => {
  const run = (overrides: Partial<ActivityLogRun>): ActivityLogRun => ({
    id: "run-1",
    action: "fetch",
    repoPath: "/repo",
    startedAt: "2026-06-20T10:00:00.000Z",
    endedAt: "2026-06-20T10:00:02.000Z",
    exitCode: 0,
    ...overrides
  });

  it("reports success and failure with the duration", () => {
    expect(formatOutcome(run({}))).toBe("Succeeded · 2.0s");
    expect(formatOutcome(run({ exitCode: 1 }))).toBe("Failed, code 1 · 2.0s");
    expect(isActivityLogRunFailed(run({ exitCode: 1 }))).toBe(true);
    expect(isActivityLogRunFailed(run({}))).toBe(false);
  });

  it("reports a run without an exit code or an end as running", () => {
    expect(formatOutcome(run({ exitCode: null, endedAt: null }))).toBe("Running");
    expect(formatOutcome(run({ endedAt: null }))).toBe("Running");
    expect(isActivityLogRunFailed(run({ exitCode: null, endedAt: null }))).toBe(false);
  });

  it("leaves out a zero or negative duration", () => {
    expect(formatOutcome(run({ endedAt: "2026-06-20T10:00:00.000Z" }))).toBe("Succeeded");
    expect(formatOutcome(run({ exitCode: -1, endedAt: "2026-06-20T09:59:59.000Z" }))).toBe("Failed, code -1");
  });
});

describe("formatActivityAction", () => {
  it("makes built-in command ids readable", () => {
    expect(formatActivityAction("fetch")).toBe("Fetch");
    expect(formatActivityAction("lfs-fetch")).toBe("LFS fetch");
    expect(formatActivityAction("worktree-add")).toBe("Worktree add");
  });

  it("keeps configured action names and labels unchanged", () => {
    expect(formatActivityAction("Build")).toBe("Build");
    expect(formatActivityAction("Quick Commit")).toBe("Quick Commit");
    expect(formatActivityAction("test > unit")).toBe("test > unit");
    expect(formatActivityAction("npm-run build")).toBe("npm-run build");
  });
});
