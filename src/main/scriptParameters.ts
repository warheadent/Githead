import fs from "node:fs/promises";
import path from "node:path";
import type {
  GitActionInputDefinition,
  GitConfiguredAction,
  GitConfiguredActionInputType,
  GitConfiguredActionInputValue,
  GitConfiguredActionRunner,
  GitScriptActionResolution
} from "../shared/types";
import {
  getScriptInvocation,
  humanizeInputId,
  inferScriptRunner,
  isValidInputId,
  mergeScriptInputs,
  normalizeScriptPath,
  SCRIPT_RUNNER_LABELS
} from "../shared/scriptActions";

/** Parameter declarations sit near the top of a script; Githead reads no more than this to find them. */
const MAX_SCRIPT_READ_BYTES = 256 * 1024;
const MAX_CACHED_SCRIPTS = 256;

export interface DetectedScriptParameters {
  inputs: GitActionInputDefinition[];
  from: "param-block" | "annotations" | null;
}

interface CachedDetection {
  mtimeMs: number;
  size: number;
  result: DetectedScriptParameters;
}

const detectionCache = new Map<string, CachedDetection>();

/**
 * Resolves what a script action runs and which inputs it takes. Githead reads the script as text and never executes
 * it to inspect parameters.
 */
export async function resolveScriptAction(
  repoRoot: string,
  action: Pick<GitConfiguredAction, "script" | "runner" | "inputsMode" | "inputs">,
  platform: NodeJS.Platform = process.platform
): Promise<GitScriptActionResolution> {
  const normalized = normalizeScriptPath(action.script ?? "");
  const runner = action.runner ?? (normalized.path ? inferScriptRunner(normalized.path) : null);
  const resolution: GitScriptActionResolution = {
    runner,
    runnerInferred: !action.runner,
    invocation: runner && normalized.path ? getScriptInvocation(runner, normalized.path, platform) : [],
    inputs: [],
    detectedFrom: null,
    detectedCount: 0,
    error: ""
  };

  const located = normalized.error
    ? { error: normalized.error, filePath: "" }
    : await locateScript(repoRoot, normalized.path);
  let detected: DetectedScriptParameters = { inputs: [], from: null };
  if (!located.error && action.inputsMode !== "explicit") {
    detected = await readScriptParameters(located.filePath, runner);
  }

  const merged = mergeScriptInputs(detected.inputs, action.inputs ?? [], runner);
  resolution.inputs = merged.inputs;
  resolution.detectedFrom = detected.from;
  resolution.detectedCount = detected.inputs.length;
  resolution.error = located.error
    || (runner ? "" : `Githead cannot infer a runner for ${normalized.path}. Set runner to one of ${Object.keys(SCRIPT_RUNNER_LABELS).join(", ")}.`)
    || merged.error;
  return resolution;
}

async function locateScript(repoRoot: string, scriptPath: string): Promise<{ error: string; filePath: string }> {
  try {
    const realRoot = await fs.realpath(repoRoot);
    const realScript = await fs.realpath(path.resolve(realRoot, scriptPath));
    const relative = path.relative(realRoot, realScript);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      return { error: `Script ${scriptPath} resolves outside the repository.`, filePath: "" };
    }
    const stats = await fs.stat(realScript);
    if (!stats.isFile()) return { error: `Script ${scriptPath} is not a file.`, filePath: "" };
    return { error: "", filePath: realScript };
  } catch (error) {
    const code = error instanceof Error && "code" in error ? (error as NodeJS.ErrnoException).code : undefined;
    return {
      error: code === "ENOENT" || code === "ENOTDIR" ? `Script ${scriptPath} was not found.` : `Unable to read script ${scriptPath}.`,
      filePath: ""
    };
  }
}

