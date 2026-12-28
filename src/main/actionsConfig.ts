import fs from "node:fs/promises";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import type {
  GitActionsConfig,
  GitConfiguredAction,
  GitConfiguredActionInput,
  GitConfiguredActionFile,
  GitConfiguredActionFileConfig,
  GitConfiguredActionShell,
  GitConfiguredActionSaveRequest,
  GitOperationResult
} from "../shared/types";
import { GIT_CONFIGURED_ACTION_INPUT_MODES, GIT_CONFIGURED_ACTION_INPUT_TYPES, GIT_CONFIGURED_ACTION_SHELLS } from "../shared/types";
import {
  getInputKey,
  isConfiguredActionRunner,
  isValidInputFlag,
  isValidInputId,
  MAX_INPUT_POSITION,
  normalizeScriptPath
} from "../shared/scriptActions";
import { resolveScriptAction } from "./scriptParameters";

const MANAGED_ACTION_KEYS = new Set(["name", "description", "command", "shell", "bind_to_pull", "script", "runner", "inputs_mode", "inputs"]);
const MANAGED_INPUT_KEYS = new Set(["id", "label", "description", "type", "flag", "position", "options", "default", "required", "prompt"]);

const ACTION_FILE_NAMES: Record<GitConfiguredActionFile, string> = {
  shared: "actions.toml",
  local: "actions.local.toml"
};

const EMPTY_FILE_CONFIGS: Record<GitConfiguredActionFile, GitConfiguredActionFileConfig> = {
  shared: createEmptyActionFileConfig("shared"),
  local: createEmptyActionFileConfig("local")
};

export function createEmptyActionsConfig(): GitActionsConfig {
  return createActionsConfig(false, EMPTY_FILE_CONFIGS.shared, EMPTY_FILE_CONFIGS.local, "");
}

export async function readActionsConfig(repoRoot: string): Promise<GitActionsConfig> {
  const githeadPath = path.join(repoRoot, ".githead");
  const stats = await getStats(githeadPath);
  if (!stats) {
    return createEmptyActionsConfig();
  }

  if (!stats.isDirectory()) {
    const shared = createEmptyActionFileConfig("shared", false);
    const local = createEmptyActionFileConfig("local", false);
    return createActionsConfig(false, shared, local, ".githead must be a folder.");
  }

  const shared = await readActionsFile(githeadPath, "shared");
  const local = await readActionsFile(githeadPath, "local");
  const error = shared.error || local.error;

  return createActionsConfig(true, shared, local, error);
}

export async function saveActionsConfigFile(
  repoRoot: string,
  request: GitConfiguredActionSaveRequest
): Promise<GitOperationResult> {
  const target = request.target;
  if (!isActionFileTarget(target)) {
    return createOperationFailure(request.repoPath, "Repository Action target is invalid.");
  }

  const validation = validateActionList(ACTION_FILE_NAMES[target], request.actions);
  if (validation) {
    return createOperationFailure(request.repoPath, validation);
  }

  const githeadPath = path.join(repoRoot, ".githead");
  const githeadStats = await getStats(githeadPath);
  if (githeadStats && !githeadStats.isDirectory()) {
    return createOperationFailure(request.repoPath, ".githead must be a folder.");
  }

  const filePath = path.join(githeadPath, ACTION_FILE_NAMES[target]);
  const existingText = await readTextFileIfExists(filePath);
  if (existingText !== null) {
    const existing = parseActionsFile(ACTION_FILE_NAMES[target], existingText);
    if (existing.error) {
      return createOperationFailure(request.repoPath, `${ACTION_FILE_NAMES[target]}: ${existing.error}`);
    }

    if (hasTomlComment(existingText) || existing.blockedReason) {
      return createOperationFailure(
        request.repoPath,
        `${ACTION_FILE_NAMES[target]} cannot be edited in Githead because it contains comments or fields Githead does not manage.`
      );
    }
  }

  if (!githeadStats) {
    await fs.mkdir(githeadPath, {
      recursive: true
    });
  }

  const text = formatActionsFile(normalizeActionList(ACTION_FILE_NAMES[target], request.actions));
  const tempPath = path.join(githeadPath, `${ACTION_FILE_NAMES[target]}.${process.pid}.${Date.now()}.tmp`);
  try {
    await fs.writeFile(tempPath, text, "utf8");
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, {
      force: true
    }).catch(() => undefined);
    throw error;
  }

  return {
    repoPath: request.repoPath,
    exitCode: 0,
    stdout: "Repository actions saved.",
    stderr: ""
  };
}

