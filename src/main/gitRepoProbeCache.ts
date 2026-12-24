import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isMissingError, RACY_LOOSE_REF_WINDOW_MS, readHistoryRefStoreFingerprintResult } from "./gitHistoryPageCache";
import type { RepoReadPaths } from "./immutableReadCache";
import type { ProcessResult } from "./processRunner";
import { getRepoPathKey } from "./repoPath";

/** Maximum probe answers retained; each is a few hundred bytes. */
export const REPO_PROBE_CACHE_MAX_ENTRIES = 1_024;
/**
 * Above this many loose refs, checking every ref costs about as much as the
 * one Git process it saves, so those repositories always ask Git.
 */
export const REPO_PROBE_MAX_LOOSE_REFS = 1_000;
/** How long such a repository goes straight to Git before its refs are counted again. */
export const REPO_PROBE_UNSUPPORTED_TTL_MS = 30 * 60_000;

const CONFIG_FILE_MAX_BYTES = 1024 * 1024;
const CONFIG_MAX_FILES = 64;
const POINTER_FILE_MAX_BYTES = 64 * 1024;

/** Variables that move repository data or add configuration the fingerprint does not read. */
const UNTRACKED_ENV = [
  "GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SHALLOW_FILE", "GIT_GRAFT_FILE", "GIT_CONFIG_PARAMETERS", "GIT_CONFIG_COUNT"
];

export type RepoProbeKind = "sync" | "worktrees";

/** Configuration files outside the repository, as reported by Git itself. */
export interface GitConfigSources {
  files: string[];
  /** Base for `~/` include paths, or null when Git did not reveal it. */
  home: string | null;
}

/** Null means Git has to answer; `tooManyRefs` means it will for a while. */
export type RepoProbeFingerprint = { fingerprint: string } | "tooManyRefs" | null;

/** Remembers the last answer of a per-repository probe, bounded by entry count. */
export class RepoProbeCache {
  private readonly entries = new Map<string, { fingerprint: string; value: unknown }>();
  private readonly unsupportedUntil = new Map<string, number>();

  constructor(private readonly maxEntries = REPO_PROBE_CACHE_MAX_ENTRIES) {}

  get size(): number {
    return this.entries.size;
  }

  isUnsupported(repoKey: string): boolean {
    return (this.unsupportedUntil.get(repoKey) ?? 0) > Date.now();
  }

  markUnsupported(repoKey: string): void {
    this.unsupportedUntil.delete(repoKey);
    this.unsupportedUntil.set(repoKey, Date.now() + REPO_PROBE_UNSUPPORTED_TTL_MS);
    dropOldest(this.unsupportedUntil, this.maxEntries);
  }

  /**
   * Reports whether this probe was answered before, and remembers it. The first
   * scan after launch skips fingerprints, so it costs no more than plain Git.
   */
  noteRead(kind: RepoProbeKind, repoKey: string): boolean {
    if (this.entries.has(`${kind}\0${repoKey}`)) return true;
    this.set(kind, repoKey, "", undefined);
    return false;
  }

  get<T>(kind: RepoProbeKind, repoKey: string, fingerprint: string): T | undefined {
    const key = `${kind}\0${repoKey}`;
    const entry = this.entries.get(key);
    if (entry?.fingerprint !== fingerprint) return undefined;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return structuredClone(entry.value) as T;
  }

  set(kind: RepoProbeKind, repoKey: string, fingerprint: string, value: unknown): void {
    const key = `${kind}\0${repoKey}`;
    this.entries.delete(key);
    this.entries.set(key, { fingerprint, value: structuredClone(value) });
    dropOldest(this.entries, this.maxEntries);
  }
}

function dropOldest(map: Map<string, unknown>, maxEntries: number): void {
  for (const oldest of map.keys()) {
    if (map.size <= maxEntries) break;
    map.delete(oldest);
  }
}

/**
 * Asks Git where its system and global configuration lives, because the system
 * path depends on how Git was built. Returns null when this Git cannot say
 * (before `git var GIT_CONFIG_SYSTEM`), which disables probe caching.
 */
