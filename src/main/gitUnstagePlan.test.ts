import { describe, expect, it } from "vite-plus/test";
import { createLocalChangeParser, createUnstageParser, planUnstageIndexInfo } from "./gitUnstagePlan";

const a = "a".repeat(40);
const b = "b".repeat(40);
const empty = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391";
const parse = (requested: string[], output: string) => {
  const parser = createUnstageParser(new Set(requested));
  // Records can be split anywhere between chunks.
  for (const character of output) parser.push(character);
  return parser.finish();
};
const plan = (paths: string[], index: string, tree: string) => planUnstageIndexInfo(paths, parse(paths, index), parse(paths, tree));

describe("unstage planning", () => {
  it("restores changed and deleted files, removes new ones, and leaves unselected and unchanged ones out", () => {
    expect(plan(
      ["changed", "deleted", "new\tname", "same"],
      `H 100755 ${a} 0\tchanged\x00H 100644 ${a} 0\tnew\tname\x00H 100644 ${a} 0\tother\x00H 100644 ${a} 0\tsame\0`,
      `100644 blob ${b}\tchanged\x00120000 blob ${b}\tdeleted\x00100644 blob ${b}\tother\x00100644 blob ${a}\tsame\0`
    )).toBe(`100644 ${b}\tchanged\x00120000 ${b}\tdeleted\x000 ${"0".repeat(40)}\tnew\tname\0`);
  });

  it("removes entries with a null object ID of the repository's hash length", () => {
    expect(plan(["new"], `H 100644 ${"a".repeat(64)} 0\tnew\0`, "")).toBe(`0 ${"0".repeat(64)}\tnew\0`);
  });

  it.each([
    ["an unknown path", ["x"], "", ""],
    ["nothing to change", ["x"], `H 100644 ${a} 0\tx\0`, `100644 blob ${a}\tx\0`],
    ["a match on the empty blob", ["x", "y"], `H 100644 ${empty} 0\tx\x00H 100644 ${a} 0\ty\0`, `100644 blob ${empty}\tx\0`],
    ["a skip-worktree entry", ["x"], `S 100644 ${a} 0\tx\0`, ""],
    ["an assume-unchanged entry", ["x"], `h 100644 ${a} 0\tx\0`, ""],
    ["an unmerged entry", ["x"], `M 100644 ${a} 1\tx\x00M 100644 ${a} 2\tx\0`, ""],
    ["a staged submodule", ["x"], `H 160000 ${a} 0\tx\0`, ""],
    ["a committed submodule", ["x"], "", `160000 commit ${a}\tx\0`],
    ["a directory in the index", ["x"], `H 100644 ${a} 0\tx/y/z\0`, `100644 blob ${a}\tx\0`],
    ["a directory in HEAD", ["x"], `H 100644 ${a} 0\tx\0`, `100644 blob ${a}\tx/y\0`],
    ["an unexpected record", ["x"], `H ? 100644 ${a} 0\tx\0`, ""]
  ])("leaves %s to the original command", (_name, paths, index, tree) => {
    expect(plan(paths, index, tree)).toBeNull();
  });

  it("reports requested files that differ from the index, except deleted ones", () => {
    const changed = (output: string) => {
      const parser = createLocalChangeParser(new Set(["x", "M"]));
      for (const character of output) parser.push(character);
      return parser.finish();
    };
    expect(changed("")).toBe(false);
    expect(changed("D\0x\x00M\0other\0D\x00M\0")).toBe(false);
    expect(changed("D\0other\x00M\0x\0")).toBe(true);
  });
});