export function getActionKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

export function isConfiguredActionShell(value: string): value is GitConfiguredActionShell {
  return GIT_CONFIGURED_ACTION_SHELLS.includes(value as GitConfiguredActionShell);
}

function createActionsConfig(
  hasGitheadDir: boolean,
  shared: GitConfiguredActionFileConfig,
  local: GitConfiguredActionFileConfig,
  error: string
): GitActionsConfig {
  return {
    hasGitheadDir,
    shared,
    local,
    actions: error ? [] : mergeActions(shared.actions, local.actions),
    error
  };
}

function mergeActions(
  sharedActions: GitConfiguredAction[],
  localActions: GitConfiguredAction[]
): GitConfiguredAction[] {
  const mergedActions: GitConfiguredAction[] = [];
  const actionIndexes = new Map<string, number>();

  for (const action of [
    ...sharedActions,
    ...localActions
  ]) {
    const key = getActionKey(action.name);
    const existingIndex = actionIndexes.get(key);
    if (existingIndex === undefined) {
      actionIndexes.set(key, mergedActions.length);
      mergedActions.push(action);
    } else {
      mergedActions[existingIndex] = action;
    }
  }

  return mergedActions;
}

async function readActionsFile(
  githeadPath: string,
  target: GitConfiguredActionFile
): Promise<GitConfiguredActionFileConfig> {
  const fileName = ACTION_FILE_NAMES[target];
  const filePath = path.join(githeadPath, fileName);
  const text = await readTextFileIfExists(filePath);
  if (text === null) {
    return createEmptyActionFileConfig(target);
  }

  const parsed = parseActionsFile(fileName, text);
  const actions = parsed.error ? parsed.actions : await resolveScriptActions(path.dirname(githeadPath), parsed.actions);
  return {
    target,
    fileName,
    exists: true,
    actions,
    error: parsed.error ? `${fileName}: ${parsed.error}` : "",
    writable: !parsed.error && !hasTomlComment(text) && !parsed.blockedReason,
    blockedReason: parsed.error
      ? ""
      : hasTomlComment(text)
        ? "This file contains comments. Edit it manually to preserve them."
        : parsed.blockedReason
  };
}

/** Attaches the read-time script resolution to each script action. Command actions are returned unchanged. */
export async function resolveScriptActions(repoRoot: string, actions: GitConfiguredAction[]): Promise<GitConfiguredAction[]> {
  return Promise.all(actions.map(async (action) => (
    action.script === undefined ? action : { ...action, resolution: await resolveScriptAction(repoRoot, action) }
  )));
}

function parseActionsFile(
  fileName: string,
  text: string
): { actions: GitConfiguredAction[]; error: string; blockedReason: string } {
  let parsed: unknown;
  try {
    parsed = parseToml(text);
  } catch (error) {
    return {
      actions: [],
      error: error instanceof Error ? error.message : "Unable to parse TOML.",
      blockedReason: ""
    };
  }

  if (!isRecord(parsed)) {
    return {
      actions: [],
      error: "Actions config must be a TOML table.",
      blockedReason: ""
    };
  }

  const topLevelKeys = Object.keys(parsed);
  const unknownTopLevelKeys = topLevelKeys.filter((key) => key !== "actions");
  let blockedReason = "";
  if (unknownTopLevelKeys.length > 0) {
    blockedReason = `${fileName} contains fields Githead does not manage.`;
  }

  const rawActions = parsed.actions;
  if (rawActions === undefined) {
    return {
      actions: [],
      error: "",
      blockedReason: ""
    };
  }

  if (!Array.isArray(rawActions)) {
    return {
      actions: [],
      error: "Expected [[actions]] array tables.",
      blockedReason: ""
    };
  }

  const actions: GitConfiguredAction[] = [];
  const seenNames = new Set<string>();
  for (const [index, rawAction] of rawActions.entries()) {
    if (!isRecord(rawAction)) {
      return {
        actions: [],
        error: `Action ${index + 1} must be a table.`,
        blockedReason: ""
      };
    }

    const unknownActionKeys = Object.keys(rawAction).filter((key) => !MANAGED_ACTION_KEYS.has(key));
    const rawInputs = Array.isArray(rawAction.inputs) ? rawAction.inputs : [];
    const unknownInputKeys = rawInputs.some((rawInput) => isRecord(rawInput) && Object.keys(rawInput).some((key) => !MANAGED_INPUT_KEYS.has(key)));
    if (unknownActionKeys.length > 0 || unknownInputKeys) {
      blockedReason ||= `${fileName} contains action fields Githead does not manage.`;
    }

    const action = parseActionTable(fileName, rawAction, index, seenNames);
    if ("error" in action) {
      return {
        actions: [],
        error: action.error,
        blockedReason: ""
      };
    }

    actions.push(action);
  }

  return {
    actions,
    error: "",
    blockedReason
  };
}

