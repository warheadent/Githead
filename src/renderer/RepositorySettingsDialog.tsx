import { useGitConfigSettings } from "./useGitConfigSettings";
import { GitConfigSettingsFields } from "./GitConfigSettingsFields";
import { Bot, CircleAlert, GitCommitHorizontal, GitFork, RefreshCw } from "lucide-react";
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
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
import type {
  CoordinatedRequest,
  GitIdentitySaveRequest,
  GitIdentitySettings,
  RepositoryAiSettings,
  RepositorySyncSettings
} from "../shared/types";
import { AI_COMMIT_MESSAGE_PROVIDERS } from "../shared/types";
import { AiGenerationSettingsFields, type AiGenerationSettingsDraft } from "./AiGenerationSettingsFields";
import { getAiProviderLabel } from "../shared/aiProvider";
import { EmptyState } from "./EmptyState";
import { GitIdentityFields } from "./GitIdentityFields";
import { LoadingState } from "./LoadingState";
import { SettingsCard, SettingsCategoryLayout, SettingsDialogFrame, SettingsPanel, type SettingsDialogStatus } from "./SettingsCategoryLayout";

type RepositorySettingsCategory = "git-configuration" | "git-identity" | "sync" | "ai";

interface RepositorySettingsDraft extends AiGenerationSettingsDraft {
  gitIdentityEnabled: boolean;
  gitIdentityName: string;
  gitIdentityEmail: string;
  syncEnabled: boolean;
  autoFetchIntervalMinutes: string;
  aiEnabled: boolean;
}

const categories = [
  { id: "git-identity", label: "Git identity", icon: GitCommitHorizontal },
  { id: "git-configuration", label: "Git configuration", icon: GitFork },
  { id: "sync", label: "Sync", icon: RefreshCw },
  { id: "ai", label: "AI", icon: Bot }
] as const;

interface LoadedSettings {
  baseline: RepositorySettingsDraft;
  global: { identity: GitIdentitySettings["global"]; autoFetchIntervalMinutes: number };
}

type SettingsPhase =
  | { kind: "loading" }
  | { kind: "loadFailed"; message: string }
  | { kind: "editing"; settings: LoadedSettings; draft: RepositorySettingsDraft; error: { category: RepositorySettingsCategory; message: string } | null }
  | { kind: "saving"; settings: LoadedSettings; draft: RepositorySettingsDraft };

export interface RepositorySettingsDialogProps {
  open: boolean;
  repoPath: string;
  onOpenChange: (open: boolean) => void;
  onSaved?: (repoPath: string) => void;
  onSaveGitIdentity?: (request: CoordinatedRequest<GitIdentitySaveRequest>) => Promise<GitIdentitySettings>;
}

