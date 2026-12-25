import { isPlainStagePath } from "./gitStagePlan";

/**
 * Helpers for discarding many files. Git matches every index entry against
 * every pathspec, so commands that take thousands of paths grow with index
 * size times path count. From `DISCARD_BULK_MIN_PATHS` files, the discard
 * reads each listing once, filters it here, and looks files up directly.
 */

/** Below this many paths the pathspec commands cost about the same. */
export const DISCARD_BULK_MIN_PATHS = 100;

export interface DiscardIndexListing {
  /** `<mode> <oid> <stage>\t<path>` records, as `ls-files --stage` prints them. */
  records: string[];
  /** A selected path is, or contains, a submodule. */
  gitlink: boolean;
  /** Merged entries without skip-worktree or assume-unchanged flags, in index order. */
  plain: Set<string>;
}

export interface DiscardDiffListing {
  /** `<raw header>\0<path>` records, as `diff --raw -z` prints them. */
  records: string[];
  /** The status letter of each changed path. */
  statuses: Map<string, string>;
}

export interface DiscardListing {
  index: DiscardIndexListing;
  diff: DiscardDiffListing;
}

export interface BulkDiscardPlan {
  /** Files written by `checkout-index`, which looks each path up in the index. May be empty. */
  direct: string[];
  /** Files written by the closing `git restore`; never empty. */
  restore: string[];
}

export interface GitRecordParser<T> {
  push(text: string): void;
  /** Null when the output ended inside a record. */
  finish(): T | null;
}

/**
 * True when every path can be compared with listed names exactly. A U+FFFD can
 * stand for bytes that were not UTF-8, so such a name may not be the real one.
 */
export function canMatchDiscardPaths(paths: readonly string[]): boolean {
  return paths.every((filePath) => isPlainStagePath(filePath) && !filePath.includes("\ufffd"));
}

/** Matches like a literal pathspec: the path itself or anything beneath it. */
function isSelected(selected: ReadonlySet<string>, filePath: string): boolean {
  if (selected.has(filePath)) return true;
  for (let end = filePath.lastIndexOf("/"); end > 0; end = filePath.lastIndexOf("/", end - 1)) {
    if (selected.has(filePath.slice(0, end))) return true;
  }
  return false;
}

function createNulParser<T>(token: (text: string) => void, result: () => T | null): GitRecordParser<T> {
  let pending = "";
  return {
    push(text) {
      const tokens = (pending + text).split("\0");
      pending = tokens.pop() ?? "";
      for (const value of tokens) token(value);
    },
    finish() {
      return pending ? null : result();
    }
  };
}

/** Parses streamed `git ls-files -z --stage -v` output. */
export function createDiscardIndexParser(selected: ReadonlySet<string>): GitRecordParser<DiscardIndexListing> {
  const listing: DiscardIndexListing = { records: [], gitlink: false, plain: new Set() };
  return createNulParser((record) => {
    const filePath = record.slice(record.indexOf("\t") + 1);
    if (!isSelected(selected, filePath)) return;
    // `-v` puts a flag letter and a space before the `--stage` record.
    const entry = record.slice(2);
    listing.records.push(entry);
    if (entry.startsWith("160000 ")) listing.gitlink = true;
    else if (/^H [0-7]{6} [0-9a-f]+ 0\t/.test(record)) listing.plain.add(filePath);
  }, () => listing);
}

/** Parses streamed `--raw -z --no-renames` diff output: a header, then one path. */
export function createDiscardDiffParser(selected: ReadonlySet<string>): GitRecordParser<DiscardDiffListing> {
  const listing: DiscardDiffListing = { records: [], statuses: new Map() };
  let header: string | null = null;
  return createNulParser((token) => {
    if (header === null) {
      header = token;
      return;
    }
    if (isSelected(selected, token)) {
      listing.records.push(`${header}\0${token}`);
      listing.statuses.set(token, header.slice(header.lastIndexOf(" ") + 1));
    }
    header = null;
  }, () => header === null ? listing : null);
}

/** Joins the tokens of `--raw -z --no-renames` output into the records above. */
export function pairRawDiffRecords(tokens: readonly string[]): string[] {
  return tokens.flatMap((token, index) => index % 2 ? [] : [`${token}\0${tokens[index + 1] ?? ""}`]);
}