function parseActionTable(
  fileName: string,
  rawAction: Record<string, unknown>,
  index: number,
  seenNames: Set<string>
): GitConfiguredAction | { error: string } {
  const name = typeof rawAction.name === "string" ? rawAction.name.trim() : "";
  const label = name ? `Action "${name}"` : `Action ${index + 1}`;
  if (rawAction.command !== undefined && typeof rawAction.command !== "string") return { error: `${label} has an invalid command.` };
  if (rawAction.shell !== undefined && typeof rawAction.shell !== "string") return { error: `${label} has an invalid shell.` };
  if (rawAction.script !== undefined && typeof rawAction.script !== "string") return { error: `${label} has an invalid script.` };
  if (rawAction.runner !== undefined && typeof rawAction.runner !== "string") return { error: `${label} has an invalid runner.` };
  if (rawAction.inputs_mode !== undefined && typeof rawAction.inputs_mode !== "string") return { error: `${label} has an invalid inputs_mode.` };
  if (rawAction.script !== undefined) {
    if (rawAction.shell !== undefined) return { error: `${label} sets shell on a script action. Use runner to choose how the script runs.` };
  } else {
    if (rawAction.runner !== undefined || rawAction.inputs_mode !== undefined || rawAction.inputs !== undefined) {
      return { error: `${label} sets runner, inputs_mode or inputs without a script.` };
    }
  }

  let inputs: GitConfiguredActionInput[] | undefined;
  if (rawAction.inputs !== undefined) {
    if (!Array.isArray(rawAction.inputs)) return { error: `${label} must use [[actions.inputs]] tables for inputs.` };
    inputs = [];
    for (const [inputIndex, rawInput] of rawAction.inputs.entries()) {
      const input = parseInputTable(label, rawInput, inputIndex);
      if ("error" in input) return input;
      inputs.push(input);
    }
  }

  const action: GitConfiguredAction = {
    name,
    description: typeof rawAction.description === "string" ? rawAction.description : (rawAction.description as string),
    command: typeof rawAction.command === "string" ? rawAction.command : "",
    shell: (typeof rawAction.shell === "string" ? rawAction.shell.trim() : rawAction.script !== undefined ? "powershell" : "") as GitConfiguredActionShell,
    ...(rawAction.bind_to_pull !== undefined ? { bindToPull: rawAction.bind_to_pull as boolean } : {}),
    ...(typeof rawAction.script === "string" ? { script: rawAction.script } : {}),
    ...(typeof rawAction.runner === "string" ? { runner: rawAction.runner.trim() as NonNullable<GitConfiguredAction["runner"]> } : {}),
    ...(typeof rawAction.inputs_mode === "string" ? { inputsMode: rawAction.inputs_mode.trim() as NonNullable<GitConfiguredAction["inputsMode"]> } : {}),
    ...(inputs ? { inputs } : {})
  };
  if (rawAction.description === undefined) action.description = "";
  return normalizeAction(fileName, action, index, seenNames);
}

