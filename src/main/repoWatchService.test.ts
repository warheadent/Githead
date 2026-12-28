import { EventEmitter } from "node:events";
import type { WatchOptions } from "node:fs";
import path from "node:path";
import type { BrowserWindow } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { IPC_CHANNELS } from "../shared/ipc";
import { RepoWatchService, type RepoWatchFactory, type RepoWatcherLike, type RepoWatchServiceOptions, type RepoWatchTarget } from "./repoWatchService";

class FakeWatcher extends EventEmitter implements RepoWatcherLike {
  close = vi.fn();
  prune = vi.fn<(relativePath: string) => void>();
  ready?: Promise<void>;

  constructor(
    readonly watchedPath: string,
    readonly options: WatchOptions,
    readonly listener: (eventType: string, filename: string | Buffer | null) => void
  ) {
    super();
  }

  override on(eventName: "error", listener: (error: Error) => void): this {
    super.on(eventName, listener);
    return this;
  }

  isIgnored(filename: string): boolean {
    const ignore = this.options.ignore;
    return typeof ignore === "function" ? ignore(filename) : false;
  }
}

interface WatchFixture {
  service: RepoWatchService;
  send: ReturnType<typeof vi.fn>;
  watchFactory: ReturnType<typeof vi.fn<RepoWatchFactory>>;
  isDirectory: ReturnType<typeof vi.fn<(absolutePath: string) => Promise<boolean>>>;
  watchers: FakeWatcher[];
  /** The live content watcher (the most recently created recursive repo-root watcher). */
  content(): FakeWatcher;
  metadata(watchedPath: string): FakeWatcher;
  emitChange(filename?: string | Buffer | null, eventType?: string): void;
}

