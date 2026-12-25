import { describe, expect, it } from "vite-plus/test";
import { MessageDiffReader, prepareMessageDiff } from "./commitMessagePromptBuilder";

/** Low enough that these diffs are shortened, often several times. */
const SHORTEN_AFTER = 61_000;

function expectSameAsWhole(diff: string, nextChunkLength: () => number, shortenAfter = SHORTEN_AFTER) {
  const reader = new MessageDiffReader(shortenAfter);
  for (let at = 0; at < diff.length;) {
    const length = nextChunkLength();
    reader.write(diff.slice(at, at + length));
    at += length;
  }
  const { text, warning } = reader.finish();
  const expected = prepareMessageDiff(diff.trim());
  // A plain comparison first: a failed toEqual on long text is slow to print.
  if (text !== expected.text || warning !== expected.warning) expect({ text, warning }).toEqual(expected);
}

const file = (name: string, body: string) => `diff --git a/${name} b/${name}\nindex 1..2 100644\n--- a/${name}\n+++ b/${name}\n@@ -1 +1 @@\n${body}`;
const LIMIT = 60_000;

describe("MessageDiffReader", () => {
  const cases: Record<string, string> = {
    "whitespace that a later file ends": file("a", `+x${" ".repeat(200_000)}`) + `\n${file("b", "+y\n")}`,
    "small files before a long whitespace end": Array.from({ length: 200 }, (_, i) => file(`f${i}`, `+${"y".repeat(i ? 1 : 400)}\n`)).join("") + " ".repeat(200_000),
    "a file path list before the diff, as Quick Commit sends": `File: a\n${file("a", "+x\n".repeat(40_000))}\n\nFile: b\n${file("b", "+y\n".repeat(40_000))}`,
    "no header": "+line\n".repeat(20_000),
    "names over their budget": Array.from({ length: 3_000 }, (_, i) => file(`src/long/directory/f${i}.ts`, "+b\n")).join(""),
    "more files than samples can cover": Array.from({ length: 12_000 }, (_, i) => file(`f${i}`, "+b\n")).join(""),
    "header text after other line terminators": file("a", "+x\rdiff --git a/x b/x\u2028diff --git a/y b/y\u2029tail\r\n".repeat(2_000)),
    "ends with a header that trimming removes": file("a", "+x\n".repeat(30_000)) + "\ndiff --git  \n\n",
  };

  for (const [name, diff] of Object.entries(cases)) {
    it(`matches the whole-diff result: ${name}`, () => {
      for (const length of [997, 65_536, Number.MAX_SAFE_INTEGER]) expectSameAsWhole(diff, () => length);
    });
  }

  it("matches the whole-diff result for random diffs and chunk sizes", () => {
    let seed = 20_261_224;
    const random = (limit: number) => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * limit);
    };
    const pieces = ["diff --git ", "diff --git", "diff --gi", "a/x b/x", "\n", "\r", "\r\n", "\u2028", "\u2029", " ", "\t", "\uFEFF", "+", "é", "😀", "\uFFFD", "+line\n", "\ndiff --git a/y b/y\n"];
    const fillers = ["z", "é", "😀", " ", "+z\n", "diff --git"];
    for (let round = 0; round < 300; round += 1) {
      let diff = "";
      const count = 20 + random(200);
      for (let i = 0; i < count; i += 1) {
        diff += pieces[random(pieces.length)]!;
        if (random(3) === 0) diff += fillers[random(fillers.length)]!.repeat(random(round % 2 ? 3_000 : 200));
      }
      if (random(4) === 0) diff += [" ", "\n", "\r\n"][random(3)]!.repeat(random(100_000));
      const largest = 1 + random(round % 3 === 0 ? 100 : 50_000);
      expectSameAsWhole(diff, () => 1 + random(largest));
    }
  });

  it("does not create or lose a header where text is removed or a chunk ends", () => {
    // The kept start ends with a new line, and the kept end starts with header text from inside a line.
    const start = file("a", "").padEnd(LIMIT - 1, "x");
    const end = "diff --git a/fake b/fake".padEnd(100, "y");
    expectSameAsWhole(`${start}\n+${"x".repeat(5_000)}${end}`, () => Number.MAX_SAFE_INTEGER);

    // Text is removed while only part of the next header has arrived.
    const first = file("a", "+x\n".repeat(30_000));
    const header = "diff --git a/b b/b";
    for (let split = 0; split <= header.length; split += 1) {
      let chunks = 0;
      expectSameAsWhole(`${first}${header}\n+y\n`, () => chunks++ === 0 ? first.length + split : LIMIT);
    }
  });

  it("matches the whole-diff result at the real limit and keeps little of the diff", () => {
    const diff = file("a.csv", "+row é😀\n".repeat(500_000)) + file("b.csv", "+row\n".repeat(900_000)) + file("c", "+x\n");
    expectSameAsWhole(diff, () => 65_536, undefined);
    const reader = new MessageDiffReader();
    let longest = 0;
    for (let at = 0; at < diff.length; at += 65_536) {
      reader.write(diff.slice(at, at + 65_536));
      longest = Math.max(longest, (reader as unknown as { text: string }).text.length);
    }
    expect(diff.length).toBeGreaterThan(8_000_000);
    expect(longest).toBeLessThan(1_300_000);
  });
});
