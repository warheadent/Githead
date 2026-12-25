export type DiffRowKind =
  | "file"
  | "meta"
  | "hunk"
  | "add"
  | "delete"
  | "context"
  | "notice";

export interface DiffRow {
  kind: DiffRowKind;
  oldLine: number | null;
  newLine: number | null;
  marker: string;
  text: string;
  patchLine: string | null;
}

export type DiffRowGroupKind = "rows" | "hunk";

export interface DiffRowGroup {
  kind: DiffRowGroupKind;
  rows: DiffRow[];
  patch: string | null;
  /** File-level header lines (`diff --git`, `---`, `+++`) preceding this hunk, for on-demand patch building. */
  filePatchLines?: readonly string[] | undefined;
}

export interface GroupDiffRowsOptions {
  /**
   * When false, hunk groups omit the eagerly concatenated `patch` string and keep only
   * `filePatchLines` so callers can materialize patches on demand via `createHunkPatch`.
   * Defaults to true.
   */
  includePatches?: boolean | undefined;
}

interface HunkState {
  oldLine: number;
  newLine: number;
  /** Old-side and new-side lines that the hunk header says are still to come. */
  oldRemaining: number;
  newRemaining: number;
}

interface HunkHeader {
  oldLine: number;
  newLine: number;
  oldCount: number;
  newCount: number;
  suffix: string;
}

export interface DiffLineChangeCounts {
  additions: number;
  deletions: number;
}

/** `patchLine` is `line` with the carriage return that a CRLF file's content keeps in a patch. */
type DiffLineVisitor = (kind: DiffRowKind, line: string, oldLine: number | null, newLine: number | null, patchLine: string) => void;

export function parseUnifiedDiff(text: string, notices: string[] = []): DiffRow[] {
  const rows: DiffRow[] = [];

  classifyUnifiedDiffLines(text, (kind, line, oldLine, newLine, patchLine) => {
    if (kind === "add" || kind === "delete") {
      rows.push(createRow(kind, oldLine, newLine, kind === "add" ? "+" : "-", line.slice(1), patchLine));
    } else if (kind === "context") {
      rows.push(createRow(kind, oldLine, newLine, "", line.startsWith(" ") ? line.slice(1) : line, patchLine));
    } else {
      rows.push(createRow(kind, null, null, "", line, line));
    }
  });

  for (const notice of notices) {
    rows.push(createRow("notice", null, null, "", notice, null));
  }

  return rows;
}

/**
 * Counts the added and deleted lines of a unified diff with the same classification that
 * parseUnifiedDiff renders, so header stats and diff rows always agree.
 */
export function countDiffLineChanges(text: string): DiffLineChangeCounts {
  const counts: DiffLineChangeCounts = { additions: 0, deletions: 0 };

  classifyUnifiedDiffLines(text, (kind) => {
    if (kind === "add") counts.additions += 1;
    else if (kind === "delete") counts.deletions += 1;
  });

  return counts;
}

/**
 * Counts added and deleted lines from already-parsed diff groups so callers that also render
 * the groups do not scan the diff text a second time.
 */
export function countDiffGroupLineChanges(groups: readonly DiffRowGroup[]): DiffLineChangeCounts {
  const counts: DiffLineChangeCounts = { additions: 0, deletions: 0 };

  for (const group of groups) {
    for (const row of group.rows) {
      if (row.kind === "add") counts.additions += 1;
      else if (row.kind === "delete") counts.deletions += 1;
    }
  }

  return counts;
}

/**
 * The one hunk state machine for unified diffs. It tracks the line counts of the current hunk
 * header, so a `+++` or `---` line is file metadata outside a hunk or after the hunk's lines on
 * that side are used up, and an added or deleted content line (for example `--- note` from a
 * deleted `-- note` line) inside a hunk.
 */