export function RepositorySettingsDialog({
  open,
  repoPath,
  onOpenChange,
  onSaved,
  onSaveGitIdentity = (request) => window.githead.saveGitIdentity(request)
}: RepositorySettingsDialogProps): ReactNode {
  const gitConfig = useGitConfigSettings(open, repoPath, "repository");
  const [phase, setPhase] = useState<SettingsPhase>({ kind: "loading" });
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [activeCategory, setActiveCategory] = useState<RepositorySettingsCategory>("git-identity");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const form = phase.kind === "editing" || phase.kind === "saving" ? phase : null;
  const draft = form?.draft;
  const saving = phase.kind === "saving";
  const error = phase.kind === "editing" ? phase.error : null;
  const dirty = open && form !== null && (serializeDraft(form.draft) !== serializeDraft(form.settings.baseline) || gitConfig.dirty);
  const setDraft = (next: RepositorySettingsDraft): void => {
    setPhase((current) => current.kind === "editing" ? { ...current, draft: next } : current);
  };

  useEffect(() => {
    if (!open || !repoPath) return;
    setActiveCategory("git-identity");
    setConfirmDiscard(false);
  }, [open, repoPath]);

  useEffect(() => {
    if (!open || !repoPath) return;
    let cancelled = false;
    setPhase({ kind: "loading" });
    void Promise.all([
      window.githead.getGitIdentity(repoPath),
      window.githead.getRepositorySyncSettings({ repoPath }),
      window.githead.getRepositoryAiSettings({ repoPath }),
      window.githead.getAppSettings()
    ]).then(([identity, sync, ai, appSettings]) => {
      if (cancelled) return;
      const baseline = createDraft(identity, sync, ai);
      setPhase({
        kind: "editing",
        settings: { baseline, global: { identity: identity.global, autoFetchIntervalMinutes: appSettings.autoFetchIntervalMinutes } },
        draft: baseline,
        error: null
      });
    }).catch((loadError: unknown) => {
      if (!cancelled) setPhase({ kind: "loadFailed", message: loadError instanceof Error ? loadError.message : "Unable to load repository settings." });
    });
    return () => { cancelled = true; };
  }, [loadAttempt, open, repoPath]);

  const requestClose = (): void => {
    if (saving || gitConfig.saving) return;
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(false);
  };

  const save = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (phase.kind !== "editing" || gitConfig.loading || gitConfig.saving || !dirty) return;
    const { settings, draft } = phase;
    const finish = (next: Pick<Extract<SettingsPhase, { kind: "editing" }>, "settings" | "error">): void => {
      setPhase((current) => current.kind === "saving" ? { kind: "editing", draft, ...next } : current);
    };
    // The step that throws names the category that the error belongs to.
    let category: RepositorySettingsCategory = "git-configuration";
    setPhase({ kind: "saving", settings, draft });
    try {
      if (!await gitConfig.save()) {
        setActiveCategory("git-configuration");
        finish({ settings, error: null });
        return;
      }
      const dirtyState = getDirtyCategories(settings.baseline, draft);
      if (dirtyState["git-identity"]) {
        category = "git-identity";
        await onSaveGitIdentity({
          repoPath,
          scope: "repository",
          enabled: draft.gitIdentityEnabled,
          name: draft.gitIdentityName,
          email: draft.gitIdentityEmail,
          operationId: createOperationId()
        });
      }
      if (dirtyState.sync) {
        category = "sync";
        await window.githead.saveRepositorySyncSettings({
          repoPath,
          enabled: draft.syncEnabled,
          autoFetchIntervalMinutes: parseInterval(draft.autoFetchIntervalMinutes)
        });
      }
      if (dirtyState.ai) {
        category = "ai";
        await window.githead.saveRepositoryAiSettings({
          repoPath,
          enabled: draft.aiEnabled,
          selectedProvider: draft.selectedProvider,
          commitPlanGranularity: draft.commitPlanGranularity,
          providerModels: draft.providerModels,
          commitPlanModels: draft.commitPlanModels,
          commitPlanReasoningEfforts: draft.commitPlanReasoningEfforts,
          prDescriptionModels: draft.prDescriptionModels,
          reasoningEfforts: draft.reasoningEfforts,
          prDescriptionReasoningEfforts: draft.prDescriptionReasoningEfforts,
          commitMessagePrompt: draft.commitMessagePrompt,
          prDescriptionPrompt: draft.prDescriptionPrompt,
          sourceControlWritingStyle: draft.sourceControlWritingStyle
        });
      }
      finish({ settings: { ...settings, baseline: draft }, error: null });
      onSaved?.(repoPath);
      onOpenChange(false);
    } catch (saveError) {
      setActiveCategory(category);
      finish({ settings, error: { category, message: saveError instanceof Error ? saveError.message : "Unable to save repository settings." } });
    }
  };

  const busy = phase.kind === "loading" || saving || gitConfig.loading || gitConfig.saving;
  const disabled = busy || phase.kind === "loadFailed";
  // An empty field is an interval that is being typed, not "off".
  const automaticFetchEnabled = draft !== undefined && (draft.autoFetchIntervalMinutes === "" || Number(draft.autoFetchIntervalMinutes) !== 0);
  const footerStatus: SettingsDialogStatus = error ? {
    key: "error",
    content: <p className="flex items-start gap-2 text-destructive" role="alert"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span>{error.message}</span></p>
  } : phase.kind === "loadFailed" ? {
    key: "load-failed",
    content: null
  } : dirty ? {
    key: "dirty",
    content: <p className="text-muted-foreground" role="status">You have unsaved changes.</p>
  } : {
    key: "saved",
    content: <p className="text-muted-foreground">All changes are saved.</p>
  };

  return <>
    <SettingsDialogFrame
      open={open}
      busy={busy}
      title="Repository settings"
      repoPath={repoPath}
      status={footerStatus}
      saving={saving}
      saveDisabled={disabled || !dirty}
      cancelDisabled={saving}
      onRequestClose={requestClose}
      onSubmit={(event) => { void save(event); }}
    >
          {phase.kind === "loading" ? <LoadingState label="Loading repository settings" className="min-h-40" /> : phase.kind === "loadFailed" ? (
            <EmptyState
              tone="error"
              role="alert"
              className="h-full"
              title={phase.message}
              action={<Button type="button" variant="outline" size="sm" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>Retry</Button>}
            />
          ) : form && draft ? (
            <SettingsCategoryLayout
              activeCategory={activeCategory}
              categories={categories}
              disabled={disabled}
              dirtyCategories={{ ...getDirtyCategories(form.settings.baseline, draft), "git-configuration": gitConfig.dirty }}
              errorCategories={{ "git-configuration": Boolean(gitConfig.error), ...(error ? { [error.category]: true } : {}) }}
              onCategoryChange={setActiveCategory}
            >
              <SettingsPanel value="git-identity" title="Git identity">
                <OverrideToggle
                  checked={draft.gitIdentityEnabled}
                  disabled={disabled}
                  title="Use repository identity"
                  description={formatGlobalIdentity(form.settings.global.identity)}
                  onChange={(gitIdentityEnabled) => setDraft({ ...draft, gitIdentityEnabled })}
                />
                <GitIdentityFields
                  idPrefix="repository-git-identity"
                  name={draft.gitIdentityName}
                  email={draft.gitIdentityEmail}
                  showScope={false}
                  disabled={disabled || !draft.gitIdentityEnabled}
                  error={error?.category === "git-identity" ? error.message : ""}
                  onChange={(patch) => setDraft({
                    ...draft,
                    ...(patch.name !== undefined ? { gitIdentityName: patch.name } : {}),
                    ...(patch.email !== undefined ? { gitIdentityEmail: patch.email } : {})
                  })}
                />
              </SettingsPanel>

              <SettingsPanel value="git-configuration" title="Git configuration">
                <GitConfigSettingsFields editor={gitConfig} disabled={disabled} />
              </SettingsPanel>
              <SettingsPanel value="sync" title="Sync">
                <OverrideToggle
                  checked={draft.syncEnabled}
                  disabled={disabled}
                  title="Use repository sync settings"
                  description={formatInterval(form.settings.global.autoFetchIntervalMinutes)}
                  onChange={(syncEnabled) => setDraft({ ...draft, syncEnabled })}
                />
                <SettingsCard title="Background fetch">
                  <fieldset className="grid min-w-0 gap-4" disabled={disabled || !draft.syncEnabled}>
                    <label className="settings-toggle cursor-pointer">
                      <input
                        type="checkbox"
                        checked={automaticFetchEnabled}
                        onChange={(event) => setDraft({
                          ...draft,
                          autoFetchIntervalMinutes: event.target.checked
                            ? String(form.settings.global.autoFetchIntervalMinutes > 0 ? form.settings.global.autoFetchIntervalMinutes : 10)
                            : "0"
                        })}
                      />
                      <span className="text-sm font-medium text-foreground">Automatically fetch changes</span>
                    </label>
                    <div className="settings-field grid gap-2">
                      <Label htmlFor="repository-auto-fetch-interval">Auto-fetch interval</Label>
                      <div className="flex items-center gap-2 text-sm">
                        <Input
                          id="repository-auto-fetch-interval"
                          type="number"
                          min={1}
                          max={1440}
                          step={1}
                          value={automaticFetchEnabled ? draft.autoFetchIntervalMinutes : ""}
                          placeholder="10"
                          aria-describedby="repository-auto-fetch-unit"
                          disabled={disabled || !draft.syncEnabled || !automaticFetchEnabled}
                          onChange={(event) => setDraft({ ...draft, autoFetchIntervalMinutes: event.target.value })}
                        />
                        <span id="repository-auto-fetch-unit">minutes</span>
                      </div>
                    </div>
                  </fieldset>
                </SettingsCard>
              </SettingsPanel>

              <SettingsPanel value="ai" title="AI">
                <OverrideToggle
                  checked={draft.aiEnabled}
                  disabled={disabled}
                  title="Use repository AI settings"
                  description="Turn off to use the global AI settings."
                  onChange={(aiEnabled) => setDraft({ ...draft, aiEnabled })}
                />
                <fieldset className="grid min-w-0 gap-4" disabled={disabled || !draft.aiEnabled}>
                  <SettingsCard title="Connection">
                    <div className="settings-field grid gap-2">
                      <Label htmlFor="repository-ai-provider">Provider</Label>
                      <select
                        id="repository-ai-provider"
                        className="form-select"
                        value={draft.selectedProvider}
                        onChange={(event) => setDraft({ ...draft, selectedProvider: event.target.value as RepositorySettingsDraft["selectedProvider"] })}
                      >
                        {AI_COMMIT_MESSAGE_PROVIDERS.map((provider) => <option key={provider} value={provider}>{getAiProviderLabel(provider)}</option>)}
                      </select>
                      <p className="text-sm text-muted-foreground">API keys and CLI authentication remain in the global settings.</p>
                    </div>
                  </SettingsCard>
                  <AiGenerationSettingsFields draft={draft} disabled={disabled || !draft.aiEnabled} enabled={open && draft.aiEnabled} idPrefix="repository-ai" onDraftChange={setDraft} />
                </fieldset>
              </SettingsPanel>
            </SettingsCategoryLayout>
          ) : null}
    </SettingsDialogFrame>

    <Dialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader><DialogTitle>Discard repository settings?</DialogTitle><DialogDescription>Your unsaved repository overrides will be lost.</DialogDescription></DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
          <Button type="button" variant="destructive" onClick={() => { setConfirmDiscard(false); onOpenChange(false); }}>Discard changes</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

