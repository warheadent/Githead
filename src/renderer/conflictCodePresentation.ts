import { getGitConflictMarkerKind } from "../shared/conflictMarkers";
import { highlightCode, type HighlightedCode } from "./syntaxHighlighter";

export type ConflictCodeLineKind = "context" | "delete" | "add" | "marker";
export type ConflictCodeTone = "current" | "incoming" | "result";

export interface ConflictCodeLine {
  number: number;
  kind: ConflictCodeLineKind;
  marker: "" | "-" | "+" | "!";
  highlighted: HighlightedCode;
}

const MAX_EXACT_DIFF_CELLS = 250_000;

export function createConflictCodeLines({
  filePath,
  baseText,
  text,
  tone,
  syntaxHighlight = true,
  changedLines,
  highlightedLines
}: {
  filePath: string;
  baseText: string | null;
  text: string;
  tone: ConflictCodeTone;
  syntaxHighlight?: boolean;
  /** Precomputed line change flags; avoids re-running O(M×N) LCS when already computed. */
  changedLines?: readonly boolean[];
  /** Precomputed syntax-highlighted lines; avoids re-running synchronous tokenization. */
  highlightedLines?: readonly HighlightedCode[];
}): ConflictCodeLine[] {
  const textLines = splitCodeLines(text);
  const resolvedHighlightedLines = highlightedLines ?? (syntaxHighlight
    ? highlightCode(filePath, text)
    : textLines.map((value): HighlightedCode => ({ kind: "plain", value })));
  const resolvedChangedLines = changedLines ?? classifyChangedLineList(
    baseText === null ? null : splitCodeLines(baseText),
    textLines
  );
  let conflictSection: "current" | "base" | "incoming" | null = null;

  return textLines.map((_, index) => {
    const markerKind = tone === "result" ? getGitConflictMarkerKind(textLines[index] ?? "") : null;

    if (markerKind) {
      if (markerKind === "current") conflictSection = "current";
      if (markerKind === "base") conflictSection = "base";
      if (markerKind === "separator") conflictSection = "incoming";
      const line = createLine(index, "marker", "!", resolvedHighlightedLines[index]);
      if (markerKind === "incoming") conflictSection = null;
      return line;
    }

    if (tone === "result" && conflictSection) {
      if (conflictSection === "current") return createLine(index, "delete", "-", resolvedHighlightedLines[index]);
      if (conflictSection === "incoming") return createLine(index, "add", "+", resolvedHighlightedLines[index]);
      return createLine(index, "marker", "!", resolvedHighlightedLines[index]);
    }

    if (!resolvedChangedLines[index]) return createLine(index, "context", "", resolvedHighlightedLines[index]);
    if (tone === "current") return createLine(index, "delete", "-", resolvedHighlightedLines[index]);
    return createLine(index, "add", "+", resolvedHighlightedLines[index]);
  });
}

export function classifyChangedLines(baseText: string | null, text: string): boolean[] {
  return classifyChangedLineList(
    baseText === null ? null : splitCodeLines(baseText),
    splitCodeLines(text)
  );
}

function classifyChangedLineList(baseLines: readonly string[] | null, lines: readonly string[]): boolean[] {
  if (baseLines === null) return lines.map(() => true);

  const changed = lines.map(() => true);
  let prefixLength = 0;

  while (
    prefixLength < baseLines.length
    && prefixLength < lines.length
    && baseLines[prefixLength] === lines[prefixLength]
  ) {
    changed[prefixLength] = false;
    prefixLength += 1;
  }

  let baseSuffix = baseLines.length - 1;
  let lineSuffix = lines.length - 1;
  while (
    baseSuffix >= prefixLength
    && lineSuffix >= prefixLength
    && baseLines[baseSuffix] === lines[lineSuffix]
  ) {
    changed[lineSuffix] = false;
    baseSuffix -= 1;
    lineSuffix -= 1;
  }

  const baseMiddle = baseLines.slice(prefixLength, baseSuffix + 1);
  const lineMiddle = lines.slice(prefixLength, lineSuffix + 1);

  if (baseMiddle.length === 0 || lineMiddle.length === 0) return changed;
  if (baseMiddle.length * lineMiddle.length > MAX_EXACT_DIFF_CELLS) return changed;

  const columnCount = lineMiddle.length + 1;
  const lengths = new Uint32Array((baseMiddle.length + 1) * columnCount);

  for (let baseIndex = baseMiddle.length - 1; baseIndex >= 0; baseIndex -= 1) {
    for (let lineIndex = lineMiddle.length - 1; lineIndex >= 0; lineIndex -= 1) {
      const cell = baseIndex * columnCount + lineIndex;
      lengths[cell] = baseMiddle[baseIndex] === lineMiddle[lineIndex]
        ? 1 + lengths[(baseIndex + 1) * columnCount + lineIndex + 1]!
        : Math.max(
          lengths[(baseIndex + 1) * columnCount + lineIndex]!,
          lengths[baseIndex * columnCount + lineIndex + 1]!
        );
    }
  }

  let baseIndex = 0;
  let lineIndex = 0;
  while (baseIndex < baseMiddle.length && lineIndex < lineMiddle.length) {
    if (baseMiddle[baseIndex] === lineMiddle[lineIndex]) {
      changed[prefixLength + lineIndex] = false;
      baseIndex += 1;
      lineIndex += 1;
    } else if (
      lengths[(baseIndex + 1) * columnCount + lineIndex]!
      >= lengths[baseIndex * columnCount + lineIndex + 1]!
    ) {
      baseIndex += 1;
    } else {
      lineIndex += 1;
    }
  }

  return changed;
}

function createLine(
  index: number,
  kind: ConflictCodeLineKind,
  marker: ConflictCodeLine["marker"],
  highlighted: HighlightedCode | undefined
): ConflictCodeLine {
  return {
    number: index + 1,
    kind,
    marker,
    highlighted: highlighted ?? { kind: "plain", value: "" }
  };
}

export function splitCodeLines(text: string): string[] {
  return text.split(/\r?\n/);
}
