import { describe, expect, it } from "vite-plus/test";
import { parseCommitSubject, parseMergeSubject, splitPullRequestSuffix } from "./commitSubject";

describe("parseCommitSubject", () => {
  it("parses scoped conventional commit subjects", () => {
    expect(parseCommitSubject("feat(ai): add attack pressure cooldown")).toEqual({
      type: "feat",
      label: "Feature",
      scope: "ai",
      breaking: false,
      description: "add attack pressure cooldown"
    });
  });

  it("parses unscoped conventional commit subjects", () => {
    expect(parseCommitSubject("fix: held token IDs should be optional")).toEqual({
      type: "fix",
      label: "Fix",
      scope: null,
      breaking: false,
      description: "held token IDs should be optional"
    });
  });

  it("preserves breaking markers in the display label", () => {
    expect(parseCommitSubject("feat(api)!: rename payload field")).toEqual({
      type: "feat",
      label: "Feature!",
      scope: "api",
      breaking: true,
      description: "rename payload field"
    });
  });

  it("uses a title-cased label for custom types", () => {
    expect(parseCommitSubject("ops-tools(release): harden packager")).toEqual({
      type: "ops-tools",
      label: "Ops-Tools",
      scope: "release",
      breaking: false,
      description: "harden packager"
    });
  });

  it("returns null for invalid or empty-description subjects", () => {
    expect(parseCommitSubject("Add MeshBites Shader")).toBeNull();
    expect(parseCommitSubject("feat(ai):")).toBeNull();
    expect(parseCommitSubject("feat(): add graph")).toBeNull();
    expect(parseCommitSubject("fix(ai) held token IDs should be optional")).toBeNull();
  });
});

describe("parseMergeSubject", () => {
  it("reads GitHub pull request merges without the owner prefix", () => {
    expect(parseMergeSubject("Merge pull request #677 from warheadent/feat/ui-collection-review")).toEqual({
      pullRequest: 677, source: "feat/ui-collection-review", target: null
    });
  });

  it("keeps the owner only when a pull request head is a default branch", () => {
    expect(parseMergeSubject("Merge pull request #12 from alice/main")?.source).toBe("alice/main");
    expect(parseMergeSubject("Merge pull request #13 from alice/feature-x")?.source).toBe("feature-x");
  });

  it("reads git branch, remote-tracking branch, and tag merges", () => {
    expect(parseMergeSubject("Merge branch 'feat/ui-binding' into feat/ui-settings")).toEqual({
      pullRequest: null, source: "feat/ui-binding", target: "feat/ui-settings"
    });
    expect(parseMergeSubject("Merge remote-tracking branch 'origin/master' into feat/ui-settings")).toEqual({
      pullRequest: null, source: "origin/master", target: "feat/ui-settings"
    });
    expect(parseMergeSubject("Merge branch 'main' of github.com:org/repo")).toEqual({
      pullRequest: null, source: "main", target: null
    });
    expect(parseMergeSubject("Merge branch 'feature/x' into 'main'")?.target).toBe("main");
    expect(parseMergeSubject("Merge tag 'v1.2.0'")).toEqual({ pullRequest: null, source: "v1.2.0", target: null });
  });

  it("leaves other subjects alone", () => {
    expect(parseMergeSubject("Merge two settings screens into one")).toBeNull();
    expect(parseMergeSubject("feat(ui): merge pull request rows")).toBeNull();
    expect(parseMergeSubject("Merge branches 'a' and 'b'")).toBeNull();
  });
});

describe("splitPullRequestSuffix", () => {
  it("splits the squash merge pull request suffix", () => {
    expect(splitPullRequestSuffix("port frontend screens to Vellum (#733)")).toEqual({
      text: "port frontend screens to Vellum", pullRequest: 733
    });
  });

  it("keeps text without a trailing pull request reference", () => {
    expect(splitPullRequestSuffix("fix (#12) in the middle")).toEqual({ text: "fix (#12) in the middle", pullRequest: null });
    expect(splitPullRequestSuffix("(#12)")).toEqual({ text: "(#12)", pullRequest: null });
    expect(splitPullRequestSuffix("thing (#0)")).toEqual({ text: "thing (#0)", pullRequest: null });
    expect(splitPullRequestSuffix("thing (#99999999999999999999)").pullRequest).toBeNull();
  });
});
