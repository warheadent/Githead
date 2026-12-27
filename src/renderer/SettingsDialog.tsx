import { useGitConfigSettings } from "./useGitConfigSettings";
import { GitConfigSettingsFields } from "./GitConfigSettingsFields";
import {
  Bot,
  Check,
  CircleAlert,
  Clock,
  Gauge,
  GitFork,
  GitCommitHorizontal,
  Info,
  ExternalLink,
  Loader2,
  Monitor,
  Moon,
  Palette,
  Plug,
  RefreshCw,
  ShieldCheck,
  SlidersHorizontal,
  Sun
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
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
import { segmentedItemVariants, segmentedTrackClassName } from "@/components/ui/segmented";
import { Label } from "@/components/ui/label";
import type {
  AiApiKeyProvider,
  AiCommitMessageProvider,
  AiReasoningEffort,
  AiSettings,
  AppAppearanceMode,
  AppVisualEffects,
  AppReduceMotion,
  AppCodeFont,
  AppColorTheme,
  AppUiFont,
  CommitPlanGranularity,
  GitIdentityScope,
  GitHubConnectionStatus,
  GitHubDeviceFlow,
  GitHubRepository,
  RemoteCheckLeaseSeconds,
  SourceControlWritingStyle,
  TagPushBehavior
} from "../shared/types";
import { type DefaultCommitAction, AI_COMMIT_MESSAGE_PROVIDERS, APP_ZOOM_FACTORS, REMOTE_CHECK_LEASE_SECONDS } from "../shared/types";
import { COLOR_THEME_OPTIONS } from "./themes";
import { CODE_FONT_OPTIONS, UI_FONT_OPTIONS, type FontOption } from "./fonts";
import { getAiProviderLabel, getCliStatusMessage, isCliProvider } from "../shared/aiProvider";
import { GitIdentityFields } from "./GitIdentityFields";
import { AiGenerationSettingsFields } from "./AiGenerationSettingsFields";
import { SettingsCard, SettingsCategoryLayout, SettingsDialogFrame, SettingsPanel } from "./SettingsCategoryLayout";
import { MotionCollapse } from "./motion";
export { GitIdentityFields } from "./GitIdentityFields";

export interface SettingsDraft {
  selectedProvider: AiCommitMessageProvider;
  commitPlanGranularity: CommitPlanGranularity;
  providerModels: Record<AiCommitMessageProvider, string>;
  commitPlanModels: Record<AiCommitMessageProvider, string>;
  commitPlanReasoningEfforts: Record<AiCommitMessageProvider, AiReasoningEffort>;
  prDescriptionModels: Record<AiCommitMessageProvider, string>;
  reasoningEfforts: Record<AiCommitMessageProvider, AiReasoningEffort>;
  prDescriptionReasoningEfforts: Record<AiCommitMessageProvider, AiReasoningEffort>;
  apiKeys: Partial<Record<AiApiKeyProvider, string>>;
  clearApiKeys: Partial<Record<AiApiKeyProvider, boolean>>;
  commitMessagePrompt: string;
  prDescriptionPrompt: string;
  sourceControlWritingStyle: SourceControlWritingStyle;
  autoFetchIntervalMinutes: string;
  colorTheme: AppColorTheme;
  appearanceMode: AppAppearanceMode;
  visualEffects: AppVisualEffects;
  reduceMotion: AppReduceMotion;
  uiFont: AppUiFont;
  codeFont: AppCodeFont;
  zoomFactor: number;
  tagPushBehavior: TagPushBehavior;
  requireUpToDateUpstreamBeforeCommit: boolean;
  defaultCommitAction: DefaultCommitAction;
  remoteCheckLeaseSeconds: RemoteCheckLeaseSeconds;
  allowCherryPickingContainedCommits: boolean;
  shareAnonymousDiagnostics: boolean;
  gitIdentityName: string;
  gitIdentityEmail: string;
  gitIdentityScope: GitIdentityScope;
}

export type SettingsCategory = "appearance" | "git-identity" | "git-configuration" | "git-behaviors" | "sync" | "integrations" | "ai" | "privacy" | "diagnostics" | "about";

const categories = [
  { id: "appearance", label: "Appearance", icon: Palette },
  { id: "git-identity", label: "Git identity", icon: GitCommitHorizontal },
  { id: "git-configuration", label: "Git configuration", icon: GitFork },
  { id: "git-behaviors", label: "Git behaviors", icon: SlidersHorizontal },
  { id: "sync", label: "Sync", icon: RefreshCw },
  { id: "integrations", label: "Integrations", icon: Plug, dividerBefore: true },
  { id: "ai", label: "AI", icon: Bot },
  { id: "privacy", label: "Privacy", icon: ShieldCheck, dividerBefore: true },
  { id: "diagnostics", label: "Diagnostics", icon: Gauge },
  { id: "about", label: "About", icon: Info }
] as const;

const tagPushBehaviorOptions = [
  {
    value: "all",
    label: "Push all local tags (Default)",
    description: "After a successful branch push, Githead pushes all local tags to the same remote. This may publish tags unrelated to the branch being pushed."
  },
  {
    value: "follow",
    label: "Push reachable annotated tags",
    description: "Pushes annotated tags reachable from the pushed commits with --follow-tags. Lightweight tags stay local."
  },
  {
    value: "none",
    label: "Do not push tags automatically",
    description: "Pushes only the requested branch or ref."
  }
] as const satisfies readonly {
  value: TagPushBehavior;
  label: string;
  description: string;
}[];

const defaultCommitActionOptions: Array<{ value: DefaultCommitAction; label: string; description: string }> = [
  { value: "commit", label: "Commit (Default)", description: "Commit the staged files with your message." },
  { value: "quick-commit", label: "Quick Commit", description: "Generate a message with AI and immediately commit the selected files." },
  { value: "quick-commit-and-push", label: "Quick Commit & Push", description: "Generate a message with AI, commit the selected files, and push the branch." }
];

const remoteCheckLeaseOptions: ReadonlyArray<{ value: RemoteCheckLeaseSeconds; label: string }> = [
  { value: 0, label: "Always fetch" },
  { value: 30, label: "30 seconds" },
  { value: 60, label: "1 minute" },
  { value: 120, label: "2 minutes (Default)" },
  { value: 300, label: "5 minutes" },
  { value: 600, label: "10 minutes" }
];

export interface SettingsDialogProps {
  repoPath?: string;
  open: boolean;
  draft: SettingsDraft;
  aiSettings: AiSettings | null;
  saving: boolean;
  error: string;
  onOpenChange: (open: boolean) => void;
  onDraftChange: (draft: SettingsDraft) => void;
  onSave: (event: FormEvent<HTMLFormElement>) => void;
  onOpenPerformanceDiagnostics: () => void;
  initialCategory?: SettingsCategory;
  githubConnection?: GitHubConnectionStatus | null;
  githubConnectionLoading?: boolean;
  githubConnecting?: boolean;
  githubDeviceFlow?: GitHubDeviceFlow | null;
  githubConnectionError?: string;
  githubRepository?: GitHubRepository | null;
  onConnectGitHub?: () => void;
  onDisconnectGitHub?: () => void;
  onRetryGitHubConnection?: () => void;
  onReviewGitHubAccess?: () => void;
  onManageRemotes?: () => void;
  onOpenGitHubRepository?: () => void;
}

export function SettingsDialog({
  repoPath = "",
  open,
  draft,
  aiSettings,
  saving: parentSaving,
  error,
  onOpenChange,
  onDraftChange,
  onSave,
  onOpenPerformanceDiagnostics,
  initialCategory = "git-identity",
  githubConnection = null,
  githubConnectionLoading = false,
  githubConnecting = false,
  githubDeviceFlow = null,
  githubConnectionError = "",
  githubRepository = null,
  onConnectGitHub = () => undefined,
  onDisconnectGitHub = () => undefined,
  onRetryGitHubConnection = () => undefined,
  onReviewGitHubAccess = () => undefined,
  onManageRemotes = () => undefined,
  onOpenGitHubRepository = () => undefined
}: SettingsDialogProps): ReactNode {
  const gitConfig = useGitConfigSettings(open, repoPath, "global");
  const saving = parentSaving || gitConfig.saving;
  const [activeCategory, setActiveCategory] = useState<SettingsCategory>("git-identity");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const baselineRef = useRef("");
  const wasOpenRef = useRef(false);
  const serializedDraft = serializeSettingsDraft(draft);
  const dirty = open && baselineRef.current !== "" && (serializedDraft !== baselineRef.current || gitConfig.dirty);
  const dirtyCategories = { ...getDirtyCategories(baselineRef.current, draft), "git-configuration": gitConfig.dirty };
  const provider = draft.selectedProvider;
  const selectedTagPushBehavior = tagPushBehaviorOptions.find((option) => option.value === draft.tagPushBehavior) ?? tagPushBehaviorOptions[0];
  const footerStatus = error ? {
    key: "error",
    content: <p id="settings-git-identity-error" className="flex items-start gap-2 text-destructive" role="alert"><CircleAlert className="mt-0.5 size-4 shrink-0" aria-hidden="true" /><span>{error}</span></p>
  } : dirty ? {
    key: "dirty",
    content: <p className="text-muted-foreground" role="status">You have unsaved changes.</p>
  } : {
    key: "saved",
    content: <p className="text-muted-foreground">All changes are saved.</p>
  };

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      baselineRef.current = serializeSettingsDraft(draft);
      setActiveCategory(initialCategory);
      setConfirmDiscard(false);
    }
    wasOpenRef.current = open;
  }, [draft, initialCategory, open]);

  const requestClose = (): void => {
    if (gitConfig.saving) return;
    if (saving) {
      onOpenChange(false);
      return;
    }
    if (dirty) {
      setConfirmDiscard(true);
      return;
    }
    onOpenChange(false);
  };

  return (
    <>
      <SettingsDialogFrame
        open={open}
        busy={saving}
        title="Settings"
        status={footerStatus}
        saving={saving}
        saveDisabled={saving || gitConfig.loading || !dirty}
        cancelsOperation={saving}
        onRequestClose={requestClose}
        onSubmit={(event) => {
          event.preventDefault();
          if (saving) return;
          void gitConfig.save().then((saved) => { if (saved) onSave(event); else setActiveCategory("git-configuration"); });
        }}
      >
            <SettingsCategoryLayout
              activeCategory={activeCategory}
              categories={categories}
              disabled={saving}
              dirtyCategories={dirtyCategories}
              errorCategories={{ "git-identity": Boolean(error), "git-configuration": Boolean(gitConfig.error) }}
              onCategoryChange={setActiveCategory}
            >
                <SettingsPanel value="appearance" title="Appearance">
                  <AppearanceSettings draft={draft} saving={saving} onDraftChange={onDraftChange} />
                </SettingsPanel>
                <SettingsPanel value="git-identity" title="Git identity" description="Git uses this name and email for commits unless a repository has its own identity.">
                  <GitIdentityFields
                    idPrefix="settings-git-identity"
                    name={draft.gitIdentityName}
                    email={draft.gitIdentityEmail}
                    scope="global"
                    showScope={false}
                    disabled={saving}
                    error={error}
                    onChange={(patch) => onDraftChange({
                      ...draft,
                      ...(patch.name !== undefined ? { gitIdentityName: patch.name } : {}),
                      ...(patch.email !== undefined ? { gitIdentityEmail: patch.email } : {})
                    })}
                  />
                  <p className="text-sm text-muted-foreground">To use a different identity for one repository, right-click it and choose <strong className="font-medium text-foreground">Repository settings</strong>.</p>
                </SettingsPanel>
                <SettingsPanel value="git-configuration" title="Git configuration">
                  <GitConfigSettingsFields editor={gitConfig} disabled={saving} />
                </SettingsPanel>
                <SettingsPanel value="git-behaviors" title="Git behaviors">
                  <SettingsCard title="Commit">
                    <div className="settings-field grid max-w-2xl gap-2">
                      <Label htmlFor="default-commit-action">Default commit button</Label>
                      <select
                        id="default-commit-action"
                        className="form-select"
                        value={draft.defaultCommitAction}
                        disabled={saving}
                        aria-describedby="default-commit-action-description"
                        onChange={(event) => onDraftChange({ ...draft, defaultCommitAction: event.currentTarget.value as DefaultCommitAction })}
                      >
                        {defaultCommitActionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                      <p id="default-commit-action-description" className="text-caption text-muted-foreground">
                        {defaultCommitActionOptions.find((option) => option.value === draft.defaultCommitAction)?.description}
                      </p>
                    </div>
                    <div className="settings-toggle">
                      <input
                        id="require-up-to-date-upstream-before-commit"
                        aria-labelledby="require-up-to-date-upstream-before-commit-label"
                        aria-describedby="require-up-to-date-upstream-before-commit-description"
                        type="checkbox"
                        checked={draft.requireUpToDateUpstreamBeforeCommit}
                        disabled={saving}
                        onChange={(event) => onDraftChange({
                          ...draft,
                          requireUpToDateUpstreamBeforeCommit: event.currentTarget.checked
                        })}
                      />
                      <label htmlFor="require-up-to-date-upstream-before-commit"><span id="require-up-to-date-upstream-before-commit-label" className="text-sm font-medium">Check the upstream before committing</span>
                        <span id="require-up-to-date-upstream-before-commit-description" className="mt-1 block text-sm font-normal normal-case text-muted-foreground">
                          Block commits if the upstream is ahead or has diverged. If the remote is unreachable, Githead uses the last fetch. Branches without an upstream skip this check.
                        </span></label>
                    </div>
                    <div className="settings-field grid max-w-2xl gap-2">
                      <Label htmlFor="remote-check-lease-seconds">Reuse a remote check for</Label>
                      <select
                        id="remote-check-lease-seconds"
                        className="form-select"
                        value={draft.remoteCheckLeaseSeconds}
                        disabled={saving}
                        onChange={(event) => {
                          const value = Number(event.currentTarget.value);
                          if (REMOTE_CHECK_LEASE_SECONDS.includes(value as RemoteCheckLeaseSeconds)) {
                            onDraftChange({ ...draft, remoteCheckLeaseSeconds: value as RemoteCheckLeaseSeconds });
                          }
                        }}
                      >
                        {remoteCheckLeaseOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                      </select>
                      <p className="text-caption text-muted-foreground">
                        During this interval, commits use the last upstream check instead of fetching again.
                      </p>
                    </div>
                  </SettingsCard>
                  <SettingsCard title="Push">
                    <div className="settings-field grid max-w-2xl gap-2">
                      <Label htmlFor="tag-push-behavior">Tag push behavior</Label>
                      <select
                        id="tag-push-behavior"
                        className="form-select"
                        value={draft.tagPushBehavior}
                        disabled={saving}
                        aria-describedby="tag-push-behavior-description tag-push-behavior-help"
                        onChange={(event) => onDraftChange({ ...draft, tagPushBehavior: event.currentTarget.value as TagPushBehavior })}
                      >
                        {tagPushBehaviorOptions.map((option) => (
                          <option key={option.value} value={option.value}>{option.label}</option>
                        ))}
                      </select>
                      {draft.tagPushBehavior === "all" ? (
                        <p id="tag-push-behavior-description" className="dialog-notice" data-tone="neutral" role="note">
                          <CircleAlert aria-hidden="true" />
                          <span>{selectedTagPushBehavior.description}</span>
                        </p>
                      ) : (
                        <p id="tag-push-behavior-description" className="text-caption text-muted-foreground">{selectedTagPushBehavior.description}</p>
                      )}
                      <p id="tag-push-behavior-help" className="text-caption text-muted-foreground">You can still create, push, or delete individual tags manually.</p>
                    </div>
                  </SettingsCard>
                  <SettingsCard title="Cherry-pick">
                    <div className="settings-toggle">
                      <input
                        id="allow-contained-cherry-pick"
                        aria-labelledby="allow-contained-cherry-pick-label"
                        aria-describedby="allow-contained-cherry-pick-description"
                        type="checkbox"
                        checked={draft.allowCherryPickingContainedCommits}
                        disabled={saving}
                        onChange={(event) => onDraftChange({
                          ...draft,
                          allowCherryPickingContainedCommits: event.currentTarget.checked
                        })}
                      />
                      <label htmlFor="allow-contained-cherry-pick"><span id="allow-contained-cherry-pick-label" className="text-sm font-medium">Allow commits already contained in the current branch</span>
                        <span id="allow-contained-cherry-pick-description" className="mt-1 block text-sm font-normal normal-case text-muted-foreground">
                          Useful for reapplying reverted changes. Git may stop on an empty cherry-pick if the changes already exist.
                        </span></label>
                    </div>
                  </SettingsCard>
                </SettingsPanel>
                <SettingsPanel value="sync" title="Sync" description="Githead fetches changes in the background while open. You can override this schedule for each repository.">
                  <div className="settings-field grid gap-2">
                    <Label htmlFor="auto-fetch-interval">Auto-fetch interval</Label>
                    <div className="flex items-center gap-2 text-sm">
                      <Input id="auto-fetch-interval" type="number" min={0} max={1440} step={1} aria-describedby="auto-fetch-help" value={draft.autoFetchIntervalMinutes} disabled={saving} onChange={(event) => onDraftChange({ ...draft, autoFetchIntervalMinutes: event.target.value })} />
                      <span>minutes</span>
                    </div>
                    <p id="auto-fetch-help" className="text-sm text-muted-foreground">The default is 10 minutes. Enter 0 to turn off automatic fetch.</p>
                  </div>
                </SettingsPanel>
                <SettingsPanel value="integrations" title="Integrations">
                  <GitHubIntegrationSettings
                    connection={githubConnection}
                    loading={githubConnectionLoading}
                    connecting={githubConnecting}
                    deviceFlow={githubDeviceFlow}
                    error={githubConnectionError}
                    repository={githubRepository}
                    disabled={saving}
                    onConnect={onConnectGitHub}
                    onDisconnect={onDisconnectGitHub}
                    onRetry={onRetryGitHubConnection}
                    onReviewAccess={onReviewGitHubAccess}
                    onManageRemotes={onManageRemotes}
                    onOpenRepository={onOpenGitHubRepository}
                  />
                </SettingsPanel>
                <SettingsPanel value="ai" title="AI">
                  <div className="grid min-w-0 gap-4">
                    <SettingsCard title="Connection">
                      <div className="settings-field grid gap-2">
                        <Label htmlFor="ai-provider">Provider</Label>
                        <select id="ai-provider" className="form-select" value={draft.selectedProvider} disabled={saving} onChange={(event) => onDraftChange({ ...draft, selectedProvider: event.target.value as AiCommitMessageProvider })}>
                          {AI_COMMIT_MESSAGE_PROVIDERS.map((item) => <option key={item} value={item}>{getAiProviderLabel(item)}</option>)}
                        </select>
                      </div>
                      {isCliProvider(provider) ? (
                        <div className="dialog-notice" data-tone="neutral">
                          <div className="flex items-center justify-between gap-3"><span className="font-medium">{getAiProviderLabel(provider)} status</span><Badge variant="secondary">CLI</Badge></div>
                          <p className="text-muted-foreground">{getCliStatusMessage(aiSettings, provider)}</p>
                        </div>
                      ) : (
                        <div className="settings-field grid gap-2">
                          <Label htmlFor="ai-api-key">{getAiProviderLabel(provider)} API Key</Label>
                          <Input id="ai-api-key" type="password" autoComplete="off" placeholder="Leave blank to keep existing key" value={draft.apiKeys[provider] ?? ""} disabled={saving} onChange={(event) => onDraftChange({ ...draft, apiKeys: { ...draft.apiKeys, [provider]: event.target.value }, clearApiKeys: { ...draft.clearApiKeys, [provider]: false } })} />
                        </div>
                      )}
                    </SettingsCard>

                    <AiGenerationSettingsFields draft={draft} disabled={saving} enabled={open} idPrefix="ai" onDraftChange={onDraftChange} />
                  </div>
                </SettingsPanel>
                <SettingsPanel value="privacy" title="Privacy">
                  <div className="settings-toggle">
                    <input
                      id="share-anonymous-diagnostics"
                      aria-labelledby="share-anonymous-diagnostics-label"
                      aria-describedby="share-anonymous-diagnostics-description"
                      type="checkbox"
                      checked={draft.shareAnonymousDiagnostics}
                      disabled={saving}
                      onChange={(event) => onDraftChange({
                        ...draft,
                        shareAnonymousDiagnostics: event.currentTarget.checked
                      })}
                    />
                    <label htmlFor="share-anonymous-diagnostics"><span id="share-anonymous-diagnostics-label" className="text-sm font-medium">Share anonymous diagnostics</span>
                      <span id="share-anonymous-diagnostics-description" className="mt-1 block text-sm font-normal normal-case text-muted-foreground">
                        Send error reports, operation results, and related diagnostic events to Sentry. Turn this off to stop Githead analytics and tracking.
                      </span></label>
                  </div>
                  <p className="text-sm text-muted-foreground">
                    Performance diagnostics stay on this device and are always available under Diagnostics.
                  </p>
                </SettingsPanel>
                <SettingsPanel value="diagnostics" title="Diagnostics" description="Githead measures process, command, and refresh performance only while the diagnostics dialog is open.">
                  <Button className="justify-self-start" type="button" variant="outline" disabled={saving} onClick={onOpenPerformanceDiagnostics}>
                    <Gauge aria-hidden="true" />
                    Open performance diagnostics
                  </Button>
                </SettingsPanel>
                <SettingsPanel value="about" title="About Githead">
                  <dl className="grid gap-2 text-sm">
                    <div className="grid gap-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:items-baseline">
                      <dt className="text-muted-foreground">Version</dt>
                      <dd className="selectable-text tabular-nums">{__APP_VERSION__}</dd>
                    </div>
                    <div className="grid gap-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:items-baseline">
                      <dt className="text-muted-foreground">Build date</dt>
                      <dd className="selectable-text tabular-nums"><time dateTime={__APP_BUILD_DATE__}>{formatSettingsTimestamp(__APP_BUILD_DATE__)}</time></dd>
                    </div>
                  </dl>
                </SettingsPanel>
            </SettingsCategoryLayout>
      </SettingsDialogFrame>

      <Dialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
        <DialogContent className="sm:max-w-[440px]">
          <DialogHeader><DialogTitle>Discard unsaved settings?</DialogTitle><DialogDescription>Your changes, including appearance previews, will be restored to their saved values.</DialogDescription></DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setConfirmDiscard(false)}>Keep editing</Button>
            <Button type="button" variant="destructive" onClick={() => { setConfirmDiscard(false); onOpenChange(false); }}>Discard changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const colorModes = [
  { value: "system", name: "System", icon: Monitor },
  { value: "light", name: "Light", icon: Sun },
  { value: "dark", name: "Dark", icon: Moon }
] as const;

const visualEffects = [
  { value: "off", name: "Off", description: "Flat controls and solid panels." },
  { value: "standard", name: "Standard", description: "Shaded controls, pointer and graph highlights, and start screen lighting." },
  { value: "full", name: "Full", description: "Adds glass blur to Standard effects. Uses more graphics power." }
] as const;

const motionOptions = [
  { value: "system", name: "Follow system" },
  { value: "always", name: "Always" }
] as const;

function AppearanceChoices<T extends string>({ label, name, value, options, onChange }: {
  label: string;
  name: string;
  value: T;
  options: readonly { value: T; name: string; icon?: typeof Monitor; description?: string }[];
  onChange: (value: T) => void;
}): ReactNode {
  return <div className="appearance-choices" role="radiogroup" aria-labelledby={`${name}-label`}>
    <span id={`${name}-label`} className="text-heading">{label}</span>
    <div className={segmentedTrackClassName} data-slot="segmented">
      {options.map(({ value: option, name: text, icon: Icon, description }) => (
        <label
          key={option}
          data-slot="segmented-item"
          data-state={value === option ? "active" : "inactive"}
          className={segmentedItemVariants()}
          title={description}
        >
          <input
            className="sr-only"
            type="radio"
            name={name}
            value={option}
            checked={value === option}
            aria-describedby={description ? `${name}-${option}-description` : undefined}
            onChange={() => onChange(option)}
          />
          {Icon ? <Icon aria-hidden="true" /> : null}
          {text}
          {description ? <span className="sr-only" id={`${name}-${option}-description`} aria-hidden="true">{description}</span> : null}
        </label>
      ))}
    </div>
  </div>;
}

function AppearanceSettings({ draft, saving, onDraftChange }: Pick<SettingsDialogProps, "draft" | "saving" | "onDraftChange">): ReactNode {
  const zoom = formatZoomFactor(draft.zoomFactor);
  return <fieldset className="grid min-w-0 gap-4" disabled={saving}>
    <div className="grid min-w-0 gap-3">
      <AppearanceChoices
        label="Color mode"
        name="appearance-mode"
        value={draft.appearanceMode}
        options={colorModes}
        onChange={(appearanceMode) => onDraftChange({ ...draft, appearanceMode })}
      />
      <fieldset className="min-w-0">
        <legend className="mb-2 text-heading">Color theme</legend>
        <div className="theme-picker-grid">
          {COLOR_THEME_OPTIONS.map((theme) => (
            <label key={theme.id} className="theme-option" title={theme.description}>
              <input
                className="sr-only"
                type="radio"
                name="color-theme"
                value={theme.id}
                checked={draft.colorTheme === theme.id}
                onChange={() => onDraftChange({ ...draft, colorTheme: theme.id })}
              />
              <span className="theme-swatches" aria-hidden="true">
                {theme.swatches.map((swatch) => <span key={swatch} style={{ backgroundColor: swatch }} />)}
              </span>
              <span>{theme.name}<span className="sr-only"> {theme.description}</span></span>
              <Check className="theme-option-check" aria-hidden="true" />
            </label>
          ))}
        </div>
      </fieldset>
    </div>

    <div className="grid min-w-0 gap-3 border-t pt-4">
      <div className="grid gap-1">
        <div className="flex items-center justify-between">
          <label className="text-heading text-foreground" htmlFor="interface-scale">Interface scale</label>
          <output className="text-sm font-medium tabular-nums" htmlFor="interface-scale">{zoom}</output>
        </div>
        <div className="interface-scale-slider-wrap">
          <input
            id="interface-scale"
            className="interface-scale-slider"
            type="range"
            min={0}
            max={APP_ZOOM_FACTORS.length - 1}
            step={1}
            value={Math.max(0, APP_ZOOM_FACTORS.indexOf(draft.zoomFactor as typeof APP_ZOOM_FACTORS[number]))}
            aria-valuetext={zoom}
            onChange={(event) => {
              const zoomFactor = APP_ZOOM_FACTORS[Number(event.currentTarget.value)];
              if (zoomFactor !== undefined) onDraftChange({ ...draft, zoomFactor });
            }}
          />
          <div className="interface-scale-notches text-caption tabular-nums" aria-hidden="true">
            {APP_ZOOM_FACTORS.map((factor, index) => (
              <span key={factor} className={factor === 1 ? "is-default" : undefined}>
                {factor === 1 ? <span>100% Default</span> : null}
                {index === 0 || index === APP_ZOOM_FACTORS.length - 1 ? <span>{formatZoomFactor(factor)}</span> : null}
              </span>
            ))}
          </div>
        </div>
      </div>
      <div className="font-setting-grid">
        <FontSetting id="ui-font" label="Interface font" value={draft.uiFont} options={UI_FONT_OPTIONS} sample="Aa 123 · Repository status" onChange={(uiFont) => onDraftChange({ ...draft, uiFont })} />
        <FontSetting id="code-font" label="Code font" value={draft.codeFont} options={CODE_FONT_OPTIONS} sample="const branch = 'main';  =>  !=" onChange={(codeFont) => onDraftChange({ ...draft, codeFont })} />
      </div>
    </div>

    <div className="grid min-w-0 gap-3 border-t pt-4">
      <div className="grid gap-1">
        <AppearanceChoices
          label="Visual effects"
          name="visual-effects"
          value={draft.visualEffects}
          options={visualEffects}
          onChange={(effects) => onDraftChange({ ...draft, visualEffects: effects })}
        />
        <p className="text-sm text-muted-foreground">{visualEffects.find((item) => item.value === draft.visualEffects)?.description}</p>
      </div>
      <AppearanceChoices
        label="Reduce motion"
        name="reduce-motion"
        value={draft.reduceMotion}
        options={motionOptions}
        onChange={(reduceMotion) => onDraftChange({ ...draft, reduceMotion })}
      />
    </div>
  </fieldset>;
}

function FontSetting<T extends string>({ id, label, value, options, sample, onChange }: {
  id: string;
  label: string;
  value: T;
  options: readonly FontOption<T>[];
  sample: string;
  onChange: (value: T) => void;
}): ReactNode {
  const selected = options.find((option) => option.id === value) ?? options[0];
  return <div className="grid min-w-0 gap-2">
    <Label htmlFor={id}>{label}</Label>
    <select id={id} className="form-select" value={value} aria-describedby={`${id}-help`} onChange={(event) => onChange(event.currentTarget.value as T)}>
      {options.map((option) => <option key={option.id} value={option.id}>{option.name}</option>)}
    </select>
    <p id={`${id}-help`} className="sr-only">{selected?.description}</p>
    <div className="truncate text-sm text-muted-foreground" style={{ fontFamily: selected?.previewFamily }} aria-hidden="true">{sample}</div>
  </div>;
}

function GitHubIntegrationSettings({
  connection,
  loading,
  connecting,
  deviceFlow,
  error,
  repository,
  disabled,
  onConnect,
  onDisconnect,
  onRetry,
  onReviewAccess,
  onManageRemotes,
  onOpenRepository
}: {
  connection: GitHubConnectionStatus | null;
  loading: boolean;
  connecting: boolean;
  deviceFlow: GitHubDeviceFlow | null;
  error: string;
  repository: GitHubRepository | null;
  disabled: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
  onRetry: () => void;
  onReviewAccess: () => void;
  onManageRemotes: () => void;
  onOpenRepository: () => void;
}): ReactNode {
  const status = connection?.state ?? "anonymous";
  const requiresConnection = status === "anonymous" || connection?.failure?.kind === "authentication";
  const authenticated = connection?.source !== "anonymous" && !requiresConnection;
  const resetAt = connection?.failure?.retryAfterAt ?? connection?.failure?.rateLimit?.resetAt ?? null;
  return <SettingsCard title="GitHub" description="Connect an account for workflow runs, issues, and pull requests.">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="min-w-0 flex-1 text-sm">{loading ? "Checking GitHub connection…" : connection?.message ?? "GitHub is not connected."}</p>
      <Badge variant={status === "authenticated" ? "secondary" : status === "unauthorized" || status === "rateLimited" ? "destructive" : "outline"}>
        {formatGitHubConnectionState(status)}
      </Badge>
    </div>

    <dl className="grid gap-2 border-y py-3 text-sm wrap-anywhere">
      <div className="grid gap-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:items-baseline"><dt className="text-muted-foreground">Active account</dt><dd className="font-medium">{connection?.accountLogin ? `@${connection.accountLogin}` : authenticated ? "Authenticated account unavailable" : "No account"}</dd></div>
      <div className="grid gap-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:items-baseline"><dt className="text-muted-foreground">Access</dt><dd className="font-medium">{formatGitHubAccess(connection)}</dd></div>
      <div className="grid gap-1 sm:grid-cols-[130px_minmax(0,1fr)] sm:items-baseline"><dt className="text-muted-foreground">Credential source</dt><dd className="font-medium">{formatGitHubSource(connection?.source ?? "anonymous")}</dd></div>
    </dl>

    <div className="min-w-0">
      <MotionCollapse present={Boolean(resetAt)} className="pb-4">
        <p className="dialog-notice" data-tone="warning" role="status"><Clock aria-hidden="true" /><span>GitHub expects access to resume {resetAt ? formatSettingsTimestamp(resetAt) : ""}. Cached results remain visible.</span></p>
      </MotionCollapse>
      <MotionCollapse present={Boolean(error)} className="pb-4">
        <p className="dialog-notice" data-tone="danger" role="alert"><CircleAlert aria-hidden="true" /><span>{error}</span></p>
      </MotionCollapse>
      <MotionCollapse present={deviceFlow !== null} className="pb-4">{deviceFlow ? <div className="dialog-notice" data-tone="info" role="status">
        <div className="grid gap-3">
          <div><p className="text-sm font-medium">Enter this code on GitHub</p><p className="mt-1 font-mono text-2xl font-semibold tracking-[0.2em] selectable-text">{deviceFlow.userCode}</p></div>
          <p className="text-sm text-muted-foreground">Githead is waiting for authorization. This code expires {formatSettingsTimestamp(deviceFlow.expiresAt)}.</p>
          <Button type="button" variant="outline" className="w-fit" disabled={disabled} onClick={() => void window.githead.openExternalUrl({ url: deviceFlow.verificationUri })}><ExternalLink />Open GitHub</Button>
        </div>
      </div> : null}</MotionCollapse>
      <div className="flex flex-wrap gap-2">
        {requiresConnection ? <Button type="button" disabled={disabled || connecting} onClick={onConnect}>{connecting ? <Loader2 className="animate-spin" /> : <GitFork />}{connecting ? "Waiting for GitHub…" : "Connect GitHub"}</Button> : null}
        {status === "offline" || status === "rateLimited" || status === "unauthorized" ? <Button type="button" variant="outline" disabled={disabled || loading} onClick={onRetry}><RefreshCw />Retry</Button> : null}
        {status === "unauthorized" || authenticated ? <Button type="button" variant="outline" disabled={disabled} onClick={onReviewAccess}><ExternalLink />Review access</Button> : null}
        <Button type="button" variant="outline" disabled={disabled} onClick={onManageRemotes}>Manage remotes</Button>
        {repository ? <Button type="button" variant="outline" disabled={disabled} onClick={onOpenRepository}><ExternalLink />Open repository</Button> : null}
        {connection?.source === "githubApp" && status !== "anonymous" ? <Button type="button" variant="ghost" disabled={disabled || connecting} onClick={onDisconnect}>Disconnect</Button> : null}
      </div>
    </div>

    <div className="grid gap-1 text-caption text-muted-foreground">
      <p>For private repositories, install the Githead GitHub App on each repository.</p>
      <p>Githead requests read access to Actions and Contents and read/write access to Pull requests. To create issues, grant write access to Issues.</p>
    </div>
  </SettingsCard>;
}

function formatGitHubConnectionState(state: GitHubConnectionStatus["state"]): string {
  if (state === "authenticated") return "Authenticated";
  if (state === "unauthorized") return "Unauthorized";
  if (state === "rateLimited") return "Rate limited";
  if (state === "offline") return "Offline";
  return "Anonymous";
}

function formatGitHubAccess(connection: GitHubConnectionStatus | null): string {
  if (!connection || connection.state === "anonymous") return "Anonymous public access";
  if (connection.repositoryAccess === "granted") return "Repository access granted";
  if (connection.repositoryAccess === "missing") return "Repository access not granted";
  return formatGitHubConnectionState(connection.state);
}

function formatGitHubSource(source: GitHubConnectionStatus["source"]): string {
  if (source === "githubApp") return "Githead GitHub App";
  if (source === "environment") return "Environment token";
  if (source === "gh") return "GitHub CLI";
  return "None";
}

function formatSettingsTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

function serializeSettingsDraft(draft: SettingsDraft): string { return JSON.stringify(draft); }
function formatZoomFactor(zoomFactor: number): string { return `${Math.round(zoomFactor * 100)}%`; }

function getDirtyCategories(baseline: string, draft: SettingsDraft): Record<SettingsCategory, boolean> {
  if (!baseline) return { appearance: false, "git-identity": false, "git-configuration": false, "git-behaviors": false, sync: false, integrations: false, ai: false, privacy: false, diagnostics: false, about: false };
  const saved = JSON.parse(baseline) as SettingsDraft;
  return {
    appearance: saved.visualEffects !== draft.visualEffects || saved.reduceMotion !== draft.reduceMotion || saved.colorTheme !== draft.colorTheme || saved.appearanceMode !== draft.appearanceMode || saved.uiFont !== draft.uiFont || saved.codeFont !== draft.codeFont || saved.zoomFactor !== draft.zoomFactor,
    "git-identity": saved.gitIdentityName !== draft.gitIdentityName || saved.gitIdentityEmail !== draft.gitIdentityEmail,
    "git-configuration": false,
    "git-behaviors": saved.tagPushBehavior !== draft.tagPushBehavior
      || saved.requireUpToDateUpstreamBeforeCommit !== draft.requireUpToDateUpstreamBeforeCommit
      || saved.defaultCommitAction !== draft.defaultCommitAction
      || saved.remoteCheckLeaseSeconds !== draft.remoteCheckLeaseSeconds
      || saved.allowCherryPickingContainedCommits !== draft.allowCherryPickingContainedCommits,
    sync: saved.autoFetchIntervalMinutes !== draft.autoFetchIntervalMinutes,
    integrations: false,
    ai: JSON.stringify({ selectedProvider: saved.selectedProvider, commitPlanGranularity: saved.commitPlanGranularity, providerModels: saved.providerModels, commitPlanModels: saved.commitPlanModels, commitPlanReasoningEfforts: saved.commitPlanReasoningEfforts, prDescriptionModels: saved.prDescriptionModels, reasoningEfforts: saved.reasoningEfforts, prDescriptionReasoningEfforts: saved.prDescriptionReasoningEfforts, apiKeys: saved.apiKeys, clearApiKeys: saved.clearApiKeys, commitMessagePrompt: saved.commitMessagePrompt, prDescriptionPrompt: saved.prDescriptionPrompt, sourceControlWritingStyle: saved.sourceControlWritingStyle }) !== JSON.stringify({ selectedProvider: draft.selectedProvider, commitPlanGranularity: draft.commitPlanGranularity, providerModels: draft.providerModels, commitPlanModels: draft.commitPlanModels, commitPlanReasoningEfforts: draft.commitPlanReasoningEfforts, prDescriptionModels: draft.prDescriptionModels, reasoningEfforts: draft.reasoningEfforts, prDescriptionReasoningEfforts: draft.prDescriptionReasoningEfforts, apiKeys: draft.apiKeys, clearApiKeys: draft.clearApiKeys, commitMessagePrompt: draft.commitMessagePrompt, prDescriptionPrompt: draft.prDescriptionPrompt, sourceControlWritingStyle: draft.sourceControlWritingStyle }),
    privacy: saved.shareAnonymousDiagnostics !== draft.shareAnonymousDiagnostics,
    diagnostics: false,
    about: false
  };
}
