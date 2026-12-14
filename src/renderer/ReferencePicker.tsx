import { memo, useCallback, useId, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Check, ChevronDown, Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { areVirtualRowPropsEqual, FixedSizeVirtualList, type VisibleRange, type VirtualRowProps } from "./FixedSizeVirtualList";
import { rankMatches, scoreReferenceMatch } from "./referenceMatch";

/** Height of every list row, option or group heading. It matches the .reference-picker-row CSS. */
export const REFERENCE_PICKER_ROW_HEIGHT = 34;

export interface ReferencePickerOption {
  value: string;
  label: string;
  detail?: string;
  group?: string;
  icon?: ReactNode;
}

export interface ReferencePickerAction {
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
}

/** A virtual list row: a group heading or an option with its index among the options. */
type ReferencePickerRowItem =
  | { kind: "group"; key: string; label: string }
  | { kind: "option"; key: string; option: ReferencePickerOption; optionIndex: number };

export function ReferencePicker({
  id,
  value,
  options,
  actions = [],
  disabled = false,
  ariaLabel,
  placeholder = "Select a reference",
  searchPlaceholder = "Search references...",
  emptyMessage = "No references found.",
  triggerIcon,
  displayValue,
  customValueLabel,
  compact = false,
  className,
  onValueChange
}: {
  id?: string;
  value: string;
  options: readonly ReferencePickerOption[];
  actions?: readonly ReferencePickerAction[];
  disabled?: boolean;
  ariaLabel: string;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyMessage?: string;
  triggerIcon?: ReactNode;
  displayValue?: string;
  customValueLabel?: (query: string) => string;
  compact?: boolean;
  className?: string;
  onValueChange: (value: string) => void;
}): ReactNode {
  const generatedId = useId();
  const listId = `${generatedId}-list`;
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [actionsHovered, setActionsHovered] = useState(false);
  const selected = options.find((option) => option.value === value) ?? null;
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredOptions = useMemo(() => filterReferenceOptions(options, normalizedQuery), [normalizedQuery, options]);
  const { rows, rowIndexByOption } = useMemo(() => buildRows(filteredOptions), [filteredOptions]);
  // The rows the virtual list has mounted; null until it first reports them.
  const [renderedRange, setRenderedRange] = useState<VisibleRange | null>(null);
  const trimmedQuery = query.trim();
  const showCustomValue = Boolean(
    customValueLabel &&
    trimmedQuery &&
    !options.some((option) => option.value.toLocaleLowerCase() === trimmedQuery.toLocaleLowerCase())
  );
  // Options can shrink while the picker is open, so the stored index is clamped to the current list.
  const resolvedActiveIndex = Math.min(activeIndex, Math.max(0, filteredOptions.length - 1));
  const activeOption = filteredOptions[resolvedActiveIndex] ?? null;
  // A wheel scroll can unmount the active row; aria-activedescendant must not point at a missing element.
  const activeRowIndex = activeOption ? rowIndexByOption[resolvedActiveIndex] ?? -1 : -1;
  const activeRowRendered = activeRowIndex >= 0
    && (!renderedRange || (activeRowIndex >= renderedRange.start && activeRowIndex < renderedRange.end));

  const close = useCallback((): void => {
    setOpen(false);
    setQuery("");
    setActiveIndex(0);
    setActionsHovered(false);
  }, []);

  // Stable across hover and typing so memoized rows re-render only when their own props change.
  const choose = useCallback((option: ReferencePickerOption): void => {
    if (option.value !== value) onValueChange(option.value);
    close();
  }, [close, onValueChange, value]);

  const hover = useCallback((index: number): void => {
    setActionsHovered(false);
    setActiveIndex(index);
  }, []);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredOptions.length === 0) return;
      const delta = event.key === "ArrowDown" ? 1 : -1;
      setActionsHovered(false);
      setActiveIndex((resolvedActiveIndex + delta + filteredOptions.length) % filteredOptions.length);
      return;
    }
    if (event.key === "Enter") {
      if (activeOption) {
        event.preventDefault();
        choose(activeOption);
      } else if (showCustomValue) {
        event.preventDefault();
        onValueChange(trimmedQuery);
        close();
      }
    }
  };

  const renderRow = (row: ReferencePickerRowItem, _index: number, rowProps: VirtualRowProps): ReactNode => (
    row.kind === "group" ? (
      <p className="reference-picker-row reference-picker-group" role="presentation" style={rowProps.style}>{row.label}</p>
    ) : (
      <ReferencePickerRow
        id={`${listId}-${row.optionIndex}`}
        option={row.option}
        index={row.optionIndex}
        setSize={filteredOptions.length}
        selected={row.option.value === value}
        active={!actionsHovered && row.optionIndex === resolvedActiveIndex}
        rowProps={rowProps}
        onHover={hover}
        onChoose={choose}
      />
    )
  );

  return (
    <Popover open={open} onOpenChange={(nextOpen) => {
      setOpen(nextOpen);
      setQuery("");
      setActionsHovered(false);
      // Open on the selected option so a value far down a long list is revealed and highlighted.
      setActiveIndex(nextOpen ? Math.max(0, options.findIndex((option) => option.value === value)) : 0);
    }}>
      <PopoverTrigger asChild>
        <Button
          id={id}
          type="button"
          variant={compact ? "ghost" : "outline"}
          size={compact ? "sm" : "default"}
          className={cn("reference-picker-trigger", compact && "is-compact", className)}
          disabled={disabled}
          aria-label={ariaLabel}
          aria-haspopup="listbox"
        >
          {triggerIcon}
          <span className="reference-picker-trigger-label">{selected?.label ?? displayValue ?? placeholder}</span>
          <ChevronDown className="reference-picker-chevron" />
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        className="reference-picker-content"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
        }}
      >
        <div className="reference-picker-search">
          <Search aria-hidden="true" />
          <Input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-label={searchPlaceholder}
            aria-controls={listId}
            aria-expanded={open}
            aria-activedescendant={activeRowRendered ? `${listId}-${resolvedActiveIndex}` : undefined}
            autoComplete="off"
            placeholder={searchPlaceholder}
            value={query}
            onChange={(event) => {
              setQuery(event.currentTarget.value);
              setActiveIndex(0);
              if (listRef.current) listRef.current.scrollTop = 0;
            }}
            onKeyDown={handleSearchKeyDown}
          />
        </div>
        <FixedSizeVirtualList
          id={listId}
          className={cn("reference-picker-list", rows.length === 0 && "is-empty")}
          listRef={listRef}
          items={rows}
          itemKey={getRowKey}
          rowHeight={REFERENCE_PICKER_ROW_HEIGHT}
          overscan={6}
          ariaLabel={ariaLabel}
          multiSelectable={false}
          // Keyboard focus stays in the search field, which drives the list through aria-activedescendant.
          focusable={false}
          onVisibleRangeChange={setRenderedRange}
          selectedKey={activeOption ? getOptionRowKey(activeOption) : null}
          renderItem={renderRow}
        />
        {filteredOptions.length === 0 && !showCustomValue ? <p className="reference-picker-empty">{emptyMessage}</p> : null}
        {showCustomValue ? (
          <div className="reference-picker-custom">
            <button type="button" className={cn("reference-picker-option", filteredOptions.length === 0 && "is-active")} onClick={() => { onValueChange(trimmedQuery); close(); }}>
              <span className="reference-picker-option-label">{customValueLabel?.(trimmedQuery)}</span>
            </button>
          </div>
        ) : null}
        {actions.length ? (
          <div
            className="reference-picker-actions"
            onMouseEnter={() => setActionsHovered(true)}
            onMouseLeave={() => setActionsHovered(false)}
          >
            {actions.map((action) => (
              <button key={action.label} type="button" onClick={() => { close(); action.onSelect(); }}>
                {action.icon}
                {action.label}
              </button>
            ))}
          </div>
        ) : null}
      </PopoverContent>
    </Popover>
  );
}

