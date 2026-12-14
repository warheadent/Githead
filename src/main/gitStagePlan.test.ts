import { describe, expect, it } from "vite-plus/test";
import { createStageIndexParser, createStageWorktreeParser, isPlainStagePath } from "./gitStagePlan";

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
      "conflict.txt": { gitlink: false, plain: true },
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
    expect(["a.txt", "dir/file name.txt", ":(top)x", "-dash", "ünï/[x]*?"].every(isPlainStagePath)).toBe(true);
    expect(["", "dir/", "/abs", "./a", "a/../b", "a//b", "a\\b", "C:file", "."].some(isPlainStagePath)).toBe(false);
  });
});
