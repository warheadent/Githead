// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { DiffRows, type DiffHunkAction } from "./DiffRows";
import { processDiff, type ProcessedDiff } from "./diffProcessing";
import * as diffProcessingClient from "./diffProcessingClient";

let frameCallbacks: FrameRequestCallback[];
let intersectionCallback: IntersectionObserverCallback | null;

function additionDiff(rowCount: number): string {
  const lines = Array.from({ length: rowCount }, (_, index) => `+const value${index} = ${index};`);
  return ["diff --git a/file.ts b/file.ts", "--- a/file.ts", "+++ b/file.ts", `@@ -0,0 +1,${rowCount} @@`, ...lines].join("\n");
}

/** Runs one mount step: the pending frame, then the timer that follows it. */
async function runMountStep(): Promise<void> {
  await act(async () => {
    for (const callback of frameCallbacks.splice(0)) callback(performance.now());
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function rows(): NodeListOf<Element> {
  return document.querySelectorAll(".diff-row");
}

function diffRoot(): HTMLElement {
  return document.querySelector<HTMLElement>(".diff-rows")!;
}

beforeEach(() => {
  frameCallbacks = [];
  intersectionCallback = null;
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frameCallbacks.push(callback));
  vi.stubGlobal("cancelAnimationFrame", vi.fn());
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.getSelection()?.removeAllRanges();
});

describe("DiffRows", () => {
  it("renders a small diff in one commit", async () => {
    render(<DiffRows filePath="file.ts" text={additionDiff(12)} truncated={false} />);

    await waitFor(() => expect(rows()).toHaveLength(12));
    expect(diffRoot().getAttribute("aria-busy")).toBe("false");
    expect(document.querySelector("[data-pending]")).toBeNull();
    expect(screen.getByText("@@ -0,0 +1,12 @@")).toBeTruthy();
  });

  it("mounts a large diff over several frames and keeps the space of pending rows", async () => {
    render(<DiffRows filePath="file.ts" text={additionDiff(1_000)} truncated={false} />);

    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    const initialRows = rows().length;
    expect(initialRows).toBeLessThan(1_000);
    expect(diffRoot().getAttribute("aria-busy")).toBe("true");
    const pending = document.querySelector<HTMLElement>("[data-pending]")!;
    expect(pending.style.getPropertyValue("--diff-chunk-height")).toBe("640px");
    expect(pending.style.getPropertyValue("--diff-chunk-width")).toMatch(/^calc\(166px \+ \d+ch\)$/);

    await runMountStep();
    expect(rows().length).toBeGreaterThan(initialRows);

    for (let step = 0; step < 100 && diffRoot().getAttribute("aria-busy") === "true"; step += 1) await runMountStep();
    expect(rows()).toHaveLength(1_000);
    expect(diffRoot().getAttribute("aria-busy")).toBe("false");
    expect(document.querySelector("[data-pending]")).toBeNull();
    expect(document.querySelectorAll(".diff-hunk-toolbar")).toHaveLength(1);
  });

  it("mounts every pending row before a copy of a selection in the diff", async () => {
    render(<DiffRows filePath="file.ts" text={additionDiff(1_000)} truncated={false} />);
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    expect(rows().length).toBeLessThan(1_000);

    const range = document.createRange();
    range.selectNodeContents(document.body);
    document.getSelection()!.addRange(range);
    fireEvent.copy(document.body);

    expect(rows()).toHaveLength(1_000);
    expect(diffRoot().getAttribute("aria-busy")).toBe("false");
  });

  it("mounts the chunks near the viewport before the earlier pending chunks", async () => {
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: IntersectionObserverCallback) {
        intersectionCallback = callback;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    });
    render(<DiffRows filePath="file.ts" text={additionDiff(1_000)} truncated={false} />);
    await waitFor(() => expect(rows().length).toBeGreaterThan(0));
    const chunk = (index: number) => document.querySelector<HTMLElement>(`[data-diff-chunk="${index}"]`)!;
    expect(chunk(25).hasAttribute("data-pending")).toBe(true);

    act(() => intersectionCallback!([{ target: chunk(25), isIntersecting: true } as unknown as IntersectionObserverEntry], {} as IntersectionObserver));
    await runMountStep();

    expect(chunk(25).hasAttribute("data-pending")).toBe(false);
    expect(chunk(25).querySelectorAll(".diff-row").length).toBeGreaterThan(0);
    expect(chunk(20).hasAttribute("data-pending")).toBe(true);
  });

  it("disables line and hunk actions without remounting rows and applies a line patch when enabled", async () => {
    const onApply = vi.fn();
    const action = (disabled: boolean): DiffHunkAction => ({ side: "unstaged", disabled, onApply });
    const text = additionDiff(3);
    const { rerender } = render(<DiffRows filePath="file.ts" text={text} truncated={false} hunkAction={action(false)} />);
    const lineCheckbox = await screen.findByRole("checkbox", { name: "Select added line 2" });
    const row = lineCheckbox.closest(".diff-row");

    rerender(<DiffRows filePath="file.ts" text={text} truncated={false} hunkAction={action(true)} />);

    expect(lineCheckbox.closest("fieldset")?.disabled).toBe(true);
    expect(screen.getByRole("button", { name: "Stage hunk" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("checkbox", { name: "Select added line 2" })).toBe(lineCheckbox);
    expect(lineCheckbox.closest(".diff-row")).toBe(row);
    fireEvent.click(lineCheckbox);
    expect(onApply).not.toHaveBeenCalled();

    rerender(<DiffRows filePath="file.ts" text={text} truncated={false} hunkAction={action(false)} />);

    expect(lineCheckbox.closest("fieldset")?.disabled).toBe(false);
    fireEvent.click(lineCheckbox);
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.getByText("1 line selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stage hunk" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Stage selected line" }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply.mock.calls[0]![0]).toContain("+const value1 = 1;");
    expect(onApply.mock.calls[0]![0]).not.toContain("+const value2 = 2;");

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(document.activeElement).toBe(screen.getByLabelText("Select all changed lines"));
    fireEvent.click(screen.getByRole("button", { name: "Stage hunk" }));
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onApply.mock.calls[1]![0]).toContain("diff --git a/file.ts b/file.ts");
    expect(onApply.mock.calls[1]![0]).toContain("+const value2 = 2;");
  });

  it("selects a range across hunks and applies only checked changes in one patch", () => {
    const text = ["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1 +1,2 @@", " a", "+b", "@@ -12 +13 @@", "-old", "+new"].join("\n");
    const onApply = vi.fn();
    render(<DiffRows filePath="a" text={text} truncated={false} hunkAction={{ side: "unstaged", disabled: false, onApply }} />);
    const checkbox = (name: string) => screen.getByRole<HTMLInputElement>("checkbox", { name });
    const all = checkbox("Select all changed lines");
    expect(screen.getByRole("button", { name: "Stage selected lines" }).hasAttribute("disabled")).toBe(true);
    fireEvent.click(checkbox("Select added line 13"));
    expect(all.indeterminate).toBe(true);
    fireEvent.click(checkbox("Select added line 2"), { shiftKey: true });
    expect(all.checked).toBe(true);
    expect(screen.getByText("3 lines selected")).toBeTruthy();
    fireEvent.click(checkbox("Select deleted line 12"));
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Stage selected lines" }));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onApply).toHaveBeenCalledWith(["diff --git a/a b/a", "--- a/a", "+++ b/a", "@@ -1 +1,2 @@", " a", "+b", "@@ -12 +13,2 @@", " old", "+new", ""].join("\n"));
    fireEvent.keyDown(all, { key: "Escape" });
    expect(all.indeterminate).toBe(false);
    expect(all.checked).toBe(false);
  });

  it("selects unmounted rows and keeps the selection only for the same diff and side", () => {
    const onApply = vi.fn();
    const view = (side: DiffHunkAction["side"], disabled: boolean, count = 500) =>
      <DiffRows filePath="a" text={additionDiff(count)} truncated={false} hunkAction={{ side, disabled, onApply }} />;
    const { rerender } = render(view("unstaged", false));
    const selectAll = () => fireEvent.click(screen.getByLabelText("Select all changed lines"));
    expect(rows().length).toBeLessThan(500);
    selectAll();
    expect(screen.getByText("500 lines selected")).toBeTruthy();
    rerender(view("unstaged", true));
    fireEvent.click(screen.getByText("Stage selected lines"));
    expect(onApply).not.toHaveBeenCalled();
    rerender(view("unstaged", false));
    fireEvent.click(screen.getByText("Stage selected lines"));
    expect(onApply).toHaveBeenCalledWith(additionDiff(500) + "\n");
    rerender(view("staged", false));
    expect(screen.getByText("Select lines")).toBeTruthy();
    selectAll();
    rerender(view("staged", false, 501));
    expect(screen.getByText("Select lines")).toBeTruthy();
  });

  it("does not swap cached highlighting into plain rows during an active selection on unrelated rerenders", async () => {
    const text = additionDiff(4);
    const highlighted = processDiff({ filePath: "selection-guard.ts", text, truncated: false });
    let cachedResult: ProcessedDiff | null = null;
    let resolveWorker!: (value: ProcessedDiff | null) => void;
    const getCachedSpy = vi.spyOn(diffProcessingClient, "getCachedProcessedDiff").mockImplementation(() => cachedResult);
    const sessionSpy = vi.spyOn(diffProcessingClient, "createDiffProcessingSession").mockReturnValue({
      process: () => new Promise<ProcessedDiff | null>((resolve) => {
        resolveWorker = resolve;
      }),
      cancel: () => {},
      dispose: () => {}
    });

    try {
      const view = render(
        <DiffRows
          filePath="selection-guard.ts"
          text={text}
          truncated={false}
          hunkAction={{ side: "unstaged", disabled: false, onApply: () => {} }}
        />
      );
      const codeCell = document.querySelector<HTMLElement>(".diff-code")!;
      expect(codeCell.querySelector(".hljs-keyword")).toBeNull();

      // Select text inside the plain diff before async highlighting settles.
      const range = document.createRange();
      range.selectNodeContents(codeCell);
      const selection = document.getSelection()!;
      selection.removeAllRanges();
      selection.addRange(range);

      // Worker finishes and populates the cache while the selection is still active.
      cachedResult = highlighted;
      await act(async () => {
        resolveWorker(highlighted);
        await Promise.resolve();
      });

      // An unrelated rerender must not pull the newly cached HTML around useSelectionSafeValue.
      view.rerender(
        <DiffRows
          filePath="selection-guard.ts"
          text={text}
          truncated={false}
          hunkAction={{ side: "unstaged", disabled: true, onApply: () => {} }}
        />
      );
      expect(codeCell.querySelector(".hljs-keyword")).toBeNull();

      // Clearing the selection allows the deferred highlighted rows to apply.
      act(() => {
        selection.removeAllRanges();
        document.dispatchEvent(new Event("selectionchange"));
      });
      await waitFor(() => expect(document.querySelector(".diff-code .hljs-keyword")).toBeTruthy());
    } finally {
      getCachedSpy.mockRestore();
      sessionSpy.mockRestore();
    }
  });
});
