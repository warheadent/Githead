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
   * Every stage carries an ordinary `ls-files -v` tag: `H` (cached) or `M`
   * (unmerged). Skip-worktree (`S`) and assume-unchanged (lowercase) entries
   * make update-index diverge from `git add`.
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
function createNulRecordStream(record: (token: string) => void): { push(text: string): void; finish(): void } {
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
      plain: (previous?.plain ?? true) && known && (tag === "H" || tag === "M")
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

/**
 * True for a normalized repository-relative path: no empty, `.` or `..`
 * segments, no leading or trailing slash, no backslash, and no drive prefix.
 * Anything else may name a directory or resolve differently in Git, so it
 * goes through `git add`.
 */
export function isPlainStagePath(filePath: string): boolean {
  if (!filePath || filePath.includes("\\") || filePath.includes("\0") || /^[A-Za-z]:/.test(filePath)) return false;
  return filePath.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
