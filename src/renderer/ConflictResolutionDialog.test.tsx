// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createRepositoryOperationState, githead, repoPath } from "./AppTestHarness";
import { ConflictResolutionDialog } from "./ConflictResolutionDialog";

describe("ConflictResolutionDialog", () => {
  it("keeps staging locked until the user explicitly chooses or edits a marker-free result", async () => {
    const operation = createRepositoryOperationState("merge");
    vi.mocked(githead.getConflictResolution).mockResolvedValue({
      outcome: "ready",
      path: "conflict.txt",
      state: operation,
      baseText: "base\n",
      currentText: "current\n",
      incomingText: "incoming\n",
      workingText: "<<<<<<< HEAD\ncurrent\n=======\nincoming\n>>>>>>> topic\n",
      workingHash: "working-hash",
      message: "Choose a result."
    });
    const onSave = vi.fn().mockResolvedValue(null);
    const onOpenChange = vi.fn();

    render(
      <ConflictResolutionDialog
        open
        repoPath={repoPath}
        initialPath="conflict.txt"
        operation={operation}
        busy={false}
        blocked={false}
        onOpenChange={onOpenChange}
        onOpenFile={vi.fn()}
        onSave={onSave}
      />
    );

    expect(await screen.findByRole("dialog", { name: "Resolve conflict.txt" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Current branch" }).textContent).toContain("current");
    expect(screen.getByRole("region", { name: "Incoming branch" }).textContent).toContain("incoming");
    expect(screen.getByRole("button", { name: "Save and stage" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Use incoming" }));
    expect(screen.getByRole("textbox", { name: "Resolved file content" })).toHaveProperty("value", "incoming\n");
    fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));

    await waitFor(() => expect(onSave).toHaveBeenCalledWith({
      repoPath,
      path: "conflict.txt",
      expectedKind: "merge",
      expectedStateId: operation.stateId,
      expectedWorkingHash: "working-hash",
      resolvedText: "incoming\n"
    }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("falls back to the configured editor for unsupported conflicts", async () => {
    const operation = createRepositoryOperationState("rebase");
    vi.mocked(githead.getConflictResolution).mockResolvedValue({
      outcome: "unsupported",
      path: "conflict.txt",
      state: operation,
      baseText: null,
      currentText: null,
      incomingText: null,
      workingText: null,
      workingHash: null,
      message: "This conflict is binary or is not valid UTF-8."
    });
    const onOpenFile = vi.fn();

    render(
      <ConflictResolutionDialog
        open
        repoPath={repoPath}
        initialPath="conflict.txt"
        operation={operation}
        busy={false}
        blocked={false}
        onOpenChange={vi.fn()}
        onOpenFile={onOpenFile}
        onSave={vi.fn()}
      />
    );

    expect(await screen.findByText("This conflict cannot be edited here")).toBeTruthy();
    expect(screen.getByText(/binary or is not valid UTF-8/)).toBeTruthy();
    fireEvent.click(screen.getAllByRole("button", { name: "Open in editor" })[0]!);
    expect(onOpenFile).toHaveBeenCalledWith("conflict.txt");
  });

  it("renders the highlighted result overlay with conflict marker bands", async () => {
    const operation = createRepositoryOperationState("merge", {
      conflictedPaths: ["policy.ts"]
    });
    vi.mocked(githead.getConflictResolution).mockResolvedValue({
      outcome: "ready",
      path: "policy.ts",
      state: operation,
      baseText: "export const retries = 2;\n",
      currentText: "export const retries = 4;\n",
      incomingText: "export const retries = 6;\n",
      workingText: "<<<<<<< HEAD\nexport const retries = 4;\n=======\nexport const retries = 6;\n>>>>>>> topic\n",
      workingHash: "working-hash",
      message: "Choose a result."
    });

    render(
      <ConflictResolutionDialog
        open
        repoPath={repoPath}
        initialPath="policy.ts"
        operation={operation}
        busy={false}
        blocked={false}
        onOpenChange={vi.fn()}
        onOpenFile={vi.fn()}
        onSave={vi.fn()}
      />
    );

    expect(await screen.findByRole("dialog", { name: "Resolve policy.ts" })).toBeTruthy();
    await waitFor(() => expect(document.querySelectorAll(".conflict-code-line.marker")).toHaveLength(3));
  });

  describe("with several conflicted files", () => {
    const paths = ["a.txt", "b.txt"];
    const disk: Record<string, { text: string; hash: string }> = {};

    beforeEach(() => {
      for (const path of paths) disk[path] = { text: `disk ${path}`, hash: `hash ${path}` };
      vi.mocked(githead.getConflictResolution).mockImplementation(async ({ path }) => ({
        outcome: "ready",
        path,
        state: createRepositoryOperationState("merge", { conflictedPaths: paths }),
        baseText: "base",
        currentText: "current",
        incomingText: "incoming",
        workingText: disk[path]!.text,
        workingHash: disk[path]!.hash,
        message: "Choose a result."
      }));
    });

    function dialog(stateId: string, onSave = vi.fn().mockResolvedValue(null), onOpenChange = vi.fn()): ReactElement {
      return (
        <ConflictResolutionDialog
          open
          repoPath={repoPath}
          initialPath="a.txt"
          operation={createRepositoryOperationState("merge", { conflictedPaths: [...paths], stateId })}
          busy={false}
          blocked={false}
          onOpenChange={onOpenChange}
          onOpenFile={vi.fn()}
          onSave={onSave}
        />
      );
    }

    async function expectResult(path: string, text: string): Promise<HTMLElement> {
      await screen.findByRole("dialog", { name: `Resolve ${path}` });
      await waitFor(() => expect(screen.getByRole("textbox", { name: "Resolved file content" })).toHaveProperty("value", text));
      return screen.getByRole("textbox", { name: "Resolved file content" });
    }

    it("switches files from the list and keeps each file's unsaved edits", async () => {
      render(dialog("one"));
      fireEvent.change(await expectResult("a.txt", "disk a.txt"), { target: { value: "my a" } });

      fireEvent.click(screen.getByRole("button", { name: /^b\.txt/ }));
      await expectResult("b.txt", "disk b.txt");
      fireEvent.click(screen.getByRole("button", { name: /^a\.txt/ }));
      await expectResult("a.txt", "my a");
    });

    it("moves to a file with unsaved edits after saving, and closes once none is left", async () => {
      const onSave = vi.fn().mockResolvedValue(null);
      const onOpenChange = vi.fn();
      render(dialog("one", onSave, onOpenChange));
      fireEvent.change(await expectResult("a.txt", "disk a.txt"), { target: { value: "my a" } });
      fireEvent.click(screen.getByRole("button", { name: /^b\.txt/ }));
      fireEvent.change(await expectResult("b.txt", "disk b.txt"), { target: { value: "my b" } });

      fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
      await expectResult("a.txt", "my a");
      expect(onOpenChange).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(onSave.mock.calls.map(([request]) => request.resolvedText)).toEqual(["my b", "my a"]);
    });

    it("keeps the editor and unsaved edits when the repository refreshes", async () => {
      const view = render(dialog("one"));
      const editor = await expectResult("a.txt", "disk a.txt");
      fireEvent.change(editor, { target: { value: "my a" } });
      const loads = vi.mocked(githead.getConflictResolution).mock.calls.length;

      view.rerender(dialog("one"));
      await waitFor(() => expect(githead.getConflictResolution).toHaveBeenCalledTimes(loads + 1));
      expect(await expectResult("a.txt", "my a")).toBe(editor);
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("loads an outside edit on refresh when there are no unsaved edits", async () => {
      const view = render(dialog("one"));
      await expectResult("a.txt", "disk a.txt");

      disk["a.txt"] = { text: "resolved in another editor", hash: "newer hash" };
      view.rerender(dialog("one"));
      await expectResult("a.txt", "resolved in another editor");
    });

    it("keeps a failed save's message through the refresh that follows it", async () => {
      const onSave = vi.fn().mockResolvedValue("Unable to stage the file.");
      const view = render(dialog("one", onSave));
      fireEvent.change(await expectResult("a.txt", "disk a.txt"), { target: { value: "my a" } });
      fireEvent.click(screen.getByRole("button", { name: "Save and stage" }));
      await screen.findByText("Unable to stage the file.");
      const loads = vi.mocked(githead.getConflictResolution).mock.calls.length;

      view.rerender(dialog("one", onSave));
      await waitFor(() => expect(githead.getConflictResolution).toHaveBeenCalledTimes(loads + 1));
      await expectResult("a.txt", "my a");
      expect(screen.getByRole("alert").textContent).toBe("Unable to stage the file.");
    });

    it("warns instead of replacing edits when the file changed on disk, and Reload loads the new version", async () => {
      const onSave = vi.fn().mockResolvedValue(null);
      const view = render(dialog("one", onSave));
      fireEvent.change(await expectResult("a.txt", "disk a.txt"), { target: { value: "my a" } });

      disk["a.txt"] = { text: "newer a", hash: "newer hash" };
      // Git's status, and so the state ID, stays the same when only a conflicted file's content changes.
      view.rerender(dialog("one", onSave));
      expect((await screen.findByRole("alert")).textContent).toContain("changed on disk");
      await expectResult("a.txt", "my a");

      fireEvent.click(screen.getByRole("button", { name: "Reload" }));
      await expectResult("a.txt", "newer a");
      expect(screen.queryByRole("alert")).toBeNull();
    });
  });
});
