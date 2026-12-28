import { execFile } from "node:child_process";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { RepoChangedEvent } from "../shared/types";
import { RepoWatchService } from "./repoWatchService";

const execute = promisify(execFile);
const DEBOUNCE_MS = 60;

let root: string;
let gitDir: string;
let events: string[];
let appWriting: boolean;
let service: RepoWatchService;

const git = (...args: string[]) => execute("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.com", ...args]);

/** Watches the repository until it has reported that its start is complete. */
async function watchRepository(whileStarting: () => Promise<void> = async () => undefined): Promise<void> {
  service.watchRepo(root, [
    { path: root, recursive: true, kind: "content" },
    { path: gitDir, recursive: false, kind: "metadata", ownGitDir: true },
    { path: path.join(gitDir, "refs"), recursive: true, kind: "metadata" }
  ], {
    resolveIgnoredDirectories: async () => {
      await whileStarting();
      return [];
    }
  });
  await expectReport();
}

/** Waits for one report, and makes sure that no second one follows. */
async function expectReport(): Promise<void> {
  await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: 5_000 });
  expect(events.splice(0)).toEqual(["filesystem"]);
  await expectNoReport();
}

async function expectNoReport(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS * 6));
  expect(events).toEqual([]);
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "githead-repo-watch-")));
  gitDir = path.join(root, ".git");
  await execute("git", ["init", "-q", root]);
  await fs.writeFile(path.join(root, "a.txt"), "a\n");
  await fs.writeFile(path.join(root, "b.txt"), "b\n");
  events = [];
  appWriting = false;
  const window = { webContents: { send: (_channel: string, event: RepoChangedEvent) => events.push(event.reason) } } as unknown as BrowserWindow;
  service = new RepoWatchService({ getWindows: () => [window], isAppWriting: () => appWriting, debounceMs: DEBOUNCE_MS, quickDebounceMs: 20,
    ...(process.platform === "win32" ? {
      watchFactory: (target, options, listener) => watch(target, options, (eventType, filename) => {
        console.log(`WATCHDBG ${performance.now().toFixed(0)} ${path.relative(root, target) || "."} ${eventType} ${String(filename)}`);
        listener(eventType, filename);
      })
    } : {})
  });
});

afterEach(async () => {
  service.stopWatching();
  await fs.rm(root, { recursive: true, force: true });
});

describe("RepoWatchService in a real repository", () => {
  it("reports a file that was written while the watcher was starting", async () => {
    await watchRepository(() => fs.writeFile(path.join(root, "a.txt"), "changed\n"));
  });

  it("reports what a terminal staged during an app write, but not what the app staged and showed", async () => {
    const showStatus = () => service.trackStatusRead(root, () => git("--no-optional-locks", "status", "--porcelain"));
    await watchRepository();

    appWriting = true;
    console.log(`WATCHDBG ${performance.now().toFixed(0)} -- add`);
    await git("add", "a.txt");
    console.log(`WATCHDBG ${performance.now().toFixed(0)} -- status`);
    await showStatus();
    console.log(`WATCHDBG ${performance.now().toFixed(0)} -- done`);
    appWriting = false;
    await expectNoReport();

    appWriting = true;
    await git("add", "b.txt");
    await expectNoReport();
    appWriting = false;
    await expectReport();
  });
});
