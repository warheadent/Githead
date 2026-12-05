import { ChevronDown, ChevronRight, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button, TooltipButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type {
  GitActionInputDefinition,
  GitConfiguredAction,
  GitConfiguredActionInput,
  GitConfiguredActionInputType,
  GitConfiguredActionInputValue,
  GitScriptActionResolution
} from "../shared/types";
import { GIT_CONFIGURED_ACTION_INPUT_TYPES, GIT_CONFIGURED_ACTION_RUNNERS } from "../shared/types";
import {
  getInputKey,
  inferScriptRunner,
  isConfiguredActionRunner,
  mergeScriptInputs,
  SCRIPT_RUNNER_LABELS
} from "../shared/scriptActions";

const INSPECT_DEBOUNCE_MS = 250;

export type ScriptActionPatch = {
  [K in "script" | "runner" | "inputsMode" | "inputs"]?: GitConfiguredAction[K] | undefined;
};

/** Script path, runner and input parameters for a script action in the Repository actions editor. */
export function ScriptActionEditor({
  idPrefix,
  repoPath,
  action,
  disabled,
  invalidScript,
  onChange
}: {
  idPrefix: string;
  repoPath: string;
  action: GitConfiguredAction;
  disabled: boolean;
  invalidScript: boolean;
  onChange: (patch: ScriptActionPatch) => void;
}): ReactNode {
  const script = action.script ?? "";
  const inferred = inferScriptRunner(script);
  // The main process reports only detected parameters; overrides merge here so edits show immediately.
  const { resolution, inspecting, rescan } = useScriptInspection(repoPath, action);
  const [expandedKey, setExpandedKey] = useState<string | null>(null);
  const inputs = action.inputs ?? [];
  const detected = resolution?.inputs ?? [];
  const runner = action.runner ?? resolution?.runner ?? inferred;
  const merged = mergeScriptInputs(detected, inputs, runner);
  const isDetected = (id: string): boolean => detected.some((input) => getInputKey(input.id) === getInputKey(id));

  /** Replaces the `[[actions.inputs]]` table at `index` (or appends one), dropping overrides left with only an id. */
  const setOverride = (index: number, next: GitConfiguredActionInput | null): void => {
    const keep = next && (Object.keys(next).length > 1 || !isDetected(next.id)) ? next : null;
    const nextInputs = index >= 0
      ? inputs.flatMap((input, inputIndex) => inputIndex === index ? (keep ? [keep] : []) : [input])
      : keep ? [...inputs, keep] : inputs;
    onChange({ inputs: nextInputs.length > 0 ? nextInputs : undefined });
  };

  const addInput = (): void => {
    const taken = new Set([...detected.map((input) => getInputKey(input.id)), ...inputs.map((input) => getInputKey(input.id))]);
    let index = 1;
    while (taken.has(`input${index}`)) index += 1;
    onChange({ inputs: [...inputs, { id: `input${index}`, type: "string" }] });
    setExpandedKey(`config:${inputs.length}`);
  };

  const rows = merged.inputs.map((input) => {
    const overrideIndex = inputs.findIndex((candidate) => getInputKey(candidate.id) === getInputKey(input.id));
    // Detected rows are keyed by id; config-only rows by their table index, so editing an id keeps focus.
    return { input, overrideIndex, key: input.source === "config" ? `config:${overrideIndex}` : `detected:${getInputKey(input.id)}` };
  });
  const detectedLabel = resolution?.detectedFrom === "param-block" ? "param()" : resolution?.detectedFrom === "annotations" ? "@param comments" : null;

  return (
    <div className="grid gap-4">
      <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,0.5fr)] sm:items-start sm:gap-5">
        <div className="grid gap-2">
          <Label htmlFor={`${idPrefix}-script`}>Script path</Label>
          <Input
            id={`${idPrefix}-script`}
            value={script}
            disabled={disabled}
            placeholder="scripts/deploy.ps1"
            spellCheck={false}
            autoComplete="off"
            className="font-mono text-sm"
            aria-invalid={invalidScript}
            onChange={(event) => onChange({ script: event.target.value })}
          />
          <p className="text-xs text-muted-foreground">Relative to the repository root. Githead reads the file to find parameters and never runs it to inspect them.</p>
        </div>
        <div className="grid gap-2">
          <Label htmlFor={`${idPrefix}-runner`}>Runner</Label>
          <select
            id={`${idPrefix}-runner`}
            className="form-select"
            value={action.runner ?? ""}
            disabled={disabled}
            onChange={(event) => {
              const value = event.target.value;
              onChange({ runner: isConfiguredActionRunner(value) ? value : undefined });
            }}
          >
            <option value="">Auto ({inferred ? SCRIPT_RUNNER_LABELS[inferred] : "unknown extension"})</option>
            {GIT_CONFIGURED_ACTION_RUNNERS.map((runner) => <option key={runner} value={runner}>{runner}</option>)}
          </select>
        </div>
      </div>

      <section className="grid gap-2" aria-label="Input parameters">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className="text-sm font-medium">Input parameters</h4>
            <p className="text-xs text-muted-foreground" aria-live="polite">
              {inspecting ? "Reading script…"
                : action.inputsMode === "explicit" ? "Detection is off; only inputs defined here are used."
                  : detectedLabel ? `${resolution?.detectedCount ?? 0} detected from ${detectedLabel}`
                    : "No parameters detected. Add inputs, or declare param() or # @param comments in the script."}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={!script.trim() || inspecting} onClick={rescan}>
              {inspecting ? <Loader2 className="animate-spin" /> : <RefreshCw />} Re-scan script
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={addInput}>
              <Plus /> Add input
            </Button>
          </div>
        </div>

        <label className="flex items-center gap-2 text-sm">
          <input
            type="checkbox"
            checked={action.inputsMode !== "explicit"}
            disabled={disabled}
            onChange={(event) => onChange({ inputsMode: event.target.checked ? undefined : "explicit" })}
          />
          Detect parameters from the script
        </label>

        {script.trim() && (resolution?.error || merged.error) ? <p className="text-xs text-destructive" role="alert">{resolution?.error || merged.error}</p> : null}

        {rows.length === 0 ? null : (
          <ul className="grid divide-y rounded-md border" aria-label="Script inputs">
            {rows.map(({ input, overrideIndex, key }) => {
              const override = overrideIndex >= 0 ? inputs[overrideIndex] ?? null : null;
              return (
                <ScriptInputRow
                  key={key}
                  idPrefix={`${idPrefix}-${key.replace(/[^A-Za-z0-9_-]/g, "-")}`}
                  input={input}
                  override={override}
                  expanded={expandedKey === key}
                  disabled={disabled}
                  onToggleExpanded={() => setExpandedKey((current) => current === key ? null : key)}
                  onPromptChange={(prompt) => setOverride(overrideIndex, withField(override ?? { id: input.id }, "prompt", prompt ? undefined : false))}
                  onOverrideChange={(next) => setOverride(overrideIndex, next)}
                  onRemove={() => setOverride(overrideIndex, null)}
                />
              );
            })}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">Inputs that are not prompted use their default. An action with no prompted inputs runs as soon as you click it.</p>
      </section>
    </div>
  );
}

function ScriptInputRow({
  idPrefix,
  input,
  override,
  expanded,
  disabled,
  onToggleExpanded,
  onPromptChange,
  onOverrideChange,
  onRemove
}: {
  idPrefix: string;
  input: GitActionInputDefinition;
  override: GitConfiguredActionInput | null;
  expanded: boolean;
  disabled: boolean;
  onToggleExpanded: () => void;
  onPromptChange: (prompt: boolean) => void;
  onOverrideChange: (next: GitConfiguredActionInput) => void;
  onRemove: () => void;
}): ReactNode {
  const rowId = `${idPrefix}-input-${input.id}`;
  const typeLabel = input.type === "choice" ? `choice (${input.options.length})` : input.type;
  const binding = input.flag ?? `position ${input.position ?? "?"}`;
  const sourceLabel = input.source === "detected" ? "Detected" : input.source === "merged" ? "Overridden" : "Configured";

  return (
    <li className="grid gap-2 px-3 py-2">
      <div className="flex min-w-0 items-center gap-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 text-left"
          aria-expanded={expanded}
          aria-controls={`${rowId}-details`}
          onClick={onToggleExpanded}
        >
          {expanded ? <ChevronDown className="size-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="size-4 shrink-0" aria-hidden="true" />}
          <span className="min-w-0 flex-1">
            <span className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-medium">{input.label}</span>
              <code className="truncate text-xs text-muted-foreground">{binding}</code>
            </span>
            <span className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{typeLabel}</span>
              <span aria-hidden="true">·</span>
              <span>{input.default === null ? (input.required ? "required" : "no default") : `default ${String(input.default)}`}</span>
            </span>
          </span>
        </button>
        <Badge variant="secondary">{sourceLabel}</Badge>
        <label className="flex shrink-0 items-center gap-1.5 text-xs">
          <input type="checkbox" checked={input.prompt} disabled={disabled} onChange={(event) => onPromptChange(event.target.checked)} />
          Prompt on click
        </label>
        {override ? (
          <TooltipButton
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={input.source === "config" ? `Remove input ${input.id}` : `Reset ${input.id} to the detected parameter`}
            tooltip={input.source === "config" ? "Remove input" : "Reset to detected"}
            disabled={disabled}
            onClick={onRemove}
          ><Trash2 /></TooltipButton>
        ) : null}
      </div>
      {expanded ? (
        <div id={`${rowId}-details`}>
          <ScriptInputOverrideForm
            idPrefix={rowId}
            input={input}
            override={override ?? { id: input.id }}
            disabled={disabled}
            onChange={onOverrideChange}
          />
        </div>
      ) : null}
    </li>
  );
}

/** Edits the `[[actions.inputs]]` table for one input. Blank fields fall back to the detected parameter. */
function ScriptInputOverrideForm({
  idPrefix,
  input,
  override,
  disabled,
  onChange
}: {
  idPrefix: string;
  input: GitActionInputDefinition;
  override: GitConfiguredActionInput;
  disabled: boolean;
  onChange: (next: GitConfiguredActionInput) => void;
}): ReactNode {
  const configOnly = input.source === "config";
  const set = <K extends keyof GitConfiguredActionInput>(key: K, value: GitConfiguredActionInput[K] | undefined): void => {
    onChange(withField(override, key, value));
  };
  const bindingKind = override.position !== undefined ? "position" : override.flag !== undefined ? "flag" : "default";

  return (
    <div className="grid gap-3 rounded-md bg-muted/40 p-3 sm:grid-cols-2">
      {configOnly ? (
        <Field id={`${idPrefix}-id`} label="Id">
          <Input id={`${idPrefix}-id`} value={override.id} disabled={disabled} spellCheck={false} onChange={(event) => onChange({ ...override, id: event.target.value })} />
        </Field>
      ) : null}
      <Field id={`${idPrefix}-label`} label="Label">
        <Input id={`${idPrefix}-label`} value={override.label ?? ""} placeholder={input.label} disabled={disabled} onChange={(event) => set("label", event.target.value || undefined)} />
      </Field>
      <Field id={`${idPrefix}-type`} label="Type">
        <select id={`${idPrefix}-type`} className="form-select" value={override.type ?? ""} disabled={disabled} onChange={(event) => set("type", (event.target.value || undefined) as GitConfiguredActionInputType | undefined)}>
          <option value="">{configOnly ? "Auto" : `Detected (${input.type})`}</option>
          {GIT_CONFIGURED_ACTION_INPUT_TYPES.map((type) => <option key={type} value={type}>{type}</option>)}
        </select>
      </Field>
      <Field id={`${idPrefix}-binding`} label="Passed as">
        <div className="flex gap-2">
          <select
            id={`${idPrefix}-binding`}
            className="form-select w-32 shrink-0"
            value={bindingKind}
            disabled={disabled}
            onChange={(event) => {
              const next: GitConfiguredActionInput = withField(withField(override, "flag", undefined), "position", undefined);
              if (event.target.value === "flag") onChange({ ...next, flag: input.flag ?? `--${override.id}` });
              else if (event.target.value === "position") onChange({ ...next, position: input.position ?? 1 });
              else onChange(next);
            }}
          >
            <option value="default">{configOnly ? "Default flag" : "Detected"}</option>
            <option value="flag">Flag</option>
            <option value="position">Position</option>
          </select>
          {bindingKind === "flag" ? (
            <Input aria-label="Flag" value={override.flag ?? ""} disabled={disabled} spellCheck={false} className="font-mono" onChange={(event) => set("flag", event.target.value)} />
          ) : bindingKind === "position" ? (
            <Input aria-label="Position" type="number" min={1} value={override.position ?? 1} disabled={disabled} onChange={(event) => set("position", Number(event.target.value) || 1)} />
          ) : null}
        </div>
      </Field>
      {(override.type ?? input.type) === "choice" ? (
        <Field id={`${idPrefix}-options`} label="Options (comma-separated)">
          <Input
            id={`${idPrefix}-options`}
            value={(override.options ?? []).join(", ")}
            placeholder={input.options.join(", ")}
            disabled={disabled}
            onChange={(event) => {
              const options = event.target.value.split(",").map((option) => option.trim()).filter(Boolean);
              set("options", options.length > 0 ? options : undefined);
            }}
          />
        </Field>
      ) : null}
      <Field id={`${idPrefix}-default`} label="Default">
        <DefaultInput id={`${idPrefix}-default`} type={override.type ?? input.type} value={override.default} placeholder={input.default === null ? "" : String(input.default)} disabled={disabled} onChange={(value) => set("default", value)} />
      </Field>
      <Field id={`${idPrefix}-description`} label="Description">
        <Input id={`${idPrefix}-description`} value={override.description ?? ""} placeholder={input.description} disabled={disabled} onChange={(event) => set("description", event.target.value || undefined)} />
      </Field>
      <label className="flex items-center gap-2 text-sm sm:col-span-2">
        <input type="checkbox" checked={override.required ?? input.required} disabled={disabled} onChange={(event) => set("required", event.target.checked)} />
        Required
      </label>
    </div>
  );
}

function DefaultInput({
  id,
  type,
  value,
  placeholder,
  disabled,
  onChange
}: {
  id: string;
  type: GitConfiguredActionInputType;
  value: GitConfiguredActionInputValue | undefined;
  placeholder: string;
  disabled: boolean;
  onChange: (value: GitConfiguredActionInputValue | undefined) => void;
}): ReactNode {
  if (type === "boolean") {
    return (
      <select id={id} className="form-select" value={value === undefined ? "" : String(value)} disabled={disabled} onChange={(event) => onChange(event.target.value === "" ? undefined : event.target.value === "true")}>
        <option value="">{placeholder ? `Detected (${placeholder})` : "None"}</option>
        <option value="true">true</option>
        <option value="false">false</option>
      </select>
    );
  }
  return (
    <Input
      id={id}
      type={type === "number" ? "number" : "text"}
      value={value === undefined ? "" : String(value)}
      placeholder={placeholder}
      disabled={disabled}
      onChange={(event) => {
        const text = event.target.value;
        if (text === "") onChange(undefined);
        else onChange(type === "number" && Number.isFinite(Number(text)) ? Number(text) : text);
      }}
    />
  );
}

function Field({ id, label, children }: { id: string; label: string; children: ReactNode }): ReactNode {
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id} className="text-xs">{label}</Label>
      {children}
    </div>
  );
}

