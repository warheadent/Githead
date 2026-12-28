import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { IPC_CHANNELS } from "../shared/ipc";
import type { AppUpdateState } from "../shared/types";
import { configureOperationalErrorReporter, type OperationalErrorSink } from "./operationalErrorReporter";
import { AppUpdateService, classifyUpdateFailure, type AppUpdateServiceOptions, type AutoUpdaterLike } from "./updateService";

class FakeUpdater extends EventEmitter implements AutoUpdaterLike {
  autoDownload = true;
  autoInstallOnAppQuit = true;
  allowPrerelease = true;
  updateConfigPath = "";
  checkForUpdates = vi.fn<() => Promise<unknown>>().mockResolvedValue(null);
  downloadUpdate = vi.fn<() => Promise<unknown>>().mockResolvedValue([]);
  quitAndInstall = vi.fn<(isSilent?: boolean, isForceRunAfter?: boolean) => void>();

  override on(eventName: string, listener: (...args: unknown[]) => void): this {
    super.on(eventName, listener);
    return this;
  }
}

interface ServiceFixture {
  service: AppUpdateService;
  updater: FakeUpdater;
  send: ReturnType<typeof vi.fn>;
}

interface ServiceFixtureOptions {
  /** Runs one update check first, which loads the updater and attaches its listeners. */
  checkFirst?: boolean;
  appImagePath?: string;
  platform?: NodeJS.Platform;
  releaseNotesFetch?: AppUpdateServiceOptions["releaseNotesFetch"];
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

const EXPECTED_UPDATE_CONFIG = [
  "provider: generic",
  "url: https://github.com/warheadent/Githead/releases/latest/download",
  "updaterCacheDirName: githead-updater",
  ""
].join("\n");

async function withTempDir<T>(callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-updater-test-"));

  try {
    return await callback(dir);
  } finally {
    await fs.rm(dir, {
      recursive: true,
      force: true
    });
  }
}

async function createServiceFixture(
  resourcesPath: string,
  options: ServiceFixtureOptions = {}
): Promise<ServiceFixture> {
  await writeExpectedUpdateConfig(resourcesPath);
  const updater = new FakeUpdater();
  const send = vi.fn();
  const window = {
    webContents: {
      send
    }
  } as unknown as BrowserWindow;
  const service = new AppUpdateService({
    runtime: {
      getVersion: () => "0.1.0",
      isPackaged: true
    },
    updater,
    getWindows: () => [window],
    resourcesPath,
    platform: options.platform ?? "win32",
    appImagePath: options.appImagePath,
    // Never use the real GitHub API: a late failure would be reported during a later test.
    releaseNotesFetch: options.releaseNotesFetch ?? createReleaseNotesFetch({}),
    startupDelayMs: 60_000,
    pollIntervalMs: 60_000,
    clock: () => new Date("2026-05-31T10:00:00Z")
  });

  await service.configure();
  if (options.checkFirst) {
    // The updater loads on first use; events follow a check in the app.
    await service.checkForUpdates();
    updater.checkForUpdates.mockClear();
    send.mockClear();
  }
  return {
    service,
    updater,
    send
  };
}

async function createDownloadedFixture(resourcesPath: string): Promise<ServiceFixture> {
  const fixture = await createServiceFixture(resourcesPath, { checkFirst: true });
  fixture.updater.emit("update-available", { version: "0.1.1" });
  fixture.updater.downloadUpdate.mockImplementation(async () => {
    fixture.updater.emit("update-downloaded", { version: "0.1.1" });
  });
  await fixture.service.downloadUpdate();
  return fixture;
}

async function writeExpectedUpdateConfig(resourcesPath: string): Promise<void> {
  await fs.writeFile(path.join(resourcesPath, "app-update.yml"), EXPECTED_UPDATE_CONFIG, "utf8");
}

function createReleaseNotesFetch(response: unknown, status = 200): NonNullable<AppUpdateServiceOptions["releaseNotesFetch"]> {
  return vi.fn(async () => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => response
  }));
}