function parseInputTable(actionLabel: string, rawInput: unknown, index: number): GitConfiguredActionInput | { error: string } {
  if (!isRecord(rawInput)) return { error: `${actionLabel} input ${index + 1} must be a table.` };
  const id = typeof rawInput.id === "string" ? rawInput.id : "";
  const label = `${actionLabel} input ${id ? `"${id}"` : index + 1}`;
  for (const key of ["id", "label", "description", "type", "flag"] as const) {
    if (rawInput[key] !== undefined && typeof rawInput[key] !== "string") return { error: `${label} has an invalid ${key}.` };
  }
  for (const key of ["required", "prompt"] as const) {
    if (rawInput[key] !== undefined && typeof rawInput[key] !== "boolean") return { error: `${label} has an invalid ${key} value.` };
  }
  if (rawInput.position !== undefined && typeof rawInput.position !== "number" && typeof rawInput.position !== "bigint") {
    return { error: `${label} has an invalid position.` };
  }
  if (rawInput.options !== undefined && (!Array.isArray(rawInput.options) || rawInput.options.some((option) => typeof option !== "string"))) {
    return { error: `${label} options must be a list of strings.` };
  }
  const rawDefault = typeof rawInput.default === "bigint" ? Number(rawInput.default) : rawInput.default;
  if (rawDefault !== undefined && typeof rawDefault !== "string" && typeof rawDefault !== "number" && typeof rawDefault !== "boolean") {
    return { error: `${label} has an invalid default.` };
  }
  return {
    id,
    ...(rawInput.label !== undefined ? { label: rawInput.label as string } : {}),
    ...(rawInput.description !== undefined ? { description: rawInput.description as string } : {}),
    ...(rawInput.type !== undefined ? { type: rawInput.type as NonNullable<GitConfiguredActionInput["type"]> } : {}),
    ...(rawInput.flag !== undefined ? { flag: rawInput.flag as string } : {}),
    ...(rawInput.position !== undefined ? { position: Number(rawInput.position) } : {}),
    ...(rawInput.options !== undefined ? { options: rawInput.options as string[] } : {}),
    ...(rawDefault !== undefined ? { default: rawDefault } : {}),
    ...(rawInput.required !== undefined ? { required: rawInput.required as boolean } : {}),
    ...(rawInput.prompt !== undefined ? { prompt: rawInput.prompt as boolean } : {})
  };
}

/**
 * Validates and trims one action model. The actions file parser and save requests both use it, so a file Githead
 * writes always parses back to the same actions.
 */
function normalizeAction(
  fileName: string,
  action: GitConfiguredAction,
  index: number,
  seenNames: Set<string>
): GitConfiguredAction | { error: string } {
  const name = typeof action.name === "string" ? action.name.trim() : "";
  if (!name) {
    return {
      error: `Action ${index + 1} is missing a name.`
    };
  }

  const key = getActionKey(name);
  if (seenNames.has(key)) {
    return {
      error: `Duplicate action name "${name}" in ${fileName}.`
    };
  }
  seenNames.add(key);

  if (action.description !== undefined && typeof action.description !== "string") {
    return { error: `Action "${name}" has an invalid description.` };
  }

  if (action.bindToPull !== undefined && typeof action.bindToPull !== "boolean") {
    return { error: `Action "${name}" has an invalid bind_to_pull value.` };
  }

  const description = typeof action.description === "string" ? action.description.trim() : "";
  const bindToPull = action.bindToPull === true ? { bindToPull: true } : {};
  const command = typeof action.command === "string" ? action.command.trim() : "";

  if (action.script === undefined) {
    if (!command) {
      return {
        error: `Action "${name}" is missing a command.`
      };
    }

    const shell = typeof action.shell === "string" ? action.shell.trim() : "";
    if (!isConfiguredActionShell(shell)) {
      return {
        error: `Action "${name}" has an invalid shell.`
      };
    }

    return { name, description, command, shell, ...bindToPull };
  }

  if (command) {
    return { error: `Action "${name}" sets both command and script. Use one of them.` };
  }
  const script = normalizeScriptPath(typeof action.script === "string" ? action.script : "");
  if (script.error) {
    return { error: `Action "${name}": ${script.error}` };
  }
  const runner = typeof action.runner === "string" ? action.runner.trim() : undefined;
  if (runner !== undefined && !isConfiguredActionRunner(runner)) {
    return { error: `Action "${name}" has an invalid runner.` };
  }
  const inputsMode = typeof action.inputsMode === "string" ? action.inputsMode.trim() : undefined;
  if (inputsMode !== undefined && !GIT_CONFIGURED_ACTION_INPUT_MODES.includes(inputsMode as never)) {
    return { error: `Action "${name}" has an invalid inputs_mode. Use "auto" or "explicit".` };
  }

  const inputs: GitConfiguredActionInput[] = [];
  const seenInputs = new Set<string>();
  for (const [inputIndex, rawInput] of (Array.isArray(action.inputs) ? action.inputs : []).entries()) {
    const input = normalizeInput(name, rawInput, inputIndex, seenInputs);
    if ("error" in input) return input;
    inputs.push(input);
  }

  if (action.bindToPull === true) {
    const blocking = inputs.find((input) => input.required === true && input.default === undefined);
    if (blocking) {
      return { error: `Action "${name}" is bound to pull, so input "${blocking.id}" needs a default because pull-bound actions run without prompting.` };
    }
  }

  return {
    name,
    description,
    command: "",
    shell: isConfiguredActionShell(typeof action.shell === "string" ? action.shell : "") ? action.shell : "powershell",
    ...bindToPull,
    script: script.path,
    ...(runner ? { runner } : {}),
    ...(inputsMode === "explicit" ? { inputsMode: "explicit" as const } : {}),
    ...(inputs.length > 0 ? { inputs } : {})
  };
}

