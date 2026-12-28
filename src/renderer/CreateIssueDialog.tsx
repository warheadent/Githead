import { ArrowLeft, CircleDot, ExternalLink, FileText, Loader2, MessageCircleQuestion, Plus, TriangleAlert } from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { GitHubIssueTemplate, GitHubIssueTemplateField, GitHubIssueTemplates } from "../shared/types";
import { initialIssueFormAnswers, serializeIssueForm, validateIssueForm, type GitHubIssueFormAnswers } from "./githubIssueForm";
import { MotionCollapse } from "./motion";

const BasicMarkdown = lazy(() => import("./BasicMarkdown.js").then((module) => ({ default: module.BasicMarkdown })));

export interface CreateIssueDraft {
  title: string;
  body: string;
  labels: string[];
  assignees: string[];
}

interface Props {
  open: boolean;
  repoPath: string;
  repositoryName: string;
  repositoryUrl: string;
  busy: boolean;
  error: string;
  outcomeUnknown: boolean;
  unknownOutcomeReviewed: boolean;
  onOpenChange(open: boolean): void;
  onOpenExternalUrl(url: string): void;
  onReviewUnknownOutcome(): void;
  onClearError(): void;
  onSubmit(draft: CreateIssueDraft): void;
}

interface IssueForm {
  title: string;
  body: string;
  answers: GitHubIssueFormAnswers;
  validationError: string;
}

type DialogStep =
  | { kind: "loading" }
  | { kind: "loadFailed"; message: string }
  | { kind: "chooser"; templates: GitHubIssueTemplates }
  | { kind: "blank"; templates: GitHubIssueTemplates; form: IssueForm }
  | { kind: "template"; templates: GitHubIssueTemplates; template: GitHubIssueTemplate; form: IssueForm };

function createBlankStep(templates: GitHubIssueTemplates): DialogStep {
  return { kind: "blank", templates, form: { title: "", body: "", answers: {}, validationError: "" } };
}

