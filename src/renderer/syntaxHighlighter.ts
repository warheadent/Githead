import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import cpp from "highlight.js/lib/languages/cpp";
import csharp from "highlight.js/lib/languages/csharp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import php from "highlight.js/lib/languages/php";
import powershell from "highlight.js/lib/languages/powershell";
import properties from "highlight.js/lib/languages/properties";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import type { DiffRow } from "./diffParser";

export interface HighlightedCode {
  kind: "highlighted" | "plain";
  value: string;
}

export const MAX_TOKENIZED_LINE_LENGTH = 1_000;
export const MAX_TOKENIZED_CODE_LENGTH = 200_000;
const SHARED_PREFIX_MIN_LINES = 16;

const LANGUAGE_BY_EXTENSION = new Map<string, string>([
  ["bash", "bash"],
  ["c", "cpp"],
  ["cc", "cpp"],
  ["conf", "ini"],
  ["cpp", "cpp"],
  ["cs", "csharp"],
  ["css", "css"],
  ["cxx", "cpp"],
  ["go", "go"],
  ["h", "cpp"],
  ["hpp", "cpp"],
  ["htm", "xml"],
  ["html", "xml"],
  ["ini", "ini"],
  ["java", "java"],
  ["js", "javascript"],
  ["json", "json"],
  ["jsx", "javascript"],
  ["ksh", "bash"],
  ["md", "markdown"],
  ["markdown", "markdown"],
  ["mjs", "javascript"],
  ["php", "php"],
  ["ps1", "powershell"],
  ["ps1xml", "powershell"],
  ["psd1", "powershell"],
  ["psm1", "powershell"],
  ["properties", "properties"],
  ["py", "python"],
  ["rb", "ruby"],
  ["rs", "rust"],
  ["sh", "bash"],
  ["sql", "sql"],
  ["toml", "ini"],
  ["ts", "typescript"],
  ["tsx", "typescript"],
  ["xml", "xml"],
  ["yaml", "yaml"],
  ["yml", "yaml"]
]);

const LANGUAGE_BY_FILENAME = new Map<string, string>([
  [".bashrc", "bash"],
  [".env", "properties"],
  [".gitconfig", "ini"],
  [".npmrc", "ini"],
  ["dockerfile", "shell"],
  ["makefile", "shell"]
]);

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("csharp", csharp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("ini", ini);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("php", php);
hljs.registerLanguage("powershell", powershell);
hljs.registerLanguage("properties", properties);
hljs.registerLanguage("python", python);
hljs.registerLanguage("ruby", ruby);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("shell", shell);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

export function detectDiffLanguage(filePath: string): string | null {
  const fileName = getFileName(filePath).toLowerCase();
  const fileNameMatch = LANGUAGE_BY_FILENAME.get(fileName);

  if (fileNameMatch) {
    return fileNameMatch;
  }

  if (fileName.endsWith(".d.ts")) {
    return "typescript";
  }

  const extension = fileName.includes(".") ? fileName.split(".").at(-1) ?? "" : "";
  return LANGUAGE_BY_EXTENSION.get(extension) ?? null;
}

export function canHighlightDiff(filePath: string, text: string): boolean {
  return text.length <= MAX_TOKENIZED_CODE_LENGTH && detectDiffLanguage(filePath) !== null;
}

export function estimateDiffRowsTokenizedLength(rows: readonly DiffRow[]): number {
  let firstChangeIndex = -1;
  let lastDeleteIndex = -1;
  let leadingContextLines = 0;
  let leadingContextChars = 0;
  let suffixOldChars = 0;
  let newChars = 0;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    const kind = row.kind;
    if (kind !== "context" && kind !== "add" && kind !== "delete") continue;

    const lineLength = row.text.length <= MAX_TOKENIZED_LINE_LENGTH ? row.text.length + 1 : 0;

    if (kind === "delete") {
      if (firstChangeIndex === -1) firstChangeIndex = rowIndex;
      lastDeleteIndex = rowIndex;
      suffixOldChars += lineLength;
    } else if (kind === "add") {
      if (firstChangeIndex === -1) firstChangeIndex = rowIndex;
      newChars += lineLength;
    } else {
      newChars += lineLength;
      if (firstChangeIndex === -1) {
        leadingContextLines += 1;
        leadingContextChars += lineLength;
      } else {
        suffixOldChars += lineLength;
      }
    }
  }

  if (lastDeleteIndex === -1) {
    return newChars;
  }

  // Subtract trailing context after lastDeleteIndex from suffixOldChars.
  for (let rowIndex = lastDeleteIndex + 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex]!;
    if (row.kind === "context" && row.text.length <= MAX_TOKENIZED_LINE_LENGTH) {
      suffixOldChars -= row.text.length + 1;
    }
  }

  // When a substantial leading context prefix exists, the shared-prefix fast path
  // tokenizes those context lines once instead of twice.
  if (leadingContextLines >= SHARED_PREFIX_MIN_LINES) {
    return newChars + suffixOldChars;
  }

  return newChars + leadingContextChars + suffixOldChars;
}

