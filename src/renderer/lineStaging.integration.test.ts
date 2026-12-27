/// <reference types="node" />

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vite-plus/test";
import { GitService } from "../main/gitService";
import { createCommitPlanChanges } from "../main/commitPlanChanges";
import { NodeProcessRunner, type ProcessResult } from "../main/processRunner";
import { createHunkPatch, createSelectedLinesPatch, groupDiffRowsByHunk, isChangedLine, parseUnifiedDiff, type DiffRowGroup } from "./diffParser";

describe("line staging patches", { timeout: 20_000 }, () => {
  it("discards one unstaged hunk while preserving other hunks and the index", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const original = Array.from({ length: 32 }, (_, index) => `value ${index + 1}`);
      const filePath = path.join(repoPath, "hunks.txt");
      await fs.writeFile(filePath, `${original.join("\n")}\n`);
      await run(["add", "hunks.txt"]);
      await run(["commit", "-m", "Add hunks"]);
      const staged = [...original];
      staged[15] = "staged change";
      await fs.writeFile(filePath, `${staged.join("\n")}\n`);
      await run(["add", "hunks.txt"]);
      const changed = [...staged];
      changed[1] = "first change";
      changed[29] = "last change";
      await fs.writeFile(filePath, `${changed.join("\n")}\n`);
      const diff = await service.getFileDiff({ repoPath, path: "hunks.txt", side: "unstaged" });
      const hunks = groupDiffRowsByHunk(parseUnifiedDiff(diff.text)).filter((group) => group.kind === "hunk");
      expect(hunks).toHaveLength(2);
      const result = await service.discardHunk({ repoPath, path: "hunks.txt", side: "unstaged", patch: hunks[0]!.patch! });
      expect(result.exitCode, result.stderr).toBe(0);
      changed[1] = staged[1]!;
      expect(await fs.readFile(filePath, "utf8")).toBe(`${changed.join("\n")}\n`);
      expect((await run(["show", ":hunks.txt"])).stdout).toBe(`${staged.join("\n")}\n`);

      const stale = await service.discardHunk({ repoPath, path: "hunks.txt", side: "unstaged", patch: hunks[0]!.patch! });
      expect(stale.exitCode).not.toBe(0);
      expect(await fs.readFile(filePath, "utf8")).toBe(`${changed.join("\n")}\n`);
      const wrongSide = await service.discardHunk({ repoPath, path: "hunks.txt", side: "staged", patch: hunks[1]!.patch! });
      expect(wrongSide.exitCode).not.toBe(0);
    });
  });

  it("restores a deleted file and removes an untracked file when discarding their hunks", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.rm(path.join(repoPath, "base.txt"));
      await fs.writeFile(path.join(repoPath, "new.txt"), "new content\n");
      for (const name of ["base.txt", "new.txt"]) {
        const diff = await service.getFileDiff({ repoPath, path: name, side: "unstaged" });
        const hunk = groupDiffRowsByHunk(parseUnifiedDiff(diff.text)).find((group) => group.kind === "hunk");
        const result = await service.discardHunk({ repoPath, path: name, side: "unstaged", patch: hunk!.patch! });
        expect(result.exitCode, result.stderr).toBe(0);
      }
      expect(await fs.readFile(path.join(repoPath, "base.txt"), "utf8")).toBe("base\n");
      await expect(fs.stat(path.join(repoPath, "new.txt"))).rejects.toThrow();
      expect((await run(["status", "--porcelain"])).stdout).toBe("");
    });
  });

  it("creates one commit from two selected hunks in one file", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const original = Array.from({ length: 24 }, (_, index) => `value ${index + 1}`);
      await fs.writeFile(path.join(repoPath, "combined.txt"), `${original.join("\n")}\n`, "utf8");
      await run(["add", "combined.txt"]);
      await run(["commit", "-m", "Add combined fixture"]);
      const changed = [...original];
      changed[1] = "changed near start";
      changed[21] = "changed near end";
      await fs.writeFile(path.join(repoPath, "combined.txt"), `${changed.join("\n")}\n`, "utf8");
      const diff = await service.getFileDiff({ repoPath, path: "combined.txt", side: "unstaged" });
      const hunks = createCommitPlanChanges([diff], "hunk");
      expect(hunks).toHaveLength(2);

      const result = await service.quickCommitFiles({
        repoPath,
        changes: hunks.map((hunk) => ({ path: hunk.path, kind: "hunk" as const, fingerprint: hunk.fingerprint })),
        message: "Commit both hunks"
      });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["status", "--porcelain"])).stdout).toBe("");
    });
  });

  it("creates sequential commits from two planned hunks in one file", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const original = Array.from({ length: 24 }, (_, index) => `line ${index + 1}`);
      await fs.writeFile(path.join(repoPath, "planned.txt"), `${original.join("\n")}\n`, "utf8");
      await run(["add", "planned.txt"]);
      await run(["commit", "-m", "Add planned fixture"]);
      const changed = [...original];
      changed.splice(2, 0, "inserted near start");
      changed[20] = "changed near end";
      await fs.writeFile(path.join(repoPath, "planned.txt"), `${changed.join("\n")}\n`, "utf8");
      const diff = await service.getFileDiff({ repoPath, path: "planned.txt", side: "unstaged" });
      const hunks = createCommitPlanChanges([diff], "hunk");
      expect(hunks).toHaveLength(2);

      const first = await service.quickCommitFiles({
        repoPath,
        changes: [{ path: hunks[0]!.path, kind: "hunk", fingerprint: hunks[0]!.fingerprint }],
        message: "Add early line"
      });
      expect(first.exitCode, first.stderr).toBe(0);
      expect((await run(["show", "HEAD:planned.txt"])).stdout).toContain("inserted near start");
      expect((await run(["show", "HEAD:planned.txt"])).stdout).toContain("line 20");

      const second = await service.quickCommitFiles({
        repoPath,
        changes: [{ path: hunks[1]!.path, kind: "hunk", fingerprint: hunks[1]!.fingerprint }],
        message: "Change late line"
      });
      expect(second.exitCode, second.stderr).toBe(0);
      expect((await run(["show", "HEAD:planned.txt"])).stdout).toContain("changed near end");
      expect((await run(["status", "--porcelain"])).stdout).toBe("");
    });
  });

  it("rejects a planned hunk after its content changes", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "stale.txt"), "one\ntwo\nthree\n", "utf8");
      await run(["add", "stale.txt"]);
      await run(["commit", "-m", "Add stale fixture"]);
      await fs.writeFile(path.join(repoPath, "stale.txt"), "one\nchanged\nthree\n", "utf8");
      const diff = await service.getFileDiff({ repoPath, path: "stale.txt", side: "unstaged" });
      const [hunk] = createCommitPlanChanges([diff], "hunk");
      await fs.writeFile(path.join(repoPath, "stale.txt"), "one\nchanged again\nthree\n", "utf8");

      const result = await service.quickCommitFiles({
        repoPath,
        changes: [{ path: hunk!.path, kind: "hunk", fingerprint: hunk!.fingerprint }],
        message: "Use stale hunk"
      });

      expect(result.exitCode).toBe(-1);
      expect(result.stderr).toContain("The selected changes changed. Review them and try again.");
      expect((await run(["diff", "--cached", "--quiet"])).exitCode).toBe(0);
    });
  });

  it("stages and unstages disjoint lines across hunks against the index in one apply", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const name = "ranges.txt";
      const file = path.join(repoPath, name);
      const original = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
      const text = (lines: string[]) => lines.join("\r\n") + "\r\n";
      await fs.writeFile(file, text(original));
      await run(["add", name]);
      await run(["commit", "-m", "Add ranges"]);
      const changed = [...original];
      changed.splice(33, 1, "replacement", "extra");
      changed.splice(18, 1);
      changed.splice(1, 0, "first", "middle", "last");
      await fs.writeFile(file, text(changed));

      const patchFor = async (side: "staged" | "unstaged", selected: string[]) => {
        const diff = await service.getFileDiff({ repoPath, path: name, side });
        const groups = groupDiffRowsByHunk(parseUnifiedDiff(diff.text), { includePatches: false });
        const rows = groups.flatMap((group) => group.rows.filter((row) => selected.includes(row.text)));
        expect(rows).toHaveLength(selected.length);
        const patch = createSelectedLinesPatch(groups, new Set(rows), side)!;
        expect(patch.match(/^diff --git/gm)).toHaveLength(1);
        expect(patch.match(/^@@ /gm)).toHaveLength(2);
        return patch;
      };
      const stage = await service.stageHunk({
        repoPath, path: name, side: "unstaged",
        patch: await patchFor("unstaged", ["first", "last", "line 34", "replacement", "extra"])
      });
      expect(stage.exitCode, stage.stderr).toBe(0);
      const staged = [...original];
      staged.splice(33, 1, "replacement", "extra");
      staged.splice(1, 0, "first", "last");
      expect((await run(["show", `:${name}`])).stdout).toBe(text(staged));

      const unstage = await service.unstageHunk({
        repoPath, path: name, side: "staged",
        patch: await patchFor("staged", ["first", "line 34", "replacement"])
      });
      expect(unstage.exitCode, unstage.stderr).toBe(0);
      const remaining = [...original];
      remaining.splice(34, 0, "extra");
      remaining.splice(1, 0, "last");
      expect((await run(["show", `:${name}`])).stdout).toBe(text(remaining));
      expect(await fs.readFile(file, "utf8")).toBe(text(changed));
    });
  });

  it("keeps both file sections when selecting every line of a type change", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      // Write a symlink directly into the index so the test also works without symlink privileges.
      await fs.writeFile(path.join(repoPath, "target.txt"), "destination");
      const blob = (await run(["hash-object", "-w", "target.txt"])).stdout.trim();
      await run(["update-index", "--cacheinfo", `120000,${blob},base.txt`]);
      const diff = (await run(["diff", "--cached", "--", "base.txt"])).stdout;
      const groups = groupDiffRowsByHunk(parseUnifiedDiff(diff), { includePatches: false });
      const selected = new Set(groups.flatMap((group) => group.rows.filter(isChangedLine)));
      expect(selected.size).toBe(2);
      const unstaged = await service.unstageHunk({
        repoPath, path: "base.txt", side: "staged", patch: createSelectedLinesPatch(groups, selected, "staged")!
      });
      expect(unstaged.exitCode, unstaged.stderr).toBe(0);
      expect((await run(["diff", "--cached"])).stdout).toBe("");

      const staged = await service.stageHunk({
        repoPath, path: "base.txt", side: "unstaged", patch: createSelectedLinesPatch(groups, selected, "unstaged")!
      });
      expect(staged.exitCode, staged.stderr).toBe(0);
      expect((await run(["diff", "--cached"])).stdout).toBe(diff);
    });
  });

  it("separates an unterminated line from a partial replacement in both directions", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const name = "last.txt";
      const file = path.join(repoPath, name);
      await fs.writeFile(file, "first\r\nold");
      await run(["add", name]);
      await run(["commit", "-m", "No final newline"]);
      await fs.writeFile(file, "first\r\nnew");
      const patch = await linePatch(run, ["diff", "--", name], "new", "unstaged");
      const staged = await service.stageHunk({ repoPath, path: name, side: "unstaged", patch });
      expect(staged.exitCode, staged.stderr).toBe(0);
      expect((await run(["show", `:${name}`])).stdout).toBe("first\r\nold\r\nnew");

      await run(["add", name]);
      const reverse = await linePatch(run, ["diff", "--cached", "--", name], "old", "staged");
      const unstaged = await service.unstageHunk({ repoPath, path: name, side: "staged", patch: reverse });
      expect(unstaged.exitCode, unstaged.stderr).toBe(0);
      expect((await run(["show", `:${name}`])).stdout).toBe("first\r\nold\r\nnew");
      expect(await fs.readFile(file, "utf8")).toBe("first\r\nnew");
    });
  });

  it("stages one line from a newly added file", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "new.txt"), "one\ntwo\nthree\n", "utf8");
      await run(["add", "--intent-to-add", "new.txt"]);
      const patch = await linePatch(run, ["diff", "--", "new.txt"], "two", "unstaged");

      const result = await service.stageHunk({ repoPath, path: "new.txt", side: "unstaged", patch });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["show", ":new.txt"])).stdout).toBe("two\n");
    });
  });

  it("unstages one line from a newly added file", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "new.txt"), "one\ntwo\nthree\n", "utf8");
      await run(["add", "new.txt"]);
      const patch = await linePatch(run, ["diff", "--cached", "--", "new.txt"], "two", "staged");

      const result = await service.unstageHunk({ repoPath, path: "new.txt", side: "staged", patch });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["show", ":new.txt"])).stdout).toBe("one\nthree\n");
    });
  });

  it("stages one line from a deleted file", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "removed.txt"), "one\ntwo\nthree\n", "utf8");
      await run(["add", "removed.txt"]);
      await run(["commit", "-m", "Add removed fixture"]);
      await fs.rm(path.join(repoPath, "removed.txt"));
      const patch = await linePatch(run, ["diff", "--", "removed.txt"], "two", "unstaged");

      const result = await service.stageHunk({ repoPath, path: "removed.txt", side: "unstaged", patch });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["show", ":removed.txt"])).stdout).toBe("one\nthree\n");
    });
  });

  it("unstages one line from a staged file deletion", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "removed.txt"), "one\ntwo\nthree\n", "utf8");
      await run(["add", "removed.txt"]);
      await run(["commit", "-m", "Add removed fixture"]);
      await fs.rm(path.join(repoPath, "removed.txt"));
      await run(["add", "removed.txt"]);
      const patch = await linePatch(run, ["diff", "--cached", "--", "removed.txt"], "two", "staged");

      const result = await service.unstageHunk({ repoPath, path: "removed.txt", side: "staged", patch });

      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["show", ":removed.txt"])).stdout).toBe("two\n");
    });
  });

  it("stages, unstages and discards hunks and lines of a CRLF file without changing its line endings", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      const name = "crlf.txt";
      const filePath = path.join(repoPath, name);
      const original = "one\r\ntwo\r\nthree\r\n";
      const changed = "one\r\nTWO\r\nthree\r\nfour\r\n";
      await fs.writeFile(filePath, original);
      await run(["add", name]);
      await run(["commit", "-m", "Add CRLF fixture"]);
      await fs.writeFile(filePath, changed);
      const hunkPatch = async (side: "staged" | "unstaged"): Promise<string> => {
        const diff = await service.getFileDiff({ repoPath, path: name, side });
        const hunk = groupDiffRowsByHunk(parseUnifiedDiff(diff.text)).find((group) => group.kind === "hunk")!;
        expect(hunk.rows.some((row) => row.text.includes("\r"))).toBe(false);
        return createHunkPatch(hunk)!;
      };
      const indexText = async (): Promise<string> => (await run(["show", `:${name}`])).stdout;

      const staged = await service.stageHunk({ repoPath, path: name, side: "unstaged", patch: await hunkPatch("unstaged") });
      expect(staged.exitCode, staged.stderr).toBe(0);
      expect(await indexText()).toBe(changed);

      const unstaged = await service.unstageHunk({ repoPath, path: name, side: "staged", patch: await hunkPatch("staged") });
      expect(unstaged.exitCode, unstaged.stderr).toBe(0);
      expect(await indexText()).toBe(original);

      const line = await linePatch(run, ["diff", "--", name], "four", "unstaged");
      const stagedLine = await service.stageHunk({ repoPath, path: name, side: "unstaged", patch: line });
      expect(stagedLine.exitCode, stagedLine.stderr).toBe(0);
      expect(await indexText()).toBe("one\r\ntwo\r\nthree\r\nfour\r\n");

      const discarded = await service.discardHunk({ repoPath, path: name, side: "unstaged", patch: await hunkPatch("unstaged") });
      expect(discarded.exitCode, discarded.stderr).toBe(0);
      expect(await fs.readFile(filePath, "utf8")).toBe("one\r\ntwo\r\nthree\r\nfour\r\n");
    });
  });

  it("keeps CRLF when staging a new file by hunk and when committing selected hunks", async () => {
    await withRepository(async ({ repoPath, run, service }) => {
      await fs.writeFile(path.join(repoPath, "new.txt"), "first\r\nsecond\r\n");
      const newDiff = await service.getFileDiff({ repoPath, path: "new.txt", side: "unstaged" });
      const newHunk = groupDiffRowsByHunk(parseUnifiedDiff(newDiff.text)).find((group) => group.kind === "hunk")!;
      const staged = await service.stageHunk({ repoPath, path: "new.txt", side: "unstaged", patch: createHunkPatch(newHunk)! });
      expect(staged.exitCode, staged.stderr).toBe(0);
      expect((await run(["show", ":new.txt"])).stdout).toBe("first\r\nsecond\r\n");
      await run(["commit", "-m", "Add CRLF fixture"]);

      await fs.writeFile(path.join(repoPath, "new.txt"), "FIRST\r\nsecond\r\n");
      const changes = createCommitPlanChanges([await service.getFileDiff({ repoPath, path: "new.txt", side: "unstaged" })], "hunk");
      const result = await service.quickCommitFiles({
        repoPath,
        changes: [{ path: "new.txt", kind: "hunk", fingerprint: changes[0]!.fingerprint }],
        message: "fix: update CRLF hunk"
      });
      expect(result.exitCode, result.stderr).toBe(0);
      expect((await run(["show", "HEAD:new.txt"])).stdout).toBe("FIRST\r\nsecond\r\n");
    });
  });
});

