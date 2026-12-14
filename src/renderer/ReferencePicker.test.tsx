// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GitBranch } from "lucide-react";
import { REFERENCE_PICKER_ROW_LIMIT, ReferencePicker, filterReferenceOptions } from "./ReferencePicker";

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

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
    await user.type(search, "feature");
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

  it("renders a bounded list, ranks exact matches before the cap and keeps groups together", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    const options = [
      ...Array.from({ length: REFERENCE_PICKER_ROW_LIMIT + 20 }, (_, index) => ({
        value: `v1.${index}`,
        label: `v1.${index}`,
        group: index % 2 ? "Remote" : "Local"
      })),
      { value: "v1", label: "v1", group: "Remote" }
    ];
    render(<ReferencePicker value="" options={options} ariaLabel="Select tag" searchPlaceholder="Search tags" onValueChange={onValueChange} />);

    await user.click(screen.getByRole("button", { name: "Select tag" }));
    expect(screen.getAllByRole("option")).toHaveLength(REFERENCE_PICKER_ROW_LIMIT);
    expect(screen.getByText("21 more. Type to search.")).toBeTruthy();

    const search = screen.getByRole("combobox", { name: "Search tags" });
    fireEvent.change(search, { target: { value: "v1" } });
    expect(screen.getAllByRole("option")).toHaveLength(REFERENCE_PICKER_ROW_LIMIT);
    expect(screen.getByText("21 more matches. Refine your search.")).toBeTruthy();
    // Groups keep their order, so the exact match leads the Remote group.
    expect(screen.getAllByText("Local")).toHaveLength(1);
    expect(screen.getAllByText("Remote")).toHaveLength(1);
    const remoteRows = screen.getAllByRole("option").filter((row) => !/^v1\.\d*[02468]$/.test(row.textContent ?? ""));
    expect(remoteRows[0]?.textContent).toBe("v1");

    fireEvent.change(search, { target: { value: "v1.119" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(onValueChange).toHaveBeenCalledWith("v1.119");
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

  it("keeps input order when the query matches without ranking differences", () => {
    const options = [{ value: "x/feature-b", label: "x/feature-b" }, { value: "x/feature-a", label: "x/feature-a" }];
    expect(filterReferenceOptions(options, "feature").visible.map((option) => option.value)).toEqual(["x/feature-b", "x/feature-a"]);
    expect(filterReferenceOptions(options, "").visible).toBe(options);
  });
});