export async function readGitConfigSources(
  runGit: (args: string[]) => Promise<ProcessResult>,
  env: NodeJS.ProcessEnv = process.env
): Promise<GitConfigSources | null> {
  const [system, global, listed] = await Promise.all([
    runGit(["var", "GIT_CONFIG_SYSTEM"]),
    runGit(["var", "GIT_CONFIG_GLOBAL"]),
    // Also names files a vendor's Git adds, such as the one inside Xcode.
    runGit(["config", "--list", "--show-scope", "--show-origin", "-z"])
  ]);
  if (global.exitCode !== 0 || listed.exitCode !== 0 || listed.stdoutTruncated) return null;
  // Git exits 1 without output when GIT_CONFIG_NOSYSTEM turns the file off.
  if (system.exitCode !== 0 && !(system.exitCode === 1 && env.GIT_CONFIG_NOSYSTEM)) return null;

  const lines = (result: ProcessResult) => result.exitCode === 0 ? result.stdout.split(/\r?\n/u).filter(Boolean) : [];
  const globalFiles = lines(global);
  const files = [...lines(system), ...globalFiles];
  const fields = listed.stdout.split("\0");
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const scope = fields[index]!;
    const origin = fields[index + 1]!;
    if (["local", "worktree", "command"].includes(scope) || !origin.startsWith("file:")) continue;
    files.push(origin.slice("file:".length));
  }
  if (files.some((file) => !path.isAbsolute(file))) return null;
  const homeConfig = env.GIT_CONFIG_GLOBAL === undefined
    ? globalFiles.find((file) => path.basename(file) === ".gitconfig")
    : undefined;
  return { files: [...new Set(files.map((file) => path.normalize(file)))], home: homeConfig ? path.dirname(homeConfig) : null };
}

/**
 * Fingerprints everything that decides a probe's answer, on top of the
 * ref-store fingerprint used by commit history: every configuration file that
 * can affect it, grafts, and access to its objects. The caller has already
 * confirmed the location with `readRepoLocation`.
 *
 * Every decisive file contributes its timestamps, and a file written moments
 * ago yields no fingerprint, so any later write changes the fingerprint, even
 * one that restores the same content or modification time.
 */
export async function readRepoProbeFingerprint(
  kind: RepoProbeKind,
  repoPath: string,
  paths: RepoReadPaths,
  sources: GitConfigSources,
  configFiles: ConfigFileCache,
  env: NodeJS.ProcessEnv = process.env
): Promise<RepoProbeFingerprint> {
  if (UNTRACKED_ENV.some((name) => env[name] !== undefined)) return null;
  const { topLevel, gitDir, commonDir } = paths;
  const linked = gitDir !== commonDir;
  const names = await fs.readdir(commonDir).then((entries) => new Set(entries), () => null);
  if (names === null) return null;
  const isEmpty = async (name: string) => !names.has(name) || (await fs.readdir(path.join(commonDir, name))).length === 0;
  try {
    // A linked worktree's folder, HEAD, and lock all live outside this
    // fingerprint, so repositories that have any always list them with Git.
    if (kind === "worktrees" && (linked || !(await isEmpty("worktrees")))) return null;
    // Pre-config remote definitions, which Git still reads.
    if (!(await isEmpty("remotes")) || !(await isEmpty("branches"))) return null;
  } catch {
    return null;
  }

  const common = (...parts: string[]) => path.join(commonDir, ...parts);
  const [refs, config, alternates, stamps, access] = await Promise.all([
    readHistoryRefStoreFingerprintResult(repoPath, paths, undefined, env, REPO_PROBE_MAX_LOOSE_REFS),
    readConfigIdentity([common("config"), path.join(gitDir, "config.worktree"), ...sources.files], sources.home, configFiles),
    readStamp(common("objects", "info", "alternates")),
    Promise.all([
      path.join(gitDir, "HEAD"),
      path.join(topLevel, ".git"),
      common("info", "grafts"),
      ...["packed-refs", "shallow"].filter((name) => names.has(name)).map((name) => common(name)),
      ...(names.has("reftable") ? [common("reftable", "tables.list")] : []),
      ...(linked ? [path.join(gitDir, "commondir"), path.join(gitDir, "reftable", "tables.list")] : [])
    ].map(readStamp)),
    Promise.all([topLevel, gitDir, ...(linked ? [commonDir] : []), common("objects"), common("objects", "pack")].map(readAccessIdentity))
  ]);
  if (refs.kind === "unsupported") return "tooManyRefs";
  if (
    refs.kind !== "ok"
    || !refs.settled
    || config === null
    // Borrowed objects can disappear without any change here.
    || alternates !== "missing"
    || stamps.includes(null)
    || access.includes(null)
  ) {
    return null;
  }
  return {
    fingerprint: createHash("sha256")
      .update(JSON.stringify([topLevel, gitDir, commonDir, refs.fingerprint, config, stamps, access]))
      .digest("hex")
  };
}

