import fs from "node:fs/promises";
import path from "node:path";
import { DEFAULT_ANALYTICS_EXCLUDED_PATHS, normalizeExcludedPaths } from "../shared/analyticsPathFilter";
import type { RepositoryAnalyticsSettings } from "../shared/types";
import { writeJsonFile } from "./jsonSettingsFile";
import { findMainWorktreePath } from "./mainWorktree";
import { getRepoPathKey, normalizeRepoPath } from "./repoPath";

interface StoredRepositoryAnalyticsSettings {
  version: 1;
  repositories: RepositoryAnalyticsSettings[];
}

/**
 * Per-repository analytics preferences stored in the app's user data folder. Linked worktrees share the entry of their
 * main checkout.
 */
export class RepositoryAnalyticsSettingsService {
  private readonly settingsPath: string;
  private mutationQueue: Promise<unknown> = Promise.resolve();

  constructor(userDataPath: string) {
    this.settingsPath = path.join(userDataPath, "repository-analytics-settings.json");
  }

  async getSettings(repoPath: string): Promise<RepositoryAnalyticsSettings> {
    const normalizedPath = requireRepoPath(repoPath);
    const sharedPath = await findMainWorktreePath(normalizedPath) ?? normalizedPath;
    const settings = await this.readSettings();
    const find = (key: string): RepositoryAnalyticsSettings | undefined => settings.find((item) => getRepoPathKey(item.repoPath) === key);
    // Settings saved for a worktree before worktrees shared them still apply to it.
    const stored = find(getRepoPathKey(sharedPath)) ?? find(getRepoPathKey(normalizedPath));
    return { repoPath: normalizedPath, excludedPaths: stored?.excludedPaths ?? [...DEFAULT_ANALYTICS_EXCLUDED_PATHS] };
  }

  async saveSettings(request: RepositoryAnalyticsSettings): Promise<RepositoryAnalyticsSettings> {
    const repoPath = requireRepoPath(request.repoPath);
    if (!Array.isArray(request.excludedPaths) || request.excludedPaths.some((pattern) => typeof pattern !== "string")) {
      throw new Error("Excluded paths must be a list of patterns.");
    }
    const next: RepositoryAnalyticsSettings = { repoPath, excludedPaths: normalizeExcludedPaths(request.excludedPaths) };
    const sharedPath = await findMainWorktreePath(repoPath) ?? repoPath;
    return this.enqueueMutation(async () => {
      const replacedKeys = new Set([getRepoPathKey(sharedPath), getRepoPathKey(repoPath)]);
      const others = (await this.readSettings()).filter((item) => !replacedKeys.has(getRepoPathKey(item.repoPath)));
      await this.writeSettings([...others, { ...next, repoPath: sharedPath }]);
      return next;
    });
  }

  private async readSettings(): Promise<RepositoryAnalyticsSettings[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.settingsPath, "utf8")) as unknown;
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.repositories)) return [];
      return sanitizeSettings(parsed.repositories);
    } catch (error) {
      if (isNodeError(error) && error.code === "ENOENT") return [];
      if (error instanceof SyntaxError) return [];
      throw error;
    }
  }

  private async writeSettings(repositories: RepositoryAnalyticsSettings[]): Promise<void> {
    const stored: StoredRepositoryAnalyticsSettings = { version: 1, repositories };
    await writeJsonFile(this.settingsPath, stored);
  }

  private enqueueMutation<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(operation, operation);
    this.mutationQueue = run.then(() => undefined, () => undefined);
    return run;
  }
}

function sanitizeSettings(values: unknown[]): RepositoryAnalyticsSettings[] {
  const seen = new Set<string>();
  const settings: RepositoryAnalyticsSettings[] = [];
  for (const value of values) {
    if (!isRecord(value)) continue;
    const repoPath = typeof value.repoPath === "string" ? normalizeRepoPath(value.repoPath) : null;
    if (!repoPath || !Array.isArray(value.excludedPaths)) continue;
    const key = getRepoPathKey(repoPath);
    if (seen.has(key)) continue;
    seen.add(key);
    settings.push({ repoPath, excludedPaths: normalizeExcludedPaths(value.excludedPaths.filter((pattern): pattern is string => typeof pattern === "string")) });
  }
  return settings;
}

function requireRepoPath(repoPath: string): string {
  const normalized = normalizeRepoPath(repoPath);
  if (!normalized) throw new Error("Choose a repository before editing analytics settings.");
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object";
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}
