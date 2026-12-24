import { DEFAULT_COMMIT_MESSAGE_PROMPT } from "../shared/commitMessagePrompt";
import {
  createCommitWritingStyleInstructions,
  DEFAULT_SOURCE_CONTROL_WRITING_STYLE
} from "../shared/sourceControlWritingStyle";
import type { SourceControlWritingStyle } from "../shared/types";

const MAX_MESSAGE_DIFF_CHARS = 60_000;
const TRUNCATION_WARNING = "The diff was truncated for message generation. Githead sent file names and limited patch samples. Add context for details that were omitted.";

const TRUNCATION_NOTICE = "The diff was truncated. Use the file names and visible patch samples only. Do not invent details from omitted content.\n";
const FILES_HEADING = "Changed files, listed as diff headers:\n";
const OMITTED_NAMES = "\n[remaining file names omitted]\n";
const SAMPLES_HEADING = "\nPatch samples:\n";
const HEADER_START = "diff --git ";
const LINE_TERMINATOR = /[\n\r\u2028\u2029]/g;

export interface MessageDiff {
  text: string;
  warning: string;
}

/** Bound model input without changing the captured diff used to validate the index. */
export function prepareMessageDiff(diff: string): MessageDiff {
  if (diff.length <= MAX_MESSAGE_DIFF_CHARS) return { text: diff, warning: "" };

  const headers = Array.from(diff.matchAll(/^diff --git .*$/gm));
  if (headers.length === 0) {
    return {
      text: TRUNCATION_NOTICE + diff.slice(0, MAX_MESSAGE_DIFF_CHARS - TRUNCATION_NOTICE.length),
      warning: TRUNCATION_WARNING
    };
  }

  const headerBudget = Math.floor(MAX_MESSAGE_DIFF_CHARS / 2);
  const allNames = headers.map((header) => header[0]).join("\n");
  const names = allNames.length > headerBudget
    ? allNames.slice(0, headerBudget - OMITTED_NAMES.length) + OMITTED_NAMES
    : allNames;
  const prefix = TRUNCATION_NOTICE + FILES_HEADING + names + SAMPLES_HEADING;
  const sampleBudget = Math.floor((MAX_MESSAGE_DIFF_CHARS - prefix.length) / headers.length);
  const samples = headers.map((header, index) => {
    if (sampleBudget < header[0].length + 2) return "";
    const end = headers[index + 1]?.index ?? diff.length;
    return diff.slice(header.index, Math.min(end, header.index + sampleBudget - 1)) + "\n";
  }).join("");
  return { text: prefix + samples, warning: TRUNCATION_WARNING };
}

interface SampledFile {
  /** Position of the header in the trimmed diff. */
  start: number;
  headerLength: number;
  /** The start of this file's section, limited to the largest sample it can get. */
  text: string;
}

/**
 * Produces exactly `prepareMessageDiff(diff.trim())` from a diff that arrives
 * in chunks, without holding the diff. The text it retains stays below about 1 MB
 * for a diff of any size.
 */
export class MessageDiffSampler {
  /** Characters consumed, counted from the first one that is not whitespace. */
  private length = 0;
  /** `length` without the whitespace at the end. */
  private trimmedLength = 0;
  /** The start of the diff, enough to return a small diff unchanged. */
  private head = "";
  private files: SampledFile[] = [];
  private fileCount = 0;
  /** Start of the joined headers of every file except the last one. */
  private names = "";
  private namesLength = 0;
  private lastStart = 0;
  /** The last file's header, which stays open until its line ends. */
  private lastHeader = "";
  private lastHeaderLength = 0;
  private headerOpen = false;
  private atLineStart = true;
  /** Text at the end of a chunk that can be the start of a header. */
  private carry = "";

  write(chunk: string): void {
    let text = this.carry + chunk;
    this.carry = "";
    if (this.length === 0) text = text.trimStart();
    if (!text) return;

    const carryLength = this.partialHeaderLength(text);
    if (carryLength > 0) {
      this.carry = copyText(text.slice(text.length - carryLength));
      text = text.slice(0, text.length - carryLength);
    }
    this.consume(text);
  }

