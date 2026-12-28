import { describe, expect, it } from "vite-plus/test";
import { containsGitConflictMarkers, getGitConflictMarkerKind, scanGitConflictLines } from "./conflictMarkers";

describe("containsGitConflictMarkers", () => {
  it.each([
    "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
    "<<<<<<<<<< HEAD\ncurrent\n==========\nincoming\n>>>>>>>>>> topic\n",
    "<<<<<<< HEAD\ncurrent\n||||||| base\nbase\n=======\nincoming\n>>>>>>> topic\n"
  ])("detects unresolved marker styles", (text) => {
    expect(containsGitConflictMarkers(text)).toBe(true);
  });

  it("does not reject ordinary separator text", () => {
    expect(containsGitConflictMarkers("heading\n===\nvalue > threshold\n")).toBe(false);
  });

  it.each(["Long heading\n============\ntext\n", "Heading\r\n=======\r\ntext\r\n", "||||||| table\n=======\n"])(
    "accepts lines that only look like markers outside a conflict",
    (text) => { expect(containsGitConflictMarkers(text)).toBe(false); }
  );

  it.each([
    ["an opening marker", "Heading\n=======\n<<<<<<< HEAD\ncurrent\n"],
    ["a closing marker", "current\n=======\nincoming\n>>>>>>> topic\n"],
    ["a marker with Windows line endings", "current\r\n>>>>>>> topic\r\n"]
  ])("still rejects a half-resolved file that kept only %s", (_name, text) => {
    expect(containsGitConflictMarkers(text)).toBe(true);
  });
});

describe("scanGitConflictLines", () => {
  const scan = (text: string) => scanGitConflictLines(text.split("\n")).map(({ marker, section }) => marker ? `!${marker}` : section);

  it("counts a separator and a base marker only inside an open conflict", () => {
    expect(scan("Title\n=======\n<<<<<<< HEAD\na\n||||||| base\nb\n=======\nc\n=======\n>>>>>>> topic\nTitle\n=======\nd")).toEqual([
      null, null, "!current", "current", "!base", "base", "!separator", "incoming", "incoming", "!incoming", null, null, null
    ]);
  });

  it("keeps a longer heading underline inside a conflict as content", () => {
    expect(scan("<<<<<<< HEAD\nTitle\n==========\n=======\nb\n>>>>>>> topic")).toEqual([
      "!current", "current", "current", "!separator", "incoming", "!incoming"
    ]);
  });

  it("returns to the outer conflict after one nested in its base", () => {
    expect(scan("<<<<<<< HEAD\na\n||||||| base\n<<<<<<<<< one\nx\n=========\ny\n>>>>>>>>> two\n=======\nb\n>>>>>>> topic\nend")).toEqual([
      "!current", "current", "!base", "!current", "base", "!separator", "base", "!incoming", "!separator", "incoming", "!incoming", null
    ]);
  });
});

describe("getGitConflictMarkerKind", () => {
  it("classifies standard and diff3 conflict boundaries", () => {
    expect(getGitConflictMarkerKind("<<<<<<< HEAD")).toBe("current");
    expect(getGitConflictMarkerKind("||||||| parent")).toBe("base");
    expect(getGitConflictMarkerKind("=======" )).toBe("separator");
    expect(getGitConflictMarkerKind(">>>>>>> topic")).toBe("incoming");
    expect(getGitConflictMarkerKind("const comparison = left > right;")).toBeNull();
  });
});
