import { AnsiUp } from "ansi_up";
import type { GitOperationResult, GitOutputEvent } from "../shared/types";

export type ActivityLogStream = GitOutputEvent["stream"];

export interface ActivityLogBlock {
  id: number;
  kind: "output" | "notice";
  stream: ActivityLogStream;
  runId: string;
  action: string;
  rawText: string;
  html: string;
  /** Segmentation must not add stream labels or newlines to exported output. */
  continuation: boolean;
  sealed: boolean;
}

export interface ActivityLogRun {
  id: string;
  action: string;
  repoPath: string;
  startedAt: string;
  endedAt: string | null;
  exitCode: number | null;
}

interface StreamParser {
  converter: AnsiUp;
  hyperlinkPrefix: string;
  inHyperlink: boolean;
  hyperlinkEscape: boolean;
  ansiPending: string;
  discardAnsi: boolean;
  lastUsed: number;
}

export interface ActivityLogState {
  blocks: ActivityLogBlock[];
  runs: ActivityLogRun[];
  parsers: Map<string, StreamParser>;
  nextBlockId: number;
  rawTextLength: number;
  trimmed: boolean;
  version: number;
}

export const ACTIVITY_LOG_MAX_RAW_CHARS = 2_000_000;
export const ACTIVITY_LOG_MAX_BLOCKS = 3_000;
export const ACTIVITY_LOG_MAX_RUNS = 100;
export const ACTIVITY_LOG_SEGMENT_CHARS = 4_096;
/** A segment may exceed ACTIVITY_LOG_SEGMENT_CHARS up to this size to finish its last line. */
export const ACTIVITY_LOG_SEGMENT_MAX_CHARS = 16_384;
const TRIM_NOTICE_TEXT = "... older output trimmed ...\n";
const TERMINAL_HYPERLINK_PREFIX = "\u001B]8;";

export function createActivityLogState(): ActivityLogState {
  return { blocks: [], runs: [], parsers: new Map(), nextBlockId: 1, rawTextLength: 0, trimmed: false, version: 0 };
}

export function hasActivityLogOutput(state: ActivityLogState): boolean {
  return state.runs.length > 0;
}

/** A run that finished with a nonzero exit code. A running run has no exit code yet. */
export function isActivityLogRunFailed(run: ActivityLogRun): boolean {
  return run.exitCode !== null && run.exitCode !== 0;
}

/**
 * The outcome caption for a run, for example "Succeeded · 2.0s" or "Failed, code 1 · 2.0s".
 * The run list, the output header and the run headers in the full output all show this text.
 */
export function formatOutcome(run: ActivityLogRun): string {
  if (run.exitCode === null || !run.endedAt) return "Running";
  const seconds = Math.max(0, Date.parse(run.endedAt) - Date.parse(run.startedAt)) / 1000;
  const outcome = run.exitCode === 0 ? "Succeeded" : `Failed, code ${run.exitCode}`;
  return seconds > 0 ? `${outcome} · ${seconds.toFixed(1)}s` : outcome;
}

/**
 * A readable name for a run's action. Built-in actions are lowercase command ids such as "fetch"
 * or "lfs-fetch"; a configured action keeps the name its author gave it.
 */
export function formatActivityAction(action: string): string {
  if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(action)) return action;
  const words = action.split("-").map((word) => word === "lfs" ? "LFS" : word);
  const [first = "", ...rest] = words;
  return [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join(" ");
}

