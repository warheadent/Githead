import type {
  GitActionInputDefinition,
  GitConfiguredAction,
  GitConfiguredActionInput,
  GitConfiguredActionInputValue,
  GitConfiguredActionRunner
} from "./types";
import { GIT_CONFIGURED_ACTION_RUNNERS } from "./types";

export const SCRIPT_RUNNER_LABELS: Record<GitConfiguredActionRunner, string> = {
  powershell: "PowerShell",
  pwsh: "PowerShell 7",
  cmd: "cmd",
  bash: "bash",
  sh: "sh",
  node: "Node.js",
  python: "Python"
};

const RUNNERS_BY_EXTENSION: Record<string, GitConfiguredActionRunner> = {
  ".ps1": "powershell",
  ".sh": "bash",
  ".bash": "bash",
  ".cmd": "cmd",
  ".bat": "cmd",
  ".js": "node",
  ".mjs": "node",
  ".cjs": "node",
  ".py": "python"
};

/** Characters cmd.exe re-parses after Windows argument quoting. A value with one of them cannot be passed safely. */
const CMD_UNSAFE_VALUE = /["&|<>^%!\r\n]/;
const INPUT_ID_PATTERN = /^[A-Za-z_][A-Za-z0-9_-]*$/;
const INPUT_FLAG_PATTERN = /^(?:-{1,2}|\/)[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const MAX_INPUT_POSITION = 99;

export function isConfiguredActionRunner(value: unknown): value is GitConfiguredActionRunner {
  return typeof value === "string" && GIT_CONFIGURED_ACTION_RUNNERS.includes(value as GitConfiguredActionRunner);
}

export function isValidInputId(id: string): boolean {
  return INPUT_ID_PATTERN.test(id);
}

export function isValidInputFlag(flag: string): boolean {
  return INPUT_FLAG_PATTERN.test(flag);
}

export function isScriptAction(action: Pick<GitConfiguredAction, "script">): boolean {
  return action.script !== undefined;
}

/** Infers the runner from the script extension, or returns null for an extension Githead does not know. */
export function inferScriptRunner(script: string): GitConfiguredActionRunner | null {
  const match = /\.[^./\\]+$/.exec(script.trim().toLowerCase());
  return match ? RUNNERS_BY_EXTENSION[match[0]] ?? null : null;
}

/**
 * Normalizes a repo-relative script path to forward slashes without a leading `./`. Returns an error for an
 * absolute path, a path that leaves the repository, or a path Githead could mistake for a runner option.
 */
export function normalizeScriptPath(script: string): { path: string; error: string } {
  const trimmed = script.trim().replace(/\\/g, "/");
  if (!trimmed) return { path: "", error: "Script path is required." };
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("~")) {
    return { path: "", error: "Script path must be relative to the repository root." };
  }
  const segments: string[] = [];
  for (const segment of trimmed.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      if (segments.length === 0) return { path: "", error: "Script path must stay inside the repository." };
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return { path: "", error: "Script path is required." };
  if (segments[0]?.startsWith("-")) return { path: "", error: "Script path cannot start with \"-\"." };
  if (/[\0\r\n]/.test(trimmed)) return { path: "", error: "Script path contains an invalid character." };
  return { path: segments.join("/"), error: "" };
}

/** The program, fixed arguments and script path for a runner. Input arguments follow these tokens. */
export function getScriptInvocation(runner: GitConfiguredActionRunner, scriptPath: string, platform: string): string[] {
  const windows = platform === "win32";
  const nativePath = windows ? scriptPath.replace(/\//g, "\\") : scriptPath;
  switch (runner) {
    case "powershell":
    case "pwsh": {
      const executable = runner === "powershell" && windows ? "powershell.exe" : "pwsh";
      return [executable, "-NoLogo", "-NoProfile", ...(windows ? ["-ExecutionPolicy", "Bypass"] : []), "-File", nativePath];
    }
    case "cmd":
      return ["cmd.exe", "/d", "/c", nativePath];
    case "python":
      return [windows ? "python" : "python3", nativePath];
    default:
      return [runner, nativePath];
  }
}

/** The flag Githead writes for a config-only input that names neither `flag` nor `position`. */
export function getDefaultInputFlag(id: string, runner: GitConfiguredActionRunner | null): string {
  if (runner === "powershell" || runner === "pwsh") return `-${id}`;
  if (runner === "cmd") return `/${id}`;
  return `--${id}`;
}

/** Turns `dryRun`, `dry-run` or `DRY_RUN` into `Dry run`. */
export function humanizeInputId(id: string): string {
  const words = id
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[-_]+/g, " ")
    .trim()
    .toLowerCase();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : id;
}

export function getInputKey(id: string): string {
  return id.toLocaleLowerCase();
}

/**
 * Merges statically detected parameters with `[[actions.inputs]]` tables. A table with a detected parameter's id
 * overrides only the fields it sets; other tables add config-only inputs after the detected ones.
 */
export function mergeScriptInputs(
  detected: GitActionInputDefinition[],
  configured: GitConfiguredActionInput[],
  runner: GitConfiguredActionRunner | null
): { inputs: GitActionInputDefinition[]; error: string } {
  const inputs = detected.map((input) => ({ ...input, options: [...input.options] }));
  for (const override of configured) {
    const index = inputs.findIndex((input) => getInputKey(input.id) === getInputKey(override.id));
    const base = index >= 0 ? inputs[index] : undefined;
    const merged = base ? applyInputOverride(base, override) : createConfiguredInput(override, runner);
    if (index >= 0) inputs[index] = merged;
    else inputs.push(merged);
  }

  return { inputs, error: validateInputDefinitions(inputs) };
}

function applyInputOverride(base: GitActionInputDefinition, override: GitConfiguredActionInput): GitActionInputDefinition {
  const type = override.type ?? (override.options ? "choice" : base.type);
  return {
    ...base,
    ...(override.label !== undefined ? { label: override.label } : {}),
    ...(override.description !== undefined ? { description: override.description } : {}),
    type,
    ...(override.flag !== undefined ? { flag: override.flag, position: null } : {}),
    ...(override.position !== undefined ? { flag: null, position: override.position } : {}),
    options: override.options ? [...override.options] : type === "choice" ? base.options : [],
    ...(override.default !== undefined ? { default: override.default } : {}),
    ...(override.required !== undefined ? { required: override.required } : {}),
    ...(override.prompt !== undefined ? { prompt: override.prompt } : {}),
    source: "merged"
  };
}

function createConfiguredInput(input: GitConfiguredActionInput, runner: GitConfiguredActionRunner | null): GitActionInputDefinition {
  const type = input.type
    ?? (input.options ? "choice"
      : typeof input.default === "boolean" ? "boolean"
        : typeof input.default === "number" ? "number" : "string");
  return {
    id: input.id,
    label: input.label ?? humanizeInputId(input.id),
    description: input.description ?? "",
    type,
    flag: input.position !== undefined ? null : input.flag ?? getDefaultInputFlag(input.id, runner),
    position: input.position ?? null,
    options: input.options ? [...input.options] : [],
    default: input.default ?? null,
    required: input.required ?? false,
    prompt: input.prompt ?? true,
    booleanStyle: "switch",
    source: "config"
  };
}

function validateInputDefinitions(inputs: GitActionInputDefinition[]): string {
  const positions = new Set<number>();
  for (const input of inputs) {
    const name = `Input "${input.id}"`;
    if (input.type === "choice" && input.options.length === 0) return `${name} is a choice without options.`;
    if (input.position !== null) {
      if (positions.has(input.position)) return `${name} reuses position ${input.position}.`;
      positions.add(input.position);
    }
    if (input.default !== null) {
      const error = checkDefault(input);
      if (error) return `${name} ${error}`;
    }
    if (input.required && !input.prompt && input.default === null) {
      return `${name} is required, is not prompted, and has no default.`;
    }
  }
  return "";
}

function checkDefault(input: GitActionInputDefinition): string {
  const value = input.default;
  switch (input.type) {
    case "boolean":
      return typeof value === "boolean" ? "" : "has a default that is not true or false.";
    case "number":
      return Number.isFinite(typeof value === "number" ? value : Number(String(value).trim())) && String(value).trim() !== ""
        ? ""
        : "has a default that is not a number.";
    case "choice":
      return input.options.includes(String(value)) ? "" : "has a default that is not one of its options.";
    default:
      return typeof value === "boolean" ? "has a boolean default but is a string input." : "";
  }
}

export function getPromptedInputs(action: GitConfiguredAction): GitActionInputDefinition[] {
  return action.resolution?.inputs.filter((input) => input.prompt) ?? [];
}

/** True when clicking the action should ask for input values before it runs. */
export function needsInputPrompt(action: GitConfiguredAction): boolean {
  return isScriptAction(action) && getPromptedInputs(action).length > 0;
}

/** The value an input starts with in the prompt: its default, or an empty value of its type. */
export function getInitialInputValue(input: GitActionInputDefinition): GitConfiguredActionInputValue {
  if (input.default !== null) return input.default;
  if (input.type === "boolean") return false;
  if (input.type === "choice" && input.required) return input.options[0] ?? "";
  return "";
}

export interface ScriptInputArgumentsResult {
  args: string[];
  /** Validation errors by input id. */
  errors: Record<string, string>;
}

/**
 * Validates input values and builds the argument list that follows the script path. Prompted inputs take the
 * submitted value when one is present; every other input uses its default. Flag inputs come first, in definition
 * order, then positional inputs in position order. Values are separate argv entries and are never joined into a
 * command string.
 */
export function buildScriptInputArguments(
  inputs: GitActionInputDefinition[],
  submitted: Record<string, GitConfiguredActionInputValue> | undefined,
  runner: GitConfiguredActionRunner | null
): ScriptInputArgumentsResult {
  const flagged: string[] = [];
  const positional: { position: number; order: number; token: string }[] = [];
  const errors: Record<string, string> = {};

  for (const [order, input] of inputs.entries()) {
    const raw = input.prompt && submitted && Object.hasOwn(submitted, input.id) ? submitted[input.id] : input.default;
    const result = resolveInputToken(input, raw ?? null, runner);
    if ("error" in result) {
      errors[input.id] = result.error;
      continue;
    }
    if (result.tokens.length === 0) continue;
    if (input.position !== null) {
      positional.push({ position: input.position, order, token: result.tokens.join(" ") });
    } else {
      flagged.push(...result.tokens);
    }
  }

  positional.sort((left, right) => left.position - right.position || left.order - right.order);
  return { args: [...flagged, ...positional.map((entry) => entry.token)], errors };
}

function resolveInputToken(
  input: GitActionInputDefinition,
  raw: GitConfiguredActionInputValue | null,
  runner: GitConfiguredActionRunner | null
): { tokens: string[] } | { error: string } {
  if (input.type === "boolean") {
    const value = raw === true || raw === "true" ? true : raw === false || raw === "false" || raw === null || raw === "" ? false : null;
    if (value === null) return { error: `${input.label} must be true or false.` };
    if (input.flag === null) return { tokens: [String(value)] };
    if (input.booleanStyle === "colon") return raw === null ? { tokens: [] } : { tokens: [`${input.flag}:$${value}`] };
    return { tokens: value ? [input.flag] : [] };
  }

  const text = raw === null || typeof raw === "boolean" ? (typeof raw === "boolean" ? String(raw) : "") : String(raw);
  if (text.trim() === "") {
    return input.required ? { error: `${input.label} is required.` } : { tokens: [] };
  }

  let value = text;
  if (input.type === "number") {
    value = text.trim();
    if (!Number.isFinite(Number(value))) return { error: `${input.label} must be a number.` };
  } else if (input.type === "choice") {
    if (!input.options.includes(text)) return { error: `${input.label} must be one of ${input.options.join(", ")}.` };
  } else if (input.flag === null && text.startsWith("-")) {
    return { error: `${input.label} cannot start with "-" because the script would read it as an option.` };
  }

  if (value.includes("\0")) return { error: `${input.label} contains an invalid character.` };
  if (runner === "cmd" && CMD_UNSAFE_VALUE.test(value)) {
    return { error: `${input.label} cannot contain quotes, line breaks, or & | < > ^ % ! when the script runs in cmd.` };
  }

  return { tokens: input.flag === null ? [value] : [input.flag, value] };
}

/** Formats argv for display. Tokens with spaces or shell characters are quoted; the process gets the raw tokens. */
export function formatInvocation(tokens: string[]): string {
  return tokens.map(formatCommandArgument).join(" ");
}

export function formatCommandArgument(argument: string): string {
  return /^[A-Za-z0-9_./:=+\\-]+$/.test(argument) ? argument : JSON.stringify(argument);
}

/**
 * A stable serialization of everything that decides what an action runs, including the read-time script
 * resolution. The main process compares it with the action the renderer displayed before it runs anything.
 */
export function serializeConfiguredActionForComparison(action: GitConfiguredAction): string {
  return JSON.stringify([
    action.name.trim().toLocaleLowerCase(),
    action.description,
    action.command,
    action.script === undefined ? action.shell : null,
    Boolean(action.bindToPull),
    action.script ?? null,
    action.runner ?? null,
    action.inputsMode ?? null,
    (action.inputs ?? []).map(serializeConfiguredInput),
    action.resolution
      ? [
          action.resolution.runner,
          action.resolution.invocation,
          action.resolution.error,
          action.resolution.inputs.map((input) => [
            input.id, input.type, input.flag, input.position, input.options, input.default, input.required, input.prompt, input.booleanStyle
          ])
        ]
      : null
  ]);
}

export function serializeConfiguredInput(input: GitConfiguredActionInput): unknown[] {
  return [
    input.id,
    input.label ?? null,
    input.description ?? null,
    input.type ?? null,
    input.flag ?? null,
    input.position ?? null,
    input.options ?? null,
    input.default ?? null,
    input.required ?? null,
    input.prompt ?? null
  ];
}

/** The text shown for what an action runs: the inline command, or the script path. */
export function getConfiguredActionSummary(action: Pick<GitConfiguredAction, "command" | "script">): string {
  return action.script ?? action.command;
}
