import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createRecordParser, type GitRecordParser } from "./gitDiscardListing";

/** Paths that Git may write, and whether it only ever writes a submodule there. */
export type WrittenPaths = Map<string, { onlySubmodule: boolean }>;

/** Stands for bytes that were not UTF-8, so the real name on disk is not known. */
const UNKNOWN_CHARACTER = "\ufffd";
const SUBMODULE_MODE = "160000";
const NO_FILE_MODE = "000000";

/** Reads `--raw -z --no-renames` output, which prints `:<old mode> <new mode> …` and then the path. */
export function createWrittenPathsParser(written: WrittenPaths): GitRecordParser<true> {
  let header: string | null = null;
  return createRecordParser(1, (token) => {
    if (header === null) {
      // `git log` can print empty records between commits.
      if (token.trimStart().startsWith(":")) header = token.trimStart();
      return;
    }
    const isSubmodule = header.slice(1).split(" ").slice(0, 2).every((mode) => mode === SUBMODULE_MODE || mode === NO_FILE_MODE);
    header = null;
    written.set(token, { onlySubmodule: isSubmodule && written.get(token)?.onlySubmodule !== false });
  }, () => true);
}

/**
 * Lists files that Git does not track but would replace when it writes `written`. Git asks before it replaces an
 * untracked file, but not before it replaces an ignored one, and `ls-files` does not look into nested repositories. So
 * this looks at the disk and treats everything as untracked that `listTracked` does not return.
 */
export async function findReplacedUntrackedFiles(
  root: string,
  written: WrittenPaths,
  listTracked: (paths: string[]) => Promise<string[] | null>
): Promise<string[] | null> {
  const replaced = new Set<string>();
  const candidates = new Set<string>();
  for (const file of written.keys()) {
    // A file can also be in the way of a new folder.
    for (let candidate = file; candidate !== "." && !candidates.has(candidate); candidate = path.posix.dirname(candidate)) candidates.add(candidate);
  }

  const files: string[] = [];
  const folders: string[] = [];
  await Promise.all([...candidates].map(async (candidate) => {
    if (candidate.includes(UNKNOWN_CHARACTER)) {
      const similar = await findSimilarName(root, candidate);
      if (similar) replaced.add(similar);
      return;
    }
    const stats = await fs.lstat(path.join(root, candidate)).catch(() => null);
    if (!stats) return;
    if (!stats.isDirectory()) files.push(candidate);
    // Git leaves the content of a folder alone when it adds a submodule there.
    else if (written.get(candidate)?.onlySubmodule === false) folders.push(candidate);
  }));
  if (files.length === 0 && folders.length === 0) return [...replaced];

  const listed = await listTracked([...files, ...folders]);
  if (!listed) return null;
  const tracked = new TrackedPaths(root, listed);
  for (const file of files) if (!await tracked.has(file)) replaced.add(file);
  for (const folder of folders) {
    const untracked = await findUntrackedFile(root, folder, tracked);
    if (untracked) replaced.add(untracked);
  }
  return [...replaced].sort();
}

class TrackedPaths {
  private readonly paths: Set<string>;
  private readonly byFoldedName = new Map<string, string[]>();

  constructor(private readonly root: string, paths: string[]) {
    this.paths = new Set(paths);
    for (const tracked of paths) this.byFoldedName.set(fold(tracked), [...this.byFoldedName.get(fold(tracked)) ?? [], tracked]);
  }

  /** On file systems that ignore case, a tracked file can be on disk under another spelling. */
  async has(candidate: string): Promise<boolean> {
    if (this.paths.has(candidate)) return true;
    for (const other of this.byFoldedName.get(fold(candidate)) ?? []) {
      const [left, right] = await Promise.all([candidate, other].map((name) => fs.lstat(path.join(this.root, name), { bigint: true }).catch(() => null)));
      if (left && right && left.ino === right.ino && left.dev === right.dev) return true;
    }
    return false;
  }
}

function fold(name: string): string {
  return name.normalize("NFC").toLowerCase();
}

async function findUntrackedFile(root: string, folder: string, tracked: TrackedPaths): Promise<string | null> {
  // A tracked folder is a submodule.
  if (await tracked.has(folder)) return null;
  const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }).catch((): Dirent[] => []);
  for (const entry of entries) {
    const name = `${folder}/${entry.name}`;
    const untracked = entry.isDirectory() ? await findUntrackedFile(root, name, tracked) : await tracked.has(name) ? null : name;
    if (untracked) return untracked;
  }
  return null;
}

/** Finds something on disk that can be the file or folder whose name could not be read. */
async function findSimilarName(root: string, candidate: string): Promise<string | null> {
  const names = candidate.split("/");
  const index = names.findIndex((name) => name.includes(UNKNOWN_CHARACTER));
  const parent = names.slice(0, index).join("/");
  const siblings = await fs.readdir(path.join(root, parent)).catch((): string[] => []);
  return siblings.includes(names[index]!) ? names.slice(0, index + 1).join("/") : null;
}