export function highlightDiffRows(
  filePath: string,
  rows: readonly DiffRow[],
  maxCodeLength = MAX_TOKENIZED_CODE_LENGTH
): HighlightedCode[] {
  const highlightedRows = rows.map(({ text }) => createPlainCode(text));
  const language = detectDiffLanguage(filePath);

  if (!language || maxCodeLength <= 0) {
    return highlightedRows;
  }

  let firstChangeIndex = -1;
  let lastDeleteIndex = -1;
  let hasAdd = false;

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const kind = rows[rowIndex]!.kind;
    if (kind === "delete") {
      if (firstChangeIndex === -1) firstChangeIndex = rowIndex;
      lastDeleteIndex = rowIndex;
    } else if (kind === "add") {
      if (firstChangeIndex === -1) firstChangeIndex = rowIndex;
      hasAdd = true;
    }
  }

  // Old-side highlighting is only displayed on deleted rows. Context rows use
  // the new stream, so an addition-only hunk needs just one highlighting pass.
  if (lastDeleteIndex === -1) {
    const newRowIndexes = collectCodeRowIndexes(rows, "new", 0, rows.length - 1);
    if (measureTokenizedLength(rows, newRowIndexes) > maxCodeLength) {
      return highlightedRows;
    }
    applyHighlightedLines(
      highlightedRows,
      rows,
      newRowIndexes,
      highlightCodeLines(language, collectRowTexts(rows, newRowIndexes)),
      false
    );
    return highlightedRows;
  }

  // When a hunk with deletions starts with many context lines, highlight the
  // shared leading context once and reuse it if the parser returns to root mode.
  const sharedPrefixIndexes = firstChangeIndex > 0
    ? collectContextRowIndexes(rows, 0, firstChangeIndex - 1)
    : [];

  if (sharedPrefixIndexes.length >= SHARED_PREFIX_MIN_LINES) {
    const suffixOldIndexes = collectCodeRowIndexes(rows, "old", firstChangeIndex, lastDeleteIndex);
    const suffixNewIndexes = hasAdd || lastDeleteIndex < rows.length - 1
      ? collectCodeRowIndexes(rows, "new", firstChangeIndex, rows.length - 1)
      : [];
    const totalSharedLength = measureTokenizedLength(rows, sharedPrefixIndexes)
      + measureTokenizedLength(rows, suffixOldIndexes)
      + measureTokenizedLength(rows, suffixNewIndexes);

    if (totalSharedLength > maxCodeLength) {
      return highlightedRows;
    }

    const prefixResult = highlightSharedPrefix(language, collectRowTexts(rows, sharedPrefixIndexes));
    if (prefixResult) {
      applyHighlightedLines(highlightedRows, rows, sharedPrefixIndexes, prefixResult.lines, false);
      if (prefixResult.atRootState) {
        applyHighlightedLines(
          highlightedRows,
          rows,
          suffixOldIndexes,
          highlightCodeLines(language, collectRowTexts(rows, suffixOldIndexes)),
          true
        );
        applyHighlightedLines(
          highlightedRows,
          rows,
          suffixNewIndexes,
          highlightCodeLines(language, collectRowTexts(rows, suffixNewIndexes)),
          false
        );
        return highlightedRows;
      }
    }
  }

  // Trailing context after the last deletion cannot affect any deleted line.
  const oldRowIndexes = collectCodeRowIndexes(rows, "old", 0, lastDeleteIndex);
  const newRowIndexes = collectCodeRowIndexes(rows, "new", 0, rows.length - 1);

  if (measureTokenizedLength(rows, oldRowIndexes) + measureTokenizedLength(rows, newRowIndexes) > maxCodeLength) {
    return highlightedRows;
  }

  applyHighlightedLines(
    highlightedRows,
    rows,
    oldRowIndexes,
    highlightCodeLines(language, collectRowTexts(rows, oldRowIndexes)),
    true
  );
  applyHighlightedLines(
    highlightedRows,
    rows,
    newRowIndexes,
    highlightCodeLines(language, collectRowTexts(rows, newRowIndexes)),
    false
  );

  return highlightedRows;
}