export function CreateIssueDialog(props: Props): ReactNode {
  const [step, setStep] = useState<DialogStep>({ kind: "loading" });
  const [loadGeneration, setLoadGeneration] = useState(0);
  const requestIdRef = useRef("");

  useEffect(() => {
    if (!props.open || !props.repoPath) return;
    setStep({ kind: "loading" });
    const requestId = issueTemplateRequestId();
    requestIdRef.current = requestId;
    let active = true;
    void window.githead.getGitHubIssueTemplates({ repoPath: props.repoPath, requestId }).then((result) => {
      if (!active || requestIdRef.current !== requestId) return;
      if (!result.ok) {
        setStep({ kind: "loadFailed", message: result.error.message });
        return;
      }
      const templates = result.data;
      const onlyBlank = templates.templates.length === 0 && templates.contactLinks.length === 0 && templates.blankIssuesEnabled;
      setStep(onlyBlank ? createBlankStep(templates) : { kind: "chooser", templates });
    }).catch((error: unknown) => {
      if (active && requestIdRef.current === requestId) setStep({ kind: "loadFailed", message: error instanceof Error ? error.message : "Unable to load issue templates." });
    });
    return () => {
      active = false;
      if (requestIdRef.current === requestId) {
        requestIdRef.current = "";
        void window.githead.cancelGitHubRequest({ requestId });
      }
    };
  }, [loadGeneration, props.open, props.repoPath]);

  const formStep = step.kind === "blank" || step.kind === "template" ? step : null;
  const selectedTemplate = step.kind === "template" ? step.template : null;
  const selectedHasUnsupportedFeatures = Boolean(selectedTemplate?.unsupportedFeatures.length);
  const visibleError = formStep?.form.validationError || props.error;
  const updateForm = (update: (form: IssueForm) => IssueForm): void => {
    setStep((current) => current.kind === "blank" || current.kind === "template" ? { ...current, form: update(current.form) } : current);
  };
  const editForm = (update: (form: IssueForm) => IssueForm): void => {
    updateForm((form) => ({ ...update(form), validationError: "" }));
    props.onClearError();
  };
  const selectTemplate = (templates: GitHubIssueTemplates, template: GitHubIssueTemplate): void => {
    setStep({
      kind: "template",
      templates,
      template,
      form: { title: template.title, body: template.body, answers: initialIssueFormAnswers(template), validationError: "" }
    });
    props.onClearError();
  };
  const selectBlank = (templates: GitHubIssueTemplates): void => {
    setStep(createBlankStep(templates));
    props.onClearError();
  };
  const submit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (!formStep) return;
    const { title, body, answers } = formStep.form;
    const validationError = !title.trim() ? "Enter an issue title."
      : selectedTemplate?.kind === "form" ? validateIssueForm(selectedTemplate, answers) : "";
    if (validationError) {
      updateForm((form) => ({ ...form, validationError }));
      return;
    }
    props.onSubmit({
      title: title.trim(),
      body: selectedTemplate?.kind === "form" ? serializeIssueForm(selectedTemplate, answers) : body,
      labels: selectedTemplate?.labels ?? [],
      assignees: selectedTemplate?.assignees ?? []
    });
  };
  const githubTemplateUrl = selectedTemplate
    ? `${props.repositoryUrl}/issues/new?template=${encodeURIComponent(selectedTemplate.filename)}`
    : `${props.repositoryUrl}/issues/new`;

  return <Dialog open={props.open} onOpenChange={props.onOpenChange}>
    <DialogContent className="create-issue-dialog sm:max-w-[660px]" aria-busy={props.busy}>
      <form className="grid min-h-0 gap-4" onSubmit={submit}>
        <DialogHeader>
          <div className="flex items-center gap-2">
            {formStep && (formStep.templates.templates.length > 0 || formStep.templates.contactLinks.length > 0) ? (
              <Button type="button" size="icon-sm" variant="ghost" aria-label="Back to templates" disabled={props.busy} onClick={() => setStep({ kind: "chooser", templates: formStep.templates })}><ArrowLeft /></Button>
            ) : null}
            <DialogTitle>New issue</DialogTitle>
          </div>
          <DialogDescription>{formStep ? `Create an issue in ${props.repositoryName}.` : `Choose a template for ${props.repositoryName}.`}</DialogDescription>
        </DialogHeader>

        {step.kind === "loading" ? <div className="create-issue-loading"><Loader2 className="animate-spin" /><span>Loading issue templates…</span></div> : null}
        {step.kind === "loadFailed" ? <div className="create-issue-load-error" role="alert"><p>{step.message}</p><div className="flex gap-2"><Button type="button" variant="outline" onClick={() => setLoadGeneration((value) => value + 1)}>Retry</Button><Button type="button" variant="outline" onClick={() => props.onOpenExternalUrl(`${props.repositoryUrl}/issues/new`)}><ExternalLink />Open on GitHub</Button></div></div> : null}

        {step.kind === "chooser" ? <IssueTemplateChooser templates={step.templates} onSelectTemplate={(template) => selectTemplate(step.templates, template)} onSelectBlank={() => selectBlank(step.templates)} onOpenExternalUrl={props.onOpenExternalUrl} /> : null}

        {formStep ? <div className="create-issue-form-scroll">
          {selectedTemplate ? <div className="create-issue-template-heading"><FileText /><div><strong>{selectedTemplate.name}</strong>{selectedTemplate.description ? <p>{selectedTemplate.description}</p> : null}</div></div> : null}
          {selectedHasUnsupportedFeatures ? <div className="dialog-notice" data-tone="warning" role="alert"><TriangleAlert aria-hidden="true" /><span>This template uses {selectedTemplate?.unsupportedFeatures.join(", ")}. Complete it on GitHub so no template behavior is lost.</span></div> : null}
          <div className="grid gap-2">
            <Label htmlFor="create-issue-title">Title</Label>
            <Input id="create-issue-title" autoFocus value={formStep.form.title} disabled={props.busy || selectedHasUnsupportedFeatures} placeholder="Briefly describe the problem or request" onChange={(event) => { const title = event.currentTarget.value; editForm((form) => ({ ...form, title })); }} />
          </div>
          {selectedTemplate?.kind === "form"
            ? selectedTemplate.fields.map((field, index) => <IssueFormField key={field.kind === "markdown" ? `markdown-${index}` : field.id} field={field} value={field.kind === "markdown" ? "" : formStep.form.answers[field.id]} disabled={props.busy || selectedHasUnsupportedFeatures} onChange={(id, value) => editForm((form) => ({ ...form, answers: { ...form.answers, [id]: value } }))} />)
            : <div className="grid gap-2"><Label htmlFor="create-issue-body">Description</Label><Textarea id="create-issue-body" className="resize-y field-sizing-fixed" rows={8} value={formStep.form.body} disabled={props.busy || selectedHasUnsupportedFeatures} placeholder="Add context, expected behavior, or steps to reproduce (optional)" onChange={(event) => { const body = event.currentTarget.value; editForm((form) => ({ ...form, body })); }} /><p className="text-xs text-muted-foreground">GitHub Markdown is supported.</p></div>}
        </div> : null}

        <div className="grid min-h-5 gap-2">
          <MotionCollapse present={Boolean(visibleError)}>
            <p className="dialog-error" role="alert">{visibleError}</p>
          </MotionCollapse>
          {props.outcomeUnknown && !props.unknownOutcomeReviewed ? <Button type="button" variant="outline" className="w-fit" onClick={props.onReviewUnknownOutcome}><ExternalLink />Open issues</Button> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => props.onOpenChange(false)}>Cancel</Button>
          {selectedHasUnsupportedFeatures ? <Button type="button" onClick={() => props.onOpenExternalUrl(githubTemplateUrl)}><ExternalLink />Open on GitHub</Button> : null}
          {formStep && !selectedHasUnsupportedFeatures ? <Button type="submit" disabled={props.busy || !formStep.form.title.trim() || (props.outcomeUnknown && !props.unknownOutcomeReviewed)}>{props.busy ? <Loader2 className="animate-spin" /> : <CircleDot />}{props.busy ? "Creating…" : "Create issue"}</Button> : null}
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

