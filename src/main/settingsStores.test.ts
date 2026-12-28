import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vite-plus/test";
import { DEFAULT_COMMIT_MESSAGE_PROMPT } from "../shared/commitMessagePrompt";
import type { AiCliProvider, AiCliProviderStatus } from "../shared/types";
import { AiSettingsService, DEFAULT_AI_PROVIDER_MODELS } from "./aiSettingsService";
import { AppSettingsService } from "./appSettingsService";
import { RepoRecentsService } from "./repoRecentsService";
import { RepositoryAnalyticsSettingsService } from "./repositoryAnalyticsSettingsService";
import { RepositorySyncSettingsService } from "./repositorySyncSettingsService";
import { RepoTrustService } from "./repoTrustService";

interface Store {
  /** Saves settings that differ from the previous save. */
  save(version: number): Promise<unknown>;
  read(): Promise<unknown>;
}

const cliStatus = {} as Record<AiCliProvider, AiCliProviderStatus>;

const stores: Array<[file: string, create: (dir: string) => Store]> = [
  ["app-settings.json", (dir) => {
    const service = new AppSettingsService(dir);
    return {
      save: async (version) => service.saveSettings({ ...await service.getSettings(), autoFetchIntervalMinutes: version, colorTheme: "orchid" }),
      read: () => service.getSettings()
    };
  }],
  ["ai-settings.json", (dir) => {
    const service = new AiSettingsService(dir, { isEncryptionAvailable: () => true, encryptString: Buffer.from, decryptString: String }, async () => cliStatus);
    return {
      save: (version) => service.saveSettings({
        selectedProvider: "codex-cli",
        providerModels: { ...DEFAULT_AI_PROVIDER_MODELS, "codex-cli": `model-${version}` },
        commitMessagePrompt: DEFAULT_COMMIT_MESSAGE_PROMPT
      }),
      read: () => service.getSettings()
    };
  }],
  ["repo-trust.json", (dir) => {
    const service = new RepoTrustService(dir);
    return {
      save: (version) => service.trustRepo(path.join(dir, `repo-${version}`)),
      // A new service has nothing cached.
      read: () => new RepoTrustService(dir).isTrusted(path.join(dir, "repo-1"))
    };
  }],
  ["repo-recents.json", (dir) => {
    const service = new RepoRecentsService(dir);
    return {
      save: (version) => service.addRecent(path.join(dir, `repo-${version}`), path.join(dir, `repo-${version}`)),
      read: () => service.getRecents()
    };
  }],
  ["repository-sync-settings.json", (dir) => {
    const service = new RepositorySyncSettingsService(dir);
    return {
      save: (version) => service.saveSettings({ repoPath: path.join(dir, "repo"), enabled: true, autoFetchIntervalMinutes: version }),
      read: () => service.getSettings(path.join(dir, "repo"))
    };
  }],
  ["repository-analytics-settings.json", (dir) => {
    const service = new RepositoryAnalyticsSettingsService(dir);
    return {
      save: (version) => service.saveSettings({ repoPath: path.join(dir, "repo"), excludedPaths: [`path-${version}/`] }),
      read: () => service.getSettings(path.join(dir, "repo"))
    };
  }]
];

async function withStore(create: (dir: string) => Store, callback: (store: Store, dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-settings-stores-test-"));
  try {
    await callback(create(dir), dir);
  } finally {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

describe.each(stores)("%s", (file, create) => {
  it("shows the previous settings to a reader while a save is being written", async () => {
    await withStore(create, async (store) => {
      await store.save(1);
      const before = await store.read();
      const writeFile = fs.writeFile;
      let during: unknown;
      vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, data, options) => {
        await writeFile(target, String(data).slice(0, 10), options);
        during = await store.read().catch((error: unknown) => error);
        await writeFile(target, data, options);
      });

      await store.save(2);

      expect(during).toEqual(before);
    });
  });

  it("keeps the saved settings and removes its temporary file when a save fails", async () => {
    await withStore(create, async (store, dir) => {
      await store.save(1);
      const before = await store.read();
      const writeFile = fs.writeFile;
      vi.spyOn(fs, "writeFile").mockImplementationOnce(async (target, data, options) => {
        await writeFile(target, String(data).slice(0, 10), options);
        throw new Error("disk full");
      });

      await expect(store.save(2)).rejects.toThrow("disk full");

      await expect(store.read()).resolves.toEqual(before);
      expect(await fs.readdir(dir)).toEqual([file]);
    });
  });

  it.skipIf(process.platform === "win32")("keeps the permissions of the settings file", async () => {
    await withStore(create, async (store, dir) => {
      await store.save(1);
      for (const mode of [0o600, 0o666]) {
        await fs.chmod(path.join(dir, file), mode);
        await store.save(mode === 0o600 ? 2 : 3);
        expect((await fs.stat(path.join(dir, file))).mode & 0o777).toBe(mode);
      }
    });
  });
});
