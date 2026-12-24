import { createNulRecordStream } from "./gitStagePlan";

/**
 * Helpers that decide whether `git update-index -z --index-info` unstages a
 * path set exactly like `git --literal-pathspecs restore --staged`, or like
 * `git rm --cached -r` before the first commit.
 */

export interface UnstageEntry {
  mode: string;
  oid: string;
  /** An ordinary file or symlink: in the index, a single stage-0 entry without flags. */
  plain: boolean;
}

export interface UnstageListing {
  entries: Map<string, UnstageEntry>;
  /** A requested path is a directory here. Pathspecs match everything beneath it. */
  hasRequestedDirectory: boolean;
}

const FILE_MODES = new Set(["100644", "100755", "120000"]);
/** The empty blob in SHA-1 and SHA-256 repositories, which intent-to-add entries also record. */
const EMPTY_BLOBS = new Set([
  "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391",
  "473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813"
]);

/**
 * Parses streamed `git ls-files -z --stage -v` output
 * (`<tag> <mode> <oid> <stage>\t<path>`) or `git ls-tree -r -z` output
 * (`<mode> <type> <oid>\t<path>`), keeping only the requested paths.
 */
export function createUnstageParser(requested: ReadonlySet<string>): {
  push(text: string): void;
  finish(): UnstageListing;
} {
  const listing: UnstageListing = { entries: new Map(), hasRequestedDirectory: false };
  const stream = createNulRecordStream((token) => {
    const tab = token.indexOf("\t");
    if (tab < 0) return;
    const filePath = token.slice(tab + 1);
    for (let end = filePath.lastIndexOf("/"); end > 0 && !listing.hasRequestedDirectory; end = filePath.lastIndexOf("/", end - 1)) {
      listing.hasRequestedDirectory = requested.has(filePath.slice(0, end));
    }
    if (!requested.has(filePath)) return;
    const fields = token.slice(0, tab).split(" ");
    const fromIndex = fields.length === 4;
    const mode = fields[fromIndex ? 1 : 0] ?? "";
    const ordinary = fromIndex ? fields[0] === "H" && fields[3] === "0" : fields.length === 3 && fields[1] === "blob";
    listing.entries.set(filePath, {
      mode,
      oid: fields[2] ?? "",
      plain: ordinary && FILE_MODES.has(mode) && !listing.entries.has(filePath)
    });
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
 * Parses streamed `git diff-files --name-status -z` output. The result is
 * true when a requested file differs from the index. Files missing from the
 * worktree (`D`) do not count, as in `git rm --cached`.
 */
export function createLocalChangeParser(requested: ReadonlySet<string>): {
  push(text: string): void;
  finish(): boolean;
} {
  let status: string | null = null;
  let changed = false;
  const stream = createNulRecordStream((token) => {
    if (status === null) {
      status = token;
      return;
    }
    if (status !== "D" && requested.has(token)) changed = true;
    status = null;
  });
  return {
    push: stream.push,
    finish() {
      stream.finish();
      return changed;
    }
  };
}

/**
 * Builds `update-index -z --index-info` input that gives every path its entry
 * from `tree` (HEAD), or removes it when HEAD has none. Returns null when the
 * original command must run instead:
 *
 * - A path in neither listing, which Git reports as an error.
 * - A submodule, an unmerged entry, or a skip-worktree or assume-unchanged
 *   entry, which Git treats specially.
 * - A path that is a directory in the index or HEAD, such as a staged
 *   file/directory swap, because its pathspec covers everything beneath it.
 * - Nothing to change.
 *
 * An entry that already matches HEAD is left out, because rewriting it would
 * drop its stat data and make the next status hash the file again. `git
 * restore` keeps it too, unless it is an intent-to-add entry, which records
 * the empty blob; a match on that blob is left to `git restore`.
 */
export function planUnstageIndexInfo(paths: readonly string[], index: UnstageListing, tree: UnstageListing): string | null {
  if (index.hasRequestedDirectory || tree.hasRequestedDirectory) return null;
  const records: string[] = [];
  for (const filePath of paths) {
    const staged = index.entries.get(filePath);
    const committed = tree.entries.get(filePath);
    if ((staged && !staged.plain) || (committed && !committed.plain)) return null;
    if (committed) {
      if (staged && staged.mode === committed.mode && staged.oid === committed.oid) {
        if (EMPTY_BLOBS.has(staged.oid)) return null;
        continue;
      }
      records.push(`${committed.mode} ${committed.oid}\t${filePath}\0`);
    } else if (staged) {
      // Mode 0 removes the entry. The null object ID has the repository's hash length.
      records.push(`0 ${"0".repeat(staged.oid.length)}\t${filePath}\0`);
    } else {
      return null;
    }
  }
  return records.length > 0 ? records.join("") : null;
}