/** Reads a script's declared parameters, reusing the last result while the file size and modification time match. */
export async function readScriptParameters(
  filePath: string,
  runner: GitConfiguredActionRunner | null
): Promise<DetectedScriptParameters> {
  let handle: fs.FileHandle | null = null;
  try {
    handle = await fs.open(filePath, "r");
    const stats = await handle.stat();
    const cacheKey = `${runner ?? ""}\0${filePath}`;
    const cached = detectionCache.get(cacheKey);
    if (cached && cached.mtimeMs === stats.mtimeMs && cached.size === stats.size) return cached.result;

    const buffer = Buffer.alloc(Math.min(stats.size, MAX_SCRIPT_READ_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const result = detectScriptParameters(buffer.subarray(0, bytesRead).toString("utf8"), runner);
    detectionCache.delete(cacheKey);
    detectionCache.set(cacheKey, { mtimeMs: stats.mtimeMs, size: stats.size, result });
    while (detectionCache.size > MAX_CACHED_SCRIPTS) {
      const oldest = detectionCache.keys().next().value as string | undefined;
      if (oldest === undefined) break;
      detectionCache.delete(oldest);
    }
    return result;
  } catch {
    return { inputs: [], from: null };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function clearScriptParameterCache(): void {
  detectionCache.clear();
}

/** Detects parameters from script text: a PowerShell `param(...)` block, or `@param` comment annotations. */
export function detectScriptParameters(text: string, runner: GitConfiguredActionRunner | null): DetectedScriptParameters {
  const source = text.replace(/^﻿/, "");
  if (runner === "powershell" || runner === "pwsh") {
    const inputs = parsePowerShellParameters(source);
    if (inputs) return { inputs, from: "param-block" };
  }
  const annotated = parseParameterAnnotations(source);
  return annotated.length > 0 ? { inputs: annotated, from: "annotations" } : { inputs: [], from: null };
}

// --- PowerShell -------------------------------------------------------------

interface CommentRange {
  start: number;
  end: number;
  text: string;
  block: boolean;
}

interface MaskedScript {
  /** The script with comment text blanked and string contents replaced, so structure can be scanned safely. */
  masked: string;
  /** The script with only comments blanked, for reading attribute and default text. */
  uncommented: string;
  comments: CommentRange[];
}

function maskPowerShell(text: string): MaskedScript {
  const masked = text.split("");
  const uncommented = text.split("");
  const comments: CommentRange[] = [];
  const blank = (start: number, end: number, keepUncommented: boolean): void => {
    for (let index = start; index < end; index += 1) {
      const char = text[index];
      if (char === "\n" || char === "\r") continue;
      masked[index] = keepUncommented ? "x" : " ";
      if (!keepUncommented) uncommented[index] = " ";
    }
  };

  let index = 0;
  while (index < text.length) {
    const char = text[index];
    const hereStringEnd = char === "@" ? findHereStringEnd(text, index) : null;
    if (char === "<" && text[index + 1] === "#") {
      const close = text.indexOf("#>", index + 2);
      const end = close < 0 ? text.length : close + 2;
      comments.push({ start: index, end, text: text.slice(index + 2, close < 0 ? text.length : close), block: true });
      blank(index, end, false);
      index = end;
    } else if (char === "#") {
      let end = text.indexOf("\n", index);
      if (end < 0) end = text.length;
      comments.push({ start: index, end, text: text.slice(index + 1, end).trim(), block: false });
      blank(index, end, false);
      index = end;
    } else if (hereStringEnd !== null) {
      blank(index, hereStringEnd, true);
      index = hereStringEnd;
    } else if (char === "'" || char === "\"") {
      let end = index + 1;
      while (end < text.length) {
        if (char === "\"" && text[end] === "`") {
          end += 2;
          continue;
        }
        if (text[end] === char) {
          if (text[end + 1] === char) {
            end += 2;
            continue;
          }
          break;
        }
        end += 1;
      }
      blank(index + 1, Math.min(end, text.length), true);
      index = end + 1;
    } else {
      index += 1;
    }
  }

  return { masked: masked.join(""), uncommented: uncommented.join(""), comments };
}

/** Returns the index after the here-string (`@"` or `@'`) that starts at `start`, or null when none does. */
function findHereStringEnd(text: string, start: number): number | null {
  const quote = text[start + 1];
  if (quote !== "\"" && quote !== "'") return null;
  // Only white space may follow the opening delimiter on its line.
  let headerEnd = start + 2;
  while (/[^\S\n]/.test(text[headerEnd] ?? "")) headerEnd += 1;
  if (text[headerEnd] !== "\n") return null;
  // The closing delimiter counts only at the start of a line; quotes elsewhere are plain text.
  const close = text.indexOf(`\n${quote}@`, headerEnd);
  return close < 0 ? text.length : close + 3;
}

const OPENERS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };

function findClose(masked: string, openIndex: number): number {
  const stack: string[] = [];
  for (let index = openIndex; index < masked.length; index += 1) {
    const char = masked[index] ?? "";
    const closer = OPENERS[char];
    if (closer) stack.push(closer);
    else if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return index;
    }
  }
  return -1;
}

function findTopLevelParamBlock(masked: string): { open: number; close: number } | null {
  let braceDepth = 0;
  const pattern = /[{}]|\bparam\s*\(/gi;
  for (let match = pattern.exec(masked); match; match = pattern.exec(masked)) {
    if (match[0] === "{") braceDepth += 1;
    else if (match[0] === "}") braceDepth = Math.max(0, braceDepth - 1);
    else if (braceDepth === 0 && !/[\w$-]/.test(masked[match.index - 1] ?? "")) {
      const open = match.index + match[0].length - 1;
      const close = findClose(masked, open);
      return close < 0 ? null : { open, close };
    }
  }
  return null;
}

function splitTopLevel(masked: string, start: number, end: number): { start: number; end: number }[] {
  const parts: { start: number; end: number }[] = [];
  let depth = 0;
  let partStart = start;
  for (let index = start; index < end; index += 1) {
    const char = masked[index] ?? "";
    if (OPENERS[char]) depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push({ start: partStart, end: index });
      partStart = index + 1;
    }
  }
  parts.push({ start: partStart, end });
  return parts;
}

/** Returns the parameters of a script-level `param(...)` block, or null when the script has none. */
export function parsePowerShellParameters(text: string): GitActionInputDefinition[] | null {
  const { masked, uncommented, comments } = maskPowerShell(text);
  const block = findTopLevelParamBlock(masked);
  if (!block) return null;

  const helpText = comments.filter((comment) => comment.block && comment.start < block.open).map((comment) => comment.text).join("\n");
  const help = parseCommentBasedHelp(helpText);
  const inputs: GitActionInputDefinition[] = [];
  const parts = splitTopLevel(masked, block.open + 1, block.close);
  let previous: GitActionInputDefinition | null = null;

  for (const part of parts) {
    const chunk = masked.slice(part.start, part.end);
    const nameMatch = findParameterName(chunk);
    const partComments = comments.filter((comment) => !comment.block && comment.start >= part.start && comment.start < part.end);
    const firstNewline = text.indexOf("\n", part.start);
    const trailingForPrevious = partComments.filter((comment) => firstNewline < 0 || comment.start < firstNewline);
    if (previous && !previous.description && trailingForPrevious.length > 0) {
      previous.description = trailingForPrevious.map((comment) => comment.text).join(" ");
    }
    if (!nameMatch) continue;

    const nameStart = part.start + nameMatch.index;
    const name = nameMatch.name;
    const attributeText = uncommented.slice(part.start, nameStart);
    const attributes = readAttributes(masked.slice(part.start, nameStart), attributeText);
    const afterName = uncommented.slice(nameStart + name.length + 1, part.end).trim();
    const defaultText = afterName.startsWith("=") ? afterName.slice(1).trim() : "";

    let type: GitConfiguredActionInputType = "string";
    let booleanStyle: GitActionInputDefinition["booleanStyle"] = "switch";
    let required = false;
    let helpMessage = "";
    let options: string[] = [];
    for (const attribute of attributes) {
      const lower = attribute.toLowerCase();
      if (lower.startsWith("parameter")) {
        required = /\bmandatory\b(?!\s*=\s*\$false)/i.test(attribute);
        helpMessage = readStringLiterals(/helpmessage\s*=\s*(['"][^'"]*['"])/i.exec(attribute)?.[1] ?? "")[0] ?? "";
      } else if (lower.startsWith("validateset")) {
        options = readStringLiterals(attribute);
      } else if (!attribute.includes("(")) {
        const typeName = lower.replace(/^system\./, "").replace(/\[\]$/, "");
        if (typeName === "switch" || typeName === "switchparameter" || typeName === "management.automation.switchparameter") {
          type = "boolean";
        } else if (typeName === "bool" || typeName === "boolean") {
          type = "boolean";
          booleanStyle = "colon";
        } else if (/^(?:u?int(?:16|32|64)?|long|ulong|short|ushort|byte|sbyte|double|float|single|decimal)$/.test(typeName)) {
          type = "number";
        }
      }
    }
    if (options.length > 0 && type !== "boolean") type = "choice";

    const leadingComments = partComments.filter((comment) => comment.start < nameStart && !trailingForPrevious.includes(comment));
    const trailingComments = partComments.filter((comment) => comment.start > nameStart);
    const description = help.get(name.toLowerCase())
      || helpMessage
      || [...leadingComments, ...trailingComments].map((comment) => comment.text).join(" ");

    const input: GitActionInputDefinition = {
      id: name,
      label: humanizeInputId(name),
      description,
      type,
      flag: `-${name}`,
      position: null,
      options,
      default: parsePowerShellDefault(defaultText, type),
      required: type === "boolean" ? false : required,
      prompt: true,
      booleanStyle,
      source: "detected"
    };
    inputs.push(input);
    previous = input;
  }

  return inputs;
}

function findParameterName(chunk: string): { index: number; name: string } | null {
  let depth = 0;
  for (let index = 0; index < chunk.length; index += 1) {
    const char = chunk[index] ?? "";
    if (OPENERS[char]) depth += 1;
    else if (char === ")" || char === "]" || char === "}") depth -= 1;
    else if (char === "$" && depth === 0) {
      const match = /^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(chunk.slice(index));
      if (match?.[1] && isValidInputId(match[1])) return { index, name: match[1] };
    }
  }
  return null;
}

function readAttributes(masked: string, original: string): string[] {
  const attributes: string[] = [];
  for (let index = 0; index < masked.length; index += 1) {
    if (masked[index] !== "[") continue;
    const close = findClose(masked, index);
    if (close < 0) break;
    attributes.push(original.slice(index + 1, close).trim());
    index = close;
  }
  return attributes;
}

function readStringLiterals(text: string): string[] {
  const values: string[] = [];
  const pattern = /'((?:[^']|'')*)'|"((?:[^"`]|`.)*)"/g;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    values.push(match[1] !== undefined ? match[1].replace(/''/g, "'") : (match[2] ?? "").replace(/`(.)/g, "$1"));
  }
  return values;
}