const repoPath = "D:\\Repo";
const gitDir = "D:\\Repo\\.git";
const metadataTargets: RepoWatchTarget[] = [
  { path: repoPath, recursive: true, kind: "content" },
  { path: gitDir, recursive: false, kind: "metadata", ownGitDir: true },
  { path: "D:\\Repo\\.git\\refs", recursive: true, kind: "metadata" }
];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe("RepoWatchService", () => {
  it("reports a short burst of working-tree changes, such as a save, quickly", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange();
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(20);
    fixture.emitChange();

    await vi.advanceTimersByTimeAsync(99);
    expect(fixture.send).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, {
      repoPath: path.resolve(repoPath),
      changedAt: "2026-05-31T10:00:00.000Z",
      reason: "filesystem"
    });
  });

  it("reports a burst quickly at most once and debounces the rest of it in full", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(100);
    expect(fixture.send).toHaveBeenCalledTimes(1);

    // Still the same burst: the full debounce applies.
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(749);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.send).toHaveBeenCalledTimes(2);

    // A new burst after a quiet period is quick again.
    await vi.advanceTimersByTimeAsync(750);
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(100);
    expect(fixture.send).toHaveBeenCalledTimes(3);
  });

  it("uses the full debounce for a storm that outlasts the quick window", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    for (let elapsed = 0; elapsed < 400; elapsed += 50) {
      fixture.emitChange();
      await vi.advanceTimersByTimeAsync(50);
    }
    expect(fixture.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(699);
    expect(fixture.send).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(fixture.send).toHaveBeenCalledTimes(1);
  });

  describe("Git commands run outside the app", () => {
    const root = path.resolve("repo");
    const ownGitDir = path.join(root, ".git", "worktrees", "linked");
    const commonDir = path.join(root, ".git");
    const refsDir = path.join(commonDir, "refs");
    const targets: RepoWatchTarget[] = [
      { path: root, recursive: true, kind: "content" },
      { path: ownGitDir, recursive: false, kind: "metadata", ownGitDir: true },
      { path: commonDir, recursive: false, kind: "metadata" },
      { path: refsDir, recursive: true, kind: "metadata" }
    ];

    async function watchGit(options: Partial<RepoWatchServiceOptions> = {}): Promise<WatchFixture> {
      const fixture = createWatchFixture({ pathExists: () => false, ...options });
      fixture.service.watchRepo(root, targets);
      await settle();
      return fixture;
    }
    const reasons = (fixture: WatchFixture): string[] => fixture.send.mock.calls.map(([, event]) => (event as { reason: string }).reason);

    it.each([
      ["a branch switch", ownGitDir, "HEAD", "filesystem-metadata"],
      ["a commit", refsDir, path.join("heads", "main"), "filesystem-metadata"],
      ["git add", ownGitDir, "index", "filesystem"]
    ])("reports %s quickly and once", async (_name, watched, filename, reason) => {
      const fixture = await watchGit();
      fixture.metadata(watched).listener("rename", `${filename}.lock`);
      fixture.metadata(watched).listener("rename", filename);
      await vi.advanceTimersByTimeAsync(99);
      expect(fixture.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reasons(fixture)).toEqual([reason]);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["FETCH_HEAD", commonDir],
      ["COMMIT_EDITMSG", ownGitDir],
      ["HEAD.lock", ownGitDir],
      [path.join("heads", "main.lock"), refsDir]
    ])("waits out the full debounce for %s, which Git writes before it finishes", async (filename, watched) => {
      const fixture = await watchGit();
      fixture.metadata(watched).listener("change", filename);
      await vi.advanceTimersByTimeAsync(749);
      expect(fixture.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
    });

    it("ignores a changed folder that has its own watcher, which Windows reports when Git reads it", async () => {
      const fixture = await watchGit();
      fixture.metadata(commonDir).listener("change", "refs");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.send).not.toHaveBeenCalled();

      fixture.metadata(refsDir).listener("rename", path.join("heads", "main"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
    });

    it("reports a changed folder that has no watcher of its own", async () => {
      const fixture = await watchGit();
      fixture.metadata(commonDir).listener("change", "info");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
    });

    it("reports a commit's index and ref together as one metadata change", async () => {
      const fixture = await watchGit();
      fixture.metadata(refsDir).listener("rename", path.join("heads", "main"));
      fixture.metadata(ownGitDir).listener("rename", "index");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
    });

    it.each(["index.lock", "rebase-merge", "rebase-apply"])("keeps the full debounce while %s exists", async (busy) => {
      const fixture = await watchGit({ pathExists: (candidate) => candidate === path.join(ownGitDir, busy) });
      // Rebase steps 200 ms apart, in the pause of which a quick report would fire.
      for (let step = 0; step < 5; step += 1) {
        fixture.metadata(ownGitDir).listener("rename", "HEAD");
        fixture.metadata(ownGitDir).listener("rename", "index");
        await vi.advanceTimersByTimeAsync(200);
      }
      expect(fixture.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(550);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
    });

    it("drops index writes by the app and keeps the full debounce for its ref updates", async () => {
      let appWriting = true;
      const fixture = await watchGit({ isAppWriting: () => appWriting });
      fixture.metadata(ownGitDir).listener("rename", "index");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.send).not.toHaveBeenCalled();

      fixture.metadata(refsDir).listener("rename", path.join("heads", "main"));
      await vi.advanceTimersByTimeAsync(749);
      expect(fixture.send).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(reasons(fixture)).toEqual(["filesystem-metadata"]);

      appWriting = false;
      await vi.advanceTimersByTimeAsync(750);
      fixture.metadata(ownGitDir).listener("rename", "index");
      await vi.advanceTimersByTimeAsync(100);
      expect(reasons(fixture)).toEqual(["filesystem-metadata", "filesystem"]);
    });

    describe("while the app is writing", () => {
      let appWriting: boolean;
      let index: string;
      let fixture: WatchFixture;
      const writeIndex = (content: string): void => {
        index = content;
        fixture.metadata(ownGitDir).listener("rename", "index");
      };

      beforeEach(async () => {
        appWriting = true;
        index = "initial";
        fixture = await watchGit({ isAppWriting: () => appWriting, readIndexSignature: () => index });
      });

      it("reports an index change once, after the app has finished", async () => {
        writeIndex("external");
        writeIndex("external again");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();

        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reasons(fixture)).toEqual(["filesystem"]);
      });

      it("does not report an index that a status read has already shown", async () => {
        writeIndex("staged by the app");
        await fixture.service.trackStatusRead(root, async () => "status");
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();

        // The same holds when the event arrives after the read.
        appWriting = true;
        fixture.metadata(ownGitDir).listener("rename", "index");
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();
      });

      it("reports an index that changed after the status read started", async () => {
        writeIndex("staged by the app");
        await fixture.service.trackStatusRead(root, async () => writeIndex("staged in a terminal"));
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reasons(fixture)).toEqual(["filesystem"]);
      });

      it("waits for a status read that is still running before it reports", async () => {
        let finishRead!: () => void;
        writeIndex("staged by the app");
        const read = fixture.service.trackStatusRead(root, () => new Promise<void>((resolve) => { finishRead = resolve; }));
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();
        finishRead();
        await read;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();
      });

      it("reports the index when the status read failed", async () => {
        writeIndex("staged by the app");
        await expect(fixture.service.trackStatusRead(root, async () => { throw new Error("cancelled"); })).rejects.toThrow("cancelled");
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reasons(fixture)).toEqual(["filesystem"]);
      });

      it("does not count a status read of another repository", async () => {
        writeIndex("external");
        await fixture.service.trackStatusRead(path.resolve("other"), async () => "status");
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reasons(fixture)).toEqual(["filesystem"]);
      });

      it("reports a commit by the app once", async () => {
        writeIndex("committed");
        fixture.metadata(refsDir).listener("rename", path.join("heads", "main"));
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reasons(fixture)).toEqual(["filesystem-metadata"]);
      });

      it("forgets the change when the repository is closed", async () => {
        writeIndex("external");
        fixture.service.stopWatching();
        appWriting = false;
        await vi.advanceTimersByTimeAsync(10_000);
        expect(fixture.send).not.toHaveBeenCalled();
      });
    });

    it("ignores the main worktree's index while a linked worktree is open", async () => {
      const fixture = await watchGit();
      fixture.metadata(commonDir).listener("rename", "index");
      fixture.metadata(ownGitDir).listener("rename", "index.lock");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fixture.send).not.toHaveBeenCalled();
    });
  });

  it("bounds sustained activity with max wait and emits one final settled notification", async () => {
    const fixture = createWatchFixture({ quickDebounceMs: 750 });

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(749);
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(749);
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(502);
    expect(fixture.send).toHaveBeenCalledTimes(1);

    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenCalledTimes(2);
  });

  it("does not start a content watcher when the repository is replaced before setup finishes", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    fixture.service.stopWatching();
    await settle();

    expect(fixture.watchFactory).not.toHaveBeenCalled();
  });

  it.each([
    ["metadata", "filesystem-metadata"],
    ["unknown", "filesystem-unknown"]
  ] as const)("preserves broad %s invalidation before a content event", async (source, reason) => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, metadataTargets);
    await settle();
    if (source === "metadata") fixture.metadata("D:\\Repo\\.git\\refs").listener("change", "heads\\main");
    else fixture.emitChange(null);
    fixture.emitChange();

    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason }));

    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it("preserves metadata invalidation when sustained content activity reaches max wait", async () => {
    const fixture = createWatchFixture({ quickDebounceMs: 750 });
    fixture.service.watchRepo(repoPath, metadataTargets);
    await settle();
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(700);
    fixture.metadata(gitDir).listener("change", "HEAD");
    await vi.advanceTimersByTimeAsync(700);
    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(600);

    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem-metadata" }));
  });

  it.each([
    ".git",
    ".git\\index.lock",
    ".git\\index",
    ".git/objects/ab/cdef0123",
    ".git/objects/pack/pack-1.pack",
    ".git/logs/HEAD",
    ".git/HEAD",
    ".git/refs/heads/main",
    ".git/FETCH_HEAD",
    ".git/rebase-merge/msgnum",
    ".GIT/config",
    "vendor/lib/.git/HEAD",
    "vendor/lib/.git"
  ])("drops content watcher events under .git (%s)", async (filename) => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath, metadataTargets);
    await settle();
    fixture.emitChange(filename);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.content().isIgnored(filename)).toBe(true);
  });

  it("does not treat lookalike names as git internals", async () => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath);
    await settle();

    for (const filename of [".github/workflows/ci.yml", ".gitignore", ".gitattributes", "src/.gitkeep", "docs/a.git"]) {
      expect(fixture.content().isIgnored(filename)).toBe(false);
    }
  });

  it.each([
    ["HEAD", "filesystem-metadata"],
    ["packed-refs", "filesystem-metadata"],
    ["config", "filesystem-metadata"]
  ] as const)("refreshes metadata from the git dir watcher for %s", async (filename, reason) => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, metadataTargets);
    await settle();
    fixture.metadata(gitDir).listener("rename", filename);

    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason }));
  });

  it.each(["heads/main", "heads\\feature\\x"])(
    "refreshes metadata from the refs watcher for %s",
    async (filename) => {
      const fixture = createWatchFixture();
      fixture.service.watchRepo(repoPath, metadataTargets);
      await settle();
      fixture.metadata("D:\\Repo\\.git\\refs").listener("rename", filename);

      await vi.advanceTimersByTimeAsync(750);

      expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem-metadata" }));
    }
  );

  it.each(["index.lock", "objects", "logs"])("ignores noisy git dir writes for %s", async (filename) => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, metadataTargets);
    await settle();
    fixture.metadata(gitDir).listener("change", filename);

    await vi.advanceTimersByTimeAsync(5_000);

    expect(fixture.send).not.toHaveBeenCalled();
  });

  it("ignores internal .lore writes produced by status scans", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange(".lore");
    fixture.emitChange(".lore\\instance");
    fixture.emitChange(".lore\\view\\staged");

    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.content().isIgnored(".lore/view")).toBe(true);
  });

  it.each([
    [null, "filesystem-unknown"],
    ["", "filesystem-unknown"],
    [".mailmap", "filesystem-metadata"],
    [".githead\\actions.toml", "filesystem-metadata"],
    [".githead\\actions.local.toml", "filesystem-metadata"],
    ["src\\App.tsx", "filesystem"]
  ] as const)("classifies content event %s as %s", async (filename, reason) => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange(filename);

    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason }));
  });

  it("does not walk or report git-ignored directories", async () => {
    const resolveIgnoredDirectories = vi.fn(async () => ["node_modules", "packages/a/dist/", "./build"]);
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();
    const content = fixture.content();

    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(1);
    expect(content.isIgnored("node_modules")).toBe(true);
    expect(content.isIgnored("node_modules/react/index.js")).toBe(true);
    expect(content.isIgnored("node_modules\\react\\index.js")).toBe(true);
    expect(content.isIgnored("packages/a/dist")).toBe(true);
    expect(content.isIgnored("packages/a/dist/main.js")).toBe(true);
    expect(content.isIgnored("build/out.o")).toBe(true);
    expect(content.isIgnored("packages/a/src/index.ts")).toBe(false);
    expect(content.isIgnored("packages/a")).toBe(false);
    expect(content.isIgnored("src/node_modules/x.js")).toBe(false);
    expect(content.isIgnored("node_modules_extra/x.js")).toBe(false);

    // The report for writes that landed while the ignore list was read.
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    fixture.send.mockClear();

    fixture.emitChange("node_modules/react/index.js");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).not.toHaveBeenCalled();

    fixture.emitChange("src/index.ts");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it("keeps watching .githead even when the directory is ignored", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories: async () => [".githead"] });
    await settle();

    expect(fixture.content().isIgnored(".githead/actions.local.toml")).toBe(false);
  });

  it("falls back to watching everything outside VCS internals when the ignore list fails", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories: async () => { throw new Error("git failed"); } });
    await settle();

    expect(fixture.content().isIgnored("node_modules/x.js")).toBe(false);
    expect(fixture.content().isIgnored(".git/HEAD")).toBe(true);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it("updates the live content watcher in-place and prunes newly ignored directories when .gitignore adds ignores", async () => {
    let ignored = ["dist"];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, metadataTargets, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["dist", "node_modules"];
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.close).not.toHaveBeenCalled();
    expect(fixture.content()).toBe(first);
    expect(first.prune).toHaveBeenCalledTimes(1);
    expect(first.prune).toHaveBeenCalledWith("node_modules");
    expect(first.isIgnored("node_modules/a.js")).toBe(true);
    expect(fixture.metadata(gitDir).close).not.toHaveBeenCalled();

    // Events under the newly ignored directory are dropped immediately.
    fixture.emitChange("node_modules/a.js");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it("recomputes ignored directories and restarts the content watcher when .gitignore un-ignores a directory", async () => {
    let ignored = ["dist", "node_modules"];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, metadataTargets, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["dist"];
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.close).toHaveBeenCalledTimes(1);
    const second = fixture.content();
    expect(second).not.toBe(first);
    expect(second.isIgnored("node_modules/a.js")).toBe(false);
    expect(second.isIgnored("dist/a.js")).toBe(true);
    expect(fixture.metadata(gitDir).close).not.toHaveBeenCalled();

    // Stale events from the replaced watcher are dropped.
    first.listener("change", "src/a.ts");
    await vi.advanceTimersByTimeAsync(750);
    // The restart's own status refresh (covering the walk) coalesces with the
    // .gitignore change.
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it.each(["the walk finishes", "the repository is closed"])("reports one change for writes missed while it started, until %s", async (end) => {
    let finishWalk!: () => void;
    const fixture = createWatchFixture();
    fixture.watchFactory.mockImplementation((watchedPath, options, listener) => {
      const watcher = new FakeWatcher(path.resolve(watchedPath), options, listener);
      watcher.ready = new Promise((resolve) => { finishWalk = resolve; });
      fixture.watchers.push(watcher);
      return watcher;
    });
    fixture.service.watchRepo(repoPath);
    await settle();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).not.toHaveBeenCalled();

    if (end === "the repository is closed") fixture.service.stopWatching();
    finishWalk();
    // The renderer asks again after a refresh; the running watch must not start over.
    if (end === "the walk finishes") fixture.service.watchRepo(repoPath);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).toHaveBeenCalledTimes(end === "the walk finishes" ? 1 : 0);
    if (end === "the walk finishes") {
      expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
    }
  });

  it("reports one change for writes missed while the ignore list was read", async () => {
    let finishResolving!: (directories: string[]) => void;
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories: () => new Promise((resolve) => { finishResolving = resolve; })
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).not.toHaveBeenCalled();

    finishResolving(["dist"]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it("refreshes once a restarted background watcher finishes walking the tree", async () => {
    let ignored = ["dist", "node_modules"];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    let finishWalk: (() => void) | undefined;
    fixture.watchFactory.mockImplementation((watchedPath, options, listener) => {
      const watcher = new FakeWatcher(path.resolve(watchedPath), options, listener);
      if (options.ignore !== undefined) {
        watcher.ready = new Promise((resolve) => {
          finishWalk = resolve;
        });
      }
      fixture.watchers.push(watcher);
      return watcher;
    });
    fixture.service.watchRepo(repoPath, metadataTargets, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["dist"];
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.content()).not.toBe(first);
    // Only the .gitignore change itself; the walk is still running.
    expect(fixture.send).toHaveBeenCalledTimes(1);

    finishWalk?.();
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenCalledTimes(2);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem" }));
  });

  it("does not restart the content watcher when the ignore set is unchanged", async () => {
    const resolveIgnoredDirectories = vi.fn(async () => ["dist"]);
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();

    fixture.emitChange("packages/a/.gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(fixture.watchFactory).toHaveBeenCalledTimes(1);
    expect(fixture.content().close).not.toHaveBeenCalled();
  });

  it("stops watching a newly created ignored directory without restarting the content watcher", async () => {
    let ignored: string[] = [];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    fixture.isDirectory.mockImplementation(async (absolutePath) => absolutePath.endsWith("node_modules") || absolutePath.endsWith("src"));
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["node_modules"];
    fixture.emitChange("node_modules", "rename");
    fixture.emitChange("node_modules/a.js", "rename");
    fixture.emitChange("src/a.ts", "change");
    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.isDirectory).toHaveBeenCalledTimes(2);
    expect(fixture.isDirectory).toHaveBeenCalledWith(path.join(path.resolve(repoPath), "node_modules"));
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.close).not.toHaveBeenCalled();
    expect(fixture.content()).toBe(first);
    expect(first.prune).toHaveBeenCalledTimes(1);
    expect(first.prune).toHaveBeenCalledWith("node_modules");
    expect(first.isIgnored("node_modules/b.js")).toBe(true);
  });

  it("checks only candidate directories without a full scan when new directories appear", async () => {
    const resolveIgnoredDirectories = vi.fn(async () => ["dist"]);
    const resolveIgnoredDirectoryCandidates = vi.fn(async (candidates: readonly string[]) =>
      candidates.filter((candidate) => candidate === "node_modules" || candidate.startsWith("node_modules/"))
    );
    const fixture = createWatchFixture();
    fixture.isDirectory.mockImplementation(async (absolutePath) =>
      absolutePath.endsWith("node_modules") || absolutePath.endsWith("nested") || absolutePath.endsWith("feature")
    );
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories,
      resolveIgnoredDirectoryCandidates
    });
    await settle();
    const first = fixture.content();

    // New non-ignored directory: candidate check only, no full scan, no prune, no restart.
    fixture.emitChange("src/feature", "rename");
    await vi.advanceTimersByTimeAsync(750);
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(1);
    expect(resolveIgnoredDirectoryCandidates).toHaveBeenCalledTimes(1);
    expect(resolveIgnoredDirectoryCandidates).toHaveBeenCalledWith(["src/feature"]);
    expect(first.prune).not.toHaveBeenCalled();
    expect(first.close).not.toHaveBeenCalled();

    // New ignored directory with nested child: candidate check only, prunes only the top-level directory.
    fixture.emitChange("node_modules", "rename");
    fixture.emitChange("node_modules/nested", "rename");
    await vi.advanceTimersByTimeAsync(750);
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(1);
    expect(resolveIgnoredDirectoryCandidates).toHaveBeenCalledTimes(2);
    expect(resolveIgnoredDirectoryCandidates).toHaveBeenLastCalledWith(["node_modules", "node_modules/nested"]);
    expect(first.close).not.toHaveBeenCalled();
    expect(fixture.content()).toBe(first);
    expect(first.prune).toHaveBeenCalledTimes(1);
    expect(first.prune).toHaveBeenCalledWith("node_modules");
    expect(first.isIgnored("node_modules/nested/index.js")).toBe(true);

    // Subsequent events inside the newly ignored directory are dropped.
    fixture.send.mockClear();
    fixture.emitChange("node_modules/nested/index.js", "change");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it("updates the live ignore predicate in-place when the watcher has no prune method", async () => {
    const resolveIgnoredDirectories = vi.fn(async () => []);
    const resolveIgnoredDirectoryCandidates = vi.fn(async () => ["build"]);
    const fixture = createWatchFixture();
    fixture.watchFactory.mockImplementation((watchedPath, options, listener) => {
      const watcher = new FakeWatcher(path.resolve(watchedPath), options, listener);
      // Simulate Windows/macOS native fs.watch which has no per-directory prune method.
      (watcher as { prune?: unknown }).prune = undefined;
      fixture.watchers.push(watcher);
      return watcher;
    });
    fixture.isDirectory.mockResolvedValue(true);
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories,
      resolveIgnoredDirectoryCandidates
    });
    await settle();
    const first = fixture.content();

    fixture.emitChange("build", "rename");
    await vi.advanceTimersByTimeAsync(750);

    expect(first.close).not.toHaveBeenCalled();
    expect(fixture.content()).toBe(first);
    expect(first.isIgnored("build/out.js")).toBe(true);

    fixture.send.mockClear();
    fixture.emitChange("build/out.js", "change");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).not.toHaveBeenCalled();
  });

  it("treats subsuming a child ignore under an ancestor as monotonic without restarting", async () => {
    let ignored = ["dist/sub"];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["dist"];
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(first.close).not.toHaveBeenCalled();
    expect(fixture.content()).toBe(first);
    expect(first.prune).toHaveBeenCalledTimes(1);
    expect(first.prune).toHaveBeenCalledWith("dist");
    expect(first.isIgnored("dist/other.js")).toBe(true);
    expect(first.isIgnored("dist/sub/file.js")).toBe(true);
  });

  it("restarts the content watcher when an ignore narrows from parent to child", async () => {
    let ignored = ["dist"];
    const resolveIgnoredDirectories = vi.fn(async () => ignored);
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();
    const first = fixture.content();

    ignored = ["dist/sub"];
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(first.close).toHaveBeenCalledTimes(1);
    const second = fixture.content();
    expect(second).not.toBe(first);
    expect(second.isIgnored("dist/other.js")).toBe(false);
    expect(second.isIgnored("dist/sub/file.js")).toBe(true);
  });

  it("lets a .gitignore full refresh supersede an in-flight candidate check", async () => {
    let fullIgnored: string[] = [];
    const resolveIgnoredDirectories = vi.fn(async () => fullIgnored);
    let resolvePendingCandidates: ((value: string[]) => void) | undefined;
    const resolveIgnoredDirectoryCandidates = vi.fn(() => new Promise<string[]>((resolve) => {
      resolvePendingCandidates = resolve;
    }));
    const fixture = createWatchFixture();
    fixture.isDirectory.mockResolvedValue(true);
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories,
      resolveIgnoredDirectoryCandidates
    });
    await settle();
    const first = fixture.content();

    // Start a candidate check for `dist` that stays in flight.
    fixture.emitChange("dist", "rename");
    await vi.advanceTimersByTimeAsync(100);
    expect(resolveIgnoredDirectoryCandidates).toHaveBeenCalledTimes(1);

    // Meanwhile `.gitignore` changes so `dist` is NOT ignored.
    fullIgnored = [];
    fixture.emitChange(".gitignore", "change");
    await vi.advanceTimersByTimeAsync(100);

    // Stale candidate check resolves claiming `dist` was ignored.
    resolvePendingCandidates?.(["dist"]);
    await vi.advanceTimersByTimeAsync(750);

    // Full refresh superseded the stale candidate result, so `dist` stays watched.
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.prune).not.toHaveBeenCalled();
    expect(first.isIgnored("dist/app.js")).toBe(false);
  });

  it("falls back to a full ignore refresh when candidate ignore check fails", async () => {
    let fullIgnored = ["dist"];
    const resolveIgnoredDirectories = vi.fn(async () => fullIgnored);
    const resolveIgnoredDirectoryCandidates = vi.fn(async () => {
      throw new Error("fatal: Pathspec 'mod/newdir' is in submodule 'mod'");
    });
    const fixture = createWatchFixture();
    fixture.isDirectory.mockResolvedValue(true);
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories,
      resolveIgnoredDirectoryCandidates
    });
    await settle();
    const first = fixture.content();

    fullIgnored = ["dist", "build"];
    fixture.emitChange("mod/newdir", "rename");
    fixture.emitChange("build", "rename");
    await vi.advanceTimersByTimeAsync(750);

    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.close).not.toHaveBeenCalled();
    expect(first.prune).toHaveBeenCalledWith("build");
    expect(first.isIgnored("dist/a.js")).toBe(true);
    expect(first.isIgnored("build/a.js")).toBe(true);
  });

  it("falls back to a full ignore refresh when a burst exceeds the per-burst candidate cap", async () => {
    let fullIgnored: string[] = [];
    const resolveIgnoredDirectories = vi.fn(async () => fullIgnored);
    const resolveIgnoredDirectoryCandidates = vi.fn(async () => []);
    const fixture = createWatchFixture();
    fixture.isDirectory.mockResolvedValue(true);
    fixture.service.watchRepo(repoPath, undefined, {
      resolveIgnoredDirectories,
      resolveIgnoredDirectoryCandidates
    });
    await settle();
    const first = fixture.content();

    fullIgnored = ["dist"];
    for (let index = 0; index < 32; index += 1) {
      fixture.emitChange(`dir-${index}`, "rename");
    }
    // 33rd candidate overflows MAX_DIRECTORY_CANDIDATES_PER_BURST.
    fixture.emitChange("dist", "rename");
    await vi.advanceTimersByTimeAsync(750);

    expect(resolveIgnoredDirectoryCandidates).not.toHaveBeenCalled();
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(first.close).not.toHaveBeenCalled();
    expect(first.prune).toHaveBeenCalledWith("dist");
    expect(first.isIgnored("dist/bundle.js")).toBe(true);
  });

  it("checks a new non-ignored directory only once", async () => {
    const resolveIgnoredDirectories = vi.fn(async () => []);
    const fixture = createWatchFixture();
    fixture.isDirectory.mockResolvedValue(true);
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories });
    await settle();

    fixture.emitChange("src/feature", "rename");
    await vi.advanceTimersByTimeAsync(750);
    fixture.emitChange("src/feature", "rename");
    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.isDirectory).toHaveBeenCalledTimes(1);
    expect(resolveIgnoredDirectories).toHaveBeenCalledTimes(2);
    expect(fixture.watchFactory).toHaveBeenCalledTimes(1);
  });

  it("does not inspect new paths or recompute ignores without a resolver", async () => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath);
    await settle();

    fixture.emitChange("node_modules", "rename");
    fixture.emitChange(".gitignore");
    await vi.advanceTimersByTimeAsync(750);

    expect(fixture.isDirectory).not.toHaveBeenCalled();
    expect(fixture.watchFactory).toHaveBeenCalledTimes(1);
  });

  it("closes the previous watcher when switching repositories", async () => {
    const fixture = createWatchFixture();
    const nextRepoPath = "D:\\Other";

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.service.watchRepo(nextRepoPath);
    await settle();

    expect(fixture.watchFactory).toHaveBeenCalledTimes(2);
    expect(fixture.watchers[0]?.close).toHaveBeenCalledTimes(1);
    expect(fixture.watchers[1]?.close).not.toHaveBeenCalled();
  });

  it("does not recreate watchers for the same repository", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.service.watchRepo(repoPath);
    await settle();

    expect(fixture.watchFactory).toHaveBeenCalledTimes(1);
  });

  it("watches content and shared metadata while keeping healthy targets after a partial failure", async () => {
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, [
      { path: repoPath, recursive: true, kind: "content" },
      { path: "D:\\Repo\\.git\\worktrees\\feature", recursive: false, kind: "metadata" },
      { path: "D:\\Repo\\.git\\refs", recursive: true, kind: "metadata" }
    ]);
    await settle();

    expect(fixture.watchFactory).toHaveBeenCalledTimes(3);
    const failing = fixture.metadata("D:\\Repo\\.git\\worktrees\\feature");
    failing.emit("error", new Error("metadata unavailable"));
    fixture.metadata("D:\\Repo\\.git\\refs").listener("change", "heads\\main");
    await vi.advanceTimersByTimeAsync(750);

    expect(failing.close).toHaveBeenCalledTimes(1);
    expect(fixture.content().close).not.toHaveBeenCalled();
    expect(fixture.metadata("D:\\Repo\\.git\\refs").close).not.toHaveBeenCalled();
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem-metadata" }));
  });

  it("clears pending work when replacing a watcher", async () => {
    const fixture = createWatchFixture();
    const nextRepoPath = "D:\\Other";

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange(".mailmap");
    fixture.service.watchRepo(nextRepoPath);
    await settle();

    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).not.toHaveBeenCalled();

    fixture.emitChange();
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({
      repoPath: path.resolve(nextRepoPath),
      reason: "filesystem"
    }));
  });

  it("closes the content watcher after it fails", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.content().emit("error", new Error("watch failed"));

    expect(fixture.content().close).toHaveBeenCalledTimes(1);
  });

  it("reports a content watcher that cannot start once and does not retry it", async () => {
    const fixture = createWatchFixture();
    fixture.watchFactory.mockImplementation((watchedPath, options, listener) => {
      if (options.recursive && path.resolve(watchedPath) === path.resolve(repoPath)) {
        throw Object.assign(new Error("System limit for number of file watchers reached"), { code: "ENOSPC" });
      }
      const watcher = new FakeWatcher(path.resolve(watchedPath), options, listener);
      fixture.watchers.push(watcher);
      return watcher;
    });

    fixture.service.watchRepo(repoPath, metadataTargets, { resolveIgnoredDirectories: async () => [] });
    await settle();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fixture.send).toHaveBeenCalledTimes(1);
    expect(fixture.send).toHaveBeenCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "watcher-error" }));
    expect(fixture.watchFactory).toHaveBeenCalledTimes(3);

    // Metadata watching keeps working without the content watcher.
    fixture.metadata(gitDir).listener("rename", "HEAD");
    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.send).toHaveBeenLastCalledWith(IPC_CHANNELS.repoChanged, expect.objectContaining({ reason: "filesystem-metadata" }));
    expect(fixture.watchFactory).toHaveBeenCalledTimes(3);
  });

  it("does not resurrect a failed content watcher when ignore rules change", async () => {
    let ignored = ["dist"];
    const fixture = createWatchFixture();
    fixture.service.watchRepo(repoPath, undefined, { resolveIgnoredDirectories: async () => ignored });
    await settle();

    const content = fixture.content();
    content.listener("change", ".gitignore");
    content.emit("error", new Error("ENOSPC"));
    ignored = ["dist", "node_modules"];
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fixture.watchFactory).toHaveBeenCalledTimes(1);
    // The error, then the already-pending .gitignore change; nothing repeats.
    expect(fixture.send.mock.calls.map(([, event]) => (event as { reason: string }).reason)).toEqual(["watcher-error", "filesystem"]);
  });

  it("closes the watcher and clears pending debounce timers when stopped", async () => {
    const fixture = createWatchFixture();

    fixture.service.watchRepo(repoPath);
    await settle();
    fixture.emitChange();
    fixture.service.stopWatching();

    await vi.advanceTimersByTimeAsync(750);
    expect(fixture.content().close).toHaveBeenCalledTimes(1);
    expect(fixture.send).not.toHaveBeenCalled();
  });
});