interface RepositoryFixture {
  repoPath: string;
  run(args: string[]): Promise<ProcessResult>;
  service: GitService;
}

async function withRepository(callback: (fixture: RepositoryFixture) => Promise<void>): Promise<void> {
  const repoPath = await fs.mkdtemp(path.join(os.tmpdir(), "githead-line-staging-"));
  const runner = new NodeProcessRunner();
  const run = async (args: string[]): Promise<ProcessResult> => {
    const result = await runner.run("git", ["-C", repoPath, ...args]);
    expect(result.exitCode, result.stderr).toBe(0);
    return result;
  };

  try {
    await run(["init", "-b", "main"]);
    // These fixtures assert exact LF bytes, regardless of the host Git configuration.
    await run(["config", "core.autocrlf", "false"]);
    await run(["config", "core.eol", "lf"]);
    await fs.writeFile(path.join(repoPath, "base.txt"), "base\n", "utf8");
    await run(["add", "base.txt"]);
    await run(["commit", "-m", "Base"]);
    await callback({ repoPath, run, service: new GitService(runner) });
  } finally {
    await fs.rm(repoPath, { recursive: true, force: true });
  }
}

async function linePatch(
  run: RepositoryFixture["run"],
  diffArgs: string[],
  lineText: string,
  side: "staged" | "unstaged"
): Promise<string> {
  const diff = (await run(diffArgs)).stdout;
  const hunk = groupDiffRowsByHunk(parseUnifiedDiff(diff)).find((group): group is DiffRowGroup => group.kind === "hunk");
  expect(hunk).toBeTruthy();
  const row = hunk!.rows.find((row) => row.text === lineText);
  const patch = createSelectedLinesPatch([hunk!], new Set([row!]), side);
  expect(patch).toBeTruthy();
  return patch!;
}
