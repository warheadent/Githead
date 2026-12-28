import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

// On Windows a virus scanner or indexer can hold the file open for a moment, which makes the rename fail.
const RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200];
const TEMPORARY_RENAME_ERRORS = new Set(["EPERM", "EACCES", "EBUSY"]);

export interface WriteJsonFileOptions {
  /** Permissions for a new file. An existing file keeps its own. */
  mode?: number;
  /**
   * Whether a symbolic link at `filePath` is kept and its target replaced. Turn
   * this off for paths inside a repository, which may link to any file.
   */
  followSymlink?: boolean;
}

/**
 * Replaces a JSON settings file in one step: readers see the previous or the
 * new contents, never an empty or partial file, and a failed write changes nothing.
 */
export async function writeJsonFile(filePath: string, value: unknown, options: WriteJsonFileOptions = {}): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const target = options.followSymlink === false ? filePath : await resolveLinkTarget(filePath);
  const existingMode = await fs.lstat(target).then((stats) => stats.isFile() ? stats.mode & 0o777 : undefined, () => undefined);
  const mode = existingMode ?? options.mode;
  const temporaryPath = `${target}.${process.pid}.${randomUUID()}.tmp`;
  try {
    // Created with the final permissions, so secrets are never readable by others meanwhile.
    await fs.writeFile(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", ...(mode === undefined ? {} : { mode }) });
    // The umask may have removed permissions that the existing file has.
    if (existingMode !== undefined) await fs.chmod(temporaryPath, existingMode);
    await renameWithRetry(temporaryPath, target);
  } catch (error) {
    await fs.rm(temporaryPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Follows links at `filePath`, also when the file they lead to does not exist yet. */
async function resolveLinkTarget(filePath: string): Promise<string> {
  try {
    return await fs.realpath(filePath);
  } catch (error) {
    const link = await fs.readlink(filePath).catch(() => null);
    if (link === null) return filePath;
    // Replacing a link that cannot be followed would silently detach the settings from it.
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // Not `path.resolve`: it drops "folder/.." from the text, but if the folder is a link, ".." leads elsewhere.
    return resolveLinkTarget(path.isAbsolute(link) ? link : `${path.dirname(filePath)}${path.sep}${link}`);
  }
}

/** Runs file operations one at a time, in the order they were requested. */
export class FileOperationQueue {
  private last: Promise<unknown> = Promise.resolve();

  run<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.last.then(operation);
    this.last = run.catch(() => undefined);
    return run;
  }
}

async function renameWithRetry(from: string, to: string): Promise<void> {
  for (const delayMs of RENAME_RETRY_DELAYS_MS) {
    try {
      return await fs.rename(from, to);
    } catch (error) {
      if (!TEMPORARY_RENAME_ERRORS.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  await fs.rename(from, to);
}
