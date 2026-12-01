import { getRepoPathKey } from "./repositorySnapshotCache";

export const RECENT_BRANCHES_STORAGE_KEY = "githead.recent-branches.v1";

const MAX_RECENT_BRANCHES_PER_REPO = 12;
const MAX_STORED_REPOSITORIES = 64;

interface RecentBranchesStore {
  version: 1;
  order: string[];
  byRepo: Record<string, string[]>;
}

function emptyStore(): RecentBranchesStore {
  return { version: 1, order: [], byRepo: {} };
}

function normalizeStore(raw: unknown): RecentBranchesStore {
  if (!raw || typeof raw !== "object") return emptyStore();
  const candidate = raw as { version?: unknown; order?: unknown; byRepo?: unknown };
  if (candidate.version !== 1 || !candidate.byRepo || typeof candidate.byRepo !== "object") {
    return emptyStore();
  }
  const byRepo: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(candidate.byRepo as Record<string, unknown>)) {
    if (!key || !Array.isArray(value)) continue;
    const names = [...new Set(value.filter((item): item is string => typeof item === "string" && item.trim().length > 0))]
      .slice(0, MAX_RECENT_BRANCHES_PER_REPO);
    if (names.length) byRepo[key] = names;
  }
  const order = Array.isArray(candidate.order)
    ? candidate.order.filter((key): key is string => typeof key === "string" && key in byRepo)
    : Object.keys(byRepo);
  for (const key of Object.keys(byRepo)) {
    if (!order.includes(key)) order.push(key);
  }
  return { version: 1, order: order.slice(0, MAX_STORED_REPOSITORIES), byRepo };
}

function loadStore(): RecentBranchesStore {
  if (typeof window === "undefined") return emptyStore();
  try {
    const raw = window.localStorage.getItem(RECENT_BRANCHES_STORAGE_KEY);
    return raw ? normalizeStore(JSON.parse(raw)) : emptyStore();
  } catch {
    return emptyStore();
  }
}

function saveStore(store: RecentBranchesStore): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(RECENT_BRANCHES_STORAGE_KEY, JSON.stringify(store));
  } catch {
    // Ignore storage quota or privacy-mode failures.
  }
}

/** Returns recently visited branch names for a repository, most recent first. */
export function readRecentBranches(repoPath: string): string[] {
  const key = getRepoPathKey(repoPath);
  if (!key) return [];
  return loadStore().byRepo[key] ?? [];
}

/** Records a visited branch at the front of the repository's MRU list and returns the updated list. */
export function recordRecentBranch(repoPath: string, branchName: string | null | undefined): string[] {
  const key = getRepoPathKey(repoPath);
  const name = branchName?.trim() ?? "";
  if (!key || !name) return key ? readRecentBranches(repoPath) : [];

  const store = loadStore();
  const previous = store.byRepo[key] ?? [];
  const nextBranches = [name, ...previous.filter((entry) => entry !== name)].slice(0, MAX_RECENT_BRANCHES_PER_REPO);
  const nextOrder = [key, ...store.order.filter((entry) => entry !== key)].slice(0, MAX_STORED_REPOSITORIES);
  const nextByRepo: Record<string, string[]> = {};
  for (const repoKey of nextOrder) {
    nextByRepo[repoKey] = repoKey === key ? nextBranches : (store.byRepo[repoKey] ?? []);
  }

  saveStore({ version: 1, order: nextOrder, byRepo: nextByRepo });
  return nextBranches;
}