export function highlightCode(filePath: string, text: string): HighlightedCode[] {
  const lines = splitCodeLines(text);
  const language = detectDiffLanguage(filePath);

  if (!language || text.length > MAX_TOKENIZED_CODE_LENGTH) {
    return lines.map(createPlainCode);
  }

  return highlightCodeLines(language, lines) ?? lines.map(createPlainCode);
}

/** Highlight a fenced block using its declared language and the shared work limits. */
export function highlightMarkdownCode(language: string, text: string): HighlightedCode[] {
  const lines = splitCodeLines(text);
  const resolved = hljs.getLanguage(language) ? language : detectDiffLanguage(`code.${language}`);
  if (!resolved || text.length > MAX_TOKENIZED_CODE_LENGTH) return lines.map(createPlainCode);
  return highlightCodeLines(resolved, lines) ?? lines.map(createPlainCode);
}

function collectCodeRowIndexes(
  rows: readonly DiffRow[],
  side: "old" | "new",
  startIndex: number,
  endIndex: number
): number[] {
  const indexes: number[] = [];
  const changeKind = side === "old" ? "delete" : "add";

  for (let rowIndex = startIndex; rowIndex <= endIndex; rowIndex += 1) {
    const kind = rows[rowIndex]!.kind;
    if (kind === "context" || kind === changeKind) {
      indexes.push(rowIndex);
    }
  }

  return indexes;
}

function collectContextRowIndexes(rows: readonly DiffRow[], startIndex: number, endIndex: number): number[] {
  const indexes: number[] = [];

  for (let rowIndex = startIndex; rowIndex <= endIndex; rowIndex += 1) {
    if (rows[rowIndex]!.kind === "context") {
      indexes.push(rowIndex);
    }
  }

  return indexes;
}

function collectRowTexts(rows: readonly DiffRow[], indexes: readonly number[]): string[] {
  const texts: string[] = [];
  for (let i = 0; i < indexes.length; i += 1) {
    texts.push(rows[indexes[i]!]?.text ?? "");
  }
  return texts;
}

function measureTokenizedLength(rows: readonly DiffRow[], indexes: readonly number[]): number {
  let total = 0;
  for (let i = 0; i < indexes.length; i += 1) {
    const text = rows[indexes[i]!]!.text;
    if (text.length <= MAX_TOKENIZED_LINE_LENGTH) {
      total += text.length + 1;
    }
  }
  return total;
}

function applyHighlightedLines(
  target: HighlightedCode[],
  rows: readonly DiffRow[],
  indexes: readonly number[],
  lines: readonly HighlightedCode[] | null,
  deletesOnly: boolean
): void {
  if (!lines) return;
  for (let i = 0; i < indexes.length; i += 1) {
    const rowIndex = indexes[i]!;
    if (!deletesOnly || rows[rowIndex]?.kind === "delete") {
      const value = lines[i];
      if (value) target[rowIndex] = value;
    }
  }
}

function highlightSharedPrefix(
  language: string,
  lines: readonly string[]
): { lines: HighlightedCode[]; atRootState: boolean } | null {
  if (lines.length === 0) {
    return { lines: [], atRootState: true };
  }

  let hasOversizedLine = false;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i]?.length ?? 0) > MAX_TOKENIZED_LINE_LENGTH) {
      hasOversizedLine = true;
      break;
    }
  }
  if (!hasOversizedLine) {
    const lastLine = lines[lines.length - 1] ?? "";
    return highlightCodeSegmentWithRootCheck(language, lines, !lastLine.endsWith("\\"));
  }

  const highlightedLines = lines.map(createPlainCode);
  let segmentStart = 0;
  let atRootState = true;

  for (let lineIndex = 0; lineIndex <= lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const isEnd = lineIndex === lines.length;
    const isOversized = !isEnd && (line?.length ?? 0) > MAX_TOKENIZED_LINE_LENGTH;

    if (!isEnd && !isOversized) {
      continue;
    }

    if (segmentStart < lineIndex) {
      const segmentLines = lines.slice(segmentStart, lineIndex);
      if (isEnd) {
        const lastLine = segmentLines[segmentLines.length - 1] ?? "";
        const segment = highlightCodeSegmentWithRootCheck(language, segmentLines, !lastLine.endsWith("\\"));
        if (!segment) return null;
        for (let i = 0; i < segment.lines.length; i += 1) {
          highlightedLines[segmentStart + i] = segment.lines[i]!;
        }
        atRootState = segment.atRootState;
      } else {
        const segment = highlightCodeSegment(language, segmentLines);
        if (segment) {
          for (let i = 0; i < segment.length; i += 1) {
            highlightedLines[segmentStart + i] = segment[i]!;
          }
        }
        atRootState = true;
      }
    } else if (isOversized) {
      atRootState = true;
    }

    segmentStart = lineIndex + 1;
  }

  return { lines: highlightedLines, atRootState };
}

