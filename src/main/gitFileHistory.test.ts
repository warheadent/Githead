import { describe, expect, it } from "vite-plus/test";
import { parseGitFileHistory } from "./gitFileHistory";

const hash = "a".repeat(40);

describe("gitFileHistory", () => {
  it.each(["\n", "\r\n"])("removes the %j status separator without changing path whitespace", (separator) => {
    const filePath = " \nfile\tname.ts ";
    const text = `\x1e${hash}\x1faaaaaaa\x1f\x1fModify file\x1fTaylor\x1ft@example.test\x1f2026-01-01T00:00:00Z\x1fnow\0${separator}M\0${filePath}\0`;
    expect(parseGitFileHistory(text)).toEqual([
      expect.objectContaining({ hash, status: "M", path: filePath })
    ]);
  });
});