/**
 * Checks that Git would still discover the validated repository from
 * `repoPath`. "changed" means it now leads to another one; "unknown" covers
 * missing folders and layouts this check does not follow.
 */
export async function readRepoLocation(repoPath: string, { topLevel, gitDir, commonDir }: RepoReadPaths): Promise<"same" | "changed" | "unknown"> {
  try {
    // From a subfolder, a new repository in between would take over.
    if (!(await isSamePath(repoPath, topLevel))) {
      return await fs.lstat(path.join(repoPath, ".git")).then(() => "changed", () => "unknown");
    }
    const dotGit = path.join(topLevel, ".git");
    const stats = await fs.lstat(dotGit);
    if (stats.isDirectory()) {
      if (!(await isSamePath(dotGit, gitDir))) return "changed";
    } else if (stats.isFile() && stats.size <= POINTER_FILE_MAX_BYTES) {
      const target = /^gitdir: (.+?)[\r\n]*$/su.exec(await fs.readFile(dotGit, "utf8"))?.[1];
      if (!target) return "unknown";
      if (!(await isSamePath(path.resolve(topLevel, target), gitDir))) return "changed";
    } else {
      return "unknown";
    }
    if (gitDir !== commonDir) {
      const target = (await fs.readFile(path.join(gitDir, "commondir"), "utf8")).replace(/[\r\n]+$/u, "");
      if (!(await isSamePath(path.resolve(gitDir, target), commonDir))) return "changed";
    }
    return "same";
  } catch {
    return "unknown";
  }
}

async function isSamePath(left: string, right: string): Promise<boolean> {
  if (path.resolve(left) === path.resolve(right)) return true;
  const [realLeft, realRight] = await Promise.all([fs.realpath(left), fs.realpath(right)]);
  return getRepoPathKey(realLeft) === getRepoPathKey(realRight);
}

/** Identity and permissions of a folder, ignoring its changing timestamps. */
async function readAccessIdentity(directory: string): Promise<string | null> {
  const stamp = await readStamp(directory);
  return stamp?.startsWith("folder:") ? stamp : null;
}

/**
 * Identifies a file's current version. Folders, such as a normal `.git`,
 * contribute only their identity, because unrelated writes touch their times.
 * Returns null for an unreadable file or one written moments ago, whose next
 * version could carry the same timestamps.
 */
async function readStamp(file: string): Promise<string | null> {
  let stats: BigIntStats;
  try {
    stats = await fs.stat(file, { bigint: true });
  } catch (error) {
    return isMissingError(error) ? "missing" : null;
  }
  const identity = `${stats.mode}:${stats.uid}:${stats.ino}:${stats.dev}`;
  if (stats.isDirectory()) return `folder:${identity}`;
  // The null device, which GIT_CONFIG_GLOBAL commonly points at.
  if (stats.isCharacterDevice()) return "missing";
  if (!stats.isFile()) return null;
  const writtenMs = Math.max(Number(stats.mtimeNs / 1_000_000n), Number(stats.ctimeNs / 1_000_000n));
  if (Date.now() - writtenMs <= RACY_LOOSE_REF_WINDOW_MS) return null;
  return `${identity}:${stats.size}:${stats.mtimeNs}:${stats.ctimeNs}`;
}

