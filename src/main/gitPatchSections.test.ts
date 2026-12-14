import { describe, expect, it } from "vite-plus/test";
import { decodePatchPath, selectPatchSectionsForPath, splitPatchSectionsByPath } from "./gitPatchSections";

const copySection = [
  "diff --git a/src.txt b/copy.txt",
  "similarity index 100%",
  "copy from src.txt",
  "copy to copy.txt",
  ""
].join("\n");
const sourceSection = [
  "diff --git a/src.txt b/src.txt",
  "index 1111111..2222222 100644",
  "--- a/src.txt",
  "+++ b/src.txt",
  "@@ -1 +1,2 @@",
  " line",
  "+copy to copy.txt",
  ""
].join("\n");

describe("selectPatchSectionsForPath", () => {
  it("keeps a single-section patch unchanged", () => {
    expect(selectPatchSectionsForPath(sourceSection, "other.txt")).toBe(sourceSection);
  });

  it("keeps the copy section and drops the source file's own change", () => {
    expect(selectPatchSectionsForPath(`${copySection}${sourceSection}`, "copy.txt")).toBe(copySection);
    expect(selectPatchSectionsForPath(`${copySection}${sourceSection}`, "src.txt")).toBe(sourceSection);
  });

  it("matches renames, additions, deletions, and quoted names", () => {
    const renamed = "diff --git a/old.txt b/new.txt\nsimilarity index 90%\nrename from old.txt\nrename to new.txt\n--- a/old.txt\n+++ b/new.txt\n@@ -1 +1 @@\n-a\n+b\n";
    const added = "diff --git a/old.txt b/old.txt\nnew file mode 100644\n--- /dev/null\n+++ b/old.txt\n@@ -0,0 +1 @@\n+fresh\n";
    expect(selectPatchSectionsForPath(`${renamed}${added}`, "new.txt")).toBe(renamed);
    expect(selectPatchSectionsForPath(`${renamed}${added}`, "old.txt")).toBe(added);

    const deleted = "diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-x\n";
    expect(selectPatchSectionsForPath(`${added}${deleted}`, "gone.txt")).toBe(deleted);

    const quoted = "diff --git \"a/caf\\303\\251.txt\" \"b/caf\\303\\251 new.txt\"\nrename from \"caf\\303\\251.txt\"\nrename to \"caf\\303\\251 new.txt\"\n";
    expect(selectPatchSectionsForPath(`${quoted}${added}`, "café new.txt")).toBe(quoted);
  });

  it("returns the whole patch when no section names the path", () => {
    const patch = `${copySection}${sourceSection}`;
    expect(selectPatchSectionsForPath(patch, "unrelated.txt")).toBe(patch);
  });
});

describe("decodePatchPath", () => {
  it("decodes C-style escapes and drops the tab Git appends to spaced names", () => {
    expect(decodePatchPath("\"tab\\there\\nline\\\"q\\\\\"")).toBe("tab\there\nline\"q\\");
    expect(decodePatchPath("\"b/caf\\303\\251\"")).toBe("b/café");
    expect(decodePatchPath("b/with space.txt\t")).toBe("b/with space.txt");
  });
});

