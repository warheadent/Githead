/**
 * Helpers that decide whether `git update-index --add --remove -z --stdin`
 * stages a path set exactly like `git --literal-pathspecs add`. update-index
 * looks each path up directly, while `git add` matches every index entry
 * against every pathspec, which grows with index size times path count.
 */

export interface StageIndexEntry {
  /** At least one stage records a submodule commit (mode 160000). */
  gitlink: boolean;
  /**
   * A single merged (stage 0) entry with the ordinary `ls-files -v` tag `H`.
   * Skip-worktree (`S`) and assume-unchanged (lowercase) entries make
   * update-index diverge from `git add`. So do unmerged entries: with
   * core.fileMode or core.symlinks off, `git add` takes the executable bit
   * and symlink type from the stage-2 entry (`index_name_pos_also_unmerged`).
   * update-index looks up stage 0 only and records a plain file.
   */
  plain: boolean;
}

export interface StageWorktreeListing {
  /** Requested paths that Git lists as untracked, non-ignored files. */
  addable: Set<string>;
  /**
   * Requested paths that are, or contain, a directory or nested repository on
   * disk. `git add` expands them, while update-index would record a deletion.
   */
  shadowed: Set<string>;
}

/** Splits streamed NUL-terminated output into records. */
export function createNulRecordStream(record: (token: string) => void): { push(text: string): void; finish(): void } {
  let pending = "";
  return {
    push(text) {
      const tokens = (pending + text).split("\0");
      pending = tokens.pop() ?? "";
      for (const token of tokens) if (token) record(token);
    },
    finish() {
      if (pending) record(pending);
      pending = "";
    }
  };
}

/**
 * Parses streamed `git ls-files -z --stage -v` output, keeping only the
 * requested paths. Records look like `<tag> <mode> <oid> <stage>\t<path>`.
 * An unexpected record shape marks the entry as not plain so callers fall
 * back to `git add`.
 */
export function createStageIndexParser(requested: ReadonlySet<string>): {
  push(text: string): void;
  finish(): Map<string, StageIndexEntry>;
} {
  const entries = new Map<string, StageIndexEntry>();
  const stream = createNulRecordStream((token) => {
    const tab = token.indexOf("\t");
    if (tab < 0) return;
    const filePath = token.slice(tab + 1);
    if (!requested.has(filePath)) return;
    const [tag = "", mode = "", , stage = ""] = token.slice(0, tab).split(" ");
    const known = /^[0-7]{6}$/.test(mode) && /^[0-3]$/.test(stage);
    const previous = entries.get(filePath);
    entries.set(filePath, {
      gitlink: (previous?.gitlink ?? false) || mode === "160000",
      plain: previous === undefined && known && tag === "H" && stage === "0"
    });
  });
  return {
    push: stream.push,
    finish() {
      stream.finish();
      return entries;
    }
  };
}

/**
 * Parses streamed `git ls-files -z -t --others --killed --exclude-standard`
 * output. `?` records are untracked, non-ignored files, with nested
 * repositories listed as `dir/`. `K` records are untracked entries where a
 * tracked path expects a file, such as a nested repository that replaced a
 * tracked file. Any record at or beneath a requested path shadows it.
 */
export function createStageWorktreeParser(requested: ReadonlySet<string>): {
  push(text: string): void;
  finish(): StageWorktreeListing;
} {
  const listing: StageWorktreeListing = { addable: new Set(), shadowed: new Set() };
  const stream = createNulRecordStream((token) => {
    const tag = token.slice(0, 2);
    const record = token.slice(2);
    const isDirectory = record.endsWith("/");
    const filePath = isDirectory ? record.slice(0, -1) : record;
    if (tag === "? " && !isDirectory) {
      if (requested.has(filePath)) listing.addable.add(filePath);
    } else if (requested.has(filePath)) {
      listing.shadowed.add(filePath);
    }
    for (let end = filePath.lastIndexOf("/"); end > 0; end = filePath.lastIndexOf("/", end - 1)) {
      const directory = filePath.slice(0, end);
      if (requested.has(directory)) listing.shadowed.add(directory);
    }
  });
  return {
    push: stream.push,
    finish() {
      stream.finish();
      return listing;
    }
  };
}

