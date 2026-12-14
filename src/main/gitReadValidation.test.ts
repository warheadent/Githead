import { describe, expect, it } from "vite-plus/test";
import { sanitizeSingleRepoPath, uniqueRepoFilePaths } from "./gitReadValidation";

describe("repository file path validation", () => {
  it("keeps leading and trailing whitespace, which Git allows in file names", () => {
    expect(sanitizeSingleRepoPath(" lead.txt")).toEqual({ path: " lead.txt" });
    expect(sanitizeSingleRepoPath("dir/trail.txt ")).toEqual({ path: "dir/trail.txt " });
    expect(sanitizeSingleRepoPath(" ")).toEqual({ path: " " });
  });

  it("still rejects empty, absolute and escaping paths", () => {
    expect(sanitizeSingleRepoPath("")).toEqual({ error: "Select a file." });
    expect(sanitizeSingleRepoPath("/etc/passwd")).toHaveProperty("error");
    expect(sanitizeSingleRepoPath("../outside")).toHaveProperty("error");
  });

  it("dedupes path lists without merging names that differ only in whitespace", () => {
    expect(uniqueRepoFilePaths(["a.txt", " a.txt", "a.txt ", "a.txt", ""])).toEqual(["a.txt", " a.txt", "a.txt "]);
  });
});
