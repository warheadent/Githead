import { describe, expect, it } from "vite-plus/test";
import { createStageIndexParser, createStageWorktreeParser, isPlainStagePath, stageWalkPathspecs } from "./gitStagePlan";

const oid = "0123456789abcdef0123456789abcdef01234567";

describe("stage plan parsers", () => {
  it("collects requested index entries across chunk boundaries", () => {
    const parser = createStageIndexParser(new Set(["a.txt", "conflict.txt", "vendor/lib", "skip.txt", "assume.txt", "tab\tname"]));
    const output = [
      `H 100644 ${oid} 0\ta.txt`,
      `H 100644 ${oid} 0\tunrequested.txt`,
      `M 100644 ${oid} 1\tconflict.txt`,
      `M 100644 ${oid} 2\tconflict.txt`,
      `H 160000 ${oid} 0\tvendor/lib`,
      `S 100644 ${oid} 0\tskip.txt`,
      `h 100644 ${oid} 0\tassume.txt`,
      `H 100644 ${oid} 0\ttab\tname`
    ].join("\0") + "\0";
    for (let index = 0; index < output.length; index += 7) parser.push(output.slice(index, index + 7));

    expect(Object.fromEntries(parser.finish())).toEqual({
      "a.txt": { gitlink: false, plain: true },
      "conflict.txt": { gitlink: false, plain: false },
      "vendor/lib": { gitlink: true, plain: true },
      "skip.txt": { gitlink: false, plain: false },
      "assume.txt": { gitlink: false, plain: false },
      "tab\tname": { gitlink: false, plain: true }
    });
  });

  it("treats unexpected index records as not plain", () => {
    const parser = createStageIndexParser(new Set(["a.txt"]));
    parser.push(`H 100644 ${oid}\ta.txt`);
    expect(parser.finish().get("a.txt")).toEqual({ gitlink: false, plain: false });
  });

  it("separates addable untracked files from requested paths shadowed by directories", () => {
    const parser = createStageWorktreeParser(new Set(["new.txt", "dir", "nested", "lib", "nested/file.txt", "deep", "other.txt"]));
    parser.push([
      "? new.txt",
      "? dir/inner/file.txt",
      "K dir/inner/file.txt",
      "? nested/",
      "K lib/",
      "? deep/a/b/c.txt",
      "? unrelated.txt"
    ].join("\0"));

    const listing = parser.finish();
    expect([...listing.addable]).toEqual(["new.txt"]);
    expect([...listing.shadowed].sort()).toEqual(["deep", "dir", "lib", "nested"]);
  });

  it("accepts only normalized repository-relative paths", () => {
    expect(["a.txt", "dir/file name.txt", ":(top)x", "-dash", "ünï/[x]*?"].every((filePath) => isPlainStagePath(filePath, "linux"))).toBe(true);
    for (const platform of ["linux", "win32"] as const) {
      expect(["", "dir/", "/abs", "./a", "a/../b", "a//b", "."].some((filePath) => isPlainStagePath(filePath, platform))).toBe(false);
    }
  });

  it("rejects segments that Git's path verification refuses", () => {
    const reserved = [
      ".git", ".GIT", "dir/.git/config", ".git.", ".git ", ".git::$INDEX_ALLOCATION", "git~1", "GIT~1/x",
      ".gitmodules", ".GitModules .", "gitmod~2", "gi7eba~1", "\u200c.g\u200dit", "sub/\ufeff.gitmodules",
      // NTFS 8.3 fall-back short names for .gitmodules, checked against Git.
      "gi7eb~10", "gi~12345", "~1234567", "GI7EB~10", "g~123456:stream", "gi7e~123 .",
      // protectNTFS treats a backslash as a separator for these checks.
      "a\\.git", "x\\git~1/y"
    ];
    for (const filePath of reserved) expect(isPlainStagePath(filePath, "linux"), filePath).toBe(false);
    for (const filePath of [".gitignore", ".gitattributes", ".github/x", "git~", "git~x", ".gitx", "x.git", "con", "ab:c", "a.", "a\\b", "C:file",
      // Not 8 characters, or a digit 0 after the tilde: Git accepts these.
      "gi7eba~10", "gi7eb~1", "gi7eb~01", "~12345678", "gx~12345"
    ]) {
      expect(isPlainStagePath(filePath, "linux"), filePath).toBe(true);
    }
  });

  it("applies Windows file name rules on Windows", () => {
    for (const filePath of ["con", "dir/AUX.txt", "nul .txt", "com1", "com9", "lpt0", "LPT9.txt", "lpt\u00b9", "ab:c", "a<b", "a.", "a ", "tab\tname", "a\\b", "C:file"]) {
      expect(isPlainStagePath(filePath, "win32"), filePath).toBe(false);
    }
    for (const filePath of ["console.txt", "com", "com0", "com10", "lpt", "lpt10", "auxiliary", "a.b", "nulled"]) {
      expect(isPlainStagePath(filePath, "win32"), filePath).toBe(true);
    }
  });

  it("bounds the worktree walk with the selection or its coarsened directories", () => {
    expect(stageWalkPathspecs(["a.txt", "b/c.txt"], 2)).toEqual(["a.txt", "b/c.txt"]);
    expect(stageWalkPathspecs(["a/1", "a/b/2", "a b/3", "a/b/c/4"], 2)).toEqual(["a", "a b"]);
    expect(stageWalkPathspecs(["x/a/1", "x/b/2", "x/c/3", "y/d/4"], 2)).toEqual(["x", "y"]);
    expect(stageWalkPathspecs(["x/a/1", "x/b/2", "root.txt"], 2)).toEqual([]);
    expect(stageWalkPathspecs(["x/a/1", "y/b/2", "z/c/3"], 2)).toEqual([]);
  });
});