function classifyUnifiedDiffLines(text: string, visit: DiffLineVisitor): void {
  let hunkState: HunkState | null = null;
  let start = 0;
  const length = text.length;

  while (start < length) {
    let end = text.indexOf("\n", start);
    const nextStart = end === -1 ? length : end + 1;
    if (end === -1) end = length;
    const hasCarriageReturn = end > start && text.charCodeAt(end - 1) === 13;
    const line = text.slice(start, hasCarriageReturn ? end - 1 : end);
    const patchLine = hasCarriageReturn ? text.slice(start, end) : line;
    start = nextStart;

    const hunk = parseHunkHeader(line);
    if (hunk) {
      hunkState = hunk;
      visit("hunk", line, null, null, line);
      continue;
    }

    if (line.startsWith("diff --git ")) {
      hunkState = null;
      visit("file", line, null, null, line);
      continue;
    }

    if (!hunkState || isFileHeaderLine(line, hunkState)) {
      visit("meta", line, null, null, line);
      continue;
    }

    if (line.startsWith("+")) {
      visit("add", line, null, hunkState.newLine, patchLine);
      hunkState.newLine += 1;
      hunkState.newRemaining -= 1;
      continue;
    }

    if (line.startsWith("-")) {
      visit("delete", line, hunkState.oldLine, null, patchLine);
      hunkState.oldLine += 1;
      hunkState.oldRemaining -= 1;
      continue;
    }

    if (line.startsWith("\\")) {
      visit("notice", line, null, null, line);
      continue;
    }

    visit("context", line, hunkState.oldLine, hunkState.newLine, patchLine);
    hunkState.oldLine += 1;
    hunkState.newLine += 1;
    hunkState.oldRemaining -= 1;
    hunkState.newRemaining -= 1;
  }
}

function isFileHeaderLine(line: string, hunk: HunkState): boolean {
  if (line.startsWith("+++")) return hunk.newRemaining <= 0;
  if (line.startsWith("---")) return hunk.oldRemaining <= 0;
  return false;
}

export function groupDiffRowsByHunk(rows: DiffRow[], options?: GroupDiffRowsOptions): DiffRowGroup[] {
  const includePatches = options?.includePatches ?? true;
  const groups: DiffRowGroup[] = [];
  let currentRows: DiffRowGroup | null = null;
  let currentHunk: DiffRowGroup | null = null;
  let currentPatchLines: string[] | null = null;
  let filePatchLines: string[] = [];
  let sharedFilePatchLines: readonly string[] | undefined;

  const finalizeCurrentHunk = (): void => {
    if (currentHunk && currentPatchLines) {
      currentHunk.patch = createPatch(currentPatchLines);
    }
    currentHunk = null;
    currentPatchLines = null;
  };

  for (const row of rows) {
    if (row.kind === "file") {
      filePatchLines = row.patchLine ? [row.patchLine] : [];
      sharedFilePatchLines = undefined;
    } else if (!currentHunk && row.kind === "meta" && row.patchLine) {
      filePatchLines.push(row.patchLine);
      sharedFilePatchLines = undefined;
    }

    if (row.kind === "hunk") {
      finalizeCurrentHunk();
      if (filePatchLines.length > 0) {
        sharedFilePatchLines ??= filePatchLines.slice();
      }
      if (includePatches) {
        currentPatchLines = filePatchLines.slice();
        if (row.patchLine) currentPatchLines.push(row.patchLine);
      }
      currentHunk = {
        kind: "hunk",
        rows: [row],
        patch: null,
        ...(sharedFilePatchLines ? { filePatchLines: sharedFilePatchLines } : {})
      };
      currentRows = null;
      groups.push(currentHunk);
      continue;
    }

    if (currentHunk && isHunkContentRow(row)) {
      currentHunk.rows.push(row);
      if (currentPatchLines && row.patchLine) {
        currentPatchLines.push(row.patchLine);
      }
      continue;
    }

    finalizeCurrentHunk();

    if (!currentRows) {
      currentRows = {
        kind: "rows",
        rows: [],
        patch: null
      };
      groups.push(currentRows);
    }

    currentRows.rows.push(row);
  }

  finalizeCurrentHunk();

  return groups;
}

/** Reports whether a parsed hunk group has enough patch metadata to produce a Git patch. */
export function hasHunkPatch(group: DiffRowGroup): boolean {
  if (group.kind !== "hunk") return false;
  if (group.patch) return true;
  if (group.filePatchLines && group.filePatchLines.length > 0) return true;
  for (const row of group.rows) {
    if (row.patchLine) return true;
  }
  return false;
}

