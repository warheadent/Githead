import { describe, expect, it } from "vite-plus/test";
import { isGitHubAttachmentUrl, parseGitHubFileUrl, resolveMarkdownLink } from "./markdownLinks";

describe("Markdown links", () => {
  it.each([
    ["../images/a%20b.png", "images/a b.png", ""],
    ["/README.md#hello-world", "README.md", "hello-world"],
    ["#install", "docs/guide.md", "install"],
    ["next.md?raw=1#part", "docs/next.md", "part"]
  ])("resolves %s relative to the document", (href, path, fragment) => {
    expect(resolveMarkdownLink("docs/guide.md", href)).toEqual({ kind: "repository", path, fragment });
  });
  it.each(["../../secret", "%2e%2e/%2e%2e/secret", "file:///tmp/secret", "javascript:alert(1)", "//host/file", "a%5cb", "%ZZ"])("rejects %s", (href) => {
    expect(resolveMarkdownLink("docs/guide.md", href)).toEqual({ kind: "invalid" });
  });
});

describe("GitHub image URLs", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  it("recognizes attachments", () => {
    expect(isGitHubAttachmentUrl(`https://github.com/user-attachments/assets/${id}`)).toBe(true);
    expect(isGitHubAttachmentUrl(`https://github.com/o/r/assets/123/${id}`)).toBe(true);
    expect(isGitHubAttachmentUrl(`https://github.com.evil.test/user-attachments/assets/${id}`)).toBe(false);
    expect(isGitHubAttachmentUrl(`https://github.com/user-attachments/assets/${id})![](x`)).toBe(false);
  });
  it.each([
    ["https://github.com/o/r/blob/abc/a%20b/c.png?raw=true", "abc", "a b/c.png"],
    ["https://github.com/o/r/raw/main/c.png", "main", "c.png"],
    ["https://raw.githubusercontent.com/o/r/refs/heads/main/c.png", "refs/heads/main", "c.png"]
  ])("reads the file from %s", (url, ref, path) => {
    expect(parseGitHubFileUrl(url)).toEqual({ owner: "o", name: "r", ref, path });
  });
  it.each(["https://example.test/o/r/blob/abc/c.png", "https://github.com/o/r/pull/1", "https://github.com/o/r/raw/abc/%2e%2e/%2e%2e/user", "https://github.com/../r/raw/abc/c.png", "https://github.com/o/r/raw/abc/%ZZ"])("rejects %s", (url) => {
    expect(parseGitHubFileUrl(url)).toBeNull();
  });
});
