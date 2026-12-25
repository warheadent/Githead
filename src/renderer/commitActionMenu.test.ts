import { describe, expect, it } from "vite-plus/test";
import { getCommitActionItems, type CommitActionOptions } from "./commitActionMenu";

const baseOptions: CommitActionOptions = {
  tagsEnabled: true,
  cherryPickDisabled: false,
  isHead: false,
  amendDisabled: false,
  amendDisabledReason: null
};

describe("commit action items", () => {
  it("offers Amend only on HEAD and Tag only with tag support", () => {
    const labels = getCommitActionItems({ ...baseOptions, tagsEnabled: false }).map((item) => item.label);
    expect(labels).not.toContain("Amend last commit…");
    expect(labels).not.toContain("Tag");
  });

  it("disables amend while a Git operation is running", () => {
    const busyAmend = getCommitActionItems({ ...baseOptions, isHead: true, amendDisabled: true });
    expect(busyAmend.find((item) => item.action === "amend")?.disabledReason).toBe("Wait for the current Git operation to finish.");
  });
});
