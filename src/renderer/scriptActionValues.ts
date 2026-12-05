import type { GitConfiguredActionInputValue } from "../shared/types";
import { getRepoPathKey } from "./repositorySnapshotCache";

export const SCRIPT_ACTION_VALUES_STORAGE_KEY = "githead.script-action-values.v1";

const MAX_STORED_REPOSITORIES = 64;
const MAX_ACTIONS_PER_REPO = 64;

export type ScriptActionValues = Record<string, GitConfiguredActionInputValue>;

interface ScriptActionValuesStore {
  version: 1;
  /** Repository keys, most recently written first. */
  order: string[];
  byRepo: Record<string, Record<string, ScriptActionValues>>;
}

function emptyStore(): ScriptActionValuesStore {
  return { version: 1, order: [], byRepo: {} };
}

function isInputValue(value: unknown): value is GitConfiguredActionInputValue {
  return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

function normalizeValues(raw: unknown): ScriptActionValues | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const values: ScriptActionValues = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    if (isInputValue(value)) values[id] = value;
  }
  return values;
}

function loadStore(): ScriptActionValuesStore {
  if (typeof window === "undefined") return emptyStore();
  try {
    const raw = JSON.parse(window.localStorage.getItem(SCRIPT_ACTION_VALUES_STORAGE_KEY) ?? "null") as unknown;
    if (!raw || typeof raw !== "object") return emptyStore();
    const candidate = raw as Partial<ScriptActionValuesStore>;
    if (candidate.version !== 1 || !candidate.byRepo || typeof candidate.byRepo !== "object") return emptyStore();
    const byRepo: ScriptActionValuesStore["byRepo"] = {};
    for (const [repoKey, actions] of Object.entries(candidate.byRepo)) {
      if (!actions || typeof actions !== "object") continue;
      const entries: Record<string, ScriptActionValues> = {};
      for (const [actionKey, values] of Object.entries(actions)) {
        const normalized = normalizeValues(values);
        if (normalized) entries[actionKey] = normalized;
      }
      byRepo[repoKey] = entries;
    }
    const order = Array.isArray(candidate.order) ? candidate.order.filter((key): key is string => typeof key === "string" && key in byRepo) : [];
    for (const key of Object.keys(byRepo)) if (!order.includes(key)) order.push(key);
    return { version: 1, order, byRepo };
  } catch {
    return emptyStore();
  }
}

function saveStore(store: ScriptActionValuesStore): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(SCRIPT_ACTION_VALUES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Remembered values are a convenience; storage quota or privacy-mode failures leave them unsaved.
  }
}

function getActionKey(name: string): string {
  return name.trim().toLocaleLowerCase();
}

/** Returns the values remembered for a script action in this repository, or null when none are remembered. */
export function readScriptActionValues(repoPath: string, actionName: string): ScriptActionValues | null {
  return loadStore().byRepo[getRepoPathKey(repoPath)]?.[getActionKey(actionName)] ?? null;
}

/** Remembers values for a script action in local renderer storage. It never changes the repository's actions files. */
export function writeScriptActionValues(repoPath: string, actionName: string, values: ScriptActionValues | null): void {
  const store = loadStore();
  const repoKey = getRepoPathKey(repoPath);
  const actionKey = getActionKey(actionName);
  const actions = { ...store.byRepo[repoKey] };
  // Forgetting values that were never remembered leaves storage untouched.
  if (!values && !(actionKey in actions)) return;
  delete actions[actionKey];
  if (values) {
    store.byRepo[repoKey] = Object.fromEntries([[actionKey, values], ...Object.entries(actions)].slice(0, MAX_ACTIONS_PER_REPO));
  } else if (Object.keys(actions).length > 0) {
    store.byRepo[repoKey] = actions;
  } else {
    delete store.byRepo[repoKey];
  }
  store.order = [repoKey, ...store.order.filter((key) => key !== repoKey)].filter((key) => key in store.byRepo);
  for (const staleKey of store.order.slice(MAX_STORED_REPOSITORIES)) delete store.byRepo[staleKey];
  store.order = store.order.slice(0, MAX_STORED_REPOSITORIES);
  saveStore(store);
}