export function appendActivityLogEvent(state: ActivityLogState, event: GitOutputEvent): ActivityLogState {
  if (!event.text && event.exitCode === undefined) return state;
  let previousRunIndex = -1;
  for (let index = state.runs.length - 1; index >= 0; index -= 1) {
    if (state.runs[index]!.id === event.runId) {
      previousRunIndex = index;
      break;
    }
  }
  const previousRun = previousRunIndex >= 0 ? state.runs[previousRunIndex] : undefined;
  const action = previousRun?.action ?? event.action;
  const repoPath = event.repoPath ?? previousRun?.repoPath ?? "";
  const startedAt = event.startedAt ?? previousRun?.startedAt ?? event.timestamp;
  const endedAt = event.exitCode === undefined ? previousRun?.endedAt ?? null : event.timestamp;
  const exitCode = event.exitCode ?? previousRun?.exitCode ?? null;
  let runs: ActivityLogRun[];
  if (!previousRun) {
    runs = [...state.runs, { id: event.runId, action, repoPath, startedAt, endedAt, exitCode }];
  } else if (
    previousRun.action === action
    && previousRun.repoPath === repoPath
    && previousRun.startedAt === startedAt
    && previousRun.endedAt === endedAt
    && previousRun.exitCode === exitCode
  ) {
    runs = state.runs;
  } else {
    runs = state.runs.slice();
    runs[previousRunIndex] = { id: event.runId, action, repoPath, startedAt, endedAt, exitCode };
  }

  const nextVersion = state.version + 1;
  const parserKey = `${event.stream}\0${event.runId}`;
  let parsers = state.parsers;
  let parser = parsers.get(parserKey);
  if (!parser && event.text) {
    const converter = new AnsiUp();
    converter.escape_html = true;
    converter.use_classes = true;
    converter.url_allowlist = {};
    parser = {
      converter,
      hyperlinkPrefix: "",
      inHyperlink: false,
      hyperlinkEscape: false,
      ansiPending: "",
      discardAnsi: false,
      lastUsed: nextVersion
    };
    parsers = new Map(state.parsers);
    parsers.set(parserKey, parser);
    // Parser state also survives Clear. Bound this cache independently of visible history.
    while (parsers.size > ACTIVITY_LOG_MAX_RUNS * 3) {
      let oldestKey: string | undefined;
      let oldestUsed = Infinity;
      for (const [key, candidate] of parsers) {
        if (candidate.lastUsed < oldestUsed) {
          oldestUsed = candidate.lastUsed;
          oldestKey = key;
        }
      }
      if (oldestKey === undefined) break;
      parsers.delete(oldestKey);
    }
  } else if (parser) {
    parser.lastUsed = nextVersion;
  }

  let nextBlockId = state.nextBlockId;
  const existingBlocks = state.blocks;
  const existingCount = existingBlocks.length;
  let updatedLast: ActivityLogBlock | undefined;
  let addedBlocks: ActivityLogBlock[] | undefined;
  let last = existingCount > 0 ? existingBlocks[existingCount - 1] : undefined;

  let offset = 0;
  while (offset < event.text.length && parser) {
    const adjacent = last !== undefined && last.kind === "output" && last.runId === event.runId && last.stream === event.stream && last.action === event.action;
    const openBlock = last !== undefined && adjacent && !last.sealed ? last : undefined;
    const { text, sealed } = nextSegmentText(event.text, offset, openBlock ? openBlock.rawText.length : 0);
    const html = parser.converter.ansi_to_html(completeAnsiSequences(parser, stripTerminalHyperlinks(parser, text)));
    if (openBlock) {
      const merged: ActivityLogBlock = { ...openBlock, rawText: openBlock.rawText + text, html: openBlock.html + html, sealed };
      if (addedBlocks && addedBlocks.length > 0) {
        addedBlocks[addedBlocks.length - 1] = merged;
      } else {
        updatedLast = merged;
      }
      last = merged;
    } else {
      const created: ActivityLogBlock = {
        id: nextBlockId++, kind: "output", runId: event.runId, action: event.action,
        stream: event.stream, rawText: text, html, continuation: Boolean(adjacent), sealed
      };
      if (!addedBlocks) addedBlocks = [created];
      else addedBlocks.push(created);
      last = created;
    }
    offset += text.length;
  }

  return trimAndBuildState(
    existingBlocks,
    updatedLast,
    addedBlocks,
    runs,
    parsers,
    nextBlockId,
    state.rawTextLength + event.text.length,
    state.trimmed,
    nextVersion
  );
}

export function appendActivityOperationResult(
  state: ActivityLogState,
  label: string,
  result: GitOperationResult,
  runId = `operation-${state.nextBlockId}-${state.version}`,
  timestamp = new Date().toISOString()
): ActivityLogState {
  const event = { runId, action: label, repoPath: result.repoPath, timestamp };
  let next = appendActivityLogEvent(state, { ...event, stream: "system", text: `> ${label}\n` });
  if (result.stdout.trim()) next = appendActivityLogEvent(next, { ...event, stream: "stdout", text: ensureTrailingNewline(result.stdout) });
  if (result.stderr.trim()) next = appendActivityLogEvent(next, { ...event, stream: "stderr", text: ensureTrailingNewline(result.stderr) });
  return appendActivityLogEvent(next, {
    ...event, stream: "system", text: `${label} exited with code ${result.exitCode}.\n\n`, exitCode: result.exitCode
  });
}

export function getActivityLogRawText(state: ActivityLogState, runId?: string): string {
  let previous: ActivityLogBlock | undefined;
  const parts: string[] = [];
  for (const block of state.blocks) {
    if (runId && block.runId !== runId && block.kind !== "notice") continue;
    const continuation = block.continuation && previous?.runId === block.runId && previous.stream === block.stream;
    const prefix = continuation || block.kind === "notice" || block.stream === "system" ? "" : `[${block.stream}] `;
    const separator = !continuation && previous && !previous.rawText.endsWith("\n") ? "\n" : "";
    previous = block;
    parts.push(separator || prefix ? `${separator}${prefix}${block.rawText}` : block.rawText);
  }
  return parts.join("");
}

