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

export function canHighlightDiff(filePath: string): boolean {
  return detectDiffLanguage(filePath) !== null;
}

export function highlightDiffRows(filePath: string, rows: readonly DiffRow[]): HighlightedCode[] {
  const highlightedRows = rows.map(({ text }) => createPlainCode(text));
  const language = detectDiffLanguage(filePath);

  if (!language) {
    return highlightedRows;
  }

  let hasDelete = false;
  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    if (rows[rowIndex]!.kind === "delete") {
      hasDelete = true;
      break;
    }
  }

  // Old-side highlighting is only displayed on deleted rows. Context rows use
  // the new stream, so an addition-only hunk needs just one highlighting pass.
  if (hasDelete) {
    const oldRowIndexes = collectCodeRowIndexes(rows, "old");
    applyHighlightedLines(
      highlightedRows,
      rows,
      oldRowIndexes,
      highlightCodeLines(language, collectRowTexts(rows, oldRowIndexes)),
      true
    );
  }

  const newRowIndexes = collectCodeRowIndexes(rows, "new");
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

function collectCodeRowIndexes(rows: readonly DiffRow[], side: "old" | "new"): number[] {
  const indexes: number[] = [];
  const changeKind = side === "old" ? "delete" : "add";

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const kind = rows[rowIndex]!.kind;
    if (kind === "context" || kind === changeKind) {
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
