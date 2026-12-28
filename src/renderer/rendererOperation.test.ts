import { describe, expect, it } from "vite-plus/test";
import { getClonePanelActivity } from "./cloneRepository";
import { UnresolvedIssueCreations } from "./createIssueState";
import { FileStatusFreshness } from "./fileStatusFreshness";
import {
  NO_CANCELLATION, getCancellationFor, getCreatePullRequestActivity, getOperationAfter, getRunningAction, getRunningOperationLabel,
  type ActiveRendererOperation, type OperationWork, type RepositoryOperation
} from "./rendererOperation";

const operation = <Work extends OperationWork>(work: Work, purpose: ActiveRendererOperation["purpose"] = null) => ({
  token: 1, operationId: "id", label: "Label", repoPath: "repo", purpose, cancellable: true, coordinated: true, showProgress: false, ...NO_CANCELLATION, ...work
});

describe("renderer operation", () => {
  it("makes a staging that outlasts its fetch the running operation", () => {
    const staging: RepositoryOperation = operation({ kind: "repo-operation", quickCommitPhase: null });
    const fetch = operation({ kind: "action", action: "fetch", staging });
    expect(getRunningAction(fetch)).toBe("fetch");
    expect(getRunningOperationLabel(fetch)).toBeNull();
    expect(getOperationAfter(fetch)).toBe(staging);
    expect(getOperationAfter(staging)).toBeNull();
  });

  it("shows a cancellation only in the dialog that owns the operation", () => {
    const canceling: ActiveRendererOperation = { ...operation({ kind: "repo-operation", quickCommitPhase: null }, "tag"), cancelStatus: "canceling", cancelError: "" };
    expect(getCancellationFor(canceling, "tag").cancelStatus).toBe("canceling");
    expect(getCancellationFor(canceling, "reset-commit")).toBe(NO_CANCELLATION);
  });

  it("derives what the pull request dialog and the clone panel do", () => {
    expect(getCreatePullRequestActivity(operation({ kind: "pr-generation", field: "title" }))).toBe("generating-title");
    expect(getCreatePullRequestActivity(operation({ kind: "pr-push", action: "publish" }))).toBe("pushing");
    expect(getCreatePullRequestActivity(operation({ kind: "clone" }))).toBe("idle");
    expect(getClonePanelActivity(operation({ kind: "clone-check" }), { status: "success", branches: ["main"] }, "old error").status).toBe("checking");
    expect(getClonePanelActivity(null, { status: "idle" }, "failed")).toEqual({ status: "editing", check: { status: "idle" }, error: "failed" });
  });
});

describe("file status freshness", () => {
  it("stays dirty when a change arrives during a read", () => {
    const freshness = new FileStatusFreshness();
    freshness.markChanged();
    const version = freshness.version;
    freshness.markChanged();
    freshness.markCovered(version);
    expect(freshness.isDirty).toBe(true);
    freshness.markCovered();
    expect(freshness.isDirty).toBe(false);
    // A read from before a reset cannot cover more than there is.
    freshness.reset();
    freshness.markCovered(version);
    freshness.markChanged();
    expect(freshness.isDirty).toBe(true);
  });
});

describe("unresolved issue creations", () => {
  it("clears only the creation that settled", () => {
    const creations = new UnresolvedIssueCreations();
    creations.add("C:\\Repo", "second");
    creations.resolve("c:\\repo", "first");
    expect(creations.has("c:\\repo\\")).toBe(true);
    creations.resolve("c:\\repo", "second");
    expect(creations.has("C:\\Repo")).toBe(false);
  });
});