function normalizeInput(
  actionName: string,
  input: GitConfiguredActionInput,
  index: number,
  seenInputs: Set<string>
): GitConfiguredActionInput | { error: string } {
  if (!isRecord(input)) return { error: `Action "${actionName}" input ${index + 1} must be a table.` };
  const id = typeof input.id === "string" ? input.id.trim() : "";
  if (!id) return { error: `Action "${actionName}" input ${index + 1} is missing an id.` };
  const label = `Action "${actionName}" input "${id}"`;
  if (!isValidInputId(id)) return { error: `${label} has an invalid id. Use letters, digits, - and _, starting with a letter or _.` };
  if (seenInputs.has(getInputKey(id))) return { error: `Action "${actionName}" has a duplicate input "${id}".` };
  seenInputs.add(getInputKey(id));

  const type = typeof input.type === "string" ? input.type.trim() : undefined;
  if (type !== undefined && !GIT_CONFIGURED_ACTION_INPUT_TYPES.includes(type as never)) {
    return { error: `${label} has an invalid type. Use string, choice, number or boolean.` };
  }
  const flag = typeof input.flag === "string" ? input.flag.trim() : undefined;
  if (flag !== undefined && !isValidInputFlag(flag)) return { error: `${label} has an invalid flag such as --name, -Name or /name.` };
  const position = input.position;
  if (position !== undefined && (typeof position !== "number" || !Number.isInteger(position) || position < 1 || position > MAX_INPUT_POSITION)) {
    return { error: `${label} has an invalid position. Use a whole number from 1 to ${MAX_INPUT_POSITION}.` };
  }
  if (flag !== undefined && position !== undefined) return { error: `${label} sets both flag and position. Use one of them.` };
  const options = Array.isArray(input.options) ? input.options.map((option) => String(option).trim()) : undefined;
  if (options && (options.some((option) => !option) || new Set(options).size !== options.length)) {
    return { error: `${label} options must be unique and non-empty.` };
  }
  if (type === "choice" && options?.length === 0) return { error: `${label} is a choice without options.` };
  const defaultValue = input.default;
  if (typeof defaultValue === "number" && !Number.isFinite(defaultValue)) return { error: `${label} has an invalid default.` };
  if (input.required !== undefined && typeof input.required !== "boolean") return { error: `${label} has an invalid required value.` };
  if (input.prompt !== undefined && typeof input.prompt !== "boolean") return { error: `${label} has an invalid prompt value.` };

  return {
    id,
    ...(typeof input.label === "string" && input.label.trim() ? { label: input.label.trim() } : {}),
    ...(typeof input.description === "string" && input.description.trim() ? { description: input.description.trim() } : {}),
    ...(type ? { type: type as NonNullable<GitConfiguredActionInput["type"]> } : {}),
    ...(flag ? { flag } : {}),
    ...(position !== undefined ? { position } : {}),
    ...(options ? { options } : {}),
    ...(defaultValue !== undefined ? { default: defaultValue } : {}),
    ...(input.required !== undefined ? { required: input.required } : {}),
    ...(input.prompt !== undefined ? { prompt: input.prompt } : {})
  };
}

function validateActionList(fileName: string, actions: GitConfiguredAction[]): string {
  const seenNames = new Set<string>();
  for (const [index, action] of actions.entries()) {
    if (!isRecord(action)) {
      return `Action ${index + 1} must be a table.`;
    }

    const parsed = normalizeAction(fileName, action, index, seenNames);
    if ("error" in parsed) {
      return parsed.error;
    }
  }

  return "";
}

function normalizeActionList(fileName: string, actions: GitConfiguredAction[]): GitConfiguredAction[] {
  const seenNames = new Set<string>();
  return actions.flatMap((action, index) => {
    const normalized = normalizeAction(fileName, action, index, seenNames);
    return "error" in normalized ? [] : [normalized];
  });
}