function highlightCodeSegmentWithRootCheck(
  language: string,
  lines: readonly string[],
  allowRootState: boolean
): { lines: HighlightedCode[]; atRootState: boolean } | null {
  try {
    const result = hljs.highlight(`${lines.join("\n")}\n`, {
      language,
      ignoreIllegals: true
    }) as { value: string; _top?: { parent?: unknown } | undefined };
    const lineHtml = splitHighlightedHtml(result.value, lines.length + 1);
    const trailingLine = lineHtml.pop();
    const atRootState = allowRootState
      && trailingLine === ""
      && result._top !== undefined
      && result._top !== null
      && result._top.parent === undefined;
    return {
      lines: lineHtml.map((value) => ({ kind: "highlighted", value })),
      atRootState
    };
  } catch {
    return null;
  }
}

function highlightCodeLines(language: string, lines: readonly string[]): HighlightedCode[] | null {
  if (lines.length === 0) {
    return [];
  }

  // Fast path: when no line exceeds MAX_TOKENIZED_LINE_LENGTH, highlight in one segment
  // without allocating fallback plain objects or slicing the array.
  let hasOversizedLine = false;
  for (let i = 0; i < lines.length; i += 1) {
    if ((lines[i]?.length ?? 0) > MAX_TOKENIZED_LINE_LENGTH) {
      hasOversizedLine = true;
      break;
    }
  }
  if (!hasOversizedLine) {
    return highlightCodeSegment(language, lines) ?? lines.map(createPlainCode);
  }

  const highlightedLines = lines.map(createPlainCode);
  let segmentStart = 0;

  for (let lineIndex = 0; lineIndex <= lines.length; lineIndex += 1) {
    const line = lines[lineIndex];
    const endsSegment = lineIndex === lines.length
      || (line?.length ?? 0) > MAX_TOKENIZED_LINE_LENGTH;

    if (!endsSegment) {
      continue;
    }

    if (segmentStart < lineIndex) {
      const segment = highlightCodeSegment(language, lines.slice(segmentStart, lineIndex));

      if (segment) {
        for (let segmentIndex = 0; segmentIndex < segment.length; segmentIndex += 1) {
          highlightedLines[segmentStart + segmentIndex] = segment[segmentIndex]!;
        }
      }
    }

    segmentStart = lineIndex + 1;
  }

  return highlightedLines;
}

function highlightCodeSegment(language: string, lines: readonly string[]): HighlightedCode[] | null {
  try {
    const html = hljs.highlight(lines.join("\n"), {
      language,
      ignoreIllegals: true
    }).value;
    const lineHtml = splitHighlightedHtml(html, lines.length);
    return lineHtml.map((value) => ({ kind: "highlighted", value }));
  } catch {
    return null;
  }
}

function splitHighlightedHtml(html: string, expectedLineCount: number): string[] {
  const lines = html.split("\n");
  if (lines.length !== expectedLineCount) {
    throw new Error("Highlight.js returned invalid line markup.");
  }

  const openSpans: string[] = [];

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex]!;
    const prefix = openSpans.length > 0 ? openSpans.join("") : "";
    let pos = line.indexOf("<");

    while (pos !== -1) {
      if (line.startsWith("</span>", pos)) {
        if (openSpans.length === 0) {
          throw new Error("Highlight.js returned unbalanced HTML.");
        }
        openSpans.pop();
        pos = line.indexOf("<", pos + 7);
      } else if (line.startsWith('<span class="', pos)) {
        const quoteEnd = line.indexOf('"', pos + 13);
        if (quoteEnd > pos + 13 && line.charCodeAt(quoteEnd + 1) === 62) {
          openSpans.push(line.slice(pos, quoteEnd + 2));
          pos = line.indexOf("<", quoteEnd + 2);
        } else {
          pos = line.indexOf("<", pos + 1);
        }
      } else {
        pos = line.indexOf("<", pos + 1);
      }
    }

    if (prefix.length > 0 || openSpans.length > 0) {
      lines[lineIndex] = `${prefix}${line}${"</span>".repeat(openSpans.length)}`;
    }
  }

  if (openSpans.length !== 0) {
    throw new Error("Highlight.js returned invalid line markup.");
  }

  return lines;
}

function createPlainCode(value: string): HighlightedCode {
  return {
    kind: "plain",
    value
  };
}

function splitCodeLines(text: string): string[] {
  return text.split(/\r?\n/);
}

function getFileName(filePath: string): string {
  return filePath.split(/[\\/]/).at(-1) ?? filePath;
}
