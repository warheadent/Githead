import type { Stats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { createRecordParser, type GitRecordParser } from "./gitDiscardListing";

/** Paths that Git may write, and whether it only ever writes a submodule there. */
export type WrittenPaths = Map<string, { onlySubmodule: boolean }>;

/** Stands for bytes that were not UTF-8, so the real name on disk is not known. */
const UNKNOWN_CHARACTER = "\ufffd";
const SUBMODULE_MODE = "160000";

export interface RawChanges {
  /** Paths that exist after one of the changes. */
  written: WrittenPaths;
  deleted: Set<string>;
  /** Paths that hold a submodule before or after one of the changes. */
  submodules: Set<string>;
}

/** Reads `--raw -z --no-renames` output, which prints `:<old mode> <new mode> <old> <new> <status>` and then the path. */
export function createRawChangesParser(): GitRecordParser<RawChanges> {
  const changes: RawChanges = { written: new Map(), deleted: new Set(), submodules: new Set() };
  let header: string[] | null = null;
  return createRecordParser(1, (token) => {
    if (header === null) {
      // `git log` can print empty records between commits.
      if (token.trimStart().startsWith(":")) header = token.trim().split(" ");
      return;
    }
    const [oldMode, newMode, , , status] = header;
    header = null;
    if (oldMode === `:${SUBMODULE_MODE}` || newMode === SUBMODULE_MODE) changes.submodules.add(token);
    if (status === "D") changes.deleted.add(token);
    else changes.written.set(token, { onlySubmodule: newMode === SUBMODULE_MODE && changes.written.get(token)?.onlySubmodule !== false });
  }, () => changes);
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
  const files = new Set<string>();
  const folders = new Set<string>();
  const statsByPath = new Map<string, Promise<Stats | null>>();
  const readStats = (name: string): Promise<Stats | null> => {
    let stats = statsByPath.get(name);
    if (!stats) statsByPath.set(name, stats = fs.lstat(path.join(root, name)).catch(() => null));
    return stats;
  };
  await Promise.all([...written].map(async ([file, { onlySubmodule }]) => {
    const names = file.split("/");
    for (let length = 1; length <= names.length; length++) {
      const current = names.slice(0, length).join("/");
      if (current.includes(UNKNOWN_CHARACTER)) {
        const siblings = await fs.readdir(path.join(root, ...names.slice(0, length - 1))).catch((): string[] => []);
        if (siblings.includes(names[length - 1]!)) replaced.add(current);
        return;
      }
      const stats = await readStats(current);
      if (!stats) return;
      // A file or a link can also be in the way of a new folder. Nothing behind a link belongs to this path.
      if (!stats.isDirectory()) {
        files.add(current);
        return;
      }
    }
    // Git leaves the content of a folder alone when it adds a submodule there.
    if (!onlySubmodule) folders.add(file);
  }));
  if (files.size === 0 && folders.size === 0) return [...replaced].sort();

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
  const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true }).catch(() => null);
  // A folder that cannot be read, for example because its name is not UTF-8, can hold anything.
  if (!entries) return folder;
  for (const entry of entries) {
    const name = `${folder}/${entry.name}`;
    const untracked = entry.isDirectory() ? await findUntrackedFile(root, name, tracked) : await tracked.has(name) ? null : name;
    if (untracked) return untracked;
  }
  return null;
}