/** Builds a full hunk patch on demand when `group.patch` was not eagerly materialized. */
export function createHunkPatch(group: DiffRowGroup): string | null {
  if (group.kind !== "hunk") return null;
  if (group.patch) return group.patch;
  const lines: string[] = [];
  if (group.filePatchLines) {
    for (const line of group.filePatchLines) {
      lines.push(line);
    }
  }
  for (const row of group.rows) {
    if (row.patchLine) {
      lines.push(row.patchLine);
    }
  }
  return createPatch(lines);
}

/**
 * Builds a valid patch containing one changed line from a parsed hunk. It
 * recalculates the hunk ranges and preserves enough context for Git to move
 * only the requested line between the working tree and the index.
 */
export function createLinePatch(
  group: DiffRowGroup,
  selectedRowIndex: number,
  side: "staged" | "unstaged" = "unstaged"
): string | null {
  const hunkRow = group.kind === "hunk" ? group.rows[0] : undefined;
  const selectedRow = group.rows[selectedRowIndex];
  const header = hunkRow?.patchLine ? parseHunkHeaderDetails(hunkRow.patchLine) : null;

  if (
    !hasHunkPatch(group)
    || !hunkRow?.patchLine
    || !header
    || !selectedRow
    || (selectedRow.kind !== "add" && selectedRow.kind !== "delete")
  ) {
    return null;
  }

  let filePatchLines: readonly string[];
  if (group.filePatchLines) {
    filePatchLines = group.filePatchLines;
  } else if (group.patch) {
    const patchLines = splitDiffLines(group.patch);
    const hunkHeaderIndex = patchLines.indexOf(hunkRow.patchLine);
    if (hunkHeaderIndex < 0) return null;
    filePatchLines = patchLines.slice(0, hunkHeaderIndex);
  } else {
    filePatchLines = [];
  }
  const changedRowCount = group.rows.filter((row) => row.kind === "add" || row.kind === "delete").length;
  const isPartialFileChange = changedRowCount > 1;
  const isNewFile = filePatchLines.some((line) => line === "--- /dev/null" || line.startsWith("new file mode "));
  const isDeletedFile = filePatchLines.some((line) => line === "+++ /dev/null" || line.startsWith("deleted file mode "));
  const normalizeNewFile = isPartialFileChange && isNewFile && side === "staged";
  const normalizeDeletedFile = isPartialFileChange && isDeletedFile && side === "unstaged";
  const preserveOneDeletedLine = isPartialFileChange && isDeletedFile && side === "staged";

  const contentLines: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  let previousLineIncluded = false;

  for (let rowIndex = 1; rowIndex < group.rows.length; rowIndex += 1) {
    const row = group.rows[rowIndex]!;

    if (row.kind === "add") {
      const isSelected = rowIndex === selectedRowIndex;
      if (isSelected) {
        if (row.patchLine) contentLines.push(row.patchLine);
        newCount += 1;
      } else if (normalizeNewFile) {
        contentLines.push(asContextLine(row));
        oldCount += 1;
        newCount += 1;
      }
      previousLineIncluded = isSelected || normalizeNewFile;
      continue;
    }

    if (row.kind === "delete") {
      if (rowIndex === selectedRowIndex) {
        if (row.patchLine) contentLines.push(row.patchLine);
        oldCount += 1;
      } else if (!preserveOneDeletedLine) {
        contentLines.push(asContextLine(row));
        oldCount += 1;
        newCount += 1;
      }
      previousLineIncluded = rowIndex === selectedRowIndex || !preserveOneDeletedLine;
      continue;
    }

    if (row.kind === "context") {
      if (row.patchLine) contentLines.push(row.patchLine);
      oldCount += 1;
      newCount += 1;
      previousLineIncluded = true;
      continue;
    }

    if (row.kind === "notice" && row.patchLine && previousLineIncluded) {
      contentLines.push(row.patchLine);
    }
  }

  const oldStart = normalizeNewFile ? header.newLine : preserveOneDeletedLine ? 1 : header.oldLine;
  const newStart = normalizeDeletedFile ? header.oldLine : preserveOneDeletedLine ? 0 : header.newLine;
  const normalizedFilePatchLines = normalizeNewFile
    ? normalizeWholeFileHeaders(filePatchLines, "new")
    : normalizeDeletedFile
      ? normalizeWholeFileHeaders(filePatchLines, "deleted")
      : filePatchLines;
  const partialHeader = `@@ -${formatHunkRange(oldStart, oldCount)} +${formatHunkRange(newStart, newCount)} @@${header.suffix}`;
  return createPatch([
    ...normalizedFilePatchLines,
    partialHeader,
    ...contentLines
  ]);
}

