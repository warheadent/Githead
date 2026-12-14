import { describe, expect, it, vi } from "vite-plus/test";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { LoreService } from "./loreService";

interface RunnerCall {
  command: string;
  args: string[];
  options?: ProcessRunOptions;
}

class FakeRunner implements ProcessRunner {
  readonly calls: RunnerCall[] = [];

  constructor(private readonly results: ProcessResult[]) {}

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    const call: RunnerCall = {
      command,
      args
    };
    if (options) {
      call.options = options;
    }
    this.calls.push(call);

    const result = this.results.shift();
    if (!result) {
      throw new Error("Fake runner has no result queued.");
    }

    return result;
  }
}

const ok = (stdout = ""): ProcessResult => ({
  exitCode: 0,
  stdout,
  stderr: ""
});

async function withLoreRepo<T>(callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "githead-lore-service-")));
  await fs.mkdir(path.join(dir, ".lore"));
  await fs.writeFile(path.join(dir, ".lore", "config.toml"), 'remote_url = "lore://127.0.0.1:41337"\n', "utf8");

  try {
    return await callback(dir);
  } finally {
    await fs.rm(dir, {
      recursive: true,
      force: true
    });
  }
}

async function withTempDir<T>(callback: (dir: string) => Promise<T>): Promise<T> {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "githead-lore-service-")));
  try {
    return await callback(dir);
  } finally {
    await fs.rm(dir, {
      recursive: true,
      force: true
    });
  }
}

const STATUS_MIXED = `Repository 019ee33ca6e07831a467dbc3dc6e148e
On branch main revision 1 -> 7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4
Changes staged for commit:
A hello.txt
Untracked files:
A notes.md
`;

const BRANCH_LIST = `Local branches:
* main
`;

const HISTORY_TWO = `Revision  : 2
Signature : 0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033
Branch    : e726318bbc3fd75ac8733a7e030cc35b
Date      : Sat, 20 Jun 2026 04:17:48 +0000
    Edit hello, add notes
Creator   : Test User <test@example.com>
Committer : Test User <test@example.com>

Revision  : 1
Signature : 7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4
Branch    : e726318bbc3fd75ac8733a7e030cc35b
Date      : Sat, 20 Jun 2026 04:15:43 +0000
    Add hello.txt
Creator   : Test User <test@example.com>
Committer : Test User <test@example.com>
`;

describe("Lore AI context", () => {
  it("limits the staged diff to paths staged for commit", async () => {
    await withLoreRepo(async (repoPath) => {
      let targetsText: string | undefined;
      const runner: ProcessRunner = {
        run: vi.fn(async (_command: string, args: string[], options?: ProcessRunOptions) => {
          if (args.includes("status")) return ok(STATUS_MIXED);
          expect(options?.maxOutputBytes).toBe(Number.MAX_SAFE_INTEGER);
          const targetsIndex = args.indexOf("--targets");
          if (targetsIndex >= 0) {
            targetsText = await fs.readFile(args[targetsIndex + 1] ?? "", "utf8");
          }
          return ok(`Diff hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-old\n+new\n`);
        })
      };

      const result = await new LoreService(runner).getStagedDiff(repoPath);

      expect(result.exitCode).toBe(0);
      expect(targetsText).toBe("hello.txt\n");
      expect(result.stdout).toContain("+++ b/hello.txt");
    });
  });

  it("targets destination paths for staged moves and copies", async () => {
    await withLoreRepo(async (repoPath) => {
      let targetsText: string | undefined;
      const runner: ProcessRunner = {
        run: vi.fn(async (_command: string, args: string[]) => {
          if (args.includes("status")) {
            return ok(`On branch main revision 1 -> abc123
Changes staged for commit:
V src/old.ts -> src/new.ts
C templates/base.ts -> src/copied.ts
`);
          }
          const targetsIndex = args.indexOf("--targets");
          targetsText = await fs.readFile(args[targetsIndex + 1] ?? "", "utf8");
          return ok("moved and copied");
        })
      };

      const result = await new LoreService(runner).getStagedDiff(repoPath);

      expect(result.exitCode).toBe(0);
      expect(targetsText).toBe("src/new.ts\nsrc/copied.ts\n");
    });
  });
});

describe("Lore remote management", () => {
  it("exposes the configured endpoint for inspection but rejects mutations", async () => {
    await withLoreRepo(async (repoPath) => {
      const service = new LoreService(new FakeRunner([]));

      await expect(service.getRemoteConfigs(repoPath)).resolves.toEqual([
        {
          name: "origin",
          fetchUrls: ["lore://127.0.0.1:41337"],
          pushUrls: [],
          trackedBranches: []
        }
      ]);
      const result = await service.addRemote({ repoPath, name: "backup", url: "lore://example.test:41337" });
      expect(result).toMatchObject({ exitCode: -1 });
      expect(result.stderr).toContain("not supported for Lore repositories");
    });
  });
});

