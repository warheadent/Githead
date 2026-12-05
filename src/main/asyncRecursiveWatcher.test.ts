import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { AsyncRecursiveWatcher } from "./asyncRecursiveWatcher";

// Exercises real inotify watches; the watcher is only used on Linux.
const describeLinux = process.platform === "linux" ? describe : describe.skip;

describeLinux("AsyncRecursiveWatcher", () => {
  let root: string;
  let watcher: AsyncRecursiveWatcher | null;
  let events: Array<[string, string | null]>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "githead-async-watch-"));
    watcher = null;
    events = [];
  });

  afterEach(async () => {
    watcher?.close();
    await rm(root, { recursive: true, force: true });
  });

  function start(ignore?: (relativePath: string) => boolean): AsyncRecursiveWatcher {
    watcher = new AsyncRecursiveWatcher(root, ignore ? { ignore } : {}, (eventType, filename) => {
      events.push([eventType, filename]);
    });
    watcher.on("error", (error) => {
      throw error;
    });
    return watcher;
  }

  async function waitForEvent(predicate: (filename: string | null) => boolean): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt++) {
      if (events.some(([, filename]) => predicate(filename))) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`No matching event. Saw ${JSON.stringify(events)}`);
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

  it("reports nothing for the initial walk and then reports changes in nested directories", async () => {
    await mkdir(path.join(root, "a/b/c"), { recursive: true });
    await writeFile(path.join(root, "a/b/c/file.txt"), "one");
    await start().ready;
    await settle();
    expect(events).toEqual([]);

    await writeFile(path.join(root, "a/b/c/file.txt"), "two");
    await waitForEvent((filename) => filename === "a/b/c/file.txt");
  });

  it("neither walks nor reports ignored directories", async () => {
    await mkdir(path.join(root, "node_modules/pkg"), { recursive: true });
    await mkdir(path.join(root, "src"), { recursive: true });
    const asked: string[] = [];
    await start((relativePath) => {
      asked.push(relativePath);
      return relativePath === "node_modules";
    }).ready;
    expect(asked).not.toContain("node_modules/pkg");

    await writeFile(path.join(root, "node_modules/pkg/index.js"), "x");
    await writeFile(path.join(root, "src/index.ts"), "x");
    await waitForEvent((filename) => filename === "src/index.ts");
    await settle();
    expect(events.some(([, filename]) => filename?.startsWith("node_modules/pkg"))).toBe(false);
  });

  it("walks a directory created after the watcher started", async () => {
    await start().ready;
    await mkdir(path.join(root, "new/deep"), { recursive: true });
    await writeFile(path.join(root, "new/deep/created.txt"), "x");
    await waitForEvent((filename) => filename === "new");
    // Wait until the new subtree is watched, then edit inside it.
    await waitForEvent((filename) => filename === "new/deep/created.txt");
    events = [];
    await writeFile(path.join(root, "new/deep/created.txt"), "y");
    await waitForEvent((filename) => filename === "new/deep/created.txt");
  });

  it("forgets a removed directory and keeps watching the rest", async () => {
    await mkdir(path.join(root, "gone/inner"), { recursive: true });
    await mkdir(path.join(root, "kept"), { recursive: true });
    await start().ready;
    await rm(path.join(root, "gone"), { recursive: true });
    await waitForEvent((filename) => filename === "gone");
    await settle();
    await writeFile(path.join(root, "kept/file.txt"), "x");
    await waitForEvent((filename) => filename === "kept/file.txt");
  });

  it("throws synchronously when the root does not exist", () => {
    expect(() => new AsyncRecursiveWatcher(path.join(root, "missing"), {}, () => undefined)).toThrow(/ENOENT/);
  });

  it("stops reporting and settles ready when closed", async () => {
    await mkdir(path.join(root, "a"), { recursive: true });
    const created = start();
    created.close();
    await created.ready;
    await writeFile(path.join(root, "a/file.txt"), "x");
    await settle();
    expect(events).toEqual([]);
  });
});