/** Include paths by configuration file version, so an unchanged file is not read again. */
export class ConfigFileCache {
  private readonly entries = new Map<string, { stamp: string; includes: string[] | null }>();

  async readIncludes(file: string, stamp: string): Promise<string[] | null> {
    const cached = this.entries.get(file);
    if (cached?.stamp === stamp) return cached.includes;
    let includes: string[] | null;
    try {
      // latin1 keeps every byte distinct until a path is decoded.
      const text = await fs.readFile(file, "latin1");
      includes = text.length > CONFIG_FILE_MAX_BYTES ? null : parseConfigIncludePaths(text);
    } catch {
      return null;
    }
    // Only keep what was certainly read from the version the stamp describes.
    if (await readStamp(file) !== stamp) return null;
    this.entries.delete(file);
    this.entries.set(file, { stamp, includes });
    dropOldest(this.entries, REPO_PROBE_CACHE_MAX_ENTRIES);
    return includes;
  }
}

/**
 * Identifies the given configuration files and every file they include.
 * Conditions are not evaluated: they depend on the repository path, HEAD, and
 * configuration, which the fingerprint already covers, so tracking the target
 * of every include is enough. Returns null when a file cannot be read or an
 * include path cannot be resolved exactly as Git would.
 */
async function readConfigIdentity(files: readonly string[], home: string | null, cache: ConfigFileCache): Promise<string | null> {
  const seen = new Map<string, string>();
  let pending = [...files];
  while (pending.length > 0) {
    const batch = [...new Set(pending)].filter((file) => !seen.has(file));
    if (seen.size + batch.length > CONFIG_MAX_FILES) return null;
    const results = await Promise.all(batch.map(async (file) => {
      const stamp = await readStamp(file);
      if (stamp === null || stamp.startsWith("folder:")) return null;
      const includes = stamp === "missing" ? [] : await cache.readIncludes(file, stamp);
      return includes && { file, stamp, targets: includes.map((include) => resolveIncludePath(include, file, home)) };
    }));
    pending = [];
    for (const result of results) {
      if (result === null) return null;
      seen.set(result.file, result.stamp);
      for (const target of result.targets) {
        if (target === null) return null;
        pending.push(target);
      }
    }
  }
  return JSON.stringify([...seen]);
}

/**
 * Lists the value of every `path` key in a file that has an include section.
 * Keys of other sections may be listed too, which only tracks an extra file.
 * Returns null for a value this parser does not fully understand.
 */
export function parseConfigIncludePaths(latin1Text: string): string[] | null {
  if (!/\[include/iu.test(latin1Text)) return [];
  const result: string[] = [];
  const keys = /(?<![\w.-])path[ \t]*=[ \t]*/giu;
  while (keys.exec(latin1Text)) {
    let value = "";
    let kept = 0;
    let quoted = false;
    let index = keys.lastIndex;
    for (; index < latin1Text.length; index += 1) {
      const char = latin1Text[index]!;
      if (char === "\n" || (char === "\r" && latin1Text[index + 1] === "\n")) break;
      if (!quoted && (char === "#" || char === ";")) break;
      if (char === "\"") {
        quoted = !quoted;
        continue;
      }
      if (char === "\\") {
        index += 1;
        const escaped = latin1Text[index];
        if (escaped !== "\\" && escaped !== "\"") return null;
        value += escaped;
      } else {
        value += char;
        if (!quoted && /\s/u.test(char)) continue;
      }
      kept = value.length;
    }
    if (quoted) return null;
    result.push(Buffer.from(value.slice(0, kept), "latin1").toString("utf8"));
  }
  return result;
}

function resolveIncludePath(include: string, fromFile: string, home: string | null): string | null {
  // `~user`, `%(prefix)`, and `:(optional)` need Git to expand them.
  if (!include || /^(?:%\(|:\()/u.test(include) || include.includes("\uFFFD")) return null;
  if (include.startsWith("~")) {
    return home !== null && include.startsWith("~/") ? path.join(home, include.slice(2)) : null;
  }
  return path.isAbsolute(include) ? path.normalize(include) : path.join(path.dirname(fromFile), include);
}
