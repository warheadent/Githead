import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { findPorcelainStatusRecord } from "./gitDiffFingerprint";
import type { ProcessResult, ProcessRunner } from "./processRunner";

export const DIFF_TEXT_LIMIT = 250_000;
// UTF-8 needs at most 3 bytes per UTF-16 code unit, so a cut at this byte
// count still decodes to more than DIFF_TEXT_LIMIT characters.
export const DIFF_OUTPUT_LIMIT_BYTES = DIFF_TEXT_LIMIT * 3 + 4;

/**
 * Stopping `cat-file` early costs a fixed 40 ms or so. Git's own staged diff is
 * faster than that up to about 2 MB, so only clearly larger files skip it.
 */
export const STAGED_PREFIX_MIN_BYTES = 4 * 1024 * 1024;

/** Git calls content binary when one of its first 8000 bytes is NUL (`buffer_is_binary`). */
const GIT_BINARY_CHECK_BYTES = 8_000;
/**
 * Characters that Git's own `index` line and six-digit hunk range take from the
 * viewer limit. Reserving them ends the text at the same line as Git's diff.
 */
const RESERVED_HEADER_CHARACTERS = 44;
/** Attributes that change what Git compares, or whether it shows text at all. */
const CONTENT_ATTRIBUTES = ["diff", "filter", "ident", "working-tree-encoding"];
const LINE_ENDING_ATTRIBUTES = ["text", "eol", "crlf"];
const DIFF_CONFIG_PATTERN = "^(core\\.(autocrlf|bigfilethreshold|quotepath)|diff\\.default\\..*)$";

interface DiffRules {
  attributes: ReadonlyMap<string, string>;
  config: ReadonlyMap<string, string>;
}

/**
 * Builds the viewer diff of a large untracked file from its first bytes. Git
 * loads and compares the whole file before it prints anything, although the
 * viewer shows only the first DIFF_TEXT_LIMIT characters.
 *
 * The result is always a truncated diff. Null means Git must make the diff:
 * the file is small or not a regular file, an attribute or setting changes how
 * Git reads it, it changed during the read, or anything failed.
 */
export async function readLargeUntrackedFileDiff(runner: ProcessRunner, repoPath: string, filePath: string): Promise<ProcessResult | null> {
  try {
    const absolutePath = path.join(repoPath, filePath);
    if (!isLargeFile(await fs.lstat(absolutePath))) return null;
    const [rules, file] = await Promise.all([readDiffRules(runner, repoPath, filePath), readFilePrefix(absolutePath)]);
    if (!rules || !file || CONTENT_ATTRIBUTES.some((name) => rules.attributes.has(name))) return null;
    // Git may turn CRLF into LF here, depending on the content of the whole file.
    if (file.bytes.includes(13) && mayConvertLineEndings(rules)) return null;
    return createNewFileDiff({
      filePath,
      executable: (file.stats.mode & 0o100) !== 0,
      quoteNonAscii: quotesNonAscii(rules),
      binary: file.bytes.subarray(0, GIT_BINARY_CHECK_BYTES).includes(0),
      text: file.bytes.toString("utf8")
    });
  } catch {
    return null;
  }
}

/**
 * Same as readLargeUntrackedFileDiff for a file that is new in the index. The
 * object ID comes from the File Status read, so a later index change cannot mix
 * two versions. `cat-file` streams, and the runner stops it at the byte limit.
 */