  /** Call once, after the last chunk. */
  finish(): MessageDiff {
    this.consume(this.carry);
    this.carry = "";
    if (this.trimmedLength <= MAX_MESSAGE_DIFF_CHARS) {
      return { text: this.head.slice(0, this.trimmedLength), warning: "" };
    }
    this.finishLastFile();
    if (this.fileCount === 0) {
      return {
        text: TRUNCATION_NOTICE + this.head.slice(0, MAX_MESSAGE_DIFF_CHARS - TRUNCATION_NOTICE.length),
        warning: TRUNCATION_WARNING
      };
    }

    const headerBudget = Math.floor(MAX_MESSAGE_DIFF_CHARS / 2);
    const names = this.namesLength > headerBudget
      ? this.names.slice(0, headerBudget - OMITTED_NAMES.length) + OMITTED_NAMES
      : this.names;
    const prefix = TRUNCATION_NOTICE + FILES_HEADING + names + SAMPLES_HEADING;
    const sampleBudget = Math.floor((MAX_MESSAGE_DIFF_CHARS - prefix.length) / this.fileCount);
    const samples = this.files.map((file) => sampleBudget < file.headerLength + 2
      ? ""
      : file.text.slice(0, Math.min(this.trimmedLength - file.start, sampleBudget - 1)) + "\n").join("");
    return { text: prefix + samples, warning: TRUNCATION_WARNING };
  }

  private consume(text: string): void {
    if (!text) return;
    if (this.head.length < MAX_MESSAGE_DIFF_CHARS) {
      this.head += copyText(text.slice(0, MAX_MESSAGE_DIFF_CHARS - this.head.length));
    }

    let from = 0;
    let search = 0;
    for (;;) {
      const header = text.indexOf(HEADER_START, search);
      if (header < 0) break;
      search = header + HEADER_START.length;
      if (header === 0 ? !this.atLineStart : !isLineTerminator(text.charCodeAt(header - 1))) continue;
      this.append(text, from, header);
      this.startFile(this.length + header);
      from = header;
    }
    this.append(text, from, text.length);

    const contentLength = text.trimEnd().length;
    if (contentLength > 0) this.trimmedLength = this.length + contentLength;
    this.length += text.length;
    this.atLineStart = isLineTerminator(text.charCodeAt(text.length - 1));
  }

  private startFile(start: number): void {
    this.closeLastHeader();
    this.fileCount += 1;
    this.lastStart = start;
    this.lastHeader = "";
    this.lastHeaderLength = 0;
    this.headerOpen = true;
    // With this many files no sample has room for even the shortest header.
    if (this.sampleLimit() < HEADER_START.length) this.files = [];
    else this.files.push({ start, headerLength: 0, text: "" });
  }

  private append(text: string, from: number, to: number): void {
    if (from === to || this.fileCount === 0) return;
    if (this.headerOpen) {
      LINE_TERMINATOR.lastIndex = from;
      const terminator = LINE_TERMINATOR.exec(text)?.index ?? to;
      const end = Math.min(terminator, to);
      this.lastHeaderLength += end - from;
      const room = MAX_MESSAGE_DIFF_CHARS / 2 - this.lastHeader.length;
      if (room > 0) this.lastHeader += copyText(text.slice(from, Math.min(end, from + room)));
      this.headerOpen = terminator >= to;
    }
    const file = this.files.at(-1);
    const room = file ? this.sampleLimit() - file.text.length : 0;
    if (file && room > 0) file.text += copyText(text.slice(from, Math.min(to, from + room)));
  }

  /**
   * The most text one file can contribute. The last header can still turn out
   * to be trailing text (see `finishLastFile`), so it is not counted here.
   */
  private sampleLimit(): number {
    return Math.floor(MAX_MESSAGE_DIFF_CHARS / Math.max(1, this.fileCount - 1));
  }

  private closeLastHeader(): void {
    if (this.fileCount === 0) return;
    const separator = this.fileCount > 1 ? "\n" : "";
    this.namesLength += separator.length + this.lastHeaderLength;
    const room = MAX_MESSAGE_DIFF_CHARS / 2 - this.names.length;
    if (room > 0) this.names += (separator + this.lastHeader).slice(0, room);
    const file = this.files.at(-1);
    if (file) file.headerLength = this.lastHeaderLength;
  }