async function waitForUpdateState(
  service: AppUpdateService,
  predicate: (state: AppUpdateState) => boolean
): Promise<AppUpdateState> {
  for (let index = 0; index < 20; index += 1) {
    const state = service.getState();
    if (predicate(state)) {
      return state;
    }

    await new Promise((resolve) => setTimeout(resolve, 0));
  }

  return service.getState();
}

/** electron-updater emits "error" and then also rejects with the same error. */
function failLikeUpdater(updater: FakeUpdater, error: Error): () => Promise<never> {
  return async () => {
    updater.emit("error", error);
    throw error;
  };
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((promiseResolve, promiseReject) => {
    resolve = promiseResolve;
    reject = promiseReject;
  });

  return {
    promise,
    resolve,
    reject
  };
}

afterEach(() => configureOperationalErrorReporter(null));

describe("AppUpdateService", () => {
  it("repairs a missing packaged update feed before enabling updates", async () => {
    await withTempDir(async (dir) => {
      const updater = new FakeUpdater();
      const service = new AppUpdateService({
        runtime: {
          getVersion: () => "0.1.0",
          isPackaged: true
        },
        updater,
        getWindows: () => [],
        resourcesPath: dir,
        platform: "win32"
      });

      await expect(service.configure()).resolves.toMatchObject({
        enabled: true,
        status: "idle",
        message: null
      });
      await expect(fs.readFile(path.join(dir, "app-update.yml"), "utf8")).resolves.toBe(EXPECTED_UPDATE_CONFIG);
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      await service.checkForUpdates();
      expect(updater.updateConfigPath).toBe(path.join(dir, "app-update.yml"));
      service.stop();
    });
  });

  it("stays disabled for packaged Linux builds that are neither AppImages nor deb packages", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "app-update.yml"), "provider: github\n", "utf8");
      const updater = new FakeUpdater();
      const service = new AppUpdateService({
        runtime: {
          getVersion: () => "0.1.0",
          isPackaged: true
        },
        updater,
        getWindows: () => [],
        resourcesPath: dir,
        platform: "linux"
      });

      await expect(service.configure()).resolves.toMatchObject({
        enabled: false,
        status: "disabled",
        message: "Automatic updates are only available for Linux AppImage and .deb builds."
      });
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      service.stop();
    });
  });

  it("stays disabled for Linux packages that electron-updater cannot install as deb", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "package-type"), "rpm\n", "utf8");
      const { service, updater } = await createServiceFixture(dir, {
        appImagePath: "/tmp/Githead.AppImage",
        platform: "linux"
      });

      expect(service.getState()).toMatchObject({
        enabled: false,
        status: "disabled",
        message: "Automatic updates are only available for Linux AppImage and .deb builds."
      });
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      service.stop();
    });
  });

  it("stays disabled for unsupported packaged platforms", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "app-update.yml"), "provider: github\n", "utf8");
      const updater = new FakeUpdater();
      const service = new AppUpdateService({
        runtime: {
          getVersion: () => "0.1.0",
          isPackaged: true
        },
        updater,
        getWindows: () => [],
        resourcesPath: dir,
        platform: "darwin"
      });

      await expect(service.configure()).resolves.toMatchObject({
        enabled: false,
        status: "disabled",
        message: "Automatic updates are only available for Windows and Linux builds."
      });
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      service.stop();
    });
  });

  it("loads the updater on first use rather than during startup", async () => {
    await withTempDir(async (dir) => {
      await writeExpectedUpdateConfig(dir);
      const updater = new FakeUpdater();
      const loadUpdater = vi.fn(() => updater);
      const service = new AppUpdateService({
        runtime: { getVersion: () => "0.1.0", isPackaged: true },
        loadUpdater,
        getWindows: () => [],
        resourcesPath: dir,
        platform: "win32",
        startupDelayMs: 60_000,
        pollIntervalMs: 60_000
      });

      await expect(service.configure()).resolves.toMatchObject({ enabled: true, status: "idle" });
      expect(loadUpdater).not.toHaveBeenCalled();

      await service.checkForUpdates();
      await service.checkForUpdates();
      expect(loadUpdater).toHaveBeenCalledTimes(1);
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(updater.listenerCount("update-available")).toBe(1);
      service.stop();
    });
  });

  it("configures manual update behavior and emits initial state", async () => {
    await withTempDir(async (dir) => {
      const { service, updater, send } = await createServiceFixture(dir);

      expect(service.getState()).toMatchObject({
        enabled: true,
        status: "idle",
        currentVersion: "0.1.0"
      });
      expect(send).toHaveBeenCalledWith(IPC_CHANNELS.updateState, service.getState());

      // The updater loads and is configured on first use.
      expect(updater.autoDownload).toBe(true);
      await service.checkForUpdates();
      expect(updater.autoDownload).toBe(false);
      expect(updater.autoInstallOnAppQuit).toBe(false);
      expect(updater.allowPrerelease).toBe(false);
      service.stop();
    });
  });

  it("repairs null-filled app-update.yml during configure", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "app-update.yml"), Buffer.alloc(123));
      const updater = new FakeUpdater();
      const service = new AppUpdateService({
        runtime: {
          getVersion: () => "0.1.0",
          isPackaged: true
        },
        updater,
        getWindows: () => [],
        resourcesPath: dir,
        platform: "win32",
        startupDelayMs: 60_000,
        pollIntervalMs: 60_000
      });

      await expect(service.configure()).resolves.toMatchObject({
        enabled: true,
        status: "idle",
        message: null
      });
      await expect(fs.readFile(path.join(dir, "app-update.yml"), "utf8")).resolves.toBe(EXPECTED_UPDATE_CONFIG);
      await service.checkForUpdates();
      expect(updater.updateConfigPath).toBe(path.join(dir, "app-update.yml"));
      service.stop();
    });
  });

  it("disables updates when corrupted app-update.yml cannot be repaired", async () => {
    await withTempDir(async (dir) => {
      const resourcesPath = path.join(dir, "not-a-directory");
      await fs.writeFile(resourcesPath, "not a directory", "utf8");
      const updater = new FakeUpdater();
      const service = new AppUpdateService({
        runtime: {
          getVersion: () => "0.1.0",
          isPackaged: true
        },
        updater,
        getWindows: () => [],
        resourcesPath,
        platform: "win32"
      });

      await expect(service.configure()).resolves.toMatchObject({
        enabled: false,
        status: "disabled",
        message: "Automatic updates are unavailable because the local update configuration is corrupted. Reinstall Githead to repair the installation."
      });
      expect(updater.checkForUpdates).not.toHaveBeenCalled();
      service.stop();
    });
  });

  it("enables updates for Linux AppImage builds", async () => {
    await withTempDir(async (dir) => {
      const { service } = await createServiceFixture(dir, {
        appImagePath: "/tmp/Githead.AppImage",
        platform: "linux"
      });

      expect(service.getState()).toMatchObject({
        enabled: true,
        status: "idle",
        currentVersion: "0.1.0"
      });
      service.stop();
    });
  });

  it("falls back to AppImage updates when the Linux package marker is unrecognized", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "package-type"), "\n", "utf8");
      const { service } = await createServiceFixture(dir, {
        appImagePath: "/tmp/Githead.AppImage",
        platform: "linux"
      });

      expect(service.getState()).toMatchObject({
        enabled: true,
        status: "idle"
      });
      service.stop();
    });
  });

  it("enables deb updates even when an AppImage path is also present", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "package-type"), "deb\r\n", "utf8");
      const { service } = await createServiceFixture(dir, {
        appImagePath: "/tmp/Githead.AppImage",
        platform: "linux"
      });

      expect(service.getState()).toMatchObject({
        enabled: true,
        status: "idle"
      });
      service.stop();
    });
  });

  it("enables updates for Linux deb packages", async () => {
    await withTempDir(async (dir) => {
      await fs.writeFile(path.join(dir, "package-type"), "deb\n", "utf8");
      const { service } = await createServiceFixture(dir, {
        platform: "linux"
      });

      expect(service.getState()).toMatchObject({
        enabled: true,
        status: "idle"
      });
      service.stop();
    });
  });

  it("moves to available when an update is found", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit("update-available", {
          version: "0.1.1"
        });
      });

      await expect(service.checkForUpdates()).resolves.toMatchObject({
        checked: true,
        state: {
          status: "available",
          availableVersion: "0.1.1",
          checkedAt: "2026-05-31T10:00:00.000Z"
        }
      });
      service.stop();
    });
  });

  it("pages through published Githead releases independently of automatic updates", async () => {
    const published_at = "2026-05-31T10:00:00Z";
    const releaseNotesFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers({ link: '<https://api.github.com/repositories/1/releases?page=3>; rel="next"' }),
      json: async () => [
        { tag_name: "v0.1.1", published_at, body: "## Highlights" },
        { tag_name: "v0.1.0", published_at, body: "" },
        { tag_name: "v0.2.0", published_at, draft: true },
        { tag_name: "v0.2.0-beta", published_at, prerelease: true },
        { tag_name: "v0.0.1", published_at: "invalid" },
        null
      ]
    }));
    const service = new AppUpdateService({
      runtime: { getVersion: () => "0.1.0", isPackaged: false },
      getWindows: () => [],
      resourcesPath: os.tmpdir(),
      releaseNotesFetch
    });
    const before = await service.configure();
    await expect(service.getReleaseHistory(0)).rejects.toThrow("Invalid release history page");
    expect(releaseNotesFetch).not.toHaveBeenCalled();
    await expect(service.getReleaseHistory(2)).resolves.toEqual({
      releases: [
        { version: "0.1.1", publishedAt: published_at, body: "## Highlights", url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1" },
        { version: "0.1.0", publishedAt: published_at, body: null, url: "https://github.com/warheadent/Githead/releases/tag/v0.1.0" }
      ],
      hasMore: true
    });
    expect(releaseNotesFetch).toHaveBeenCalledWith("https://api.github.com/repos/warheadent/Githead/releases?per_page=10&page=2", expect.anything());
    expect(service.getState()).toEqual(before);
  });

  it("distinguishes empty release history from a failed request", async () => {
    const releaseNotesFetch = vi.fn<NonNullable<AppUpdateServiceOptions["releaseNotesFetch"]>>()
      .mockImplementationOnce(createReleaseNotesFetch({}, 403))
      .mockImplementationOnce(createReleaseNotesFetch({}))
      .mockImplementationOnce(createReleaseNotesFetch([]));
    await withTempDir(async (dir) => {
      const { service } = await createServiceFixture(dir, { releaseNotesFetch });
      await expect(service.getReleaseHistory(1)).rejects.toThrow("403");
      await expect(service.getReleaseHistory(1)).rejects.toThrow("Invalid release history response");
      await expect(service.getReleaseHistory(1)).resolves.toEqual({ releases: [], hasMore: false });
      service.stop();
    });
  });

  it("loads GitHub release notes when an update is found", async () => {
    await withTempDir(async (dir) => {
      const releaseNotesFetch = createReleaseNotesFetch({
        html_url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1",
        name: "Githead 0.1.1",
        body: "## Changes\n\n- Faster updates"
      });
      const { service, updater } = await createServiceFixture(dir, { releaseNotesFetch });
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit("update-available", {
          version: "0.1.1"
        });
      });

      await service.checkForUpdates();

      expect(service.getState()).toMatchObject({
        status: "available"
      });
      const state = await waitForUpdateState(service, (nextState) => nextState.releaseNotes?.loading === false);
      expect(releaseNotesFetch).toHaveBeenCalledWith(
        "https://api.github.com/repos/warheadent/Githead/releases/tags/v0.1.1",
        {
          headers: {
            Accept: "application/vnd.github+json",
            "User-Agent": "Githead"
          }
        }
      );
      expect(state).toMatchObject({
        status: "available",
        availableVersion: "0.1.1",
        releaseNotes: {
          version: "0.1.1",
          url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1",
          title: "Githead 0.1.1",
          body: "## Changes\n\n- Faster updates",
          loading: false,
          error: null
        }
      });
      service.stop();
    });
  });

  it("keeps update status available when release notes fail to load", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, {
        releaseNotesFetch: createReleaseNotesFetch({
          message: "Not Found"
        }, 404)
      });
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit("update-available", {
          version: "0.1.1"
        });
      });

      await service.checkForUpdates();

      const state = await waitForUpdateState(service, (nextState) => nextState.releaseNotes?.loading === false);
      expect(state).toMatchObject({
        status: "available",
        availableVersion: "0.1.1",
        releaseNotes: {
          version: "0.1.1",
          loading: false,
          error: "Release notes are not published for this version."
        }
      });
      service.stop();
    });
  });

  it("ignores stale release notes when a newer update arrives", async () => {
    await withTempDir(async (dir) => {
      const first = createDeferred<{
        ok: boolean;
        status: number;
        json(): Promise<unknown>;
      }>();
      const releaseNotesFetch = vi.fn<NonNullable<AppUpdateServiceOptions["releaseNotesFetch"]>>()
        .mockReturnValueOnce(first.promise)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            html_url: "https://github.com/warheadent/Githead/releases/tag/v0.1.2",
            name: "Githead 0.1.2",
            body: "Newer notes"
          })
        });
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true, releaseNotesFetch });

      updater.emit("update-available", {
        version: "0.1.1"
      });
      updater.emit("update-available", {
        version: "0.1.2"
      });

      const newerState = await waitForUpdateState(service, (nextState) => (
        nextState.releaseNotes?.version === "0.1.2" &&
        nextState.releaseNotes.loading === false
      ));
      first.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          html_url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1",
          name: "Githead 0.1.1",
          body: "Stale notes"
        })
      });
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(newerState.releaseNotes).toMatchObject({
        version: "0.1.2",
        title: "Githead 0.1.2",
        body: "Newer notes"
      });
      expect(service.getState().releaseNotes).toMatchObject({
        version: "0.1.2",
        title: "Githead 0.1.2",
        body: "Newer notes"
      });
      service.stop();
    });
  });

  it("keeps release notes when the same version finishes downloading", async () => {
    await withTempDir(async (dir) => {
      const releaseNotesFetch = createReleaseNotesFetch({
        html_url: "https://github.com/warheadent/Githead/releases/tag/v0.1.1",
        name: "Githead 0.1.1",
        body: "Downloaded notes"
      });
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true, releaseNotesFetch });
      updater.emit("update-available", {
        version: "0.1.1"
      });
      await waitForUpdateState(service, (nextState) => nextState.releaseNotes?.loading === false);
      updater.downloadUpdate.mockImplementation(async () => {
        updater.emit("update-downloaded", {
          version: "0.1.1"
        });
      });

      await service.downloadUpdate();

      expect(service.getState()).toMatchObject({
        status: "downloaded",
        downloadedVersion: "0.1.1",
        releaseNotes: {
          version: "0.1.1",
          title: "Githead 0.1.1",
          body: "Downloaded notes",
          loading: false
        }
      });
      expect(releaseNotesFetch).toHaveBeenCalledTimes(1);
      service.stop();
    });
  });

  it("moves to up-to-date when no update is available", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit("update-not-available", {
          version: "0.1.0"
        });
      });

      await expect(service.checkForUpdates()).resolves.toMatchObject({
        checked: true,
        state: {
          status: "up-to-date",
          availableVersion: null,
          downloadedVersion: null
        }
      });
      service.stop();
    });
  });

  it("tracks download progress and downloaded updates", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true });
      updater.emit("update-available", {
        version: "0.1.1"
      });
      updater.downloadUpdate.mockImplementation(async () => {
        updater.emit("download-progress", {
          percent: 44.8
        });
        updater.emit("update-downloaded", {
          version: "0.1.1"
        });
      });

      await expect(service.downloadUpdate()).resolves.toMatchObject({
        accepted: true,
        completed: true,
        state: {
          status: "downloaded",
          downloadedVersion: "0.1.1",
          downloadPercent: 100
        }
      });
      service.stop();
    });
  });

  it("records check failures as retryable errors", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockRejectedValue(new Error("network unavailable"));

      await expect(service.checkForUpdates()).resolves.toMatchObject({
        checked: true,
        state: {
          status: "error",
          message: "Could not check for updates. Check your network connection and try again.",
          errorContext: "check",
          canRetry: true
        } satisfies Partial<AppUpdateState>
      });
      service.stop();
    });
  });

  it("classifies Electron connection failures as network failures", () => {
    for (const message of [
      "net::ERR_INTERNET_DISCONNECTED",
      "net::ERR_NETWORK_IO_SUSPENDED",
      "net::ERR_NAME_NOT_RESOLVED",
      "connect ETIMEDOUT 140.82.112.3:443",
      "getaddrinfo EAI_AGAIN github.com"
    ]) expect(classifyUpdateFailure(new Error(message))).toBe("network");
    expect(classifyUpdateFailure(new Error("HttpError: 503 Service Unavailable"))).toBe("transient");
    expect(classifyUpdateFailure(new Error("Cannot find latest.yml in the latest release artifacts"))).toBe("provider");
  });

  it("counts a disconnected update check without raising an issue, and tells the user to check the network", async () => {
    const sink: OperationalErrorSink = { addBreadcrumb: vi.fn(), captureException: vi.fn(), captureMessage: vi.fn(), countMetric: vi.fn() };
    configureOperationalErrorReporter(sink);
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockRejectedValue(new Error("net::ERR_INTERNET_DISCONNECTED"));

      await expect(service.checkForUpdates()).resolves.toMatchObject({
        state: { message: "Could not check for updates. Check your network connection and try again." }
      });
      expect(sink.countMetric).toHaveBeenCalledWith("githead.operation.failure", expect.objectContaining({ subsystem: "update", category: "network" }));
      expect(sink.captureMessage).not.toHaveBeenCalled();

      updater.checkForUpdates.mockRejectedValue(new Error("Cannot find latest.yml in the latest release artifacts"));
      await service.checkForUpdates();
      expect(sink.captureMessage).toHaveBeenCalledWith("Githead operational failure", expect.objectContaining({
        level: "warning",
        tags: expect.objectContaining({ subsystem: "update", category: "provider" })
      }));
      service.stop();
    });
  });

  it("repairs null-filled app-update.yml and retries a failed check once", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      await fs.writeFile(path.join(dir, "app-update.yml"), Buffer.alloc(123));
      updater.checkForUpdates
        .mockRejectedValueOnce(new Error("null byte is not allowed in input (1:1)\n\n1 | \u0000\n-----^"))
        .mockImplementationOnce(async () => {
          updater.emit("update-not-available", { version: "0.1.0" });
        });

      await expect(service.checkForUpdates()).resolves.toMatchObject({
        checked: true,
        state: {
          status: "up-to-date",
          message: null
        }
      });
      expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(updater.updateConfigPath).toBe(path.join(dir, "app-update.yml"));
      await expect(fs.readFile(path.join(dir, "app-update.yml"), "utf8")).resolves.toBe(EXPECTED_UPDATE_CONFIG);
      service.stop();
    });
  });

  it.each(["check", "download"] as const)("reports a failed %s once although the updater both emits and rejects", async (operation) => {
    const countMetric = vi.fn<OperationalErrorSink["countMetric"]>();
    configureOperationalErrorReporter({ addBreadcrumb: vi.fn(), captureException: vi.fn(), captureMessage: vi.fn(), countMetric });
    await withTempDir(async (dir) => {
      const { service, updater, send } = await createServiceFixture(dir, { checkFirst: true });
      const fail = failLikeUpdater(updater, new Error("net::ERR_CONNECTION_RESET"));
      if (operation === "check") {
        updater.checkForUpdates.mockImplementation(fail);
        await service.checkForUpdates();
      } else {
        updater.emit("update-available", { version: "0.1.1" });
        await waitForUpdateState(service, (state) => state.releaseNotes?.loading === false);
        updater.downloadUpdate.mockImplementation(fail);
        send.mockClear();
        await service.downloadUpdate();
      }

      expect(service.getState()).toMatchObject({ status: operation === "check" ? "error" : "available", errorContext: operation, canRetry: true });
      expect(countMetric.mock.calls.filter(([, attributes]) => attributes.operation === operation)).toHaveLength(1);
      // The start and the failure, each sent once.
      expect(send).toHaveBeenCalledTimes(2);
      service.stop();
    });
  });

  it("keeps showing the check while the update configuration is repaired and retried", async () => {
    await withTempDir(async (dir) => {
      const { service, updater, send } = await createServiceFixture(dir);
      await fs.writeFile(path.join(dir, "app-update.yml"), Buffer.alloc(123));
      updater.checkForUpdates
        .mockImplementationOnce(failLikeUpdater(updater, new Error("null byte is not allowed in input (1:1)")))
        .mockImplementationOnce(async () => {
          updater.emit("update-not-available", { version: "0.1.0" });
        });
      send.mockClear();

      await service.checkForUpdates();

      expect(send.mock.calls.map(([, state]) => (state as AppUpdateState).status)).toEqual(["checking", "up-to-date"]);
      service.stop();
    });
  });

  it("keeps a known update downloadable while a background check runs and after it fails", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, {
        checkFirst: true,
        releaseNotesFetch: createReleaseNotesFetch({ name: "Githead 0.1.1", body: "Notes" })
      });
      updater.emit("update-available", { version: "0.1.1" });
      await waitForUpdateState(service, (state) => state.releaseNotes?.loading === false);
      const check = createDeferred<void>();
      updater.checkForUpdates.mockImplementation(async () => {
        await check.promise;
        return failLikeUpdater(updater, new Error("net::ERR_INTERNET_DISCONNECTED"))();
      });

      const poll = service.checkForUpdates();
      const known = { status: "available", availableVersion: "0.1.1", errorContext: null, message: null, releaseNotes: { body: "Notes" } };
      expect(service.getState()).toMatchObject(known);
      check.resolve();
      await poll;
      expect(service.getState()).toMatchObject(known);

      updater.downloadUpdate.mockImplementation(async () => {
        updater.emit("update-downloaded", { version: "0.1.1" });
      });
      await expect(service.downloadUpdate()).resolves.toMatchObject({ accepted: true, completed: true });
      service.stop();
    });
  });

  it.each(["update-available", "update-not-available", "error"])("does not let a background check that ends with %s disturb a download", async (outcome) => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true });
      updater.emit("update-available", { version: "0.1.1" });
      const check = createDeferred<void>();
      const download = createDeferred<void>();
      updater.checkForUpdates.mockImplementation(async () => {
        await check.promise;
        if (outcome === "error") return failLikeUpdater(updater, new Error("net::ERR_INTERNET_DISCONNECTED"))();
        updater.emit(outcome, { version: "0.1.2" });
        return null;
      });
      updater.downloadUpdate.mockImplementation(async () => {
        await download.promise;
        updater.emit("update-downloaded", { version: "0.1.1" });
      });

      const poll = service.checkForUpdates();
      const downloading = service.downloadUpdate();
      expect(service.getState().status).toBe("downloading");
      check.resolve();
      await poll;
      expect(service.getState()).toMatchObject({ status: "downloading", availableVersion: "0.1.1", errorContext: null });
      download.resolve();
      await expect(downloading).resolves.toMatchObject({ accepted: true, completed: true, state: { downloadedVersion: "0.1.1" } });
      service.stop();
    });
  });

  it("loads release notes again when a later check finds the same version", async () => {
    await withTempDir(async (dir) => {
      const releaseNotesFetch = vi.fn<NonNullable<AppUpdateServiceOptions["releaseNotesFetch"]>>()
        .mockRejectedValueOnce(new Error("offline"))
        .mockImplementation(createReleaseNotesFetch({ name: "Githead 0.1.1", body: "Notes" }));
      const { service, updater } = await createServiceFixture(dir, { releaseNotesFetch });
      updater.checkForUpdates.mockImplementation(async () => {
        updater.emit("update-available", { version: "0.1.1" });
      });

      await service.checkForUpdates();
      await waitForUpdateState(service, (state) => state.releaseNotes?.loading === false);
      expect(service.getState().releaseNotes?.error).toBeTruthy();
      await service.checkForUpdates();
      const state = await waitForUpdateState(service, (nextState) => nextState.releaseNotes?.loading === false);
      expect(state.releaseNotes).toMatchObject({ body: "Notes", error: null });

      await service.checkForUpdates();
      expect(service.getState().releaseNotes).toBe(state.releaseNotes);
      expect(releaseNotesFetch).toHaveBeenCalledTimes(2);
      service.stop();
    });
  });

  it("does not stay in the checking state when a check ends without a result", async () => {
    await withTempDir(async (dir) => {
      const { service } = await createServiceFixture(dir);

      await expect(service.checkForUpdates()).resolves.toMatchObject({ checked: true, state: { status: "idle" } });
      service.stop();
    });
  });

  it("does not stay in the downloading state when a download ends without a result", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true });
      updater.emit("update-available", { version: "0.1.1" });

      await expect(service.downloadUpdate()).resolves.toMatchObject({
        accepted: true,
        completed: false,
        state: { status: "available", availableVersion: "0.1.1", errorContext: "download", canRetry: true }
      });
      service.stop();
    });
  });

  it("reports an install that fails after the updater started it, and allows another attempt", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createDownloadedFixture(dir);
      await service.installUpdate();
      updater.emit("error", new Error("spawn failed"));

      expect(service.getState()).toMatchObject({ status: "downloaded", errorContext: "install", canRetry: true });
      await expect(service.installUpdate()).resolves.toMatchObject({ accepted: true });
      expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
      service.stop();
    });
  });

  it("does not retry non-config updater errors", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockRejectedValue(new Error("network unavailable"));

      await service.checkForUpdates();

      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
      service.stop();
    });
  });

  it("does not loop repair attempts when the retried check still fails with a config parse error", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      await fs.writeFile(path.join(dir, "app-update.yml"), Buffer.alloc(123));
      updater.checkForUpdates.mockRejectedValue(new Error("null byte is not allowed in input (1:1)"));

      const result = await service.checkForUpdates();

      expect(updater.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(result.state).toMatchObject({
        status: "error",
        message: "Could not check for updates because the local update configuration is corrupted. Githead tried to repair it; restart Githead and check again.",
        errorContext: "check",
        canRetry: true
      });
      expect(result.state.message).not.toContain("null byte");
      service.stop();
    });
  });

  it("reports reinstall guidance when a corrupted update config cannot be repaired during a check", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      await fs.rm(dir, {
        recursive: true,
        force: true
      });
      await fs.writeFile(dir, "not a directory", "utf8");
      updater.checkForUpdates.mockRejectedValue(new Error("null byte is not allowed in input (1:1)"));

      const result = await service.checkForUpdates();

      expect(updater.checkForUpdates).toHaveBeenCalledTimes(1);
      expect(result.state).toMatchObject({
        status: "error",
        message: "Could not check for updates because the local update configuration is corrupted. Reinstall Githead to repair the installation.",
        errorContext: "check",
        canRetry: true
      });
      service.stop();
    });
  });

  it("keeps a failed download retryable when the update remains available", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir, { checkFirst: true });
      updater.emit("update-available", {
        version: "0.1.1"
      });
      updater.downloadUpdate.mockRejectedValue(new Error("download failed"));

      await expect(service.downloadUpdate()).resolves.toMatchObject({
        accepted: true,
        completed: false,
        state: {
          status: "available",
          availableVersion: "0.1.1",
          message: "Could not download the update. download failed",
          errorContext: "download",
          canRetry: true
        }
      });
      service.stop();
    });
  });

  it("keeps a failed install retryable from the downloaded state", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createDownloadedFixture(dir);
      updater.quitAndInstall.mockImplementation(() => {
        throw new Error("install failed");
      });

      await expect(service.installUpdate()).resolves.toMatchObject({
        accepted: true,
        completed: false,
        state: {
          status: "downloaded",
          message: "Could not install the update. install failed",
          errorContext: "install",
          canRetry: true
        }
      });
      expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
      service.stop();
    });
  });

  it("sanitizes GitHub 404 updater errors before exposing them to the renderer", async () => {
    await withTempDir(async (dir) => {
      const { service, updater } = await createServiceFixture(dir);
      updater.checkForUpdates.mockRejectedValue(new Error([
        "404 \"method: GET url: https://github.com/warheadent/Githead/releases.atom",
        "Please double check that your authentication token is correct.\"",
        "Headers: { \"set-cookie\": [\"_gh_sess=secret; logged_in=no\"] }"
      ].join("\n")));

      const result = await service.checkForUpdates();

      expect(result.state).toMatchObject({
        status: "error",
        message: "Could not check for updates. The GitHub release feed is not publicly available yet.",
        errorContext: "check",
        canRetry: true
      });
      expect(result.state.message).not.toContain("_gh_sess");
      expect(result.state.message).not.toContain("Headers:");
      service.stop();
    });
  });
});