/** Code points that HFS+ ignores in file names (Git's `next_hfs_char`). */
const HFS_IGNORABLE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/gu;
/**
 * `.git` and its NTFS aliases (`git~1`, trailing dots or spaces, an alternate
 * data stream), plus `.gitmodules` and its NTFS short names (Git's
 * `is_ntfs_dotgit` and `is_ntfs_dot_generic` in path.c). The short names are
 * `gitmod~N`, or the 8.3 fall-back: a prefix of `gi7eba`, then `~`, a digit
 * from 1 to 9, and more digits, 8 characters in all (`gi7eb~10`,
 * `~1234567`). Git rejects the `.gitmodules` family only for symlinks;
 * matching every file type is a deliberate superset.
 */
const GIT_RESERVED_SEGMENT = new RegExp(`^(?:\\.git|git~\\d|\\.gitmodules|gitmod~\\d|${
  Array.from({ length: 7 }, (_value, length) => `${"gi7eba".slice(0, length)}~[1-9]\\d{${6 - length}}`).join("|")
})[. ]*(?::|$)`, "u");
/**
 * Git for Windows' `is_valid_win32_path` reserves COM1-COM9 and LPT0-LPT9.
 * Superscript digits, which Windows also reserves, are a deliberate superset.
 */
const WIN32_RESERVED_NAME = /^(?:aux|con|conin\$|conout\$|nul|prn|com[1-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]) *(?:[.:]|$)/iu;

/**
 * True for a normalized repository-relative path that Git's `verify_path`
 * accepts: no empty, `.` or `..` segments, no leading or trailing slash, and
 * no segment Git reserves. Backslashes and drive prefixes are rejected on
 * Windows, where Git treats them as separators; elsewhere they are ordinary
 * characters, but a backslash still starts a segment for the NTFS checks.
 * update-index prints
 * "Ignoring path" for a rejected path and still exits 0 after staging the
 * rest, while `git add` fails without staging anything, so every other path
 * goes through `git add`.
 *
 * The check is a conservative superset of `verify_path`. It applies the
 * core.protectNTFS rules (on by default everywhere) and the core.protectHFS
 * rules (on by default on macOS) on every platform. It applies the Windows
 * file name rules on Windows.
 */
export function isPlainStagePath(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  if (!filePath || filePath.includes("\0")) return false;
  if (platform === "win32" && (filePath.includes("\\") || /^[A-Za-z]:/.test(filePath))) return false;
  return filePath.split("/").every((segment) => {
    if (segment === "" || segment === "." || segment === "..") return false;
    const reserved = segment.split("\\").some((part) => GIT_RESERVED_SEGMENT.test(part.replace(HFS_IGNORABLE, "").toLowerCase()));
    return !reserved && (platform !== "win32" || isValidWin32Segment(segment));
  });
}

/** Mirrors Git for Windows' `is_valid_win32_path` for one path segment. */
function isValidWin32Segment(segment: string): boolean {
  // eslint-disable-next-line no-control-regex
  if (/[<>:"|?*\u0001-\u001f]/u.test(segment) || /[. ]$/u.test(segment)) return false;
  return !WIN32_RESERVED_NAME.test(segment);
}

/**
 * Pathspecs that bound the untracked walk for `paths`: the paths themselves
 * when there are at most `limit`, otherwise their parent directories,
 * coarsened to ancestors until at most `limit` remain. Each directory pathspec
 * covers its whole subtree, so selected paths, anything beneath them, and
 * nested repositories in their place are all still listed. An empty result
 * means the whole repository.
 */
export function stageWalkPathspecs(paths: readonly string[], limit: number): string[] {
  if (paths.length <= limit) return [...paths];
  const parent = (filePath: string): string => filePath.slice(0, Math.max(0, filePath.lastIndexOf("/")));
  let directories = new Set(paths.map(parent));
  for (;;) {
    if (directories.has("")) return [];
    // Drop directories already covered by an ancestor in the set.
    const covering = [...directories].filter((directory) => {
      for (let ancestor = parent(directory); ancestor; ancestor = parent(ancestor)) {
        if (directories.has(ancestor)) return false;
      }
      return true;
    });
    if (covering.length <= limit) return covering;
    directories = new Set(covering.map(parent));
  }
}
