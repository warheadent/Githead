// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GitOperationResult, GitStatusFile } from "../shared/types";
import { createStatusFile, defer } from "./AppTestHarness";
import { StashComposerDialog } from "./StashComposerDialog";

const untracked = createStatusFile("notes.txt", { indexStatus: "?", worktreeStatus: "?", isStaged: false, isUnstaged: true });
const stagedOutside = createStatusFile("notes.txt", { indexStatus: "A", worktreeStatus: " ", isStaged: true, isUnstaged: false });

afterEach(cleanup);

function composer(files: GitStatusFile[], overrides: Partial<Parameters<typeof StashComposerDialog>[0]> = {}) {
  return <TooltipProvider><StashComposerDialog
    open
    branch="main"
    files={files}
    selectedPaths={["notes.txt"]}
    disabled={false}
    canGenerateMessage
    generateTitle="Generate"
    onClose={vi.fn()}
    onManage={vi.fn()}
    onCreate={vi.fn().mockResolvedValue(null)}
    onGenerateMessage={vi.fn()}
    {...overrides}
  /></TooltipProvider>;
}

it("keeps the draft when a status refresh changes the selected file", () => {
  const view = render(composer([untracked]));
  fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Half-finished notes" } });
  fireEvent.click(screen.getByRole("radio", { name: /All changes/ }));
  fireEvent.click(screen.getByRole("checkbox", { name: /Keep staged changes/ }));

  view.rerender(composer([stagedOutside]));

  expect(screen.getByLabelText<HTMLInputElement>("Message").value).toBe("Half-finished notes");
  expect(screen.getByRole<HTMLInputElement>("radio", { name: /All changes/ }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Keep staged changes/ }).checked).toBe(true);
  expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /Include untracked files/ }).checked).toBe(true);
});

it("stays busy when a status refresh arrives while a message is generated", async () => {
  const generation = defer<GitOperationResult>();
  const overrides = { onGenerateMessage: vi.fn(() => generation.promise) };
  const view = render(composer([untracked], overrides));
  fireEvent.click(screen.getByRole("button", { name: "Generate stash message" }));

  view.rerender(composer([stagedOutside], overrides));

  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create stash" }).disabled).toBe(true);
  await act(async () => generation.resolve({ repoPath: "/repo", exitCode: 0, stdout: "Add notes\n", stderr: "" }));
  expect(screen.getByLabelText<HTMLInputElement>("Message").value).toBe("Add notes");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: "Create stash" }).disabled).toBe(false);
});