const DIFF = `
hello.txt
--- hello.txt@1
+++ hello.txt
@@ -1 +1,2 @@
-hello lore
+hello lore - edited
+new line
`;

describe("LoreService", () => {
  it("opens working and staged videos from disk and exports the selected Lore revision", async () => {
    await withLoreRepo(async (dir) => {
      const header = Buffer.from("000000146674797069736f6d", "hex");
      await fs.writeFile(path.join(dir, "clip.mp4"), Buffer.concat([header, Buffer.from("working")]));
      const hash = "a".repeat(64);
      // Repository validation runs once and is reused across the preview reads.
      const runner = new FakeRunner([ok("On branch main"), ok("written")]);
      const run = runner.run.bind(runner);
      vi.spyOn(runner, "run").mockImplementation(async (command, args, options) => {
        const result = await run(command, args, options);
        const output = args.indexOf("--output");
        if (output >= 0) await fs.writeFile(args[output + 1]!, Buffer.concat([header, Buffer.from("historical")]));
        return result;
      });
      const service = new LoreService(runner);
      for (const source of [{ kind: "working" }, { kind: "staged" }, { kind: "commit", hash }] as const) {
        const video = await service.getFilePreviewVideo({ repoPath: dir, path: "clip.mp4", source });
        try {
          expect((await video.file.readFile()).subarray(header.length).toString()).toBe(source.kind === "commit" ? "historical" : "working");
        } finally {
          await video.close();
        }
      }
      expect(runner.calls.at(-1)?.args).toContain(hash);
    });
  });

  it("reads SVG previews from working and historical versions without replacing source diffs", async () => {
    await withLoreRepo(async (dir) => {
      const svg = (label: string) => `<svg xmlns="http://www.w3.org/2000/svg"><text>${label}</text></svg>`;
      await fs.writeFile(path.join(dir, "mark.svg"), svg("working"));
      const revision = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      // Repository validation runs once and is reused by later reads.
      const runner = new FakeRunner([
        ok("On branch main"), ok("written"),
        ok("mark.svg\n--- mark.svg@1\n+++ mark.svg\n@@ -1 +1 @@\n-old\n+working\n")
      ]);
      const run = runner.run.bind(runner);
      vi.spyOn(runner, "run").mockImplementation(async (command, args, options) => {
        const result = await run(command, args, options);
        const output = args.indexOf("--output");
        if (output >= 0) await fs.writeFile(args[output + 1]!, svg("historical"));
        return result;
      });
      const service = new LoreService(runner);
      const working = await service.getFilePreviewImage({ repoPath: dir, path: "mark.svg", source: { kind: "working" } });
      const historical = await service.getFilePreviewImage({ repoPath: dir, path: "mark.svg", source: { kind: "commit", hash: revision } });
      expect(working.mimeType).toBe("image/svg+xml");
      expect(Buffer.from(working.data).toString()).toBe(svg("working"));
      expect(Buffer.from(historical.data).toString()).toBe(svg("historical"));
      const diff = await service.getFileDiff({ repoPath: dir, path: "mark.svg", side: "unstaged" });
      expect(diff.kind).toBe("text");
      expect(diff.text).toContain("+working");
    });
  });

  it("loads working and historical preview images and removes the temporary export", async () => {
    await withLoreRepo(async (dir) => {
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      await fs.writeFile(path.join(dir, "image.png"), Buffer.concat([png, Buffer.from("working")]));
      const revision = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      const runner = new FakeRunner([ok("On branch main"), ok("written")]);
      const run = runner.run.bind(runner);
      let exported = "";
      vi.spyOn(runner, "run").mockImplementation(async (command, args, options) => {
        const result = await run(command, args, options);
        const index = args.indexOf("--output");
        if (index >= 0) {
          exported = args[index + 1]!;
          await fs.writeFile(exported, Buffer.concat([png, Buffer.from("historical")]));
        }
        return result;
      });
      const service = new LoreService(runner);
      const working = await service.getFilePreviewImage({ repoPath: dir, path: "image.png", source: { kind: "working" } });
      const historical = await service.getFilePreviewImage({ repoPath: dir, path: "image.png", source: { kind: "commit", hash: revision } });
      expect(Buffer.from(working.data).subarray(8).toString()).toBe("working");
      expect(Buffer.from(historical.data).subarray(8).toString()).toBe("historical");
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[1]?.args).toContain(revision);
      await expect(fs.stat(exported)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  it("loads working and historical MDX preview versions", async () => {
    await withLoreRepo(async (dir) => {
      await fs.writeFile(path.join(dir, "README.mdx"), "# Working Lore\n", "utf8");
      const revision = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      const runner = new FakeRunner([
        ok("On branch main"),
        ok("written")
      ]);
      const run = runner.run.bind(runner);
      vi.spyOn(runner, "run").mockImplementation(async (command, args, options) => {
        const result = await run(command, args, options);
        const outputIndex = args.indexOf("--output");
        if (outputIndex >= 0) await fs.writeFile(args[outputIndex + 1]!, "# Historical Lore\n", "utf8");
        return result;
      });
      const service = new LoreService(runner);

      await expect(service.getFilePreview({ repoPath: dir, path: "README.mdx", source: { kind: "staged" } }))
        .resolves.toEqual({ path: "README.mdx", text: "# Working Lore\n" });

      const historical = await service.getFilePreview({ repoPath: dir, path: "README.mdx", source: { kind: "commit", hash: revision } });
      const outputIndex = runner.calls[1]?.args.indexOf("--output") ?? -1;
      const outputPath = runner.calls[1]?.args[outputIndex + 1];
      expect(outputPath).toBeTruthy();
      expect(historical).toEqual({ path: "README.mdx", text: "# Historical Lore\n" });
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[1]?.args).toEqual([
        "--repository", dir, "-P", "file", "write", "--path", "README.mdx", "--revision", revision, "--output", outputPath
      ]);
    });
  });

  it("builds a lore repo summary from status and branch output", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok(STATUS_MIXED),
        ok(BRANCH_LIST)
      ]);
      const service = new LoreService(runner);

      const summary = await service.getRepoSummary(dir);

      expect(summary.kind).toBe("lore");
      expect(summary.isValid).toBe(true);
      expect(summary.capabilities.hunkStaging).toBe(false);
      expect(summary.branch).toBe("main");
      expect(summary.branches).toEqual([
        {
          name: "main",
          current: true,
          upstream: null
        }
      ]);
      expect(summary.remotes).toEqual([
        {
          name: "origin",
          url: "lore://127.0.0.1:41337",
          direction: "fetch"
        }
      ]);
      expect(summary.files.map((file) => file.path)).toEqual([
        "hello.txt",
        "notes.md"
      ]);
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[0]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "status",
        "--scan"
      ]);
      expect(runner.calls[0]?.options?.cwd).toBe(dir);
    });
  });

  it("resolves Lore repository roots when opened from a subfolder", async () => {
    await withLoreRepo(async (dir) => {
      const nested = path.join(dir, "Content", "Maps");
      await fs.mkdir(nested, {
        recursive: true
      });
      const runner = new FakeRunner([
        ok(STATUS_MIXED),
        ok(BRANCH_LIST)
      ]);
      const service = new LoreService(runner);

      const summary = await service.getRepoSummary(nested);

      expect(summary.isValid).toBe(true);
      expect(summary.repoPath).toBe(dir);
      expect(runner.calls).toHaveLength(2);
      expect(runner.calls[0]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "status",
        "--scan"
      ]);
      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "branch",
        "list"
      ]);
    });
  });

  it("reports history failures so loading can be retried", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([ok("ok"), { exitCode: 1, stdout: "", stderr: "Connection lost" }]);
      await expect(new LoreService(runner).getCommitHistory({ repoPath: dir })).rejects.toThrow("Connection lost");
    });
  });

  it("allows loading history beyond 500 revisions", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([ok("ok"), ok(HISTORY_TWO)]);
      await new LoreService(runner).getCommitHistory({ repoPath: dir, limit: 800 });
      expect(runner.calls.at(-1)?.args).toEqual(["--repository", dir, "-P", "history", "800"]);
    });
  });

  it("derives commit-graph parents from history order", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok(HISTORY_TWO)
      ]);
      const service = new LoreService(runner);

      const history = await service.getCommitHistory({
        repoPath: dir
      });

      expect(history).toHaveLength(2);
      expect(history[0]).toMatchObject({
        hash: "0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033",
        shortHash: "0b939d06",
        subject: "Edit hello, add notes",
        parents: [
          "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4"
        ]
      });
      expect(history[1]?.parents).toEqual([]);
    });
  });

  it("returns a clean unified diff for a file", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok(DIFF)
      ]);
      const service = new LoreService(runner);

      const diff = await service.getFileDiff({
        repoPath: dir,
        path: "hello.txt",
        side: "unstaged"
      });

      expect(diff.kind).toBe("text");
      expect(diff.text.startsWith("--- hello.txt@1")).toBe(true);
      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "diff",
        "hello.txt"
      ]);
      // `lore` resolves the relative path against CWD, so it must be the repo.
      expect(runner.calls[1]?.options?.cwd).toBe(dir);
    });
  });

  it("reports an invalid summary for a non-lore folder", async () => {
    const runner = new FakeRunner([]);
    const service = new LoreService(runner);

    const summary = await service.getRepoSummary(path.join(os.tmpdir(), "definitely-not-a-lore-repo-xyz"));

    expect(summary.kind).toBe("lore");
    expect(summary.isValid).toBe(false);
    expect(summary.validationErrors[0]).toContain("not a Lore repository");
    expect(runner.calls).toHaveLength(0);
  });

  it("stages specific files", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok("Staged repository state abc")
      ]);
      const service = new LoreService(runner);

      const result = await service.stageFiles({
        repoPath: dir,
        paths: [
          "hello.txt",
          "notes.md"
        ]
      });

      expect(result.exitCode).toBe(0);
      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "stage",
        "hello.txt",
        "notes.md"
      ]);
    });
  });

  it("commits with the message as a positional argument", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok("Commit succeeded")
      ]);
      const service = new LoreService(runner);

      const result = await service.commitChanges({
        repoPath: dir,
        message: "Add hello.txt"
      });

      expect(result.exitCode).toBe(0);
      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "commit",
        "Add hello.txt"
      ]);
    });
  });

  it("resets files to a specific revision", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok("")
      ]);
      const service = new LoreService(runner);

      await service.resetFilesToCommit({
        repoPath: dir,
        hash: "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        paths: [
          "hello.txt"
        ]
      });

      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "reset",
        "--revision",
        "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        "hello.txt"
      ]);
    });
  });

  it("discards working changes with reset", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok("")
      ]);
      const service = new LoreService(runner);

      await service.revertFileChanges({
        repoPath: dir,
        paths: [
          "hello.txt"
        ],
        side: "unstaged"
      });

      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "reset",
        "hello.txt"
      ]);
    });
  });

  it("clones a lore:// url into the parent directory", async () => {
    await withTempDir(async (dir) => {
      const runner = new FakeRunner([
        ok("Repository cloned.")
      ]);
      const service = new LoreService(runner);

      const result = await service.cloneRepository({
        source: "lore://127.0.0.1:41337/demo",
        parentPath: dir,
        directoryName: "demo"
      });

      expect(result.exitCode).toBe(0);
      expect(result.repoPath).toBe(path.join(dir, "demo"));
      expect(runner.calls[0]).toEqual({
        command: "lore",
        args: [
          "-P",
          "clone",
          "lore://127.0.0.1:41337/demo",
          "demo"
        ],
        options: {
          cwd: dir,
          timeoutMs: 30 * 60_000
        }
      });
    });
  });

  it("rejects unsafe Lore clone destinations before spawning lore", async () => {
    await withTempDir(async (dir) => {
      const nonEmptyDestination = path.join(dir, "existing");
      await fs.mkdir(nonEmptyDestination);
      await fs.writeFile(path.join(nonEmptyDestination, "file.txt"), "content", "utf8");

      const cases = [
        {
          request: {
            source: "lore://127.0.0.1:41337/demo",
            parentPath: "relative",
            directoryName: "demo"
          },
          error: "Select an absolute destination folder."
        },
        {
          request: {
            source: "lore://127.0.0.1:41337/demo",
            parentPath: dir,
            directoryName: "..\\demo"
          },
          error: "Destination folder name cannot include a path."
        },
        {
          request: {
            source: "lore://127.0.0.1:41337/demo",
            parentPath: dir,
            directoryName: "existing"
          },
          error: "Destination folder already exists and is not empty."
        }
      ];

      for (const testCase of cases) {
        const runner = new FakeRunner([]);
        const service = new LoreService(runner);
        const result = await service.cloneRepository(testCase.request);

        expect(result.exitCode).toBe(-1);
        expect(result.stderr).toBe(testCase.error);
        expect(runner.calls).toHaveLength(0);
      }
    });
  });

  it("writes a selected Lore revision file version to disk", async () => {
    await withLoreRepo(async (dir) => {
      const outputPath = path.join(dir, "version.txt");
      const runner = new FakeRunner([
        ok("ok"),
        ok("Wrote file")
      ]);
      const service = new LoreService(runner);

      const result = await service.writeCommitFileVersionToPath(
        dir,
        "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        "hello.txt",
        outputPath
      );

      expect(result.exitCode).toBe(0);
      expect(runner.calls[1]).toEqual({
        command: "lore",
        args: [
          "--repository",
          dir,
          "-P",
          "file",
          "write",
          "--path",
          "hello.txt",
          "--revision",
          "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
          "--output",
          outputPath
        ],
        options: {
          cwd: dir
        }
      });
    });
  });

  it("maps the pull action to lore sync and push to lore push", async () => {
    await withLoreRepo(async (dir) => {
      const pullRunner = new FakeRunner([
        ok("ok"),
        ok("Synced")
      ]);
      const pullService = new LoreService(pullRunner);
      const pull = await pullService.runGitAction({
        repoPath: dir,
        action: "pull"
      });
      expect(pull.action).toBe("pull");
      expect(pull.exitCode).toBe(0);
      expect(pullRunner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "sync"
      ]);
      expect(pullRunner.calls[1]?.options?.timeoutMs).toBe(30 * 60_000);

      const pushRunner = new FakeRunner([
        ok("ok"),
        ok("Pushed")
      ]);
      const pushService = new LoreService(pushRunner);
      await pushService.runGitAction({
        repoPath: dir,
        action: "push"
      });
      expect(pushRunner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "push"
      ]);
      expect(pushRunner.calls[1]?.options?.timeoutMs).toBe(30 * 60_000);
    });
  });

  it("returns unsupported failure when publishing a branch", async () => {
    await withLoreRepo(async (dir) => {
      const service = new LoreService(new FakeRunner([]));

      const result = await service.publishBranch({
        repoPath: dir,
        branchName: "feature",
        remoteName: "origin"
      });

      expect(result.action).toBe("publish");
      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toBe("Publishing branches is not supported for Lore repositories.");
    });
  });

  it("returns unsupported failure for a targeted push", async () => {
    await withLoreRepo(async (dir) => {
      const service = new LoreService(new FakeRunner([
        ok("ok")
      ]));

      const result = await service.runGitAction({
        repoPath: dir,
        action: "push",
        pushTarget: {
          sourceBranch: "feature/source",
          remoteName: "origin",
          destinationBranch: "release/candidate"
        }
      });

      expect(result.action).toBe("push");
      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toBe("Pushing to another branch is not supported for Lore repositories.");
    });
  });

  it("creates a branch and switches to it", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok("Created branch feature"),
        ok("Switched to branch feature")
      ]);
      const service = new LoreService(runner);

      const result = await service.createBranch({
        repoPath: dir,
        branchName: "feature"
      });

      expect(result.exitCode).toBe(0);
      expect(runner.calls[1]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "branch",
        "create",
        "feature"
      ]);
      expect(runner.calls[2]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "branch",
        "switch",
        "feature"
      ]);
    });
  });

  it("reverts a commit and resets a branch to a revision", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        ok(`Revision  : 42\nSignature : 7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4\n\n    Add account settings\n`),
        ok("Reverted"),
        ok("ok"),
        ok("Reset")
      ]);
      const service = new LoreService(runner);

      await service.revertCommit({
        repoPath: dir,
        hash: "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4"
      });
      await service.resetBranchToCommit({
        repoPath: dir,
        hash: "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        mode: "hard"
      });

      expect(runner.calls[2]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "revision",
        "revert",
        "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        "--message",
        "revert: Add account settings"
      ]);
      expect(runner.calls[4]?.args).toEqual([
        "--repository",
        dir,
        "-P",
        "branch",
        "reset",
        "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4"
      ]);
    });
  });

  it("returns a notice diff for a root commit (no parent)", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok("ok"),
        // `history --revision <hash> 2` returns only the root revision -> no parent.
        ok(`Revision  : 1
Signature : 7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4
Date      : Sat, 20 Jun 2026 04:15:43 +0000
    Init commit
Creator   : Bot <bot@example.com>
Committer : Bot <bot@example.com>
`)
      ]);
      const service = new LoreService(runner);

      const diff = await service.getCommitFileDiff({
        repoPath: dir,
        hash: "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4",
        path: "Config/DefaultEngine.ini"
      });

      expect(diff.kind).toBe("empty");
      expect(diff.text.toLowerCase()).toContain("initial revision");
      expect(runner.calls).toHaveLength(2);
    });
  });

  it("archives a non-current branch", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([ok("ok"), ok("* main\n  feature\n"), ok("Archived")]);
      const service = new LoreService(runner);
      const result = await service.deleteBranch({ repoPath: dir, branchNames: ["feature"], force: false });
      expect(result.exitCode).toBe(0);
      expect(runner.calls.at(-1)?.args).toEqual(["--repository", dir, "-P", "branch", "archive", "feature"]);
    });
  });

  it("archives each selected branch and reports the ones Lore refused", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([ok("ok"), ok("* main\n  feature\n  spike\n  old\n"), ok("Archived"), { exitCode: 1, stdout: "", stderr: "branch is locked" }, ok("Archived")]);
      const service = new LoreService(runner);
      const result = await service.deleteBranch({ repoPath: dir, branchNames: ["feature", "spike", "old"], force: false });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toBe("spike: branch is locked");
      expect(runner.calls.slice(-3).map((call) => call.args.at(-1))).toEqual(["feature", "spike", "old"]);
    });
  });

  it("refuses to archive the current Lore branch", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([ok("ok"), ok("* main\n  feature\n")]);
      const service = new LoreService(runner);
      const result = await service.deleteBranch({ repoPath: dir, branchNames: ["main"], force: false });
      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toContain("Switch to another branch");
    });
  });

  it("still reports hunk staging as unsupported", async () => {
    const runner = new FakeRunner([]);
    const service = new LoreService(runner);

    const result = await service.stageHunk({
      repoPath: "D:\\Repo",
      path: "hello.txt",
      side: "unstaged",
      patch: ""
    });

    expect(result.exitCode).toBe(-1);
    expect(result.stderr).toContain("not supported for Lore");
  });

  it("runs a single status --scan for getRepoStatus and falls back to validateRepo on scan failure", async () => {
    await withLoreRepo(async (dir) => {
      const runner = new FakeRunner([
        ok(STATUS_MIXED),
        // Transient lock on `status --scan` falls back to `lore status`, which succeeds -> empty files.
        { exitCode: 1, stdout: "", stderr: "Lock held by another process" },
        ok(STATUS_MIXED),
        // Real corruption fails both `status --scan` and fallback `lore status` -> throws.
        { exitCode: 1, stdout: "", stderr: "scan failed" },
        { exitCode: 1, stdout: "", stderr: "Repository corrupted" },
        // Aborted scan does not trigger a fallback validation spawn.
        { exitCode: -1, stdout: "", stderr: "", terminationReason: "aborted" }
      ]);
      const service = new LoreService(runner);

      const status = await service.getRepoStatus({ repoPath: dir, generation: 1 });
      expect(status.files.map((file) => file.path)).toEqual(["hello.txt", "notes.md"]);
      expect(runner.calls).toHaveLength(1);
      expect(runner.calls[0]?.args).toEqual(["--repository", dir, "-P", "status", "--scan"]);

      const transient = await service.getRepoStatus({ repoPath: dir, generation: 2 });
      expect(transient.files).toEqual([]);
      expect(runner.calls).toHaveLength(3);
      expect(runner.calls[2]?.args).toEqual(["--repository", dir, "-P", "status"]);

      await expect(service.getRepoStatus({ repoPath: dir, generation: 3 })).rejects.toThrow("Repository corrupted");
      expect(runner.calls).toHaveLength(5);

      const aborted = await service.getRepoStatus({ repoPath: dir, generation: 4 });
      expect(aborted.files).toEqual([]);
      expect(runner.calls).toHaveLength(6);
    });
  });

  it("preserves valid summary on transient status --scan failure and invalidates only when lore status fails", async () => {
    await withLoreRepo(async (dir) => {
      const transientRunner = new FakeRunner([
        { exitCode: 1, stdout: "", stderr: "Lock held by another process" },
        ok(BRANCH_LIST),
        ok(STATUS_MIXED)
      ]);
      const transientSummary = await new LoreService(transientRunner).getRepoSummary(dir);
      expect(transientSummary.isValid).toBe(true);
      expect(transientSummary.branch).toBe("main");
      expect(transientSummary.hasHead).toBe(true);
      expect(transientSummary.files).toEqual([]);

      const corruptRunner = new FakeRunner([
        { exitCode: 1, stdout: "", stderr: "scan failed" },
        ok(BRANCH_LIST),
        { exitCode: 1, stdout: "", stderr: "Lore repository is corrupt." }
      ]);
      const corruptSummary = await new LoreService(corruptRunner).getRepoSummary(dir);
      expect(corruptSummary.isValid).toBe(false);
      expect(corruptSummary.validationErrors).toEqual(["Lore repository is corrupt."]);

      const abortedRunner = new FakeRunner([
        { exitCode: -1, stdout: "", stderr: "", terminationReason: "aborted" },
        ok(BRANCH_LIST)
      ]);
      const abortedSummary = await new LoreService(abortedRunner).getRepoSummary(dir);
      expect(abortedSummary.isValid).toBe(true);
      expect(abortedSummary.files).toEqual([]);
      expect(abortedRunner.calls).toHaveLength(2);
    });
  });

  it("avoids a duplicate status spawn for cold working raster image diffs and caches revision images", async () => {
    await withLoreRepo(async (dir) => {
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      await fs.writeFile(path.join(dir, "sprite.png"), Buffer.concat([png, Buffer.from("working")]));
      const revision = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      const runner = new FakeRunner([
        ok(STATUS_MIXED),
        ok("sprite.png\n--- sprite.png@1\n+++ sprite.png\n@@ -1 +1 @@\nBinary files differ\n"),
        ok("written"),
        // Second working diff reuses validation, runs diff + status, and reuses the cached before image.
        ok("sprite.png\n--- sprite.png@1\n+++ sprite.png\n@@ -1 +1 @@\nBinary files differ\n"),
        ok(STATUS_MIXED)
      ]);
      const run = runner.run.bind(runner);
      vi.spyOn(runner, "run").mockImplementation(async (command, args, options) => {
        const result = await run(command, args, options);
        const index = args.indexOf("--output");
        if (index >= 0) await fs.writeFile(args[index + 1]!, Buffer.concat([png, Buffer.from("before")]));
        return result;
      });
      const service = new LoreService(runner);

      const first = await service.getFileDiff({ repoPath: dir, path: "sprite.png", side: "unstaged" });
      expect(first.kind).toBe("image");
      expect(runner.calls.filter((call) => call.args.includes("status"))).toHaveLength(1);
      expect(runner.calls.filter((call) => call.args.includes("write"))).toHaveLength(1);
      expect(runner.calls[2]?.args).toContain(revision);

      const second = await service.getFileDiff({ repoPath: dir, path: "sprite.png", side: "unstaged" });
      expect(second.kind).toBe("image");
      expect(runner.calls.filter((call) => call.args.includes("write"))).toHaveLength(1);
      expect(runner.calls).toHaveLength(5);
    });
  });

  it("caches immutable revision reads and reuses parent signatures across details and diffs", async () => {
    await withLoreRepo(async (dir) => {
      const hash = "0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033";
      const parent = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      const runner: ProcessRunner = {
        run: vi.fn(async (_command: string, args: string[]) => {
          if (args.includes("status")) return ok(STATUS_MIXED);
          if (args.includes("revision") && args.includes("info")) {
            return ok(`Revision  : 2\nSignature : ${hash}\nDate      : Sat, 20 Jun 2026 04:17:48 +0000\n    Edit hello\nCreator   : Test <t@example.com>\nCommitter : Test <t@example.com>\n\nM hello.txt\n`);
          }
          if (args.includes("history")) return ok(HISTORY_TWO);
          if (args.includes("diff")) return ok(DIFF);
          const output = args.indexOf("--output");
          if (output >= 0) {
            const target = args[output + 1]!;
            if (args.includes("README.md")) {
              await fs.writeFile(target, "# Cached\n", "utf8");
            } else {
              await fs.writeFile(target, Buffer.concat([png, Buffer.from("img")]));
            }
            return ok("written");
          }
          return ok("");
        })
      };
      const service = new LoreService(runner);

      const details1 = await service.getCommitDetails({ repoPath: dir, hash });
      const details2 = await service.getCommitDetails({ repoPath: dir, hash });
      expect(details1).toEqual(details2);
      expect(details1.parents).toEqual([parent]);
      expect(runner.run).toHaveBeenCalledTimes(3); // status + revision info + history

      const diff1 = await service.getCommitFileDiff({ repoPath: dir, hash, path: "hello.txt" });
      const diff2 = await service.getCommitFileDiff({ repoPath: dir, hash, path: "hello.txt" });
      expect(diff1).toEqual(diff2);
      expect(diff1.kind).toBe("text");
      // Only 1 diff spawn: validation and parent signature were both reused, repeat diff hit cache.
      expect(runner.run).toHaveBeenCalledTimes(4);

      const preview1 = await service.getFilePreview({ repoPath: dir, path: "README.md", source: { kind: "commit", hash } });
      const preview2 = await service.getFilePreview({ repoPath: dir, path: "README.md", source: { kind: "commit", hash } });
      expect(preview1).toEqual(preview2);
      expect(runner.run).toHaveBeenCalledTimes(5);

      const image1 = await service.getFilePreviewImage({ repoPath: dir, path: "art.png", source: { kind: "commit", hash } });
      const image2 = await service.getFilePreviewImage({ repoPath: dir, path: "art.png", source: { kind: "commit", hash } });
      expect(image1).toEqual(image2);
      expect(runner.run).toHaveBeenCalledTimes(6);
    });
  });

  it("does not cache abbreviated signatures, errors, or interrupted reads and invalidates on config change", async () => {
    await withLoreRepo(async (dir) => {
      const fullHash = "0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033";
      const shortSig = "0b939d06";
      let abortNextHistory = true;
      const calls: string[][] = [];
      const runner: ProcessRunner = {
        run: async (_command: string, args: string[]) => {
          calls.push(args);
          if (args.includes("status")) return ok(STATUS_MIXED);
          if (args.includes("revision") && args.includes("info")) {
            return ok(`Revision  : 2\nSignature : ${fullHash}\nDate      : Sat, 20 Jun 2026 04:17:48 +0000\n    Edit\nCreator   : Test <t@example.com>\nCommitter : Test <t@example.com>\n\nM hello.txt\n`);
          }
          if (args.includes("history")) {
            if (abortNextHistory) {
              abortNextHistory = false;
              return { exitCode: -1, stdout: "", stderr: "", terminationReason: "aborted" };
            }
            return ok(HISTORY_TWO);
          }
          return ok("");
        }
      };
      const service = new LoreService(runner);

      // Abbreviated signature is never cached.
      abortNextHistory = false;
      await service.getCommitDetails({ repoPath: dir, hash: shortSig });
      const afterFirstShort = calls.length;
      await service.getCommitDetails({ repoPath: dir, hash: shortSig });
      expect(calls.length).toBeGreaterThan(afterFirstShort);

      // Interrupted parent probe prevents caching commit details.
      abortNextHistory = true;
      const interrupted = await service.getCommitDetails({ repoPath: dir, hash: fullHash });
      expect(interrupted.parents).toEqual([]);
      const afterInterrupted = calls.length;
      const recovered = await service.getCommitDetails({ repoPath: dir, hash: fullHash });
      expect(recovered.parents).toEqual(["7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4"]);
      expect(calls.length).toBeGreaterThan(afterInterrupted);

      // Subsequent read hits cache.
      const afterRecovered = calls.length;
      await service.getCommitDetails({ repoPath: dir, hash: fullHash });
      expect(calls.length).toBe(afterRecovered);

      // Modifying .lore/config.toml invalidates the repo cache.
      const configPath = path.join(dir, ".lore", "config.toml");
      await fs.writeFile(configPath, 'remote_url = "lore://127.0.0.1:41338"\n', "utf8");
      await service.getCommitDetails({ repoPath: dir, hash: fullHash });
      expect(calls.length).toBeGreaterThan(afterRecovered);
    });
  });

  it("revalidates and reports invalid-repo errors when a cached repository is removed or corrupted", async () => {
    await withLoreRepo(async (dir) => {
      const hash = "0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033";
      const runner = new FakeRunner([
        ok(STATUS_MIXED),
        ok(DIFF),
        // Second diff fails after repo becomes unreadable; revalidation runs lore status.
        { exitCode: 1, stdout: "", stderr: "diff failed" },
        { exitCode: 1, stdout: "", stderr: "Lore repository is corrupt." },
        // Subsequent sync status probes the invalidated repo freshly.
        { exitCode: 1, stdout: "", stderr: "Lore repository is corrupt." }
      ]);
      const service = new LoreService(runner);

      const first = await service.getFileDiff({ repoPath: dir, path: "hello.txt", side: "unstaged" });
      expect(first.kind).toBe("text");

      const second = await service.getFileDiff({ repoPath: dir, path: "hello.txt", side: "unstaged" });
      expect(second).toMatchObject({ kind: "error", text: "Lore repository is corrupt." });

      // Removing .lore immediately invalidates sync status and cached commit reads.
      const validSync = await service.getRepoSyncStatus(dir);
      expect(validSync.isValid).toBe(false);

      // Re-seed with a fresh service, cache a commit, then delete .lore.
      const runner2: ProcessRunner = {
        run: vi.fn(async (_command: string, args: string[]) => {
          if (args.includes("status")) return ok(STATUS_MIXED);
          if (args.includes("revision")) {
            return ok(`Revision  : 2\nSignature : ${hash}\nDate      : Sat, 20 Jun 2026 04:17:48 +0000\n    Edit\nCreator   : Test <t@example.com>\nCommitter : Test <t@example.com>\n\nM hello.txt\n`);
          }
          if (args.includes("history")) return ok(HISTORY_TWO);
          return ok("");
        })
      };
      const service2 = new LoreService(runner2);
      await service2.getCommitDetails({ repoPath: dir, hash });
      await expect(service2.getRepoSyncStatus(dir)).resolves.toMatchObject({ isValid: true });

      await fs.rm(path.join(dir, ".lore"), { recursive: true, force: true });
      await expect(service2.getRepoSyncStatus(dir)).resolves.toMatchObject({
        isValid: false,
        error: "Selected folder is not a Lore repository."
      });
      await expect(service2.getCommitDetails({ repoPath: dir, hash })).rejects.toThrow("Selected folder is not a Lore repository.");
    });
  });

  it("does not cache commit image diffs when one side fails to export", async () => {
    await withLoreRepo(async (dir) => {
      const hash = "0b939d06488b9a58aff2287684193f2676f708d5c04756d8bde6c2dc1ebb0033";
      const parent = "7154881d5d929c4487cdee9d65fd7b9c6edb6de8994f819c80ac4191a8f08af4";
      const png = Buffer.from("89504e470d0a1a0a", "hex");
      let failParentExport = true;
      const runner: ProcessRunner = {
        run: vi.fn(async (_command: string, args: string[]) => {
          if (args.includes("status")) return ok(STATUS_MIXED);
          if (args.includes("history")) return ok(HISTORY_TWO);
          if (args.includes("diff")) return ok("art.png\n--- art.png@1\n+++ art.png@2\n@@ -1 +1 @@\nBinary files differ\n");
          if (args.includes("write")) {
            if (args.includes(parent) && failParentExport) {
              failParentExport = false;
              return { exitCode: 1, stdout: "", stderr: "transient storage error" };
            }
            const output = args.indexOf("--output");
            await fs.writeFile(args[output + 1]!, Buffer.concat([png, Buffer.from(args.includes(parent) ? "before" : "after")]));
            return ok("written");
          }
          return ok("");
        })
      };
      const service = new LoreService(runner);

      const first = await service.getCommitFileDiff({ repoPath: dir, hash, path: "art.png" });
      expect(first.kind).toBe("image");
      expect(first.before?.status).toBe("absent");
      expect(first.after?.status).toBe("available");

      // Next read retries the failed parent side instead of serving the cached absent side.
      const second = await service.getCommitFileDiff({ repoPath: dir, hash, path: "art.png" });
      expect(second.kind).toBe("image");
      expect(second.before?.status).toBe("available");
      expect(second.after?.status).toBe("available");
    });
  });
});
