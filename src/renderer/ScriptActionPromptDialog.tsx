import { FileCode2, Play, RotateCcw } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Segmented } from "@/components/ui/segmented";
import type { GitActionInputDefinition, GitConfiguredAction, GitConfiguredActionInputValue } from "../shared/types";
import {
  buildScriptInputArguments,
  formatCommandArgument,
  getInitialInputValue,
  getPromptedInputs,
  SCRIPT_RUNNER_LABELS
} from "../shared/scriptActions";
import { readScriptActionValues, writeScriptActionValues, type ScriptActionValues } from "./scriptActionValues";
import { MotionCollapse } from "./motion";

/** Choice inputs with this many short options use a segmented control; longer lists use a select. */
const SEGMENTED_OPTION_LIMIT = 4;
const SEGMENTED_LABEL_LIMIT = 36;

export function ScriptActionPromptDialog({
  repoPath,
  action,
  onOpenChange,
  onRun
}: {
  repoPath: string;
  /** The script action to prompt for. Null keeps the dialog closed. */
  action: GitConfiguredAction | null;
  onOpenChange: (open: boolean) => void;
  onRun: (action: GitConfiguredAction, values: ScriptActionValues) => void;
}): ReactNode {
  return (
    <Dialog open={action !== null} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[520px]" data-testid="script-action-prompt">
        {/* Keyed so each opening starts from the action's current defaults or remembered values. */}
        {action ? <ScriptActionPromptForm key={`${repoPath}\0${action.name}`} repoPath={repoPath} action={action} onCancel={() => onOpenChange(false)} onRun={onRun} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function ScriptActionPromptForm({
  repoPath,
  action,
  onCancel,
  onRun
}: {
  repoPath: string;
  action: GitConfiguredAction;
  onCancel: () => void;
  onRun: (action: GitConfiguredAction, values: ScriptActionValues) => void;
}): ReactNode {
  const optionsHeadingId = useId();
  const resolution = action.resolution;
  const prompted = useMemo(() => getPromptedInputs(action), [action]);
  const defaults = useMemo(() => getDefaultValues(prompted), [prompted]);
  const [remembered] = useState(() => readScriptActionValues(repoPath, action.name));
  const [values, setValues] = useState<ScriptActionValues>(() => ({ ...defaults, ...pickKnownValues(prompted, remembered) }));
  const [remember, setRemember] = useState(remembered !== null);
  const [submitted, setSubmitted] = useState(false);
  const preview = useMemo(
    () => buildScriptInputArguments(resolution?.inputs ?? [], values, resolution?.runner ?? null),
    [resolution, values]
  );
  const invocation = [...(resolution?.invocation ?? []), ...preview.args].map(formatCommandArgument);
  const hasErrors = Object.keys(preview.errors).length > 0 || Boolean(resolution?.error);
  const isDefault = prompted.every((input) => values[input.id] === defaults[input.id]);
  const configured = (action.inputs?.length ?? 0) > 0;
  const sourceLabel = resolution?.detectedFrom === "param-block"
    ? configured ? "Detected from param() · actions.toml" : "Auto-detected from param()"
    : resolution?.detectedFrom === "annotations"
      ? configured ? "Detected from @param · actions.toml" : "Auto-detected from @param"
      : "Defined in actions.toml";

  useEffect(() => {
    // A file change can drop an input while the dialog is open; forget values for inputs that no longer exist.
    setValues((current) => ({ ...getDefaultValues(prompted), ...pickKnownValues(prompted, current) }));
  }, [prompted]);

  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    setSubmitted(true);
    if (hasErrors) return;
    writeScriptActionValues(repoPath, action.name, remember ? values : null);
    onRun(action, values);
  };

  return (
    <form className="grid min-w-0 gap-4" onSubmit={submit} noValidate>
      <DialogHeader>
        <div className="flex min-w-0 items-center gap-2 pr-8">
          <FileCode2 className="size-5 shrink-0 text-muted-foreground" aria-hidden="true" />
          <DialogTitle className="truncate">{action.name}</DialogTitle>
        </div>
        <DialogDescription asChild>
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <code className="script-action-path" title={action.script}>{action.script}</code>
            <span>{sourceLabel}</span>
          </div>
        </DialogDescription>
      </DialogHeader>

      <section className="grid min-w-0 gap-1" aria-labelledby={optionsHeadingId}>
        <div className="flex min-h-6 items-center justify-between gap-2">
          <h3 id={optionsHeadingId} className="text-sm font-medium">Options</h3>
          <Button
            type="button"
            size="xs"
            variant="ghost"
            className="-mr-2 disabled:invisible"
            disabled={isDefault}
            onClick={() => {
              setValues(defaults);
              setSubmitted(false);
            }}
          >
            <RotateCcw /> Reset
          </Button>
        </div>
        {/* The scroller reaches the dialog edges, so it does not clip focus rings. */}
        <div className="-mx-6 grid max-h-[min(50vh,420px)] min-w-0 gap-4 overflow-y-auto px-6 py-1">
          {prompted.map((input) => (
            <ScriptInputField
              key={input.id}
              input={input}
              value={values[input.id] ?? getInitialInputValue(input)}
              error={submitted ? preview.errors[input.id] ?? "" : ""}
              onChange={(value) => setValues((current) => ({ ...current, [input.id]: value }))}
            />
          ))}
        </div>
      </section>

      <div className="grid min-w-0 gap-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-sm font-medium">Command</h3>
          <span className="text-xs text-muted-foreground">{resolution?.runner ? SCRIPT_RUNNER_LABELS[resolution.runner] : "No runner"}</span>
        </div>
        {/* Each argument is its own box, so lines break between arguments instead of inside them. */}
        <pre className="script-action-preview" aria-label="Command" aria-live="polite">
          {invocation.map((argument, index) => <Fragment key={index}>{index > 0 ? " " : null}<span>{argument}</span></Fragment>)}
        </pre>
      </div>

      <div className="min-w-0">
        <MotionCollapse present={Boolean(resolution?.error)} className="pb-4">
          <p className="dialog-error" role="alert">{resolution?.error}</p>
        </MotionCollapse>
        <DialogFooter className="flex-row flex-wrap items-center justify-between sm:justify-between">
          <label className="checkbox-row">
            <input type="checkbox" checked={remember} onChange={(event) => setRemember(event.target.checked)} />
            Remember values
          </label>
          <div className="flex gap-2">
            <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button>
            <Button type="submit" disabled={submitted && hasErrors}>
              <Play /> Run script
            </Button>
          </div>
        </DialogFooter>
      </div>
    </form>
  );
}

function ScriptInputField({
  input,
  value,
  error,
  onChange
}: {
  input: GitActionInputDefinition;
  value: GitConfiguredActionInputValue;
  error: string;
  onChange: (value: GitConfiguredActionInputValue) => void;
}): ReactNode {
  const id = useId();
  const descriptionId = `${id}-description`;
  const errorId = `${id}-error`;
  const describedBy = [input.description ? descriptionId : "", error ? errorId : ""].filter(Boolean).join(" ") || undefined;
  const binding = input.flag ?? `arg ${input.position ?? ""}`.trim();
  const label = (
    <span className="flex min-w-0 flex-1 items-baseline justify-between gap-3">
      <span className="min-w-0 wrap-anywhere text-foreground">{input.label}{input.required ? <span className="text-destructive" aria-hidden="true"> *</span> : null}</span>
      <code className="max-w-1/2 shrink-0 truncate text-xs font-normal text-muted-foreground" title={binding}>{binding}</code>
    </span>
  );
  const footer = (
    <>
      {input.description ? <p id={descriptionId} className="text-xs text-muted-foreground">{input.description}</p> : null}
      {error ? <p id={errorId} className="text-xs text-destructive">{error}</p> : null}
    </>
  );

  if (input.type === "boolean") {
    return (
      <label className="choice-card [.choice-card+&]:-mt-2">
        <input type="checkbox" checked={value === true} aria-describedby={describedBy} onChange={(event) => onChange(event.target.checked)} />
        <span className="grid gap-0.5">
          <strong className="font-medium">{label}</strong>
          {footer}
        </span>
      </label>
    );
  }

  if (input.type === "choice") {
    // An optional choice without a default can be left unset, which omits the argument.
    const options = input.required || input.default !== null ? input.options : ["", ...input.options];
    const segmented = options.length <= SEGMENTED_OPTION_LIMIT && options.join("").length <= SEGMENTED_LABEL_LIMIT;
    return (
      <div className="grid min-w-0 gap-1.5">
        {segmented ? <span id={`${id}-label`} className="text-sm font-medium">{label}</span> : <Label htmlFor={id}>{label}</Label>}
        {segmented ? (
          <Segmented
            label={input.label}
            options={options.map((option) => ({ value: option, label: option || "None" }))}
            value={String(value)}
            onChange={onChange}
          />
        ) : (
          <select id={id} className="form-select" value={String(value)} aria-invalid={Boolean(error)} aria-describedby={describedBy} onChange={(event) => onChange(event.target.value)}>
            {options.map((option) => <option key={option} value={option}>{option || "None"}</option>)}
          </select>
        )}
        {footer}
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        type={input.type === "number" ? "number" : "text"}
        inputMode={input.type === "number" ? "decimal" : undefined}
        autoComplete="off"
        spellCheck={false}
        value={String(value)}
        placeholder={input.default === null ? (input.required ? "Required" : "Optional") : String(input.default)}
        aria-invalid={Boolean(error)}
        aria-describedby={describedBy}
        onChange={(event) => onChange(event.target.value)}
      />
      {footer}
    </div>
  );
}

function getDefaultValues(inputs: GitActionInputDefinition[]): ScriptActionValues {
  return Object.fromEntries(inputs.map((input) => [input.id, getInitialInputValue(input)]));
}

/** Keeps remembered values only for inputs that still exist and still accept the value's kind. */
function pickKnownValues(inputs: GitActionInputDefinition[], values: ScriptActionValues | null): ScriptActionValues {
  if (!values) return {};
  const picked: ScriptActionValues = {};
  for (const input of inputs) {
    const value = values[input.id];
    if (value === undefined) continue;
    if (input.type === "boolean" ? typeof value !== "boolean" : typeof value === "boolean") continue;
    if (input.type === "choice" && !input.options.includes(String(value)) && !(value === "" && !input.required)) continue;
    picked[input.id] = value;
  }
  return picked;
}