/** Collects the names in streamed `--name-only -z` output that are not selected. */
export function createUnselectedParser(selected: ReadonlySet<string>): GitRecordParser<string[]> {
  const names: string[] = [];
  return createNulParser((filePath) => {
    if (!isSelected(selected, filePath)) names.push(filePath);
  }, () => names);
}

/**
 * Whether `checkout-index --stdin` can replace `git restore`, from `git version`
 * output. Before Git 2.36 it overwrites a file that was just marked
 * skip-worktree, and before 2.30 it exits 0 even when it could not write a
 * file. An unknown version counts as old.
 */
export function canTrustCheckoutIndex(versionOutput: string): boolean {
  const match = /^git version (\d+)\.(\d+)/.exec(versionOutput);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 2 || (major === 2 && Number(match[2]) >= 36);
}

/** The settings that `git restore` checks before it writes and `checkout-index` does not read. */
export const RESTORE_ONLY_CONFIG_PATTERN = "^(submodule\\.recurse|checkout\\.guess|merge\\.conflictstyle)$";

/**
 * Whether those settings, from `git config -z --get-regexp` output, are known
 * to be valid. With an invalid one, `git restore` refuses before it changes a
 * file, so it must write the whole selection.
 */
export function areRestoreSettingsValid(output: string): boolean {
  return output.split("\0").slice(0, -1).every((entry) => {
    const newline = entry.indexOf("\n");
    if (newline < 0) return false;
    const value = entry.slice(newline + 1);
    return entry.slice(0, newline).toLowerCase() === "merge.conflictstyle"
      ? /^(?:merge|z?diff3)$/.test(value)
      : /^(?:true|false|yes|no|on|off|[01])$/i.test(value);
  });
}

/**
 * True when any path has a `filter` attribute, from `git check-attr -z --stdin
 * filter` output (`<path>\0filter\0<value>\0`). Null when the output is not
 * one record per path.
 */
export function parseHasFilters(output: string, paths: readonly string[]): boolean | null {
  const tokens = output.split("\0");
  if (tokens.length !== paths.length * 3 + 1) return null;
  let filters = false;
  for (const [index, filePath] of paths.entries()) {
    if (tokens[index * 3] !== filePath) return null;
    const value = tokens[index * 3 + 2];
    if (value !== "unspecified" && value !== "unset") filters = true;
  }
  return filters;
}

/**
 * Chooses the commands for a discard, or returns null when the selection still
 * needs the status check for untracked files and `git restore`'s own checks.
 *
 * `git restore` refuses the whole selection for one unmerged or unknown path,
 * and handles each kind of flagged entry its own way. So every path must be a
 * merged, unflagged index entry that Git reports as modified, deleted, or
 * type-changed. Such a path is tracked, which makes the status check redundant.
 * Intent-to-add files are excluded because Git reports them as added.
 *
 * `checkout-index` writes files with the same Git code as `git restore`, but
 * does not run the `post-checkout` hook. One file is therefore left for a
 * closing `git restore`, which runs the hook after all files are written.
 *
 * Without `direct`, one `git restore` writes the whole selection: for a Git
 * version whose `checkout-index` is not safe enough, for a setting that only
 * `git restore` rejects, and for filters. A long-running filter
 * such as Git LFS can batch its work only there, and a failing required filter
 * stops Git partway, which must leave the same files behind. So does a selection
 * with an attributes file, which changes how the files after it are written.
 */
export function planBulkDiscard(paths: readonly string[], listing: DiscardListing, direct: boolean): BulkDiscardPlan | null {
  const { index, diff } = listing;
  if (paths.length === 0 || index.plain.size !== paths.length) return null;
  for (const filePath of paths) {
    if (!index.plain.has(filePath) || !/^[MDT]$/.test(diff.statuses.get(filePath) ?? "")) return null;
  }
  if (!direct || paths.some((filePath) => /(?:^|\/)\.gitattributes$/i.test(filePath))) return { direct: [], restore: [...paths] };
  // Index order, in which `git restore` writes files.
  const ordered = [...index.plain];
  return { direct: ordered.slice(0, -1), restore: ordered.slice(-1) };
}