  /** Applies the trim at the end of the diff to the last file. */
  private finishLastFile(): void {
    if (this.fileCount === 0) return;
    if (this.trimmedLength >= this.lastStart + HEADER_START.length) {
      this.lastHeaderLength = Math.min(this.lastHeaderLength, this.trimmedLength - this.lastStart);
      this.lastHeader = this.lastHeader.slice(0, this.lastHeaderLength);
      this.closeLastHeader();
      return;
    }
    // Only whitespace followed "diff --git", so the trimmed text ends without
    // the space that makes it a header. It belongs to the previous file.
    this.fileCount -= 1;
    this.files.pop();
    const previous = this.files.at(-1);
    if (previous && previous.start + previous.text.length === this.lastStart) {
      previous.text += HEADER_START.trimEnd();
    }
  }

  /** Length of the text at the end that can continue as a header in the next chunk. */
  private partialHeaderLength(text: string): number {
    for (let length = Math.min(HEADER_START.length - 1, text.length); length > 0; length -= 1) {
      const start = text.length - length;
      if (!text.endsWith(HEADER_START.slice(0, length))) continue;
      if (start === 0 ? this.atLineStart : isLineTerminator(text.charCodeAt(start - 1))) return length;
    }
    return 0;
  }
}

function isLineTerminator(code: number): boolean {
  return code === 0x0a || code === 0x0d || code === 0x2028 || code === 0x2029;
}

/**
 * Copies a short piece of a chunk. A V8 slice keeps its whole parent string
 * alive, so retaining slices would retain the diff. UTF-16 keeps a surrogate
 * pair that the slice splits.
 */
function copyText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

export function createCommitMessageSystemPrompt(
  style: SourceControlWritingStyle = DEFAULT_SOURCE_CONTROL_WRITING_STYLE,
  target: "commit" | "stash" = "commit"
): string {
  if (target === "stash") {
    return [
      "You write concise Git stash messages.",
      "Capture the primary user-visible or developer-visible change.",
      "Write one imperative line with 72 characters or fewer and no trailing period.",
      "Return exactly the stash message text that should be saved.",
      "Do not include commentary, labels, markdown fences, or alternatives."
    ].join(" ");
  }
  return [
    "You write concise Git commit messages for git commit --file=-.",
    ...createCommitWritingStyleInstructions(style),
    "Capture the primary user-visible or developer-visible change.",
    "Write an imperative subject with 72 characters or fewer and no trailing period.",
    "Include a body only when it adds important context.",
    "Separate the subject and body with exactly one blank line.",
    "Use short '-' bullet points in the body.",
    "Return exactly the commit message text that should be saved.",
    "Do not include commentary, labels, markdown fences, or alternatives.",
    "Do not insert a manual line break in the subject."
  ].join(" ");
}

export function createCommitMessageUserPrompt(
  commitMessagePrompt: string,
  diff: string,
  additionalContext?: string,
  style?: SourceControlWritingStyle,
  recentCommitSubjects: string[] = [],
  target: "commit" | "stash" = "commit"
): string {
  const instructions = target === "stash"
    ? "Write a concise Git stash message for these changes."
    : style
    ? "Write a concise Git commit message for the staged changes."
    : commitMessagePrompt.trim() || DEFAULT_COMMIT_MESSAGE_PROMPT;
  const trimmedContext = additionalContext?.trim() ?? "";
  const conventionExamples = style?.mode === "repo_conventions"
    ? recentCommitSubjects.map((subject) => subject.trim()).filter(Boolean).slice(0, 12)
    : [];

  return [
    instructions,
    trimmedContext ? "Additional context from the user:" : "",
    trimmedContext,
    "",
    conventionExamples.length > 0 ? "Recent commit subjects from this repository:" : "",
    ...conventionExamples.map((subject) => `- ${subject}`),
    conventionExamples.length > 0 ? "" : "",
    target === "stash" ? "Stash diff:" : "Staged diff:",
    diff
  ].filter((line) => line.length > 0).join("\n");
}

export function normalizeGeneratedMessage(message: string): string {
  return stripAnsi(message)
    .trim()
    .replace(/^```(?:gitcommit|text)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
}

function stripAnsi(value: string): string {
  const escape = String.fromCharCode(0x1b);
  return value.replace(new RegExp(`${escape}(?:[@-Z\\\\-_]|\\[[0-?]*[ -/]*[@-~])`, "g"), "");
}