export async function readLargeStagedNewFileDiff(
  runner: ProcessRunner,
  repoPath: string,
  filePath: string,
  porcelainStatus: string
): Promise<ProcessResult | null> {
  try {
    const record = findPorcelainStatusRecord(porcelainStatus, filePath);
    // Fields: type XY sub mH mI mW hH hI
    const [, xy = "", submodule = "", , mode = "", , , objectId = ""] = record?.fields ?? [];
    if (record?.type !== "1" || xy[0] !== "A" || submodule !== "N..." || !/^100(?:644|755)$/.test(mode) || !/^[0-9a-f]{40,}$/.test(objectId)) return null;
    // The worktree copy is a free size hint that spares smaller files the extra commands.
    if (!isLargeFile(await fs.lstat(path.join(repoPath, filePath)), STAGED_PREFIX_MIN_BYTES)) return null;
    const [rules, blob] = await Promise.all([
      readDiffRules(runner, repoPath, filePath),
      runner.run("git", ["-C", repoPath, "cat-file", "blob", objectId], { maxOutputBytes: DIFF_OUTPUT_LIMIT_BYTES, bestEffort: true })
    ]);
    // Content in the index is already converted, so only `diff` matters here.
    if (!rules || rules.attributes.has("diff")) return null;
    // A blob that ends before the limit (such as a Git LFS pointer) is cheap for Git.
    if (blob.terminationReason !== "outputLimit" || blob.outputLimitStream !== "stdout") return null;
    const binary = isBinaryBlobText(blob.stdout);
    if (binary === null) return null;
    return createNewFileDiff({ filePath, executable: mode === "100755", quoteNonAscii: quotesNonAscii(rules), binary, text: blob.stdout });
  } catch {
    return null;
  }
}

function isLargeFile(stats: Stats, minimumBytes = DIFF_OUTPUT_LIMIT_BYTES): boolean {
  return stats.isFile() && stats.size > minimumBytes;
}

/** Reads the first bytes of a regular file, or null when it is no longer a large regular file. */
async function readFilePrefix(absolutePath: string): Promise<{ bytes: Buffer; stats: Stats } | null> {
  // The path can be replaced after lstat: never follow a symlink or wait for a FIFO's writer.
  // Windows has neither flag.
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await fs.open(absolutePath, flags);
  try {
    const stats = await handle.stat();
    if (!isLargeFile(stats)) return null;
    const buffer = Buffer.allocUnsafe(DIFF_OUTPUT_LIMIT_BYTES);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
      if (bytesRead === 0) return null;
      length += bytesRead;
    }
    return { bytes: buffer, stats };
  } finally {
    await handle.close();
  }
}

/** Reads the attributes and settings that decide how Git shows a new file. */
async function readDiffRules(runner: ProcessRunner, repoPath: string, filePath: string): Promise<DiffRules | null> {
  const [attributeResult, configResult] = await Promise.all([
    // `-a` lists only specified attributes, so a value named "unspecified" stays visible.
    runner.run("git", ["-C", repoPath, "check-attr", "-z", "-a", "--", filePath], { bestEffort: true }),
    runner.run("git", ["-C", repoPath, "config", "-z", "--get-regexp", DIFF_CONFIG_PATTERN], { bestEffort: true })
  ]);
  // `git config` exits with 1 when no setting matches.
  if (attributeResult.exitCode !== 0 || (configResult.exitCode !== 0 && configResult.exitCode !== 1)) return null;

  const attributes = new Map<string, string>();
  const attributeFields = attributeResult.stdout.split("\0");
  for (let index = 0; index + 2 < attributeFields.length; index += 3) {
    attributes.set(attributeFields[index + 1]!, attributeFields[index + 2]!);
  }
  const config = new Map<string, string>();
  for (const entry of configResult.stdout.split("\0")) {
    if (!entry) continue;
    const separator = entry.indexOf("\n");
    // A setting without a value means true.
    if (separator < 0) config.set(entry, "true");
    else config.set(entry.slice(0, separator), entry.slice(separator + 1).toLowerCase());
  }
  // Without a configured threshold Git calls files over 512 MB binary only to
  // avoid loading them, which a prefix read does not do. A configured one is
  // the user's choice, so Git applies it.
  if (config.has("core.bigfilethreshold") || [...config.keys()].some((key) => key.startsWith("diff.default."))) return null;
  return { attributes, config };
}