/**
 * Takes the next part of an event for the open segment. A segment closes only after a newline so that
 * no line is split across rows. A segment grows past its target size to finish a line; a single line
 * longer than the hard cap still closes the segment mid-line.
 */
function nextSegmentText(eventText: string, offset: number, segmentLength: number): { text: string; sealed: boolean } {
  const remaining = eventText.length - offset;
  if (segmentLength + remaining < ACTIVITY_LOG_SEGMENT_CHARS) {
    return { text: offset === 0 ? eventText : eventText.slice(offset), sealed: false };
  }
  const target = Math.max(0, ACTIVITY_LOG_SEGMENT_CHARS - segmentLength);
  const hardCap = Math.max(1, ACTIVITY_LOG_SEGMENT_MAX_CHARS - segmentLength);
  const rest = offset === 0 && remaining <= hardCap ? eventText : eventText.slice(offset, offset + hardCap);
  const lastNewline = rest.lastIndexOf("\n", target - 1);
  const newline = lastNewline >= 0 ? lastNewline : rest.indexOf("\n", target);
  if (newline >= 0) return { text: rest.slice(0, newline + 1), sealed: true };
  return { text: rest, sealed: rest.length === hardCap };
}

function createTrimNotice(id: number): ActivityLogBlock {
  return {
    id,
    kind: "notice",
    stream: "system",
    runId: "trimmed",
    action: "Activity log",
    rawText: TRIM_NOTICE_TEXT,
    html: TRIM_NOTICE_TEXT,
    continuation: false,
    sealed: true
  };
}

function trimAndBuildState(
  existingBlocks: ActivityLogBlock[],
  updatedLast: ActivityLogBlock | undefined,
  addedBlocks: ActivityLogBlock[] | undefined,
  runs: ActivityLogRun[],
  parsers: Map<string, StreamParser>,
  nextBlockId: number,
  rawTextLength: number,
  trimmed: boolean,
  version: number
): ActivityLogState {
  const existingCount = existingBlocks.length;
  const hasNotice = existingCount > 0 && existingBlocks[0]!.kind === "notice";
  const addedCount = addedBlocks ? addedBlocks.length : 0;

  if (runs.length > ACTIVITY_LOG_MAX_RUNS) {
    runs = runs.slice(-ACTIVITY_LOG_MAX_RUNS);
    const retained = new Set(runs.map((run) => run.id));
    const filtered: ActivityLogBlock[] = [];
    if (hasNotice) rawTextLength -= TRIM_NOTICE_TEXT.length;
    for (let index = hasNotice ? 1 : 0; index < existingCount; index += 1) {
      const block = index === existingCount - 1 && updatedLast ? updatedLast : existingBlocks[index]!;
      if (retained.has(block.runId)) filtered.push(block);
      else rawTextLength -= block.rawText.length;
    }
    if (addedBlocks) {
      for (let index = 0; index < addedCount; index += 1) {
        const block = addedBlocks[index]!;
        if (retained.has(block.runId)) filtered.push(block);
        else rawTextLength -= block.rawText.length;
      }
    }
    trimmed = true;
    // Discard complete segments. Never slice and reparse the retained history.
    let removeCount = 0;
    while (
      filtered.length - removeCount > ACTIVITY_LOG_MAX_BLOCKS
      || rawTextLength + TRIM_NOTICE_TEXT.length > ACTIVITY_LOG_MAX_RAW_CHARS
    ) {
      const block = filtered[removeCount++];
      if (!block) break;
      rawTextLength -= block.rawText.length;
    }
    const notice = hasNotice ? existingBlocks[0]! : createTrimNotice(nextBlockId++);
    rawTextLength += TRIM_NOTICE_TEXT.length;
    const blocks: ActivityLogBlock[] = [notice];
    for (let index = removeCount; index < filtered.length; index += 1) {
      blocks.push(filtered[index]!);
    }
    return { blocks, runs, parsers, nextBlockId, rawTextLength, trimmed, version };
  }

  // Discard complete segments. Never slice and reparse the retained history.
  const totalCount = existingCount + addedCount;
  let start = hasNotice ? 1 : 0;
  if (hasNotice) rawTextLength -= TRIM_NOTICE_TEXT.length;
  while (
    totalCount - start > ACTIVITY_LOG_MAX_BLOCKS
    || rawTextLength + (trimmed ? TRIM_NOTICE_TEXT.length : 0) > ACTIVITY_LOG_MAX_RAW_CHARS
  ) {
    const block = start < existingCount - 1
      ? existingBlocks[start]
      : start === existingCount - 1
        ? (updatedLast ?? existingBlocks[start])
        : addedBlocks?.[start - existingCount];
    if (!block) break;
    start += 1;
    rawTextLength -= block.rawText.length;
    trimmed = true;
  }

  let blocks: ActivityLogBlock[];
  if (!trimmed) {
    if (!updatedLast && addedCount === 0) {
      blocks = existingBlocks;
    } else {
      blocks = existingBlocks.slice();
      if (updatedLast) blocks[existingCount - 1] = updatedLast;
      if (addedBlocks) {
        for (let index = 0; index < addedCount; index += 1) blocks.push(addedBlocks[index]!);
      }
    }
  } else {
    const notice = hasNotice ? existingBlocks[0]! : createTrimNotice(nextBlockId++);
    rawTextLength += TRIM_NOTICE_TEXT.length;
    if (hasNotice && start === 1 && !updatedLast && addedCount === 0) {
      blocks = existingBlocks;
    } else if (hasNotice && start === 1) {
      blocks = existingBlocks.slice();
      if (updatedLast) blocks[existingCount - 1] = updatedLast;
      if (addedBlocks) {
        for (let index = 0; index < addedCount; index += 1) blocks.push(addedBlocks[index]!);
      }
    } else if (start < existingCount) {
      if (start > 0) {
        blocks = existingBlocks.slice(start - 1);
        blocks[0] = notice;
        if (updatedLast) blocks[blocks.length - 1] = updatedLast;
      } else {
        blocks = [notice];
        for (let index = 0; index < existingCount; index += 1) {
          blocks.push(index === existingCount - 1 && updatedLast ? updatedLast : existingBlocks[index]!);
        }
      }
      if (addedBlocks) {
        for (let index = 0; index < addedCount; index += 1) blocks.push(addedBlocks[index]!);
      }
    } else {
      const addedStart = start - existingCount;
      blocks = [notice];
      if (addedBlocks) {
        for (let index = addedStart; index < addedCount; index += 1) blocks.push(addedBlocks[index]!);
      }
    }
  }

  return { blocks, runs, parsers, nextBlockId, rawTextLength, trimmed, version };
}