function parsePowerShellDefault(text: string, type: GitConfiguredActionInputType): GitConfiguredActionInputValue | null {
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === "$true" || lower === "$false") return type === "boolean" ? lower === "$true" : null;
  if (lower === "$null") return null;
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return type === "number" ? Number(text) : type === "boolean" ? null : text;
  const single = /^'((?:[^']|'')*)'$/.exec(text);
  if (single) return type === "boolean" || type === "number" ? null : (single[1] ?? "").replace(/''/g, "'");
  const double = /^"((?:[^"`$]|`.)*)"$/.exec(text);
  if (double) return type === "boolean" || type === "number" ? null : (double[1] ?? "").replace(/`(.)/g, "$1");
  return null;
}

function parseCommentBasedHelp(text: string): Map<string, string> {
  const help = new Map<string, string>();
  let current: string | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    if (current) help.set(current, lines.join(" ").replace(/\s+/g, " ").trim());
    current = null;
    lines = [];
  };
  for (const line of text.split(/\r?\n/)) {
    const keyword = /^\s*\.([A-Za-z]+)\s*(\S*)/.exec(line);
    if (keyword) {
      flush();
      if (keyword[1]?.toLowerCase() === "parameter" && keyword[2]) current = keyword[2].toLowerCase();
      continue;
    }
    if (current) lines.push(line.trim());
  }
  flush();
  return help;
}

// --- Comment annotations ----------------------------------------------------

const ANNOTATION_PATTERN = /^\s*(?:#+|\/\/+|\/?\*+|::|rem\s|--)\s*@param\s+(.*)$/i;

/**
 * Parses JSDoc-style annotations from comment lines in any script:
 *
 *   # @param {string} --from        Since tag (required flag)
 *   # @param {number} [--count=4]   Optional flag with a default
 *   # @param {patch|minor|major} [bump=patch]  Positional choice
 *   // @param {boolean} [--dry-run]  Presence switch
 *
 * A name with leading dashes or a slash is a flag; any other name is the next positional argument. Brackets make an
 * input optional and can carry a default.
 */
export function parseParameterAnnotations(text: string): GitActionInputDefinition[] {
  const inputs: GitActionInputDefinition[] = [];
  const seen = new Set<string>();
  let position = 0;
  for (const line of text.split(/\r?\n/)) {
    const body = ANNOTATION_PATTERN.exec(line)?.[1]?.replace(/\*\/\s*$/, "").trim();
    if (!body) continue;
    const match = /^(?:\{([^}]*)\}\s*)?(\[[^\]]*\]|\S+)\s*(.*)$/.exec(body);
    if (!match) continue;

    const typeText = (match[1] ?? "string").trim();
    const nameText = match[2] ?? "";
    const optional = nameText.startsWith("[") && nameText.endsWith("]");
    const [rawName = "", ...defaultParts] = (optional ? nameText.slice(1, -1) : nameText).split("=");
    const name = rawName.trim();
    const flagPrefix = /^(-{1,2}|\/)/.exec(name)?.[1] ?? "";
    const id = name.slice(flagPrefix.length);
    if (!isValidInputId(id) || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());

    const { type, options } = parseAnnotationType(typeText);
    const defaultText = defaultParts.length > 0 ? defaultParts.join("=").trim().replace(/^(["'])(.*)\1$/, "$2") : null;
    inputs.push({
      id,
      label: humanizeInputId(id),
      description: (match[3] ?? "").replace(/^-\s+/, "").trim(),
      type,
      flag: flagPrefix ? name : null,
      position: flagPrefix ? null : ++position,
      options,
      default: parseAnnotationDefault(defaultText, type),
      required: type === "boolean" ? false : !optional,
      prompt: true,
      booleanStyle: "switch",
      source: "detected"
    });
  }
  return inputs;
}

function parseAnnotationType(text: string): { type: GitConfiguredActionInputType; options: string[] } {
  const lower = text.toLowerCase();
  const choice = /^(?:choice|enum)\s*[:(]\s*(.*?)\)?$/i.exec(text)?.[1] ?? (text.includes("|") ? text : null);
  if (choice !== null) {
    const options = choice.split("|").map((option) => option.trim().replace(/^(["'])(.*)\1$/, "$2")).filter(Boolean);
    return options.length > 0 ? { type: "choice", options } : { type: "string", options: [] };
  }
  if (["number", "int", "integer", "float", "double"].includes(lower)) return { type: "number", options: [] };
  if (["boolean", "bool", "switch", "flag"].includes(lower)) return { type: "boolean", options: [] };
  return { type: "string", options: [] };
}

function parseAnnotationDefault(text: string | null, type: GitConfiguredActionInputType): GitConfiguredActionInputValue | null {
  if (text === null || text === "") return null;
  if (type === "boolean") return text === "true" ? true : text === "false" ? false : null;
  if (type === "number") return Number.isFinite(Number(text)) ? Number(text) : null;
  return text;
}
