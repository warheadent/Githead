import { describe, expect, it } from "vite-plus/test";
import { BatchedCommitLogParser, parseBatchedCommitLog, parseNameStatusZ } from "./gitIntegrationService";

describe("Git integration plumbing parsers", () => {
  it("parses NUL-delimited paths without splitting spaces or Unicode", () => {
    expect(parseNameStatusZ("M\0folder/a file ü.txt\0R100\0old name.txt\0new 東京.txt\0")).toEqual([
      { status: "M", path: "folder/a file ü.txt" },
      { status: "R100", originalPath: "old name.txt", path: "new 東京.txt" }
    ]);
  });

  it("parses batched commit log output with root, empty, rename, copy, merge, and non-ASCII entries", () => {
    const rootOid = "1111111111111111111111111111111111111111";
    const emptyOid = "2222222222222222222222222222222222222222";
    const renameCopyOid = "3333333333333333333333333333333333333333";
    const mergeOid = "4444444444444444444444444444444444444444";
    const sideOid = "5555555555555555555555555555555555555555";

    const raw = [
      // Root commit (no parents, with added file)
      "\x1e", rootOid, "1111111", "initial root", "Ada", "ada@example.test", "2026-01-01T00:00:00Z", "",
      "\nA", "README.md",
      // Empty commit (no diff entries)
      "\x1e", emptyOid, "2222222", "empty commit", "Ada", "ada@example.test", "2026-01-02T00:00:00Z", rootOid,
      // Rename + copy + non-ASCII + tricky subject/filename containing record separator
      "\x1e", renameCopyOid, "3333333", "subject with \x1e marker", "Ada", "ada@example.test", "2026-01-03T00:00:00Z", emptyOid,
      "\nR100", "old name.txt", "renamed 東京.txt",
      "C095", "src/orig ü.txt", "src/copy ü.txt",
      "M", "\x1e",
      // Merge commit (two parents, no diff entries)
      "\x1e", mergeOid, "4444444", "merge side", "Ada", "ada@example.test", "2026-01-04T00:00:00Z", `${renameCopyOid} ${sideOid}`,
      ""
    ].join("\0");

    const expected = [
      {
        oid: rootOid,
        shortOid: "1111111",
        parentOids: [],
        subject: "initial root",
        authorName: "Ada",
        authorEmail: "ada@example.test",
        authorDate: "2026-01-01T00:00:00Z",
        files: [{ path: "README.md", status: "A", additions: 0, deletions: 0 }]
      },
      {
        oid: emptyOid,
        shortOid: "2222222",
        parentOids: [rootOid],
        subject: "empty commit",
        authorName: "Ada",
        authorEmail: "ada@example.test",
        authorDate: "2026-01-02T00:00:00Z",
        files: []
      },
      {
        oid: renameCopyOid,
        shortOid: "3333333",
        parentOids: [emptyOid],
        subject: "subject with \x1e marker",
        authorName: "Ada",
        authorEmail: "ada@example.test",
        authorDate: "2026-01-03T00:00:00Z",
        files: [
          { path: "renamed 東京.txt", originalPath: "old name.txt", status: "R100", additions: 0, deletions: 0 },
          { path: "src/copy ü.txt", originalPath: "src/orig ü.txt", status: "C095", additions: 0, deletions: 0 },
          { path: "\x1e", status: "M", additions: 0, deletions: 0 }
        ]
      },
      {
        oid: mergeOid,
        shortOid: "4444444",
        parentOids: [renameCopyOid, sideOid],
        subject: "merge side",
        authorName: "Ada",
        authorEmail: "ada@example.test",
        authorDate: "2026-01-04T00:00:00Z",
        files: []
      }
    ];

    expect(parseBatchedCommitLog(raw)).toEqual(expected);

    // Streaming parser must match regardless of chunk boundaries (including 1-char chunks).
    const streaming = new BatchedCommitLogParser();
    for (let index = 0; index < raw.length; index += 3) {
      streaming.push(raw.slice(index, index + 3));
    }
    expect(streaming.finish()).toEqual(expected);
  });
});