function mayConvertLineEndings({ attributes, config }: DiffRules): boolean {
  if (attributes.get("text") === "unset") return false;
  return LINE_ENDING_ATTRIBUTES.some((name) => attributes.has(name)) || (config.get("core.autocrlf") ?? "false") !== "false";
}

function quotesNonAscii({ config }: DiffRules): boolean {
  return !["false", "no", "off", "0", ""].includes(config.get("core.quotepath") ?? "true");
}

/** Applies Git's binary rule to decoded text, or returns null when the byte position of a NUL is unclear. */
function isBinaryBlobText(text: string): boolean | null {
  const nul = text.indexOf("\0");
  // Each UTF-16 code unit stands for at least one byte, so a later NUL is past the checked bytes.
  if (nul < 0 || nul >= GIT_BINARY_CHECK_BYTES) return false;
  const before = text.slice(0, nul);
  if (Buffer.byteLength(before) < GIT_BINARY_CHECK_BYTES) return true;
  // U+FFFD counts as three bytes here but can stand for a single invalid byte.
  return before.includes("\uFFFD") ? null : false;
}

function createNewFileDiff(file: { filePath: string; executable: boolean; quoteNonAscii: boolean; binary: boolean; text: string }): ProcessResult {
  const oldName = quoteGitPath(`a/${file.filePath}`, file.quoteNonAscii);
  const newName = quoteGitPath(`b/${file.filePath}`, file.quoteNonAscii);
  const header = `diff --git ${oldName} ${newName}\nnew file mode ${file.executable ? "100755" : "100644"}\n`;
  const result = { exitCode: 0, stderr: "", stdoutTruncated: true };
  if (file.binary) return { ...result, stdout: `${header}Binary files /dev/null and ${newName} differ\n` };

  // Git adds a tab after a name that has a space.
  const nameEnd = file.filePath.includes(" ") ? "\t" : "";
  const names = `--- /dev/null\n+++ ${newName}${nameEnd}\n`;
  const limit = DIFF_TEXT_LIMIT - header.length - names.length - RESERVED_HEADER_CHARACTERS;
  const body = truncateDiffText(`+${file.text.slice(0, DIFF_TEXT_LIMIT).replaceAll("\n", "\n+")}`, limit);
  const shownLines = body.split("\n").length - (body.endsWith("\n") ? 1 : 0);
  // The total is unknown without reading the whole file. One line more than the
  // text holds says that content is missing, and makes Git reject the text as a
  // corrupt patch if it were ever applied.
  return { ...result, stdout: `${header}${names}@@ -0,0 +1,${shownLines + 1} @@\n${body}` };
}

const C_ESCAPES: Readonly<Record<number, string>> = {
  7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: "\\\"", 92: "\\\\"
};

/** Writes a path as Git does in diff headers. `decodePatchPath` is the inverse. */
function quoteGitPath(value: string, quoteNonAscii: boolean): string {
  let quoted = false;
  const parts: Buffer[] = [];
  for (const byte of Buffer.from(value)) {
    const escape = C_ESCAPES[byte]
      ?? (byte < 32 || byte === 127 || (quoteNonAscii && byte > 127) ? `\\${byte.toString(8).padStart(3, "0")}` : null);
    quoted ||= escape !== null;
    parts.push(escape === null ? Buffer.of(byte) : Buffer.from(escape));
  }
  const text = Buffer.concat(parts).toString("utf8");
  return quoted ? `"${text}"` : text;
}

/**
 * Cuts truncated diff text at the last complete line when one ends in the
 * second half of the limit, and never inside a surrogate pair. A single very
 * long line (minified code) keeps its visible prefix instead.
 */
export function truncateDiffText(text: string, limit: number): string {
  const sliced = text.slice(0, limit);
  const lineEnd = sliced.lastIndexOf("\n");
  if (lineEnd >= sliced.length / 2) return sliced.slice(0, lineEnd + 1);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  return lastCode >= 0xD800 && lastCode <= 0xDBFF ? sliced.slice(0, -1) : sliced;
}