function withField<K extends keyof GitConfiguredActionInput>(
  input: GitConfiguredActionInput,
  key: K,
  value: GitConfiguredActionInput[K] | undefined
): GitConfiguredActionInput {
  const next = { ...input };
  if (value === undefined) delete next[key];
  else next[key] = value as GitConfiguredActionInput[K];
  return next;
}

/** Inspects the script's parameters in the main process whenever the script, runner or inputs change. */
function useScriptInspection(repoPath: string, action: GitConfiguredAction): {
  resolution: GitScriptActionResolution | null;
  inspecting: boolean;
  rescan: () => void;
} {
  const [resolution, setResolution] = useState<GitScriptActionResolution | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [nonce, setNonce] = useState(0);
  const requestRef = useRef(0);
  const request = JSON.stringify([action.script ?? "", action.runner ?? null, action.inputsMode ?? null]);

  useEffect(() => {
    const requestId = ++requestRef.current;
    const [script, runner, inputsMode] = JSON.parse(request) as [string, GitConfiguredAction["runner"] | null, GitConfiguredAction["inputsMode"] | null];
    if (!script.trim() || !repoPath) {
      setResolution(null);
      setInspecting(false);
      return;
    }
    setInspecting(true);
    const timer = window.setTimeout(() => {
      void window.githead.inspectConfiguredActionScript({
        repoPath,
        script,
        ...(runner ? { runner } : {}),
        ...(inputsMode ? { inputsMode } : {})
      }).then((next) => {
        if (requestId === requestRef.current) setResolution(next);
      }).catch((error: unknown) => {
        if (requestId === requestRef.current) {
          setResolution({ runner: null, runnerInferred: true, invocation: [], inputs: [], detectedFrom: null, detectedCount: 0, error: error instanceof Error ? error.message : "Unable to read the script." });
        }
      }).finally(() => {
        if (requestId === requestRef.current) setInspecting(false);
      });
    }, INSPECT_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [nonce, repoPath, request]);

  return { resolution, inspecting, rescan: () => setNonce((value) => value + 1) };
}