function OverrideToggle({
  checked,
  disabled,
  title,
  description,
  onChange
}: {
  checked: boolean;
  disabled: boolean;
  title: string;
  description: string;
  onChange: (checked: boolean) => void;
}): ReactNode {
  return <label className="settings-toggle settings-override">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(event) => onChange(event.target.checked)} />
    <span className="min-w-0 wrap-anywhere"><span className="block text-sm font-medium text-foreground">{title}</span><span className="mt-1 block text-sm font-normal text-muted-foreground">{description}</span></span>
  </label>;
}

function createDraft(
  identity: GitIdentitySettings,
  sync: RepositorySyncSettings,
  ai: RepositoryAiSettings
): RepositorySettingsDraft {
  return {
    gitIdentityEnabled: identity.repositoryOverrideEnabled,
    gitIdentityName: identity.repository.name,
    gitIdentityEmail: identity.repository.email,
    syncEnabled: sync.enabled,
    autoFetchIntervalMinutes: String(sync.autoFetchIntervalMinutes),
    aiEnabled: ai.enabled,
    selectedProvider: ai.settings.selectedProvider,
    commitPlanGranularity: ai.settings.commitPlanGranularity,
    providerModels: mapProviders((provider) => ai.settings.providers[provider].model),
    commitPlanModels: mapProviders((provider) => ai.settings.providers[provider].commitPlanModel ?? ""),
    commitPlanReasoningEfforts: mapProviders((provider) => ai.settings.providers[provider].commitPlanReasoningEffort),
    prDescriptionModels: mapProviders((provider) => ai.settings.providers[provider].prDescriptionModel),
    reasoningEfforts: mapProviders((provider) => ai.settings.providers[provider].reasoningEffort),
    prDescriptionReasoningEfforts: mapProviders((provider) => ai.settings.providers[provider].prDescriptionReasoningEffort),
    commitMessagePrompt: ai.settings.commitMessagePrompt,
    prDescriptionPrompt: ai.settings.prDescriptionPrompt,
    sourceControlWritingStyle: ai.settings.sourceControlWritingStyle
  };
}

