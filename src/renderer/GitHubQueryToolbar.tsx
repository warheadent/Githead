import { ArrowDownUp, ListFilter, Loader2, RefreshCw, Search } from "lucide-react";
import { useEffect, useEffectEvent, useId, useState, type ReactNode } from "react";
import { Button, TooltipButton } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from "@/components/ui/dropdown-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";

interface Option { value: string; label: string; disabled?: boolean }
export interface GitHubQueryToolbarProps {
  view: "workflows" | "pullRequests" | "issues";
  search: string;
  preset: string;
  presets: Option[];
  sort: string;
  sortOptions: Option[];
  viewerAvailable: boolean;
  children?: ReactNode;
  status: string;
  compact?: boolean;
  activeFilterCount?: number;
  refreshDisabled?: boolean;
  refreshing?: boolean;
  onSearchChange: (value: string) => void;
  onPresetChange: (value: string) => void;
  onSortChange: (value: string) => void;
  onClear: () => void;
  onRefresh?: () => void;
}

export function GitHubQueryToolbar({ view, search, preset, presets, sort, sortOptions, viewerAvailable, children, status, compact = false, activeFilterCount = 0, refreshDisabled = false, refreshing = false, onSearchChange, onPresetChange, onSortChange, onClear, onRefresh }: GitHubQueryToolbarProps): ReactNode {
  const id = useId();
  const [draft, setDraft] = useState(search);
  useEffect(() => setDraft(search), [search]);
  // A preset replaces the whole query, also from a Clear button outside this toolbar. A search that is still
  // waiting to be sent belongs to the old query, and `search` does not change when it was never sent.
  const dropWaitingSearch = useEffectEvent(() => { if (preset !== "custom") setDraft(search); });
  useEffect(() => dropWaitingSearch(), [preset]);
  // The parent passes a new callback on each render, and that must not restart the wait.
  const sendSearch = useEffectEvent((value: string) => onSearchChange(value));
  useEffect(() => {
    if (view === "workflows" || draft === search) return;
    const timer = setTimeout(() => sendSearch(draft), 300);
    return () => clearTimeout(timer);
  }, [draft, search, view]);
  const clear = (): void => {
    setDraft("");
    onClear();
  };
  const placeholder = view === "workflows" ? "Search loaded runs" : view === "pullRequests" ? "Search open pull requests" : "Search open issues";
  const itemLabel = view === "pullRequests" ? "pull requests" : view === "issues" ? "issues" : "workflow runs";
  const displayedPlaceholder = compact ? `Search ${itemLabel}` : placeholder;
  const refreshLabel = `Refresh ${itemLabel}`;
  const presetLabel = presets.find((option) => option.value === preset)?.label ?? "Custom";

  if (compact) {
    return <div className="github-query-toolbar github-query-toolbar-compact">
      <label className="github-compact-search" htmlFor={`${id}-search`}>
        <span className="sr-only">Search</span>
        <Search aria-hidden="true" />
        <input id={`${id}-search`} type="search" value={draft} placeholder={displayedPlaceholder} onChange={(event) => { setDraft(event.target.value); if (view === "workflows") onSearchChange(event.target.value); }} />
      </label>
      <Popover>
        <PopoverTrigger asChild>
          <Button type="button" variant="ghost" className="github-filter-trigger" aria-label={`Filters, ${presetLabel}, ${activeFilterCount} active`}>
            <span className="github-filter-trigger-label">{presetLabel}</span>
            {activeFilterCount > 0 ? <span className="github-filter-count" aria-hidden="true">{activeFilterCount}</span> : null}
            <ListFilter aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="github-filter-popover" align="start">
          <div className="github-filter-popover-header">
            <div>
              <p className="font-medium">Filters</p>
              <p className="text-xs text-muted-foreground">Narrow the {view === "workflows" ? "loaded" : "open"} {itemLabel}.</p>
            </div>
            <span className="github-filter-count" aria-label={`${activeFilterCount} active filters`}>{activeFilterCount}</span>
          </div>
          <label className="github-query-field" htmlFor={`${id}-preset`}><span>Preset</span><select id={`${id}-preset`} value={preset} onChange={(event) => onPresetChange(event.target.value)}>{presets.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}</select></label>
          {children}
          {!viewerAvailable && view !== "workflows" ? <span className="github-query-help">Sign in to GitHub to use Mine presets.</span> : null}
          <Button type="button" variant="outline" className="github-clear-filters" onClick={clear}>Clear filters</Button>
        </PopoverContent>
      </Popover>
      <CompactSortMenu value={sort} options={sortOptions} onValueChange={onSortChange} />
      {onRefresh ? <TooltipButton type="button" variant="ghost" size="icon" className="github-query-refresh" disabled={refreshDisabled || refreshing} aria-label={refreshLabel} tooltip={refreshLabel} onClick={onRefresh}>
        {refreshing ? <Loader2 className="animate-spin" /> : <RefreshCw />}
      </TooltipButton> : null}
      <span className="sr-only" role="status" aria-live="polite">{status}</span>
    </div>;
  }

  return <div className="github-query-toolbar">
    <label className="github-query-field github-query-search" htmlFor={`${id}-search`}><span>Search</span><input id={`${id}-search`} type="search" value={draft} placeholder={placeholder} onChange={(event) => { setDraft(event.target.value); if (view === "workflows") onSearchChange(event.target.value); }} /></label>
    <label className="github-query-field"><span>Preset</span><select value={preset} onChange={(event) => onPresetChange(event.target.value)}>{presets.map((option) => <option key={option.value} value={option.value} disabled={option.disabled}>{option.label}</option>)}</select></label>
    {children}
    <label className="github-query-field"><span>Sort</span><select value={sort} onChange={(event) => onSortChange(event.target.value)}>{sortOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label>
    <Button type="button" variant="outline" className="github-clear-filters" onClick={clear}>Clear filters</Button>
    {!viewerAvailable && view !== "workflows" ? <span className="github-query-help">Sign in to GitHub to use Mine presets.</span> : null}
    <span className="sr-only" role="status" aria-live="polite">{status}</span>
  </div>;
}

function CompactSortMenu({ value, options, onValueChange }: { value: string; options: Option[]; onValueChange: (value: string) => void }): ReactNode {
  const selected = options.find((option) => option.value === value) ?? options[0];
  const label = `Sort: ${selected?.label ?? "Choose sorting"}`;
  return <DropdownMenu>
    <Tooltip>
      <TooltipTrigger asChild>
        <DropdownMenuTrigger asChild>
          <Button type="button" variant="ghost" size="icon" className="github-compact-sort" aria-label={label}>
            <ArrowDownUp aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
    <DropdownMenuContent align="end" className="github-sort-menu">
      <DropdownMenuRadioGroup value={value} onValueChange={onValueChange}>
        {options.map((option) => <DropdownMenuRadioItem key={option.value} value={option.value} {...(option.disabled === undefined ? {} : { disabled: option.disabled })}>{option.label}</DropdownMenuRadioItem>)}
      </DropdownMenuRadioGroup>
    </DropdownMenuContent>
  </DropdownMenu>;
}
