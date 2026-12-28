// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GitConfiguredActionFile } from "../shared/types";
import { createActionsConfig, createSummary } from "./AppTestHarness";
import { RepositoryActionsDialog, type RepositoryActionDraft } from "./RepositoryActionsDialog";

const saved = ["Alpha", "Beta", "Gamma"].map((name) => ({ name, description: "", command: `run ${name}`, shell: "bash" as const }));
const summary = createSummary({ actionsConfig: createActionsConfig({ hasGitheadDir: true, shared: { exists: true, actions: saved } }) });
let endSave: (error: string) => void;

/** Holds the draft and the save state the way App does. */
function Manager() {
  const [shared, setShared] = useState<RepositoryActionDraft[]>(saved.map((action) => ({ ...action, id: action.name })));
  const [save, setSave] = useState<{ target: GitConfiguredActionFile | null; error: string }>({ target: null, error: "" });
  endSave = (error) => setSave({ target: null, error });
  return <RepositoryActionsDialog
    open
    summary={summary}
    draft={{ shared, local: [] }}
    savingTarget={save.target}
    error={save.error}
    onOpenChange={vi.fn()}
    onDraftChange={vi.fn()}
    onAddAction={() => setShared((actions) => [...actions, { id: "new", name: "", description: "", command: "", shell: "bash" }])}
    onDeleteAction={(_target, index) => setShared((actions) => actions.filter((_, position) => position !== index))}
    onRestoreAction={(_target, index, action) => setShared((actions) => actions.toSpliced(index, 0, action))}
    onMoveAction={vi.fn()}
    onSave={(target) => setSave({ target, error: "" })}
  />;
}

const nameField = (): HTMLInputElement => screen.getByLabelText<HTMLInputElement>("Name");

beforeEach(() => { render(<Manager />, { wrapper: TooltipProvider }); });
afterEach(async () => {
  cleanup();
  // Radix FocusScope restores focus on a zero-delay timer during unmount.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
});

describe("RepositoryActionsDialog", () => {
  it("selects the restored action after Undo, also when it is not the last one", async () => {
    expect(nameField().value).toBe("Alpha");
    fireEvent.click(screen.getByRole("button", { name: "Delete Alpha" }));
    expect(nameField().value).toBe("Beta");

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    expect(nameField().value).toBe("Alpha");
    expect(document.activeElement).not.toBe(nameField());
  });

  it("selects and focuses an added action", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Add shared action" }));
    expect(nameField().value).toBe("");
    expect(screen.getByText("Action 4 of 4")).toBeTruthy();
    await waitFor(() => expect(document.activeElement).toBe(nameField()));
  });

  it("keeps Undo through a failed save and drops it after a successful one", async () => {
    fireEvent.click(screen.getByRole("button", { name: "Delete Alpha" }));
    fireEvent.click(screen.getByRole("button", { name: "Save Shared" }));
    fireEvent.click(await screen.findByRole("button", { name: "Saving" }));
    await waitFor(() => { endSave("The disk is full."); expect(screen.getAllByText("The disk is full.").length).toBeGreaterThan(0); });
    expect(screen.getByText("1 action removed")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Save Shared" }));
    await screen.findByRole("button", { name: "Saving" });
    await waitFor(() => { endSave(""); expect(screen.queryByRole("button", { name: "Saving" })).toBeNull(); });
    expect(screen.queryByText("1 action removed")).toBeNull();
  });
});
