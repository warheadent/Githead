import { describe, expect, it } from "vite-plus/test";
import { isRepositoryMetadataPath } from "./repositoryMetadataPaths";

describe("isRepositoryMetadataPath", () => {
  it.each([
    ".mailmap",
    ".githead/actions.toml",
    ".githead/actions.local.toml",
    ".GitHead/Actions.TOML",
    ".githead\\actions.local.toml",
    "nested/.githead/actions.toml"
  ])("matches %s", (path) => {
    expect(isRepositoryMetadataPath(path)).toBe(true);
  });

  it.each([
    "src/app.ts",
    ".githead/other.toml",
    "actions.toml",
    "docs/.mailmap",
    "x.githead/actions.toml"
  ])("ignores %s", (path) => {
    expect(isRepositoryMetadataPath(path)).toBe(false);
  });
});