describe("splitPatchSectionsByPath", () => {
  it("returns an empty map without mismatch for empty patches", () => {
    const result = splitPatchSectionsByPath("   \n", ["a.txt"]);
    expect(result.unmatched).toBe(false);
    expect([...result.sectionsByPath.entries()]).toEqual([]);
  });

  it("splits text, spaced, tricky, quoted, binary, mode-only, empty, submodule, and typechange sections", () => {
    const normal = "diff --git a/src/a.ts b/src/a.ts\nindex 111..222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const spaced = "diff --git a/dir/my file.txt b/dir/my file.txt\nindex 111..222 100644\n--- a/dir/my file.txt\t\n+++ b/dir/my file.txt\t\n@@ -1 +1 @@\n-a\n+b\n";
    const embeddedPrefix = "diff --git a/weird b/name.txt b/weird b/name.txt\nindex 111..222 100644\n--- a/weird b/name.txt\t\n+++ b/weird b/name.txt\t\n@@ -1 +1 @@\n-a\n+b\n";
    const quoted = "diff --git \"a/caf\\303\\251 \\\"q\\\".txt\" \"b/caf\\303\\251 \\\"q\\\".txt\"\nindex 111..222 100644\n--- \"a/caf\\303\\251 \\\"q\\\".txt\"\t\n+++ \"b/caf\\303\\251 \\\"q\\\".txt\"\t\n@@ -1 +1 @@\n-a\n+b\n";
    const binary = "diff --git a/assets/logo.png b/assets/logo.png\nindex 111..222 100644\nBinary files a/assets/logo.png and b/assets/logo.png differ\n";
    const modeOnly = "diff --git a/bin/run.sh b/bin/run.sh\nold mode 100644\nnew mode 100755\n";
    const emptyDeleted = "diff --git a/empty.txt b/empty.txt\ndeleted file mode 100644\nindex e69de29..0000000\n";
    const submodule = "diff --git a/libs/sub b/libs/sub\n--- a/libs/sub\n+++ b/libs/sub\n@@ -1 +1 @@\n-Subproject commit 111\n+Subproject commit 111-dirty\n";
    const typechangeDel = "diff --git a/link.txt b/link.txt\ndeleted file mode 100644\n--- a/link.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-regular\n";
    const typechangeAdd = "diff --git a/link.txt b/link.txt\nnew file mode 120000\n--- /dev/null\n+++ b/link.txt\n@@ -0,0 +1 @@\n+target\n";

    const requested = [
      "src/a.ts",
      "dir/my file.txt",
      "weird b/name.txt",
      "café \"q\".txt",
      "assets/logo.png",
      "bin/run.sh",
      "empty.txt",
      "libs/sub",
      "link.txt",
      "unchanged.txt"
    ];
    const patch = [
      normal,
      spaced,
      embeddedPrefix,
      quoted,
      binary,
      modeOnly,
      emptyDeleted,
      submodule,
      typechangeDel,
      typechangeAdd
    ].join("");

    const result = splitPatchSectionsByPath(patch, requested);
    expect(result.unmatched).toBe(false);
    expect(result.sectionsByPath.get("src/a.ts")).toBe(normal);
    expect(result.sectionsByPath.get("dir/my file.txt")).toBe(spaced);
    expect(result.sectionsByPath.get("weird b/name.txt")).toBe(embeddedPrefix);
    expect(result.sectionsByPath.get("café \"q\".txt")).toBe(quoted);
    expect(result.sectionsByPath.get("assets/logo.png")).toBe(binary);
    expect(result.sectionsByPath.get("bin/run.sh")).toBe(modeOnly);
    expect(result.sectionsByPath.get("empty.txt")).toBe(emptyDeleted);
    expect(result.sectionsByPath.get("libs/sub")).toBe(submodule);
    expect(result.sectionsByPath.get("link.txt")).toBe(`${typechangeDel}${typechangeAdd}`);
    expect(result.sectionsByPath.has("unchanged.txt")).toBe(false);
  });

  it("handles diff.noprefix=true, diff.mnemonicPrefix=true, and unmerged diff sections", () => {
    const noPrefixNested = "diff --git src/a.ts src/a.ts\nindex 111..222 100644\n--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-old\n+new\n";
    const noPrefixRoot = "diff --git a.ts a.ts\nindex 111..222 100644\n--- a.ts\n+++ a.ts\n@@ -1 +1 @@\n-old\n+root\n";
    const noPrefixResult = splitPatchSectionsByPath(`${noPrefixNested}${noPrefixRoot}`, ["src/a.ts", "a.ts"]);
    expect(noPrefixResult.unmatched).toBe(false);
    expect(noPrefixResult.sectionsByPath.get("src/a.ts")).toBe(noPrefixNested);
    expect(noPrefixResult.sectionsByPath.get("a.ts")).toBe(noPrefixRoot);

    const mnemonic = "diff --git i/src/m.ts w/src/m.ts\nindex 111..222 100644\n--- i/src/m.ts\n+++ w/src/m.ts\n@@ -1 +1 @@\n-a\n+b\n";
    const mnemonicResult = splitPatchSectionsByPath(mnemonic, ["src/m.ts"]);
    expect(mnemonicResult.unmatched).toBe(false);
    expect(mnemonicResult.sectionsByPath.get("src/m.ts")).toBe(mnemonic);

    const conflict = "diff --cc conflict.txt\nindex 111,222..000\n--- a/conflict.txt\n+++ b/conflict.txt\n@@@ -1 -1 +1,5 @@@\n++<<<<<<< HEAD\n";
    const unmerged = "* Unmerged path gone.txt\n";
    const conflictResult = splitPatchSectionsByPath(`${conflict}${unmerged}`, ["conflict.txt", "gone.txt"]);
    expect(conflictResult.unmatched).toBe(false);
    expect(conflictResult.sectionsByPath.get("conflict.txt")).toBe(conflict);
    expect(conflictResult.sectionsByPath.get("gone.txt")).toBe(unmerged);
  });

  it("flags unmatched output when preamble or unexpected sections appear", () => {
    const preamble = splitPatchSectionsByPath("unexpected preamble\ndiff --git a/a.ts b/a.ts\n+x\n", ["a.ts"]);
    expect(preamble.unmatched).toBe(true);

    const unrequested = splitPatchSectionsByPath("diff --git a/other.ts b/other.ts\n+x\n", ["a.ts"]);
    expect(unrequested.unmatched).toBe(true);

    const raw = splitPatchSectionsByPath("not a git diff at all\n", ["a.ts"]);
    expect(raw.unmatched).toBe(true);
  });

  it("does not split sections on bare CR, U+2028, or U+2029 inside hunk content", () => {
    const notesPatch = [
      "diff --git a/notes.txt b/notes.txt",
      "index 1111111..2222222 100644",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1,3 @@",
      " keep",
      "+old-mac line\rdiff --git a/plain.txt b/plain.txt",
      "+unicode sep\u2028diff --git a/plain.txt b/plain.txt",
      "+para sep\u2029diff --git a/plain.txt b/plain.txt",
      ""
    ].join("\n");
    const plainPatch = [
      "diff --git a/plain.txt b/plain.txt",
      "index 3333333..4444444 100644",
      "--- a/plain.txt",
      "+++ b/plain.txt",
      "@@ -1 +1 @@",
      "-before",
      "+after",
      ""
    ].join("\n");

    const split = splitPatchSectionsByPath(`${notesPatch}${plainPatch}`, ["notes.txt", "plain.txt"]);
    expect(split.unmatched).toBe(false);
    expect(split.sectionsByPath.get("notes.txt")).toBe(notesPatch);
    expect(split.sectionsByPath.get("plain.txt")).toBe(plainPatch);
    expect(selectPatchSectionsForPath(`${notesPatch}${plainPatch}`, "notes.txt")).toBe(notesPatch);
    expect(selectPatchSectionsForPath(`${notesPatch}${plainPatch}`, "plain.txt")).toBe(plainPatch);
  });
});