/** Incremental OSC 8 filtering. Even an unfinished URL retains only a few characters. */
function stripTerminalHyperlinks(parser: StreamParser, text: string): string {
  if (!parser.inHyperlink && !parser.hyperlinkPrefix && !text.includes("\u001B")) return text;
  let output = "";
  for (let index = 0; index < text.length; index += 1) {
    if (!parser.inHyperlink && !parser.hyperlinkPrefix) {
      const escape = text.indexOf("\u001B", index);
      if (escape === -1) return output + text.slice(index);
      output += text.slice(index, escape);
      index = escape;
    }
    const character = text[index]!;
    if (parser.inHyperlink) {
      if (character === "\u0007" || (parser.hyperlinkEscape && character === "\\")) parser.inHyperlink = false;
      parser.hyperlinkEscape = character === "\u001B";
      continue;
    }
    parser.hyperlinkPrefix += character;
    while (parser.hyperlinkPrefix && !TERMINAL_HYPERLINK_PREFIX.startsWith(parser.hyperlinkPrefix)) {
      output += parser.hyperlinkPrefix[0];
      parser.hyperlinkPrefix = parser.hyperlinkPrefix.slice(1);
    }
    if (parser.hyperlinkPrefix === TERMINAL_HYPERLINK_PREFIX) {
      parser.hyperlinkPrefix = "";
      parser.inHyperlink = true;
      parser.hyperlinkEscape = false;
    }
  }
  return output;
}

/** Never let the converter retain an unbounded, unfinished CSI sequence. */
function completeAnsiSequences(parser: StreamParser, text: string): string {
  if (!parser.ansiPending && !text.includes("\u001b")) return text;
  let output = "";
  for (let index = 0; index < text.length; index++) {
    if (!parser.ansiPending) {
      const escape = text.indexOf("\u001b", index);
      if (escape === -1) return output + text.slice(index);
      output += text.slice(index, escape);
      parser.ansiPending = "\u001b";
      index = escape;
      continue;
    }
    const character = text[index]!;
    if (parser.ansiPending.length === 1) {
      if (character === "[") parser.ansiPending += character;
      else { output += parser.ansiPending + character; parser.ansiPending = ""; }
    } else if (character >= "@" && character <= "~") {
      if (!parser.discardAnsi) output += parser.ansiPending + character;
      parser.ansiPending = "";
      parser.discardAnsi = false;
    } else if (character < " " || character > "~") {
      output += character;
      parser.ansiPending = "";
      parser.discardAnsi = false;
    } else if (parser.ansiPending.length < 256) {
      parser.ansiPending += character;
    } else {
      parser.discardAnsi = true;
    }
  }
  return output;
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}
