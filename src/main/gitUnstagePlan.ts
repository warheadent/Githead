import { createNulRecordStream } from "./gitStagePlan";

const FILE_MODES = new Set(["100644", "100755", "120000"]);

/**
 * Parses streamed `git diff-index --cached --raw -z --no-abbrev <head>` output
 * (`:<head mode> <index mode> <head oid> <index oid> <status>\0<path>\0`) into
 * one `git update-index -z --index-info` record per requested path. Each
 * record gives the path its entry from HEAD, or removes it when HEAD has none.
 *
 * The result is null when `git restore --staged` must do all the work: a
 * requested path has no ordinary staged file change (unchanged, unknown,
 * unmerged, or a submodule), or a staged change lies beneath it, because a
 * pathspec also covers everything beneath a directory.
 */
export function createUnstageParser(requested: ReadonlySet<string>): {
  push(text: string): void;
  finish(): Map<string, string> | null;
} {
  const records = new Map<string, string>();
  let supported = true;
  let change: string[] | null = null;
  const stream = createNulRecordStream((token) => {
    if (!change) {
      change = token.split(" ");
      return;
    }
    const [headMode = "", indexMode = "", headOid = "", , status = ""] = change;
    change = null;
    for (let end = token.lastIndexOf("/"); end > 0; end = token.lastIndexOf("/", end - 1)) {
      if (requested.has(token.slice(0, end))) supported = false;
    }
    if (!requested.has(token)) return;
    const mode = headMode.slice(1);
    const added = status === "A" && FILE_MODES.has(indexMode);
    const deleted = status === "D" && FILE_MODES.has(mode);
    const changed = (status === "M" || status === "T") && FILE_MODES.has(mode) && FILE_MODES.has(indexMode);
    if (!added && !deleted && !changed) supported = false;
    // Mode 0 removes the entry; HEAD's object ID is then all zeros.
    records.set(token, `${added ? "0" : mode} ${headOid}\t${token}\0`);
  });
  return {
    push: stream.push,
    finish() {
      stream.finish();
      return supported && records.size === requested.size ? records : null;
    }
  };
}
