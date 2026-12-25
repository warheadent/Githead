import { constants, type Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type { ProcessResult, ProcessRunner, ProcessRunOptions } from "./processRunner";

/**
 * The prefix read runs three Git commands instead of one, so one diff of the
 * whole file is faster up to about 2 MB (1 MB: 29 vs 42 ms, 4 MB: 100 vs 52 ms).
 */
export const LARGE_FILE_MIN_BYTES = 2 * 1024 * 1024;

/** Attributes that change what Git compares, or whether it shows text at all. */
const CONTENT_ATTRIBUTES = ["diff", "filter", "ident", "working-tree-encoding"];

/**
 * Reads the viewer diff of an untracked file over LARGE_FILE_MIN_BYTES. Git
 * compares a whole file before it prints anything, so this gives Git only the
 * bytes that the viewer can show.
 *
 * The result is always a truncated diff without file headers: the viewer does
 * not show them, and Git refuses to apply a patch that has none. Null means the
 * caller must let Git read the file itself.
 */
export async function readLargeUntrackedFileDiff(
  runner: ProcessRunner,
  repoPath: string,
  filePath: string,
  options: ProcessRunOptions,
  limitBytes: number
): Promise<ProcessResult | null> {
  try {
    const prefix = await readLargeFilePrefix(path.join(repoPath, filePath), limitBytes);
    if (!prefix || !isPlainText(prefix)) return null;
    const [attributes, bigFileThreshold, diff] = await Promise.all([
      // `-a` lists only specified attributes, so a value named "unspecified" stays visible.
      runner.run("git", ["-C", repoPath, "check-attr", "-z", "-a", "--", filePath], { bestEffort: true }),
      // Git treats files over a configured size as binary. Exit code 1 means not configured.
      runner.run("git", ["-C", repoPath, "config", "--get", "core.bigFileThreshold"], { bestEffort: true }),
      runner.run("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--no-textconv", "--", "/dev/null", "-"], { ...options, stdin: prefix, bestEffort: true })
    ]);
    if (attributes.exitCode !== 0 || bigFileThreshold.exitCode !== 1 || diff.exitCode !== 1 || !diff.stdoutTruncated) return null;
    // Output fields: path, attribute, value.
    if (attributes.stdout.split("\0").some((field, index) => index % 3 === 1 && CONTENT_ATTRIBUTES.includes(field))) return null;
    const hunk = /^@@ -0,0 \+1(?:,\d+)? @@$/m.exec(diff.stdout);
    if (!hunk) return null;
    const body = diff.stdout.slice(hunk.index + hunk[0].length);
    return { ...diff, exitCode: 0, stdout: `${hunk[0]} Start of a large file${body}` };
  } catch {
    return null;
  }
}

/**
 * Git calls content with an early NUL binary, and may turn CRLF into LF. Without
 * a NUL or a lone CR, that conversion can only remove the CR that ends a line,
 * which the diff parser drops anyway.
 */
function isPlainText(bytes: Buffer): boolean {
  if (bytes.includes(0)) return false;
  for (let index = bytes.indexOf(13); index >= 0 && index < bytes.length - 1; index = bytes.indexOf(13, index + 1)) {
    if (bytes[index + 1] !== 10) return false;
  }
  return true;
}

/** Reads the first bytes of a large regular file, or null for any other file. */
async function readLargeFilePrefix(absolutePath: string, limitBytes: number): Promise<Buffer | null> {
  const isLarge = (stats: Stats): boolean => stats.isFile() && stats.size > Math.max(LARGE_FILE_MIN_BYTES, limitBytes);
  if (!isLarge(await fs.lstat(absolutePath))) return null;
  // The path can be replaced after lstat: never follow a symlink or wait for a FIFO's writer.
  // Windows has neither flag.
  const handle = await fs.open(absolutePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    if (!isLarge(await handle.stat())) return null;
    const buffer = Buffer.allocUnsafe(limitBytes);
    let length = 0;
    while (length < buffer.byteLength) {
      const { bytesRead } = await handle.read(buffer, length, buffer.byteLength - length, length);
      if (bytesRead === 0) return null;
      length += bytesRead;
    }
    return buffer;
  } finally {
    await handle.close();
  }
}
