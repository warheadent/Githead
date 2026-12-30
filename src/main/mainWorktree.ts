import fs from "node:fs/promises";
import path from "node:path";

/**
 * Returns the main checkout that the linked worktree at `worktreePath` belongs to, or null when the folder is not the
 * root of a linked worktree or its repository has no main checkout (a bare repository).
 *
 * This decides whether a folder inherits trust, so it must not believe the folder alone: anyone can write a `.git`
 * file that names another repository. The repository's own `worktrees/<name>/gitdir` record has to name this folder
 * too. It only reads files, because Git must not run in a folder that is not trusted yet.
 */
export async function findMainWorktreePath(worktreePath: string): Promise<string | null> {
  try {
    const dotGitPath = path.join(worktreePath, ".git");
    // A symlink could lead to the `.git` file of a real worktree.
    if (!(await fs.lstat(dotGitPath)).isFile()) return null;
    const pointer = /^gitdir: (.+?)\r?\n?$/.exec(await readExactText(dotGitPath))?.[1];
    if (!pointer) return null;

    const gitDir = await realPathFrom(worktreePath, pointer);
    const commonDirPointer = await readPathFile(path.join(gitDir, "commondir"));
    const commonDir = await realPathFrom(gitDir, commonDirPointer);
    if (path.dirname(gitDir) !== path.join(commonDir, "worktrees")) return null;

    const registeredDotGit = path.resolve(gitDir, await readPathFile(path.join(gitDir, "gitdir")));
    if (path.basename(registeredDotGit) !== ".git") return null;
    const [registeredPath, actualPath] = await Promise.all([
      fs.realpath(path.dirname(registeredDotGit)),
      fs.realpath(worktreePath)
    ]);
    if (registeredPath !== actualPath) return null;

    // Keep the path as Git wrote it when it leads to the same folder, so it matches the path the repository was opened
    // at on a mapped or substituted drive.
    const statedCommonDir = path.resolve(worktreePath, pointer, commonDirPointer);
    const mainDotGit = await resolvesTo(statedCommonDir, commonDir) ? statedCommonDir : commonDir;
    // A bare repository has no checkout next to it, also when its folder is named `.git`.
    return path.basename(mainDotGit) === ".git" && !await isBare(commonDir) ? path.dirname(mainDotGit) : null;
  } catch {
    return null;
  }
}

/**
 * Resolves `target` like the file system does. path.resolve drops `link/..` as text, but Git follows the link first, so
 * a crafted pointer could name a trusted repository here and another one for Git.
 */
async function realPathFrom(base: string, target: string): Promise<string> {
  return fs.realpath(path.isAbsolute(target) ? target : `${base}${path.sep}${target}`);
}

/** Git moves core.bare to config.worktree when the repository uses per-worktree configuration. */
async function isBare(commonDir: string): Promise<boolean> {
  const configs = await Promise.all([
    fs.readFile(path.join(commonDir, "config"), "utf8"),
    fs.readFile(path.join(commonDir, "config.worktree"), "utf8").catch(() => "")
  ]);
  return configs.some((config) => /^\s*(?:\[core\]\s*)?bare\s*(?:=\s*(?:true|yes|on|1)\s*)?(?:[#;].*)?$/im.test(config));
}

async function resolvesTo(filePath: string, realPath: string): Promise<boolean> {
  try {
    return await fs.realpath(filePath) === realPath;
  } catch {
    return false;
  }
}

/** Reads UTF-8 text. Git uses the raw bytes of a path, so text that does not decode exactly could name another path. */
async function readExactText(filePath: string): Promise<string> {
  const bytes = await fs.readFile(filePath);
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw new Error(`${filePath} is not valid UTF-8.`);
  return text;
}

async function readPathFile(filePath: string): Promise<string> {
  const value = (await readExactText(filePath)).replace(/\r?\n$/, "");
  if (!value) throw new Error(`${filePath} is empty.`);
  return value;
}
