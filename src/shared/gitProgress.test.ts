import { describe, expect, it } from "vite-plus/test";
import { parseGitProgressLine, readGitProgress, stripGitProgress } from "./gitProgress";

describe("git progress", () => {
  it("parses checkout, transfer and remote progress", () => {
    expect(parseGitProgressLine("Updating files:  45% (450/1000)")).toEqual({
      phase: "Updating files", percent: 45, completed: 450, total: 1000, throughput: ""
    });
    expect(parseGitProgressLine("Receiving objects:  45% (9/20), 12.00 MiB | 3.00 MiB/s")?.throughput).toBe("12.00 MiB | 3.00 MiB/s");
    expect(parseGitProgressLine("Receiving objects: 100% (20/20), 12.00 MiB | 3.00 MiB/s, done.")?.throughput).toBe("12.00 MiB | 3.00 MiB/s");
    expect(parseGitProgressLine("remote: Counting objects: 100% (9/9), done.")).toMatchObject({ phase: "Counting objects", throughput: "" });
    expect(parseGitProgressLine("error: pathspec 'x' did not match")).toBeNull();
  });

  it("uses the latest redraw and joins a line split across chunks", () => {
    const first = readGitProgress("", "Updating files:   1% (1/100)\rUpdating files:  6");
    expect(first.progress?.percent).toBe(1);
    const second = readGitProgress(first.tail, "5% (65/100)\r");
    expect(second.progress).toMatchObject({ percent: 65, completed: 65 });
    expect(readGitProgress(second.tail, "Switched to branch 'x'\n").progress).toBeNull();
  });

  it("keeps messages and drops progress redraws", () => {
    expect(stripGitProgress("Updating files:  50% (1/2)\rUpdating files: 100% (2/2), done.\nSwitched to branch 'x'\n"))
      .toBe("Switched to branch 'x'\n");
    expect(stripGitProgress("Updating files:  50% (1/2)\rerror: unable to create file a.txt: No space left\nfatal: stopped\n"))
      .toBe("error: unable to create file a.txt: No space left\nfatal: stopped\n");
    expect(stripGitProgress("remote: Enumerating objects: 12, done.\nFrom example\n")).toBe("From example\n");
    expect(stripGitProgress("warning: kept\r\n")).toBe("warning: kept\r\n");
  });
});