interface ReferencePickerRowProps {
  id: string;
  option: ReferencePickerOption;
  index: number;
  setSize: number;
  selected: boolean;
  active: boolean;
  rowProps: VirtualRowProps;
  onHover: (index: number) => void;
  onChoose: (option: ReferencePickerOption) => void;
}

function areRowPropsEqual(previous: ReferencePickerRowProps, next: ReferencePickerRowProps): boolean {
  return previous.id === next.id
    && previous.option === next.option
    && previous.index === next.index
    && previous.setSize === next.setSize
    && previous.selected === next.selected
    && previous.active === next.active
    && previous.onHover === next.onHover
    && previous.onChoose === next.onChoose
    && areVirtualRowPropsEqual(previous.rowProps, next.rowProps);
}

/** Memoized so moving the highlight re-renders only the rows that gain or lose it. */
const ReferencePickerRow = memo(function ReferencePickerRow({
  id,
  option,
  index,
  setSize,
  selected,
  active,
  rowProps,
  onHover,
  onChoose
}: ReferencePickerRowProps): ReactNode {
  return (
    <button
      id={id}
      type="button"
      role="option"
      aria-selected={selected}
      // Group headings share the virtual list, so position and size count options only.
      aria-posinset={index + 1}
      aria-setsize={setSize}
      tabIndex={-1}
      style={rowProps.style}
      className={cn("reference-picker-row reference-picker-option", active && "is-active")}
      onMouseMove={() => {
        if (!active) onHover(index);
      }}
      onClick={() => onChoose(option)}
    >
      <span className="reference-picker-option-icon">{option.icon}</span>
      <span className="reference-picker-option-label">{option.label}</span>
      {option.detail ? <span className="reference-picker-option-detail">{option.detail}</span> : null}
      {selected ? <Check className="reference-picker-option-check" /> : null}
    </button>
  );
}, areRowPropsEqual);