function createWatchFixture(options: Partial<RepoWatchServiceOptions> = {}): WatchFixture {
  const send = vi.fn();
  const window = {
    webContents: {
      send
    }
  } as unknown as BrowserWindow;
  const watchers: FakeWatcher[] = [];
  const watchFactory = vi.fn<RepoWatchFactory>((watchedPath, options, listener) => {
    const watcher = new FakeWatcher(path.resolve(watchedPath), options, listener);
    watchers.push(watcher);
    return watcher;
  });
  const isDirectory = vi.fn<(absolutePath: string) => Promise<boolean>>(async () => false);
  const service = new RepoWatchService({
    getWindows: () => [window],
    watchFactory,
    isDirectory,
    debounceMs: 750,
    maxWaitMs: 2_000,
    clock: () => new Date("2026-05-31T10:00:00Z"),
    ...options
  });

  const content = (): FakeWatcher => {
    const watcher = watchers.findLast((candidate) => candidate.options.recursive && candidate.options.ignore !== undefined);
    if (!watcher) throw new Error("No content watcher was created.");
    return watcher;
  };

  return {
    service,
    send,
    watchFactory,
    isDirectory,
    watchers,
    content,
    metadata(watchedPath: string): FakeWatcher {
      const watcher = watchers.find((candidate) => candidate.watchedPath === path.resolve(watchedPath));
      if (!watcher) throw new Error(`No watcher for ${watchedPath}.`);
      return watcher;
    },
    emitChange(filename: string | Buffer | null = "src/App.tsx", eventType = "change"): void {
      content().listener(eventType, filename);
    }
  };
}