/** Turns an unselected added or deleted row into context, keeping its original line ending. */
function asContextLine(row: DiffRow): string {
  return ` ${row.patchLine ? row.patchLine.slice(1) : row.text}`;
}

export function isTechnicalFileHeader(row: DiffRow): boolean {
  if (row.kind === "file") {
    return true;
  }

  return row.kind === "meta" && /^(?:index |new file mode |deleted file mode |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |copy from |copy to |--- |\+\+\+ )/.test(row.text);
}

function splitDiffLines(text: string): string[] {
  const lines = text.includes("\r") ? text.split(/\r?\n/) : text.split("\n");

  if (lines[lines.length - 1] === "") {
    lines.pop();
  }

  return lines;
}

function parseHunkHeader(line: string): HunkState | null {
  const header = line.startsWith("@@ ") ? parseHunkHeaderDetails(line) : null;

  return header
    ? { oldLine: header.oldLine, newLine: header.newLine, oldRemaining: header.oldCount, newRemaining: header.newCount }
    : null;
}

function parseHunkHeaderDetails(line: string): HunkHeader | null {
  const match = /^@@ -(?<oldStart>\d+)(?:,(?<oldCount>\d+))? \+(?<newStart>\d+)(?:,(?<newCount>\d+))? @@(?<suffix>.*)$/.exec(line);
  const oldStart = Number(match?.groups?.oldStart);
  const newStart = Number(match?.groups?.newStart);

  if (!Number.isInteger(oldStart) || !Number.isInteger(newStart)) {
    return null;
  }

  return {
    oldLine: oldStart,
    newLine: newStart,
    // A range without a count covers one line.
    oldCount: Number(match?.groups?.oldCount ?? 1),
    newCount: Number(match?.groups?.newCount ?? 1),
    suffix: match?.groups?.suffix ?? ""
  };
}

function formatHunkRange(start: number, count: number): string {
  return count === 1 ? String(start) : `${start},${count}`;
}

function normalizeWholeFileHeaders(lines: readonly string[], kind: "new" | "deleted"): string[] {
  const pathHeader = lines.find((line) => line.startsWith(kind === "new" ? "+++ " : "--- "));
  const replacement = pathHeader
    ? `${kind === "new" ? "---" : "+++"} ${swapPatchPathPrefix(pathHeader.slice(4), kind === "new" ? "b" : "a")}`
    : null;

  return lines.flatMap((line) => {
    if (line.startsWith("new file mode ") || line.startsWith("deleted file mode ") || line.startsWith("index ")) {
      return [];
    }
    if (replacement && line === (kind === "new" ? "--- /dev/null" : "+++ /dev/null")) {
      return [replacement];
    }
    return [line];
  });
}

function swapPatchPathPrefix(value: string, prefix: "a" | "b"): string {
  const nextPrefix = prefix === "a" ? "b" : "a";
  if (value.startsWith(`${prefix}/`)) return `${nextPrefix}/${value.slice(2)}`;
  if (value.startsWith(`"${prefix}/`)) return `"${nextPrefix}/${value.slice(3)}`;
  return value;
}

function isHunkContentRow(row: DiffRow): boolean {
  return row.kind === "add"
    || row.kind === "delete"
    || row.kind === "context"
    || row.kind === "notice";
}

function createRow(
  kind: DiffRowKind,
  oldLine: number | null,
  newLine: number | null,
  marker: string,
  text: string,
  patchLine: string | null
): DiffRow {
  return {
    kind,
    oldLine,
    newLine,
    marker,
    text,
    patchLine
  };
}

function createPatch(lines: string[]): string | null {
  return lines.length > 0 ? `${lines.join("\n")}\n` : null;
}
