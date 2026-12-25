// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GitBranch } from "lucide-react";
import { ReferencePicker, filterReferenceOptions, type ReferencePickerOption } from "./ReferencePicker";

const scrollTops = new WeakMap<Element, number>();
const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "clientHeight");
const originalScrollTop = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop");

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  // jsdom has no layout: give the virtual list a 240px viewport and a scroll position it can move.
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get: () => 240 });
  Object.defineProperty(Element.prototype, "scrollTop", {
    configurable: true,
    get(this: Element) { return scrollTops.get(this) ?? 0; },
    set(this: Element, value: number) { scrollTops.set(this, Math.max(0, value)); }
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, "clientHeight", originalClientHeight);
  if (originalScrollTop) Object.defineProperty(Element.prototype, "scrollTop", originalScrollTop);
});

function manyOptions(count: number, prefix = "ref"): ReferencePickerOption[] {
  return Array.from({ length: count }, (_, index) => ({ value: `${prefix}-${index}`, label: `${prefix}-${index}` }));
}

function activeOption(search: HTMLElement): HTMLElement | null {
  const id = search.getAttribute("aria-activedescendant");
  return id ? document.getElementById(id) : null;
}

describe("ReferencePicker", () => {
  it("filters options and selects with the keyboard", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ReferencePicker
        value="main"
        options={[
          { value: "main", label: "main", detail: "current", icon: <GitBranch /> },
          { value: "feature/search", label: "feature/search", icon: <GitBranch /> }
        ]}
        ariaLabel="Select branch"
        searchPlaceholder="Search branches..."
        triggerIcon={<GitBranch />}
        onValueChange={onValueChange}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select branch" }));
    const search = screen.getByRole("combobox", { name: "Search branches..." });
    fireEvent.change(search, { target: { value: "feature" } });
    expect(screen.queryByRole("option", { name: /main/ })).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });

    expect(onValueChange).toHaveBeenCalledWith("feature/search");
  });

  it("accepts a custom reference when no listed option matches", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ReferencePicker
        value=""
        options={[]}
        ariaLabel="Choose clone branch"
        searchPlaceholder="Search or enter a branch..."
        customValueLabel={(query) => `Use branch "${query}"`}
        onValueChange={onValueChange}
      />
    );

    await user.click(screen.getByRole("button", { name: "Choose clone branch" }));
    await user.type(screen.getByRole("combobox", { name: "Search or enter a branch..." }), "release");
    await user.click(screen.getByRole("button", { name: 'Use branch "release"' }));

    expect(onValueChange).toHaveBeenCalledWith("release");
  });

  it("clears the option highlight while an action is hovered", async () => {
    const user = userEvent.setup();
    render(
      <ReferencePicker
        value="main"
        options={[
          { value: "main", label: "main" },
          { value: "feature/search", label: "feature/search" }
        ]}
        actions={[{ label: "Manage branches…", onSelect: vi.fn() }]}
        ariaLabel="Select branch"
        onValueChange={vi.fn()}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select branch" }));
    const featureOption = screen.getByRole("option", { name: "feature/search" });
    await user.hover(featureOption);
    expect(featureOption.classList.contains("is-active")).toBe(true);

    await user.hover(screen.getByRole("button", { name: "Manage branches…" }));
    expect(featureOption.classList.contains("is-active")).toBe(false);
  });

  it("moves the hover highlight without dropping keyboard navigation", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ReferencePicker
        value="a"
        options={[{ value: "a", label: "a" }, { value: "b", label: "b" }, { value: "c", label: "c" }]}
        ariaLabel="Select branch"
        searchPlaceholder="Search"
        onValueChange={onValueChange}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select branch" }));
    const [first, second, third] = screen.getAllByRole("option");
    fireEvent.mouseMove(second!);
    fireEvent.mouseMove(second!);
    expect(second!.classList.contains("is-active")).toBe(true);
    expect(first!.classList.contains("is-active")).toBe(false);

    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(third!.classList.contains("is-active")).toBe(true);
    expect(search.getAttribute("aria-activedescendant")).toBe(third!.id);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("c");
  });

  it("opens on a selected value far down a long list and keeps it reachable", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(<ReferencePicker value="ref-140" options={manyOptions(150)} ariaLabel="Select ref" searchPlaceholder="Search" onValueChange={onValueChange} />);

    await user.click(screen.getByRole("button", { name: "Select ref" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    // Only a window of rows is mounted, and it includes the revealed selection.
    expect(screen.getAllByRole("option").length).toBeLessThan(40);
    expect(activeOption(search)?.textContent).toBe("ref-140");
    expect(activeOption(search)?.getAttribute("aria-selected")).toBe("true");
    expect(activeOption(search)?.getAttribute("aria-posinset")).toBe("141");
    expect(activeOption(search)?.getAttribute("aria-setsize")).toBe("150");

    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(search)?.textContent).toBe("ref-141");
    expect(activeOption(search)?.classList.contains("is-active")).toBe(true);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("ref-141");
  });

  it("reaches a trailing pseudo-row past a long option list with the keyboard", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ReferencePicker
        value=""
        options={[...manyOptions(150, "branch"), { value: "__new__", label: "New branch…" }]}
        ariaLabel="Select destination branch"
        searchPlaceholder="Search"
        onValueChange={onValueChange}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select destination branch" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    expect(activeOption(search)?.textContent).toBe("branch-0");
    // ArrowUp wraps to the last row, which the list scrolls into view and mounts.
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(activeOption(search)?.textContent).toBe("New branch…");
    expect(screen.getByRole("listbox", { name: "Select destination branch" }).scrollTop).toBeGreaterThan(0);
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("__new__");
  });

  it("keeps detail-only matches reachable after the name matches", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <ReferencePicker
        value=""
        options={[
          { value: "v2.0.0", label: "v2.0.0", detail: "hotfix rollup" },
          ...manyOptions(150, "hotfix")
        ]}
        ariaLabel="Select tag"
        searchPlaceholder="Search"
        onValueChange={onValueChange}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select tag" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.change(search, { target: { value: "hotfix" } });
    expect(activeOption(search)?.textContent).toBe("hotfix-0");
    fireEvent.keyDown(search, { key: "ArrowUp" });
    expect(activeOption(search)?.textContent).toBe("v2.0.0hotfix rollup");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("v2.0.0");
  });

  it("clamps the active option when the options shrink while the picker is open", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const { rerender } = render(
      <ReferencePicker value="" options={manyOptions(5)} ariaLabel="Select ref" searchPlaceholder="Search" onValueChange={onValueChange} />
    );

    await user.click(screen.getByRole("button", { name: "Select ref" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(search)?.textContent).toBe("ref-3");

    rerender(<ReferencePicker value="" options={manyOptions(2)} ariaLabel="Select ref" searchPlaceholder="Search" onValueChange={onValueChange} />);
    expect(activeOption(search)?.textContent).toBe("ref-1");
    expect(activeOption(search)?.classList.contains("is-active")).toBe(true);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(search)?.textContent).toBe("ref-0");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("ref-0");
  });

  it("ranks matches within their group, full names before leaves, and keeps input order among ties", () => {
    const options: ReferencePickerOption[] = [
      { value: "feature/main-fix", label: "feature/main-fix", group: "Local" },
      { value: "domain", label: "domain", group: "Local" },
      { value: "zz/main", label: "zz/main", group: "Local" },
      { value: "main", label: "main", group: "Local" },
      { value: "origin/main", label: "origin/main", group: "Remote" },
      { value: "origin/x", label: "origin/x", detail: "main mirror", group: "Remote" }
    ];
    expect(filterReferenceOptions(options, "main").map((option) => option.value)).toEqual([
      "main", "zz/main", "feature/main-fix", "domain", "origin/main", "origin/x"
    ]);
    const ties = [{ value: "x/feature-b", label: "x/feature-b" }, { value: "x/feature-a", label: "x/feature-a" }];
    expect(filterReferenceOptions(ties, "feature").map((option) => option.value)).toEqual(["x/feature-b", "x/feature-a"]);
    expect(filterReferenceOptions(ties, "")).toBe(ties);
  });

  it("keeps Tab out of the virtual list so keyboard focus stays on the search field or moves past it", async () => {
    const user = userEvent.setup();
    const onSelect = vi.fn();
    render(
      <ReferencePicker
        value=""
        options={manyOptions(50)}
        actions={[{ label: "Manage branches…", onSelect }]}
        ariaLabel="Select ref"
        searchPlaceholder="Search"
        onValueChange={vi.fn()}
      />
    );

    await user.click(screen.getByRole("button", { name: "Select ref" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    expect(document.activeElement).toBe(search);
    expect(screen.getByRole("listbox", { name: "Select ref" }).tabIndex).toBe(-1);
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Manage branches…" }));
  });

  it("drops aria-activedescendant while a scroll has unmounted the active row", async () => {
    const user = userEvent.setup();
    render(<ReferencePicker value="" options={manyOptions(500)} ariaLabel="Select ref" searchPlaceholder="Search" onValueChange={vi.fn()} />);

    await user.click(screen.getByRole("button", { name: "Select ref" }));
    const search = screen.getByRole("combobox", { name: "Search" });
    const list = screen.getByRole("listbox", { name: "Select ref" });
    expect(activeOption(search)?.textContent).toBe("ref-0");

    list.scrollTop = 5_000;
    fireEvent.scroll(list);
    expect(screen.queryByText("ref-0")).toBeNull();
    expect(search.getAttribute("aria-activedescendant")).toBeNull();

    // The keyboard brings the active row back into view and restores the reference.
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(activeOption(search)?.textContent).toBe("ref-1");
  });
});
