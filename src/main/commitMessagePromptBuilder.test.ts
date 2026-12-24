import { describe, expect, it } from "vite-plus/test";
import { MessageDiffSampler, prepareMessageDiff } from "./commitMessagePromptBuilder";

function sample(diff: string, nextChunkLength: () => number) {
  const sampler = new MessageDiffSampler();
  for (let at = 0; at < diff.length;) {
    const length = nextChunkLength();
    sampler.write(diff.slice(at, at + length));
    at += length;
  }
  return sampler.finish();
}

function expectSameAsWhole(diff: string, nextChunkLength: () => number) {
  const expected = prepareMessageDiff(diff.trim());
  const actual = sample(diff, nextChunkLength);
  // A plain comparison first: a failed toEqual on long text is slow to print.
  if (actual.text !== expected.text || actual.warning !== expected.warning) expect(actual).toEqual(expected);
}

const file = (name: string, body: string) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}`;
const LIMIT = 60_000;

describe("MessageDiffSampler", () => {
  const cases: Record<string, string> = {
    empty: "",
    "only whitespace": " \n\t\n".repeat(30_000),
    small: file("a.ts", "+x\n"),
    "leading and trailing whitespace": `\n \n${file("a.ts", "+x\n")}\n \n`,
    "exactly at the limit": file("a.ts", "x".repeat(LIMIT)).slice(0, LIMIT),
    "one over the limit": file("a.ts", "x".repeat(LIMIT)).slice(0, LIMIT + 1),
    "over the limit only through trailing whitespace": file("a.ts", "x".repeat(LIMIT)).slice(0, LIMIT) + "\n \n",
    "one huge line": file("a.json", `+${"abc😀".repeat(60_000)}\n`),
    "no header": "+line\n".repeat(20_000),
    "text before the first header": "* Unmerged path b.ts\n".repeat(4_000) + file("a.ts", "+x\n".repeat(9_000)),
    "many small files": Array.from({ length: 900 }, (_, i) => file(`src/f${i}.ts`, "-a\n+b\n")).join(""),
    "names over their budget": Array.from({ length: 3_000 }, (_, i) => file(`src/long/directory/f${i}.ts`, "+b\n")).join(""),
    "more files than samples can cover": Array.from({ length: 12_000 }, (_, i) => file(`f${i}`, "+b\n")).join(""),
    "a few huge files between small ones": [file("a", "+x\n"), file("b", "+yy\n".repeat(90_000)), file("c", "+z\n"), file("d", "+w\n".repeat(70_000))].join(""),
    "a header longer than the names budget": file("n".repeat(40_000), "+x\n".repeat(10_000)) + file("b", "+x\n"),
    "header text inside content": file("a", "+diff --git a/x b/x\n diff --git a/y b/y\n".repeat(3_000)) + file("b", "+x\n"),
    "header text after other line terminators": file("a", "+x\rdiff --git a/x b/x\u2028diff --git a/y b/y\u2029tail\r\n".repeat(2_000)),
    "ends inside a header prefix": file("a", "+x\n".repeat(30_000)) + "\ndiff --gi",
    "ends with a header and no space": file("a", "+x\n".repeat(30_000)) + "\ndiff --git",
    "ends with a header that trimming removes": file("a", "+x\n".repeat(30_000)) + "\ndiff --git  \n\n",
    "the removed header leaves a file with room": Array.from({ length: 300 }, (_, i) => file(`f${i}`, `+${"y".repeat(300)}\n`)).join("") + "diff --git a/z b/z\nx\ndiff --git \n",
    "only a header that trimming removes": "+x\n".repeat(30_000) + "diff --git \n",
    "the last header has trailing whitespace": file("a", "+x\n".repeat(30_000)) + "diff --git a/z b/z   \n\n"
  };

  for (const [name, diff] of Object.entries(cases)) {
    it(`matches the whole-diff result: ${name}`, () => {
      for (const length of [7, 4_096, 65_536, Number.MAX_SAFE_INTEGER]) expectSameAsWhole(diff, () => length);
      if (diff.length < 200_000) expectSameAsWhole(diff, () => 1);
    });
  }

  it("matches the whole-diff result for random diffs and chunk sizes", () => {
    let seed = 20_261_224;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const pieces = ["diff --git ", "diff --git", "diff --gi", "a/x b/x", "\n", "\r", "\r\n", "\u2028", "\u2029", " ", "\t", "\uFEFF", "+", "é", "😀", "\uFFFD", "+line\n", "\ndiff --git a/y b/y\n"];
    for (let round = 0; round < 400; round += 1) {
      // Half of the rounds use a filler so that the total crosses the limit.
      const filler = round % 2 ? "z".repeat(random(3_000)) : "";
      let diff = "";
      const count = random(120);
      for (let i = 0; i < count; i += 1) diff += pieces[random(pieces.length)]! + (random(3) === 0 ? filler : "");
      const largest = 1 + random(round % 3 === 0 ? 12 : 5_000);
      expectSameAsWhole(diff, () => 1 + random(largest));
    }
  });
});
