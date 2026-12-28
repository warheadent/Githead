// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { GitHubQueryToolbar } from "./GitHubQueryToolbar";

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe("GitHubQueryToolbar", () => {
  it("debounces server search", () => {
    vi.useFakeTimers();
    const onSearchChange = vi.fn();
    render(<GitHubQueryToolbar view="pullRequests" search="" preset="all" presets={[{ value: "all", label: "All open" }]} sort="updated-desc" sortOptions={[{ value: "updated-desc", label: "Recently updated" }]} viewerAvailable status="" onSearchChange={onSearchChange} onPresetChange={vi.fn()} onSortChange={vi.fn()} onClear={vi.fn()} />);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "fix" } });
    expect(onSearchChange).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(300));
    expect(onSearchChange).toHaveBeenCalledWith("fix");
  });

  it("does not submit an unchanged search when callback identity changes", () => {
    vi.useFakeTimers();
    const firstSearchChange = vi.fn();
    const nextSearchChange = vi.fn();
    const props: React.ComponentProps<typeof GitHubQueryToolbar> = {
      view: "pullRequests",
      search: "",
      preset: "all",
      presets: [{ value: "all", label: "All open" }],
      sort: "updated-desc",
      sortOptions: [{ value: "updated-desc", label: "Recently updated" }],
      viewerAvailable: true,
      status: "",
      onSearchChange: firstSearchChange,
      onPresetChange: vi.fn(),
      onSortChange: vi.fn(),
      onClear: vi.fn()
    };
    const { rerender } = render(<GitHubQueryToolbar {...props} />);
    rerender(<GitHubQueryToolbar {...props} preset="drafts" onSearchChange={nextSearchChange} />);

    act(() => vi.advanceTimersByTime(300));

    expect(firstSearchChange).not.toHaveBeenCalled();
    expect(nextSearchChange).not.toHaveBeenCalled();
  });

  it("uses the themed menu for compact sorting", async () => {
    const user = userEvent.setup();
    const onSortChange = vi.fn();
    render(<TooltipProvider><GitHubQueryToolbar compact view="pullRequests" search="" preset="all" presets={[{ value: "all", label: "All open" }]} sort="updated-desc" sortOptions={[{ value: "updated-desc", label: "Recently updated" }, { value: "created-desc", label: "Newest" }]} viewerAvailable status="" onSearchChange={vi.fn()} onPresetChange={vi.fn()} onSortChange={onSortChange} onClear={vi.fn()} /></TooltipProvider>);

    await user.click(screen.getByRole("button", { name: "Sort: Recently updated" }));
    await user.click(screen.getByRole("menuitemradio", { name: "Newest" }));

    expect(onSortChange).toHaveBeenCalledWith("created-desc");
  });

  it("applies compact workflow search immediately and exposes a specific refresh label", async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    const onRefresh = vi.fn();
    render(<TooltipProvider><GitHubQueryToolbar compact view="workflows" search="" preset="all" presets={[{ value: "all", label: "All runs" }]} sort="desc" sortOptions={[{ value: "desc", label: "Newest" }]} viewerAvailable status="" onSearchChange={onSearchChange} onPresetChange={vi.fn()} onSortChange={vi.fn()} onClear={vi.fn()} onRefresh={onRefresh} /></TooltipProvider>);

    await user.type(screen.getByRole("searchbox", { name: "Search" }), "linux");
    expect(onSearchChange).toHaveBeenLastCalledWith("linux");
    await user.click(screen.getByRole("button", { name: "Refresh workflow runs" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  it("keeps advanced pull-request filters in a compact popover", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const onRefresh = vi.fn();
    render(<TooltipProvider><GitHubQueryToolbar compact activeFilterCount={2} view="pullRequests" search="" preset="drafts" presets={[{ value: "all", label: "All open" }, { value: "drafts", label: "Drafts" }]} sort="updated-desc" sortOptions={[{ value: "updated-desc", label: "Recently updated" }]} viewerAvailable status="3 matching" onSearchChange={vi.fn()} onPresetChange={vi.fn()} onSortChange={vi.fn()} onClear={onClear} onRefresh={onRefresh}><label>Label<input /></label></GitHubQueryToolbar></TooltipProvider>);

    const filters = screen.getByRole("button", { name: "Filters, Drafts, 2 active" });
    expect(filters.textContent).toContain("Drafts");
    expect(screen.queryByLabelText("Preset")).toBeNull();
    await user.click(filters);
    expect(screen.getByLabelText("Preset")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(onClear).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Refresh pull requests" }));
    expect(onRefresh).toHaveBeenCalledOnce();
  });

  describe("with a search that is still waiting", () => {
    function setup(preset = "custom") {
      vi.useFakeTimers();
      const onSearchChange = vi.fn();
      const props: React.ComponentProps<typeof GitHubQueryToolbar> = {
        view: "pullRequests", search: "", preset, presets: [{ value: "all", label: "All open" }, { value: "custom", label: "Custom" }],
        sort: "updated-desc", sortOptions: [{ value: "updated-desc", label: "Recently updated" }], viewerAvailable: true, status: "",
        onSearchChange, onPresetChange: vi.fn(), onSortChange: vi.fn(), onClear: vi.fn()
      };
      const view = render(<GitHubQueryToolbar {...props} />);
      fireEvent.change(screen.getByLabelText("Search"), { target: { value: "fix" } });
      return { props, onSearchChange, rerender: (next: Partial<typeof props>) => view.rerender(<GitHubQueryToolbar {...props} {...next} />) };
    }

    it("drops the search when the user clears the filters", () => {
      const { onSearchChange } = setup();
      fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByLabelText<HTMLInputElement>("Search").value).toBe("");
      expect(onSearchChange).not.toHaveBeenCalled();
    });

    it("drops the search when a button outside the toolbar clears the filters", () => {
      const { onSearchChange, rerender } = setup();
      rerender({ preset: "all" });
      act(() => vi.advanceTimersByTime(300));
      expect(screen.getByLabelText<HTMLInputElement>("Search").value).toBe("");
      expect(onSearchChange).not.toHaveBeenCalled();
    });

    it("keeps waiting for the rest of the delay when the parent renders a new callback", () => {
      const { onSearchChange, rerender } = setup("all");
      act(() => vi.advanceTimersByTime(200));
      const nextSearchChange = vi.fn();
      rerender({ onSearchChange: nextSearchChange });
      act(() => vi.advanceTimersByTime(100));
      expect(nextSearchChange).toHaveBeenCalledExactlyOnceWith("fix");
      expect(onSearchChange).not.toHaveBeenCalled();
    });

    it("keeps the search when another filter changes", () => {
      const { onSearchChange, rerender } = setup("all");
      rerender({ preset: "custom" });
      act(() => vi.advanceTimersByTime(300));
      expect(onSearchChange).toHaveBeenCalledExactlyOnceWith("fix");
    });
  });
});
