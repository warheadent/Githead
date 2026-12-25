import { mkdirSync, readdirSync, renameSync, rmSync, type FSWatcher } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { AsyncRecursiveWatcher } from "./asyncRecursiveWatcher";

const fsState = vi.hoisted(() => ({
  open: new Set<unknown>(),
  watchError: null as ((absolutePath: string) => string | null) | null,
  lstats: 0,
  activeLstats: 0,
  maxActiveLstats: 0
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (target: string, ...rest: unknown[]) => {
    const code = fsState.watchError?.(target);
    if (code) throw Object.assign(new Error(code), { code });
    const watcher = (actual.watch as (...args: unknown[]) => FSWatcher)(target, ...rest);
    fsState.open.add(watcher);
    const close = watcher.close.bind(watcher);
    watcher.close = () => {
      fsState.open.delete(watcher);
      close();
    };
    return watcher;
  };
  return { ...actual, default: { ...actual, watch }, watch };
});

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const countedLstat = async (target: string) => {
    fsState.lstats += 1;
    fsState.activeLstats += 1;
    fsState.maxActiveLstats = Math.max(fsState.maxActiveLstats, fsState.activeLstats);
    try {
      return await actual.lstat(target);
    } finally {
      fsState.activeLstats -= 1;
    }
  };
  return { ...actual, default: { ...actual, lstat: countedLstat }, lstat: countedLstat };
});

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
    Object.assign(fsState, { watchError: null, lstats: 0, activeLstats: 0, maxActiveLstats: 0 });
    fsState.open.clear();
  });

  afterEach(async () => {
    watcher?.close();
    expect(fsState.open.size).toBe(0);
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

  it("prunes watches under a newly ignored subtree in-place while keeping sibling watches active", async () => {
    await mkdir(path.join(root, "a/b/c"), { recursive: true });
    await mkdir(path.join(root, "kept"), { recursive: true });
    const ignored = new Set<string>();
    const isIgnored = (relativePath: string) =>
      [...ignored].some((dir) => relativePath === dir || relativePath.startsWith(`${dir}/`));

    const created = start(isIgnored);
    await created.ready;
    expect(created.watchedDirectoryCount).toBe(5);

    await writeFile(path.join(root, "a/b/c/file.txt"), "before");
    await waitForEvent((filename) => filename === "a/b/c/file.txt");
    events = [];

    ignored.add("a");
    created.prune("a");
    expect(created.watchedDirectoryCount).toBe(2);

    await writeFile(path.join(root, "a/b/c/file.txt"), "after");
    await mkdir(path.join(root, "a/b/newdir"), { recursive: true });
    await writeFile(path.join(root, "a/b/newdir/nested.txt"), "ignored");
    await writeFile(path.join(root, "kept/file.txt"), "still-watched");
    await waitForEvent((filename) => filename === "kept/file.txt");
    await settle();

    expect(events.some(([, filename]) => filename === "a" || filename?.startsWith("a/"))).toBe(false);
    expect(created.watchedDirectoryCount).toBe(2);
  });

  it("drops in-flight reconcile when a newly created directory is ignored and pruned", async () => {
    const ignored = new Set<string>();
    const isIgnored = (relativePath: string) =>
      [...ignored].some((dir) => relativePath === dir || relativePath.startsWith(`${dir}/`));

    const created = start(isIgnored);
    await created.ready;
    expect(created.watchedDirectoryCount).toBe(1);

    await mkdir(path.join(root, "late/sub"), { recursive: true });
    ignored.add("late");
    created.prune("late");
    await settle();

    events = [];
    await writeFile(path.join(root, "late/sub/file.txt"), "ignored");
    await writeFile(path.join(root, "root.txt"), "watched");
    await waitForEvent((filename) => filename === "root.txt");
    await settle();

    expect(events.some(([, filename]) => filename?.startsWith("late/"))).toBe(false);
    expect(created.watchedDirectoryCount).toBe(1);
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

  function watchedPaths(target: AsyncRecursiveWatcher): string[] {
    return [...(target as unknown as { watchers: Map<string, unknown> }).watchers.keys()].sort();
  }

  async function waitForPaths(target: AsyncRecursiveWatcher, expected: string[]): Promise<void> {
    await vi.waitFor(() => expect(watchedPaths(target)).toEqual([...expected].sort()), { timeout: 3_000 });
    expect(fsState.open.size).toBe(expected.length);
  }

  async function expectReported(relativePath: string): Promise<void> {
    events = [];
    await writeFile(path.join(root, relativePath), "edit");
    await waitForEvent((filename) => filename === relativePath);
  }

  it("forgets a subtree without scanning the other watched directories", async () => {
    await Promise.all(["a/x/deep", "a/y", "ab/x", "a-b"].map((dir) => mkdir(path.join(root, dir), { recursive: true })));
    const created = start();
    await created.ready;
    const { watchers } = created as unknown as { watchers: Map<string, FSWatcher> };
    const fullScan = () => {
      throw new Error("Scanned every watched directory");
    };
    const scans = { [Symbol.iterator]: fullScan, entries: fullScan, keys: fullScan, forEach: fullScan };
    Object.assign(watchers, scans);
    created.prune("a");
    for (const key of [...Object.keys(scans), Symbol.iterator]) Reflect.deleteProperty(watchers, key);

    expect(watchedPaths(created)).toEqual(["", "a-b", "ab", "ab/x"]);
    expect(fsState.open.size).toBe(4);
    const { children } = created as unknown as { children: Map<string, Set<string>> };
    expect([...children.keys()].sort()).toEqual(["", "ab"]);
    await expectReported("ab/x/file.txt");
  });

  it("checks one entry at a time while a large tree is deleted", async () => {
    const directories = Array.from({ length: 300 }, (_, index) => `gone/p${index % 10}/d${index}`);
    await Promise.all(directories.map((dir) => mkdir(path.join(root, dir), { recursive: true })));
    await mkdir(path.join(root, "kept"));
    const created = start();
    await created.ready;
    await rm(path.join(root, "gone"), { recursive: true });
    await waitForPaths(created, ["", "kept"]);
    expect(fsState.lstats).toBeGreaterThan(0);
    expect(fsState.maxActiveLstats).toBe(1);
    await expectReported("kept/file.txt");
  });

  it("watches a path again when it is deleted and recreated at once", async () => {
    await mkdir(path.join(root, "a/x"), { recursive: true });
    const created = start();
    await created.ready;
    // Synchronous, so the watcher only sees the events once the new directory exists.
    rmSync(path.join(root, "a"), { recursive: true });
    mkdirSync(path.join(root, "a/x"), { recursive: true });
    mkdirSync(path.join(root, "a/a"));
    await settle();
    await waitForPaths(created, ["", "a", "a/a", "a/x"]);
    await expectReported("a/file.txt");
    await expectReported("a/a/file.txt");
    await expectReported("a/x/file.txt");
  });

  it("reports every change around an entry named like its directory", async () => {
    await mkdir(path.join(root, "foo/sub"), { recursive: true });
    for (const file of ["foo/foo", "foo/other", "foo/sub/other"]) await writeFile(path.join(root, file), "x");
    watcher = new AsyncRecursiveWatcher(root, {}, (eventType, filename) => {
      events.push([eventType, filename]);
      if (filename !== "foo/foo") return;
      // Deleted while the first event is handled, so any gap in watching loses them.
      rmSync(path.join(root, "foo/other"), { force: true });
      rmSync(path.join(root, "foo/sub/other"), { force: true });
    });
    await watcher.ready;
    rmSync(path.join(root, "foo/foo"));
    await waitForEvent((filename) => filename === "foo/other");
    await waitForEvent((filename) => filename === "foo/sub/other");
  });

  it("follows directories renamed within, out of, and into the tree", async () => {
    const outside = await mkdtemp(path.join(tmpdir(), "githead-async-watch-outside-"));
    try {
      await mkdir(path.join(root, "a/x"), { recursive: true });
      await mkdir(path.join(root, "ab/y"), { recursive: true });
      const created = start();
      await created.ready;

      await rename(path.join(root, "a"), path.join(root, "c"));
      await waitForPaths(created, ["", "ab", "ab/y", "c", "c/x"]);
      await expectReported("c/x/file.txt");

      await rename(path.join(root, "c"), path.join(outside, "c"));
      await waitForPaths(created, ["", "ab", "ab/y"]);
      events = [];
      await writeFile(path.join(outside, "c/x/file.txt"), "outside");
      await settle();
      expect(events).toEqual([]);

      await rename(path.join(outside, "c"), path.join(root, "ab/c"));
      await waitForPaths(created, ["", "ab", "ab/c", "ab/c/x", "ab/y"]);
      await expectReported("ab/c/x/file.txt");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("settles without leaking watches when a tree is deleted during the initial walk", async () => {
    const directories = Array.from({ length: 200 }, (_, index) => `gone/p${index % 10}/d${index}`);
    await Promise.all(directories.map((dir) => mkdir(path.join(root, dir), { recursive: true })));
    await mkdir(path.join(root, "kept"));
    const created = start();
    await vi.waitFor(() => expect(created.watchedDirectoryCount).toBeGreaterThan(5), { interval: 1 });
    await rm(path.join(root, "gone"), { recursive: true });
    await created.ready;
    await waitForPaths(created, ["", "kept"]);
  });

  it("drops queued checks and closes every watch when closed during a delete storm", async () => {
    const directories = Array.from({ length: 300 }, (_, index) => `gone/d${index}`);
    await Promise.all(directories.map((dir) => mkdir(path.join(root, dir), { recursive: true })));
    const created = start();
    await created.ready;
    const removal = rm(path.join(root, "gone"), { recursive: true });
    await waitForEvent((filename) => filename !== null);
    created.close();
    const checks = fsState.lstats;
    events = [];
    await removal;
    await settle();
    expect(events).toEqual([]);
    expect(fsState.lstats).toBe(checks);
    expect(fsState.open.size).toBe(0);
  });

  it("reports a watch limit error and keeps the watches it has", async () => {
    await mkdir(path.join(root, "a"));
    const created = new AsyncRecursiveWatcher(root, {}, (eventType, filename) => events.push([eventType, filename]));
    watcher = created;
    const errors: Array<string | undefined> = [];
    created.on("error", (error: NodeJS.ErrnoException) => errors.push(error.code));
    await created.ready;
    fsState.watchError = (absolutePath) => (absolutePath.endsWith("full") ? "ENOSPC" : null);
    await mkdir(path.join(root, "full"));
    await vi.waitFor(() => expect(errors).toEqual(["ENOSPC"]));
    expect(watchedPaths(created)).toEqual(["", "a"]);
    await expectReported("a/file.txt");
    await rm(path.join(root, "a"), { recursive: true });
    await waitForPaths(created, [""]);
  });

  it.each([1, 2, 3])("watches exactly the directories on disk after a random storm (seed %i)", async (seed) => {
    let state = seed * 7919;
    const random = (limit: number) => (state = (state * 48271) % 2147483647) % limit;
    const names = ["a", "ab", "a-b", "foo", "ignored"];
    const isIgnored = (relativePath: string) => relativePath.split("/").includes("ignored");
    const onDisk = () =>
      readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)));
    mkdirSync(path.join(root, "a/ab/foo/foo"), { recursive: true });
    const created = start(isIgnored);
    if (seed % 2) await created.ready;

    for (let step = 0; step < 150; step++) {
      const all = onDisk();
      const source = path.join(root, all[random(all.length || 1)] ?? "a");
      const parent = random(4) ? (all[random(all.length || 1)] ?? "") : "";
      const target = path.join(root, parent.split("/").length < 5 ? parent : "", names[random(names.length)]!);
      const action = random(6);
      try {
        if (action < 3) mkdirSync(path.join(target, names[random(names.length)]!), { recursive: true });
        else if (action === 3) renameSync(source, target);
        else rmSync(source, { recursive: true });
        if (action === 5) mkdirSync(path.join(source, names[random(names.length)]!), { recursive: true });
      } catch {
        // For example a directory moved into itself, or already gone.
      }
      if (!random(5)) await new Promise((resolve) => setImmediate(resolve));
    }

    const expected = ["", ...onDisk().filter((directory) => !isIgnored(directory))];
    await waitForPaths(created, expected);
    await settle();
    await waitForPaths(created, expected);
    // Each watch must follow the directory that is there now, not a replaced one.
    events = [];
    await Promise.all(expected.map((directory) => writeFile(path.join(root, directory, "probe.txt"), "x")));
    for (const directory of expected) await waitForEvent((filename) => filename === path.join(directory, "probe.txt"));
  });
});
