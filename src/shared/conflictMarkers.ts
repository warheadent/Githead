export type GitConflictMarkerKind = "current" | "base" | "separator" | "incoming";
export type GitConflictSection = "current" | "base" | "incoming";

export interface GitConflictLine {
  /** Set when the line is a conflict marker. */
  marker: GitConflictMarkerKind | null;
  /** The side of the open conflict that a line of content belongs to, or null outside a conflict. */
  section: GitConflictSection | null;
}

/** Classifies one line by its text alone. Use {@link scanGitConflictLines} to tell markers from ordinary text. */
export function getGitConflictMarkerKind(line: string): GitConflictMarkerKind | null {
  if (/^<{7,}(?: |$)/.test(line)) return "current";
  if (/^\|{7,}(?: |$)/.test(line)) return "base";
  if (/^={7,}(?: |$)/.test(line)) return "separator";
  if (/^>{7,}(?: |$)/.test(line)) return "incoming";
  return null;
}

/**
 * Finds the conflict markers in a file. An opening or closing marker always counts, also without its counterpart. A
 * base marker or separator counts only inside an open conflict and at that conflict's marker length, because the same
 * text outside a conflict is ordinary content, such as the underline of a Markdown heading.
 */
export function scanGitConflictLines(lines: readonly string[]): GitConflictLine[] {
  // A diff3 base can hold whole conflicts, which Git writes with longer markers.
  const open: Array<{ length: number; section: GitConflictSection }> = [];

  return lines.map((line) => {
    const kind = getGitConflictMarkerKind(line);
    const length = kind ? markerLength(line) : 0;

    if (kind === "current" || kind === "incoming") {
      // Both end every open conflict that is not around this one.
      while ((open.at(-1)?.length ?? 0) >= length) open.pop();
      if (kind === "current") open.push({ length, section: "current" });
      return { marker: kind, section: null };
    }
    const conflict = open.at(-1);
    if (conflict && length === conflict.length) {
      if (kind === "base" && conflict.section === "current") {
        conflict.section = "base";
        return { marker: kind, section: null };
      }
      if (kind === "separator" && conflict.section !== "incoming") {
        conflict.section = "incoming";
        return { marker: kind, section: null };
      }
    }
    return { marker: null, section: open[0]?.section ?? null };
  });
}

export function containsGitConflictMarkers(text: string): boolean {
  return scanGitConflictLines(text.split(/\r?\n/)).some((line) => line.marker !== null);
}

function markerLength(line: string): number {
  let length = 1;
  while (line[length] === line[0]) length += 1;
  return length;
}
