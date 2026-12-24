import { createAiInputSizeWarning, type AiInputLimitResolver } from "./aiInputSizeWarning";
import type { AiApiKeyProvider, AiCommitMessageProvider, AiReasoningEffort, AiSettings, GenerateCommitMessageRequest, GenerateCommitMessageResult, GetAiReasoningCapabilitiesRequest, GitOperationResult } from "../shared/types";
import {
  recordAiGenerationRecovery,
  recordAiPreflightFailure,
  reportAiEmptyResponse,
  reportAiGenerationFailure
} from "./aiOperationReporter";
import type { AiSettingsService } from "./aiSettingsService";
import { getAiProviderLabel, isApiKeyProvider, isCliProvider } from "../shared/aiProvider";
import {
  AnthropicCommitMessageProvider,
  ClaudeCodeCommitMessageProvider,
  CodexCliCommitMessageProvider,
  OpenAiCommitMessageProvider,
  OpenRouterCommitMessageProvider,
  generateCompleteText,
  type CommitMessageProvider
} from "./commitMessageProviders";
import {
  createCommitMessageSystemPrompt,
  createCommitMessageUserPrompt,
  MessageDiffSampler,
  normalizeGeneratedMessage,
  prepareMessageDiff,
  type MessageDiff
} from "./commitMessagePromptBuilder";
import type { ProcessRunner } from "./processRunner";
import type { VcsService } from "./vcsService";

/** The VCS backend supplies the selected change diff for the model. */
type ChangeDiffProvider = Pick<VcsService, "getStagedDiff"> & Partial<Pick<VcsService, "getStashDiff" | "getCommitHistory" | "streamStagedDiff" | "getStagedChangesFingerprint">>;

interface MessageSource {
  /** Its stdout can be empty; `diff` holds the text for the prompt. */
  result: GitOperationResult;
  diff: MessageDiff;
  /** Reports whether the staged changes differ from the ones in `diff`. Absent for sources that are not staged changes. */
  hasChanged?: () => Promise<boolean>;
}

type Fetch = typeof fetch;

export interface AiReasoningCapabilityResolver extends AiInputLimitResolver {
  getCapabilities(request: GetAiReasoningCapabilitiesRequest, signal?: AbortSignal): Promise<{
    status: "supported" | "unsupported" | "unknown";
    supportedEfforts: AiReasoningEffort[];
  }>;
}

export class CommitMessageService {
  constructor(
    private readonly resolveService: (repoPath: string) => ChangeDiffProvider | Promise<ChangeDiffProvider>,
    private readonly settingsService: AiSettingsService,
    private readonly fetchImpl: Fetch = fetch,
    private readonly runner?: ProcessRunner,
    private readonly reasoningCapabilities?: AiReasoningCapabilityResolver
  ) {}

  async generateCommitMessage(request: GenerateCommitMessageRequest, signal?: AbortSignal, onWarning?: (warning: string) => void): Promise<GenerateCommitMessageResult> {
    return this.generate(request, signal, onWarning);
  }

  /** Generate from a captured selection without modifying the index. The caller validates it before committing. */
  async generateCommitMessageFromDiff(request: GenerateCommitMessageRequest, diff: string, signal?: AbortSignal, onWarning?: (warning: string) => void): Promise<GenerateCommitMessageResult> {
    return this.generate(request, signal, onWarning, diff);
  }