function getDirtyCategories(saved: RepositorySettingsDraft, draft: RepositorySettingsDraft): Record<RepositorySettingsCategory, boolean> {
  return {
    "git-configuration": false,
    "git-identity": saved.gitIdentityEnabled !== draft.gitIdentityEnabled
      || saved.gitIdentityName !== draft.gitIdentityName
      || saved.gitIdentityEmail !== draft.gitIdentityEmail,
    sync: saved.syncEnabled !== draft.syncEnabled
      || saved.autoFetchIntervalMinutes !== draft.autoFetchIntervalMinutes,
    ai: serializeAiSettings(saved) !== serializeAiSettings(draft)
  };
}

function serializeDraft(draft: RepositorySettingsDraft): string {
  return JSON.stringify(draft);
}

function serializeAiSettings(draft: RepositorySettingsDraft): string {
  const { gitIdentityEnabled: _identityEnabled, gitIdentityName: _name, gitIdentityEmail: _email, syncEnabled: _syncEnabled, autoFetchIntervalMinutes: _interval, ...ai } = draft;
  return JSON.stringify(ai);
}

function parseInterval(value: string): number {
  const parsed = Number(value.trim());
  if (!value.trim()) throw new Error("Enter an auto-fetch interval.");
  if (!Number.isInteger(parsed)) throw new Error("Auto-fetch interval must be a whole number of minutes.");
  if (parsed < 0) throw new Error("Auto-fetch interval cannot be negative.");
  if (parsed > 1440) throw new Error("Auto-fetch interval cannot exceed 1440 minutes.");
  return parsed;
}

function formatGlobalIdentity(identity: GitIdentitySettings["global"]): string {
  if (identity.name && identity.email) return `When off, commits use ${identity.name} <${identity.email}>.`;
  return "The global identity is not fully configured.";
}

function formatInterval(interval: number): string {
  return interval === 0 ? "Automatic fetch is off by default." : `By default, Githead fetches every ${interval} ${interval === 1 ? "minute" : "minutes"}.`;
}

function createOperationId(): string {
  const uniquePart = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `repository-settings-${uniquePart}`;
}

function mapProviders<T>(getValue: (provider: typeof AI_COMMIT_MESSAGE_PROVIDERS[number]) => T): Record<typeof AI_COMMIT_MESSAGE_PROVIDERS[number], T> {
  return AI_COMMIT_MESSAGE_PROVIDERS.reduce((result, provider) => { result[provider] = getValue(provider); return result; }, {} as Record<typeof AI_COMMIT_MESSAGE_PROVIDERS[number], T>);
}
