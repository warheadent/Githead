import { describe, expect, it } from "vite-plus/test";
import { classifyGitOperationError } from "./gitOperationFailure";

describe("classifyGitOperationError", () => {
  it.each([
    ["Author identity unknown. Run git config user.email.", "missing-author-identity"],
    ["fatal: a branch named 'feature' already exists", "branch-name-conflict"]
  ] as const)("classifies %s", (message, expected) => {
    expect(classifyGitOperationError(message)).toBe(expected);
  });
});