  private async generate(request: GenerateCommitMessageRequest, signal?: AbortSignal, onWarning?: (warning: string) => void, selectedDiff?: string): Promise<GenerateCommitMessageResult> {
    let selectedProvider: AiCommitMessageProvider | undefined;
    let inputWarning = "";
    try {
      throwIfAborted(signal);
      const settings = await this.settingsService.getGenerationSettings(request.repoPath);
      throwIfAborted(signal);
      selectedProvider = settings.selectedProvider;
      const providerSettings = settings.providers[selectedProvider];
      const providerLabel = getAiProviderLabel(selectedProvider);

      const resolution = await resolveAiProvider(
        settings,
        providerSettings.model,
        this.settingsService,
        this.fetchImpl,
        this.runner
      );
      throwIfAborted(signal);
      if (resolution.kind === "error") {
        recordAiPreflightFailure("commit-message", selectedProvider, resolution.category);
        return createFailure(request.repoPath, resolution.message);
      }

      const service = await this.resolveService(request.repoPath);
      const target = request.stashSelection ? "stash" : "commit";
      const [source, recentCommits] = await Promise.all([
        selectedDiff !== undefined
          ? createBufferedSource({ repoPath: request.repoPath, exitCode: 0, stdout: selectedDiff, stderr: "" })
          : request.stashSelection
          ? Promise.resolve(service.getStashDiff?.(request.repoPath, request.stashSelection)
            ?? createFailure(request.repoPath, "Stash message generation is not available for this repository.")).then(createBufferedSource)
          : readStagedSource(service, request.repoPath),
        target === "commit" && settings.sourceControlWritingStyle.mode === "repo_conventions"
          ? service.getCommitHistory?.({ repoPath: request.repoPath, limit: 12, scope: "all" }).catch(() => [])
            ?? Promise.resolve([])
          : Promise.resolve([])
      ]);
      throwIfAborted(signal);
      if (source.result.exitCode !== 0) {
        return source.result;
      }

      const promptDiff = source.diff;
      if (!promptDiff.text) {
        return createFailure(request.repoPath, target === "stash"
          ? "The selected stash scope has no changes."
          : "Stage changes before generating a commit message.");
      }

      const reasoningEffort = await resolveReasoningEffort(
        this.reasoningCapabilities,
        selectedProvider,
        providerSettings.model,
        providerSettings.reasoningEffort,
        signal
      );
      throwIfAborted(signal);
      const systemPrompt = createCommitMessageSystemPrompt(settings.sourceControlWritingStyle, target);
      const userPrompt = createCommitMessageUserPrompt(
        settings.commitMessagePrompt,
        promptDiff.text,
        request.additionalContext,
        settings.sourceControlWritingStyle,
        recentCommits.map((commit) => commit.subject),
        target
      );
      const sizeWarning = await createAiInputSizeWarning(
        { provider: selectedProvider, model: providerSettings.model },
        `${systemPrompt}\n${userPrompt}`,
        this.reasoningCapabilities,
        signal,
        Boolean(promptDiff.warning)
      );
      inputWarning = [promptDiff.warning, sizeWarning].filter(Boolean).join("\n");
      if (inputWarning) onWarning?.(inputWarning);
      const generation = await generateCompleteText(resolution.provider, {
        repoPath: request.repoPath,
        model: providerSettings.model,
        ...(signal ? { signal } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        systemPrompt,
        userPrompt
      });
      const normalizedMessage = normalizeGeneratedMessage(generation.text);
      const message = target === "stash" ? normalizedMessage.split(/\r?\n/, 1)[0]?.trim() ?? "" : normalizedMessage;
      throwIfAborted(signal);
      if (!message) {
        reportAiEmptyResponse("commit-message", selectedProvider);
        return createFailure(request.repoPath, [inputWarning, `${providerLabel} returned an empty ${target} message.`].filter(Boolean).join("\n"));
      }

      if (generation.retriedAfterLength) {
        recordAiGenerationRecovery("commit-message", selectedProvider);
      }

      const sourceChanged = source.hasChanged
        ? await hasStagedSourceChanged(source.hasChanged, signal)
        : undefined;

      return {
        repoPath: request.repoPath,
        exitCode: 0,
        stdout: message,
        ...(sourceChanged === undefined ? {} : { sourceChanged }),
        stderr: [inputWarning, generation.retriedAfterLength
          ? "The first generation reached its output limit. Githead retried with a larger limit."
          : ""].filter(Boolean).join("\n")
      };
    } catch (error) {
      if (signal?.aborted) {
        throw signal.reason ?? error;
      }
      reportAiGenerationFailure("commit-message", selectedProvider, error);
      return createFailure(
        request.repoPath,
        [inputWarning, error instanceof Error ? error.message : "Unable to generate commit message."].filter(Boolean).join("\n")
      );
    }
  }
}

function createBufferedSource(result: GitOperationResult): MessageSource {
  return { result, diff: prepareMessageDiff(result.stdout.trim()) };
}

async function readStagedSource(service: ChangeDiffProvider, repoPath: string): Promise<MessageSource> {
  if (!service.streamStagedDiff || !service.getStagedChangesFingerprint) {
    const source = createBufferedSource(await service.getStagedDiff(repoPath));
    const startingDiff = source.result.stdout.trim();
    return {
      ...source,
      hasChanged: async () => {
        const latest = await service.getStagedDiff(repoPath);
        return latest.exitCode !== 0 || latest.stdout.trim() !== startingDiff;
      }
    };
  }

  // Read the fingerprint first. If the staged changes move between the two
  // reads, the final check then reports a change instead of missing it.
  const fingerprint = await service.getStagedChangesFingerprint(repoPath);
  const sampler = new MessageDiffSampler();
  const result = await service.streamStagedDiff(repoPath, (text) => sampler.write(text));
  return {
    result,
    diff: sampler.finish(),
    hasChanged: async () => fingerprint === null
      || await service.getStagedChangesFingerprint?.(repoPath) !== fingerprint
  };
}

async function hasStagedSourceChanged(hasChanged: () => Promise<boolean>, signal?: AbortSignal): Promise<boolean> {
  throwIfAborted(signal);
  try {
    const changed = await hasChanged();
    throwIfAborted(signal);
    return changed;
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    return true;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) {
    return;
  }

  throw signal.reason ?? new DOMException("Operation was cancelled.", "AbortError");
}

export async function resolveReasoningEffort(
  resolver: AiReasoningCapabilityResolver | undefined,
  provider: AiCommitMessageProvider,
  model: string,
  effort: AiReasoningEffort,
  signal?: AbortSignal
): Promise<AiReasoningEffort | undefined> {
  if (!resolver) {
    return undefined;
  }
  const capabilities = await resolver.getCapabilities({ provider, model }, signal);
  return capabilities.status === "supported" && capabilities.supportedEfforts.includes(effort)
    ? effort
    : undefined;
}

export type AiProviderResolution =
  | { kind: "ready"; provider: CommitMessageProvider }
  | { kind: "error"; category: "authentication" | "configuration"; message: string };

/**
 * Shared preflight for AI generation features: verifies the selected
 * provider's model, API key, and CLI authentication, then constructs the
 * provider. `model` is passed in because callers resolve it differently
 * (e.g. PR descriptions fall back to the commit message model).
 */
export async function resolveAiProvider(
  settings: AiSettings,
  model: string,
  settingsService: AiSettingsService,
  fetchImpl: Fetch,
  runner?: ProcessRunner
): Promise<AiProviderResolution> {
  const selectedProvider = settings.selectedProvider;
  const providerLabel = getAiProviderLabel(selectedProvider);

  if (!model.trim()) {
    return { kind: "error", category: "configuration", message: `${providerLabel} model is not configured.` };
  }

  const apiKey = isApiKeyProvider(selectedProvider)
    ? await settingsService.getApiKey(selectedProvider)
    : null;
  if (isApiKeyProvider(selectedProvider) && !apiKey) {
    return { kind: "error", category: "configuration", message: `${providerLabel} API key is not configured.` };
  }

  if (isCliProvider(selectedProvider)) {
    const status = settings.cliStatus[selectedProvider];
    if (!status.detected || !status.authenticated) {
      return { kind: "error", category: "authentication", message: `${providerLabel} is not authenticated.` };
    }
  }

  return {
    kind: "ready",
    provider: createProvider(selectedProvider, apiKey, fetchImpl, runner)
  };
}

function createProvider(
  provider: AiCommitMessageProvider,
  apiKey: string | null,
  fetchImpl: Fetch,
  runner?: ProcessRunner
): CommitMessageProvider {
  switch (provider) {
    case "openrouter":
      return new OpenRouterCommitMessageProvider(requireApiKey(provider, apiKey), fetchImpl);
    case "openai":
      return new OpenAiCommitMessageProvider(requireApiKey(provider, apiKey), fetchImpl);
    case "anthropic":
      return new AnthropicCommitMessageProvider(requireApiKey(provider, apiKey), fetchImpl);
    case "codex-cli":
      if (!runner) {
        throw new Error("Codex CLI runner is not configured.");
      }
      return new CodexCliCommitMessageProvider(runner);
    case "claude-code":
      if (!runner) {
        throw new Error("Claude Code runner is not configured.");
      }
      return new ClaudeCodeCommitMessageProvider(runner);
  }
}

function requireApiKey(provider: AiApiKeyProvider, apiKey: string | null): string {
  if (!apiKey) {
    throw new Error(`${getAiProviderLabel(provider)} API key is not configured.`);
  }

  return apiKey;
}

function createFailure(repoPath: string, stderr: string): GitOperationResult {
  return {
    repoPath,
    exitCode: -1,
    stdout: "",
    stderr
  };
}