function IssueTemplateChooser({ templates, onSelectTemplate, onSelectBlank, onOpenExternalUrl }: { templates: GitHubIssueTemplates; onSelectTemplate(template: GitHubIssueTemplate): void; onSelectBlank(): void; onOpenExternalUrl(url: string): void }): ReactNode {
  return <div className="create-issue-choices">
    {templates.templates.map((template) => <button type="button" className="create-issue-choice" key={template.filename} onClick={() => onSelectTemplate(template)}><FileText /><span><strong>{template.name}</strong><small>{template.description || (template.kind === "form" ? "Guided issue form" : "Issue template")}</small></span><span className="create-issue-choice-action">Use template</span></button>)}
    {templates.blankIssuesEnabled ? <button type="button" className="create-issue-choice" onClick={onSelectBlank}><Plus /><span><strong>Blank issue</strong><small>Start without a template</small></span><span className="create-issue-choice-action">Create blank issue</span></button> : null}
    {templates.contactLinks.map((link) => <button type="button" className="create-issue-choice" key={link.url} onClick={() => onOpenExternalUrl(link.url)}><MessageCircleQuestion /><span><strong>{link.name}</strong><small>{link.description}</small></span><ExternalLink className="create-issue-choice-external" /></button>)}
    {!templates.templates.length && !templates.blankIssuesEnabled && !templates.contactLinks.length ? <p className="text-sm text-muted-foreground">This repository does not allow issue creation from a template or a blank issue.</p> : null}
  </div>;
}

function IssueFormField({ field, value, disabled, onChange }: { field: GitHubIssueTemplateField; value: string | string[] | undefined; disabled: boolean; onChange(id: string, value: string | string[]): void }): ReactNode {
  if (field.kind === "markdown") return <div className="create-issue-guidance"><Suspense fallback={<p>{field.value}</p>}><BasicMarkdown externalLinks>{field.value}</BasicMarkdown></Suspense></div>;
  const required = field.kind === "checkboxes" ? field.options.some((option) => option.required) : field.required;
  const descriptionId = field.description ? `create-issue-${field.id}-description` : undefined;
  return <fieldset className="grid gap-2" disabled={disabled}>
    <Label htmlFor={`create-issue-${field.id}`}>{field.label}{required ? <span aria-hidden="true"> *</span> : null}</Label>
    {field.description ? <p id={descriptionId} className="text-xs text-muted-foreground">{field.description}</p> : null}
    {field.kind === "input" ? <Input id={`create-issue-${field.id}`} value={typeof value === "string" ? value : ""} required={field.required} aria-describedby={descriptionId} placeholder={field.placeholder} onChange={(event) => onChange(field.id, event.currentTarget.value)} /> : null}
    {field.kind === "textarea" ? <Textarea id={`create-issue-${field.id}`} className="resize-y field-sizing-fixed" rows={5} value={typeof value === "string" ? value : ""} required={field.required} aria-describedby={descriptionId} placeholder={field.placeholder} onChange={(event) => onChange(field.id, event.currentTarget.value)} /> : null}
    {field.kind === "dropdown" && !field.multiple ? <select id={`create-issue-${field.id}`} className="form-select" required={field.required} aria-describedby={descriptionId} value={typeof value === "string" ? value : ""} onChange={(event) => onChange(field.id, event.currentTarget.value)}><option value="">Select an option</option>{field.options.map((option) => <option key={option} value={option}>{option}</option>)}</select> : null}
    {field.kind === "dropdown" && field.multiple ? <div className="create-issue-checkboxes" id={`create-issue-${field.id}`}>{field.options.map((option) => <CheckOption key={option} label={option} checked={Array.isArray(value) && value.includes(option)} onChange={(checked) => onChange(field.id, toggleList(value, option, checked))} />)}</div> : null}
    {field.kind === "checkboxes" ? <div className="create-issue-checkboxes" id={`create-issue-${field.id}`}>{field.options.map((option) => <CheckOption key={option.label} label={option.label} required={option.required} checked={Array.isArray(value) && value.includes(option.label)} onChange={(checked) => onChange(field.id, toggleList(value, option.label, checked))} />)}</div> : null}
  </fieldset>;
}

function CheckOption({ label, checked, required = false, onChange }: { label: string; checked: boolean; required?: boolean; onChange(checked: boolean): void }): ReactNode {
  return <label><input type="checkbox" checked={checked} required={required} onChange={(event) => onChange(event.currentTarget.checked)} /><span>{label}{required ? " *" : ""}</span></label>;
}

function toggleList(value: string | string[] | undefined, option: string, checked: boolean): string[] {
  const current = Array.isArray(value) ? value : [];
  return checked ? [...new Set([...current, option])] : current.filter((entry) => entry !== option);
}

function issueTemplateRequestId(): string {
  const suffix = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `issue-templates-${suffix}`;
}