function formatActionsFile(actions: GitConfiguredAction[]): string {
  if (actions.length === 0) {
    return "";
  }

  return `${actions.map((action) => [
    "[[actions]]",
    `name = ${formatTomlString(action.name)}`,
    ...(action.description ? [`description = ${formatTomlString(action.description)}`] : []),
    ...(action.script === undefined
      ? [`command = ${formatTomlString(action.command)}`, `shell = ${formatTomlString(action.shell)}`]
      : [
          `script = ${formatTomlString(action.script)}`,
          ...(action.runner ? [`runner = ${formatTomlString(action.runner)}`] : []),
          ...(action.inputsMode ? [`inputs_mode = ${formatTomlString(action.inputsMode)}`] : [])
        ]),
    ...(action.bindToPull ? ["bind_to_pull = true"] : []),
    "",
    ...(action.inputs ?? []).flatMap((input) => [
      "[[actions.inputs]]",
      `id = ${formatTomlString(input.id)}`,
      ...(input.label !== undefined ? [`label = ${formatTomlString(input.label)}`] : []),
      ...(input.description !== undefined ? [`description = ${formatTomlString(input.description)}`] : []),
      ...(input.type !== undefined ? [`type = ${formatTomlString(input.type)}`] : []),
      ...(input.flag !== undefined ? [`flag = ${formatTomlString(input.flag)}`] : []),
      ...(input.position !== undefined ? [`position = ${input.position}`] : []),
      ...(input.options !== undefined ? [`options = [${input.options.map(formatTomlString).join(", ")}]`] : []),
      ...(input.default !== undefined ? [`default = ${formatTomlValue(input.default)}`] : []),
      ...(input.required !== undefined ? [`required = ${input.required}`] : []),
      ...(input.prompt !== undefined ? [`prompt = ${input.prompt}`] : []),
      ""
    ])
  ].join("\n")).join("\n")}`;
}

function formatTomlValue(value: string | number | boolean): string {
  if (typeof value === "string") return formatTomlString(value);
  if (typeof value === "boolean") return String(value);
  return String(value);
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

type TomlScanMode = "outside" | "basic" | "literal" | "multiline-basic" | "multiline-literal";

/**
 * Whether a TOML file contains a comment, which a structured save would lose.
 * Text that is not valid TOML counts as having one, because saving is then not safe.
 */
function hasTomlComment(text: string): boolean {
  let mode: TomlScanMode = "outside";
  let index = 0;

  while (index < text.length) {
    const char = text[index];

    if (mode === "outside") {
      if (char === "#") {
        return true;
      }

      if (char === "\"" || char === "'") {
        const multiline = text.startsWith(char.repeat(3), index);
        mode = char === "\""
          ? multiline ? "multiline-basic" : "basic"
          : multiline ? "multiline-literal" : "literal";
        index += multiline ? 3 : 1;
        continue;
      }

      index += 1;
      continue;
    }

    if (char === "\\" && (mode === "basic" || mode === "multiline-basic")) {
      index += 2;
      continue;
    }

    const quote = mode === "basic" || mode === "multiline-basic" ? "\"" : "'";
    if (mode === "basic" || mode === "literal") {
      if (char === "\n" || char === "\r") {
        return true;
      }

      if (char === quote) {
        mode = "outside";
      }
      index += 1;
      continue;
    }

    let quotes = 0;
    while (text[index + quotes] === quote) {
      quotes += 1;
    }
    // The string can end with one or two quotes of its own just before the closing delimiter.
    if (quotes > 5) {
      return true;
    }
    if (quotes >= 3) {
      mode = "outside";
    }
    index += Math.max(quotes, 1);
  }

  return mode !== "outside";
}

async function readTextFileIfExists(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

async function getStats(filePath: string): Promise<Awaited<ReturnType<typeof fs.stat>> | null> {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }

    throw error;
  }
}

function createEmptyActionFileConfig(
  target: GitConfiguredActionFile,
  writable = true
): GitConfiguredActionFileConfig {
  return {
    target,
    fileName: ACTION_FILE_NAMES[target],
    exists: false,
    actions: [],
    error: "",
    writable,
    blockedReason: ""
  };
}

function isActionFileTarget(value: string): value is GitConfiguredActionFile {
  return value === "shared" || value === "local";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

function createOperationFailure(repoPath: string, stderr: string): GitOperationResult {
  return {
    repoPath,
    exitCode: -1,
    stdout: "",
    stderr
  };
}