function getOptionRowKey(option: ReferencePickerOption): string {
  return `option:${option.value}`;
}

function getRowKey(row: ReferencePickerRowItem): string {
  return row.key;
}

/** Adds a heading row wherever the group changes, and maps each option to its row. */
function buildRows(options: readonly ReferencePickerOption[]): { rows: ReferencePickerRowItem[]; rowIndexByOption: number[] } {
  const rows: ReferencePickerRowItem[] = [];
  const rowIndexByOption: number[] = [];
  let previousGroup: string | undefined;
  options.forEach((option, optionIndex) => {
    if (option.group && option.group !== previousGroup) {
      rows.push({ kind: "group", key: `group:${rows.length}:${option.group}`, label: option.group });
    }
    previousGroup = option.group;
    rowIndexByOption.push(rows.length);
    rows.push({ kind: "option", key: getOptionRowKey(option), option, optionIndex });
  });
  return { rows, rowIndexByOption };
}

/**
 * Keeps the options whose label, detail or group contains the lowercase query. While searching, matches are ranked by
 * name within their group (groups keep their first-appearance order and equal scores keep their input order), so
 * exact and prefix matches lead. Options that match only by detail or group score 0 and follow them. Nothing is
 * dropped: the list is virtualized, so every match stays reachable.
 */
export function filterReferenceOptions(
  options: readonly ReferencePickerOption[],
  normalizedQuery: string
): readonly ReferencePickerOption[] {
  if (!normalizedQuery) return options;
  const groupOrder = new Map<string | undefined, number>();
  for (const option of options) {
    if (!groupOrder.has(option.group)) groupOrder.set(option.group, groupOrder.size);
  }
  const tokens = [normalizedQuery];
  // An earlier group always outranks a later one: its weight exceeds any single-token match score.
  return rankMatches(
    options,
    (option) => `${option.label}\n${option.detail ?? ""}\n${option.group ?? ""}`.toLocaleLowerCase().includes(normalizedQuery),
    (option) => (groupOrder.size - groupOrder.get(option.group)!) * GROUP_RANK_WEIGHT
      + scoreReferenceMatch(option.label, tokens, normalizedQuery)
  );
}

/** Larger than the best single-token scoreReferenceMatch result (110 + 20). */
const GROUP_RANK_WEIGHT = 1_000;
