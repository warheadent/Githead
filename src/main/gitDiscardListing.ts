import { isPlainStagePath } from "./gitStagePlan";

/**
 * From this many files, a discard reads each Git listing once and filters it
 * here. Git compares every index entry with every path it is given, so passing
 * thousands of paths in batches scans the index again for each batch. Smaller
 * selections need so few batches that this would not save time.
 */
export const DISCARD_LISTING_MIN_PATHS = 500;

export interface GitRecordParser<T> {
  push(text: string): void;
  /** Null when the output ended inside a record. */
  finish(): T | null;
}

/**
 * True when every path can be compared with listed names exactly. A U+FFFD can
 * stand for bytes that were not UTF-8, so such a name may not be the real one.
 */
export function canMatchListedPaths(paths: readonly string[]): boolean {
  return paths.every((filePath) => isPlainStagePath(filePath) && !filePath.includes("\ufffd"));
}

/**
 * Splits streamed `-z` output into records. `diff --raw` prints a header and
 * then the path (`size` 2); the other listings print one token per file.
 */
export function createRecordParser<T>(size: 1 | 2, keep: (record: string, lastToken: string) => void, result: () => T): GitRecordParser<T> {
  let pending = "";
  let first: string | null = null;
  return {
    push(text) {
      const tokens = (pending + text).split("\0");
      pending = tokens.pop() ?? "";
      for (const token of tokens) {
        if (size === 2 && first === null) {
          first = token;
          continue;
        }
        keep(first === null ? token : `${first}\0${token}`, token);
        first = null;
      }
    },
    finish: () => pending || first !== null ? null : result()
  };
}
