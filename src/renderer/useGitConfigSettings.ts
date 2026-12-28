import { useCallback, useEffect, useRef, type Dispatch, type SetStateAction } from "react";
import {
  changedGitConfigValues, emptyGitConfigValues,
  type GitConfigScope, type GitConfigSettings, type GitConfigValues
} from "../shared/gitConfig";
import { useLatestState } from "./useLatestState";

interface LoadedConfig {
  settings: GitConfigSettings;
  draft: GitConfigValues;
}

type EditorState =
  | { kind: "closed" }
  /** `previous` keeps the edits of a reload, which stay if the reload fails. */
  | { kind: "loading"; request: number; previous: LoadedConfig | null }
  | { kind: "failed"; error: string }
  | { kind: "editing"; config: LoadedConfig; error: string }
  | { kind: "saving"; request: number; config: LoadedConfig };

const CLOSED: EditorState = { kind: "closed" };
const EMPTY_VALUES = emptyGitConfigValues();

function getConfig(state: EditorState): LoadedConfig | null {
  if (state.kind === "editing" || state.kind === "saving") return state.config;
  return state.kind === "loading" ? state.previous : null;
}

function isDirty(config: LoadedConfig | null): boolean {
  return config !== null && Object.keys(changedGitConfigValues(config.settings.values, config.draft)).length > 0;
}

export function useGitConfigSettings(open: boolean, repoPath: string, scope: GitConfigScope) {
  const { state, latest, update } = useLatestState<EditorState>(CLOSED);
  const requests = useRef(0);

  const reload = useCallback(async () => {
    // The running save decides what the file holds, so a reload has to wait for it.
    if (latest.current.kind === "saving") return;
    const request = ++requests.current;
    const finish = (next: (previous: LoadedConfig | null) => EditorState): void => {
      update((current) => current.kind === "loading" && current.request === request ? next(current.previous) : current);
    };
    update((current) => ({ kind: "loading", request, previous: getConfig(current) }));
    try {
      const settings = await window.githead.getGitConfig({ repoPath, scope });
      finish(() => ({ kind: "editing", config: { settings, draft: settings.values }, error: "" }));
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Unable to load Git configuration.";
      finish((previous) => previous ? { kind: "editing", config: previous, error } : { kind: "failed", error });
    }
  }, [latest, repoPath, scope, update]);

  useEffect(() => {
    if (open) void reload();
    return () => { update(() => CLOSED); };
  }, [open, reload, update]);

  const setDraft = useCallback<Dispatch<SetStateAction<GitConfigValues>>>((action) => {
    update((current) => {
      if (current.kind !== "editing" && current.kind !== "saving") return current;
      const draft = typeof action === "function" ? action(current.config.draft) : action;
      return { ...current, config: { ...current.config, draft } };
    });
  }, [update]);

  const save = async (): Promise<boolean> => {
    const started = latest.current;
    if (started.kind === "saving") return false;
    if (!isDirty(getConfig(started))) return true;
    if (started.kind !== "editing") return false;
    const { settings, draft } = started.config;
    const request = ++requests.current;
    const isCurrent = (current: EditorState): boolean => current.kind === "saving" && current.request === request;
    update(() => ({ kind: "saving", request, config: started.config }));
    try {
      const saved = await window.githead.saveGitConfig({
        repoPath, scope, revision: settings.revision,
        changes: changedGitConfigValues(settings.values, draft), operationId: `git-config-${crypto.randomUUID()}`
      });
      if (!isCurrent(latest.current)) return false;
      update(() => ({ kind: "editing", config: { settings: saved, draft: saved.values }, error: "" }));
      return true;
    } catch (cause) {
      const error = cause instanceof Error ? cause.message : "Unable to save Git configuration.";
      update((current) => current.kind === "saving" && isCurrent(current) ? { kind: "editing", config: current.config, error } : current);
      return false;
    }
  };

  const config = getConfig(state);
  return {
    settings: config?.settings ?? null,
    draft: config?.draft ?? EMPTY_VALUES,
    setDraft,
    loading: state.kind === "loading",
    saving: state.kind === "saving",
    error: state.kind === "failed" || state.kind === "editing" ? state.error : "",
    dirty: isDirty(config),
    reload,
    save
  };
}

export type GitConfigEditorState = ReturnType<typeof useGitConfigSettings>;
