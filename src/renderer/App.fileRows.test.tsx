// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { createOperationResult, createStatusFile, createSummary, defer, emitRepoChanged, flushRendererAsync, githead } from "./AppTestHarness";
import { App } from "./App";

// Each row renders one tooltip target with its path, so the calls for a path count the renders of that row.
const rowRenders = vi.hoisted(() => new Map<unknown, number>());
vi.mock("@/components/ui/tooltip", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/components/ui/tooltip")>();
  return {
    ...original,
    TooltipTarget: (props: Parameters<typeof original.TooltipTarget>[0]) => {
      rowRenders.set(props.content, (rowRenders.get(props.content) ?? 0) + 1);
      return original.TooltipTarget(props);
    }
  };
});

const row = (name: string): HTMLElement => screen.getByRole("option", { name: new RegExp(name) });
const isSelected = (name: string): boolean => row(name).getAttribute("aria-selected") === "true";

describe("changed file rows", () => {
  beforeEach(async () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts"].map((path) => createStatusFile(path, { isUnstaged: true, worktreeStatus: "M" }));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    render(<App />);
    await screen.findByRole("option", { name: /a\.ts/ });
    await flushRendererAsync();
    rowRenders.clear();
  });

  it("renders only the rows that a selection or a filter changes", async () => {
    fireEvent.click(row("b.ts"));
    await flushRendererAsync();
    expect(isSelected("b.ts")).toBe(true);
    expect(rowRenders.get("b.ts")).toBeGreaterThan(0);
    expect(rowRenders.has("d.ts")).toBe(false);

    // Every file still matches, so no row changes.
    rowRenders.clear();
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "ts" } });
    await flushRendererAsync();
    expect(rowRenders.has("d.ts")).toBe(false);

    // A shorter list changes the size that each row announces.
    fireEvent.change(screen.getByRole("textbox", { name: "Search changed files" }), { target: { value: "d.ts" } });
    expect(row("d.ts").getAttribute("aria-setsize")).toBe("1");
  });

  it("disables and enables a row's stage button when only staging is blocked", async () => {
    const staging = defer<Awaited<ReturnType<typeof githead.stageFiles>>>();
    vi.mocked(githead.runGitAction).mockReturnValueOnce(new Promise(() => undefined));
    vi.mocked(githead.stageFiles).mockReturnValueOnce(staging.promise);
    const isDisabled = (name: string): boolean => screen.getByRole("button", { name }).hasAttribute("disabled");
    // The fetch disables everything but staging, so from here only staging changes for the row of d.ts.
    fireEvent.click(screen.getByRole("button", { name: /^Fetch/ }));
    await waitFor(() => expect(isDisabled("Discard changes in d.ts")).toBe(true));
    expect(isDisabled("Stage d.ts")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Stage a.ts" }));
    await waitFor(() => expect(isDisabled("Stage d.ts")).toBe(true));
    await act(async () => { staging.resolve(createOperationResult()); });
    await waitFor(() => expect(isDisabled("Stage d.ts")).toBe(false));
    expect(isDisabled("Discard changes in d.ts")).toBe(true);
  });

  it("acts on the current selection and status from a row that did not render again", async () => {
    fireEvent.click(row("a.ts"));
    fireEvent.click(row("b.ts"), { ctrlKey: true });
    await flushRendererAsync();
    emitRepoChanged({ reason: "filesystem" });
    await flushRendererAsync();
    rowRenders.clear();
    fireEvent.click(row("c.ts"), { ctrlKey: true });
    await flushRendererAsync();
    expect(rowRenders.has("d.ts")).toBe(false);
    fireEvent.click(row("d.ts"), { shiftKey: true });
    expect(["a.ts", "b.ts", "c.ts", "d.ts"].map(isSelected)).toEqual([false, false, true, true]);

    // The dialog opens at the current status version, so its own snapshot needs no second check.
    fireEvent.contextMenu(row("c.ts"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Discard changes in 2 files…" }));
    const confirm = within(await screen.findByRole("dialog")).getByRole("button", { name: "Discard changes" });
    await waitFor(() => expect(confirm.hasAttribute("disabled")).toBe(false));
    expect(githead.getDiscardSnapshot).toHaveBeenCalledTimes(1);

    // The files change on disk with the same status: the open dialog must refuse.
    vi.mocked(githead.getDiscardSnapshot).mockResolvedValue("changed-snapshot");
    emitRepoChanged({ reason: "filesystem" });
    await screen.findByText("The selected files changed. Close this dialog and review the files again.");
    expect(confirm.hasAttribute("disabled")).toBe(true);
    expect(githead.revertFileChanges).not.toHaveBeenCalled();
  });
});
