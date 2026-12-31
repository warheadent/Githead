import {
  Fragment,
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type ReactNode,
  type Ref,
  type UIEvent
} from "react";

export interface VirtualRowProps {
  style: CSSProperties;
  tabIndex?: number;
  "aria-posinset": number;
  "aria-setsize": number;
}

export function areVirtualRowPropsEqual(previous: VirtualRowProps, next: VirtualRowProps): boolean {
  return previous.tabIndex === next.tabIndex
    && previous["aria-posinset"] === next["aria-posinset"]
    && previous["aria-setsize"] === next["aria-setsize"]
    && previous.style.position === next.style.position
    && previous.style.top === next.style.top
    && previous.style.left === next.style.left
    && previous.style.right === next.style.right
    && previous.style.height === next.style.height;
}

interface FixedSizeVirtualListProps<T> {
  /** The list element's id, such as the target of a combobox's aria-controls. */
  id?: string | undefined;
  items: readonly T[];
  itemKey: (item: T) => string;
  rowHeight: number;
  overscan?: number;
  ariaLabel: string;
  selectedKey?: string | null | undefined;
  /**
   * False takes a selectedKey change without scrolling, for a selection that moved into this list
   * from another list in the same scroller. Keyboard navigation still reveals its row.
   */
  revealSelection?: boolean;
  className?: string;
  style?: CSSProperties | undefined;
  listRef?: Ref<HTMLDivElement> | undefined;
  multiSelectable?: boolean;
  role?: "list" | "listbox" | "tree";
  /**
   * Embeds the list in an outer scroller that it shares with other content, such as sticky group
   * headers or a second list. The list then has no scroll of its own and gets the is-embedded class,
   * so its CSS must not make it scroll. Pass null while the scroller's ref is pending. Leave the prop
   * unset for a standalone list that scrolls itself.
   */
  scrollContainer?: HTMLElement | null;
  onNavigate?: (item: T, event: KeyboardEvent<HTMLDivElement>) => void;
  onItemKeyDown?: (item: T, index: number, event: KeyboardEvent<HTMLDivElement>) => number | undefined;
  /**
   * False leaves the list out of the Tab order, for a list that a combobox input drives through
   * aria-activedescendant, so keyboard focus stays on the input.
   */
  focusable?: boolean;
  /** Called after the rendered row range [start, end) changes, such as on scroll or resize. */
  onVisibleRangeChange?: (range: Readonly<VisibleRange>) => void;
  renderOverlay?: (range: Readonly<VisibleRange>) => ReactNode;
  renderItem: (item: T, index: number, rowProps: VirtualRowProps) => ReactNode;
}

/** A rendered row range: indexes from start up to, not including, end. */
export interface VisibleRange {
  start: number;
  end: number;
}

/** The element that scrolls the rows, and the top of the first row inside its scrolled content. */
interface ScrollFrame {
  scroller: HTMLElement;
  offset: number;
}

const EMPTY_RANGE: VisibleRange = { start: 0, end: 0 };

function getVisibleRange(
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan: number
): VisibleRange {
  if (itemCount === 0) return EMPTY_RANGE;

  const firstVisible = Math.floor(Math.max(0, scrollTop) / rowHeight);
  const visibleCount = Math.max(1, Math.ceil(Math.max(0, viewportHeight) / rowHeight));
  return {
    start: Math.max(0, firstVisible - overscan),
    end: Math.min(itemCount, firstVisible + visibleCount + overscan)
  };
}

/**
 * Intersects the outer viewport with the list. A list scrolled out of view still renders a small
 * window at its nearest edge, so it keeps a tab stop.
 */
function getEmbeddedVisibleRange(
  itemCount: number,
  viewTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan: number
): VisibleRange {
  const listHeight = itemCount * rowHeight;
  const top = Math.min(Math.max(0, viewTop), Math.max(0, listHeight - rowHeight));
  const bottom = Math.min(listHeight, viewTop + viewportHeight);
  return getVisibleRange(itemCount, top, bottom - top, rowHeight, overscan);
}

function computeVisibleRange(
  embedded: boolean,
  itemCount: number,
  scrollTop: number,
  viewportHeight: number,
  rowHeight: number,
  overscan: number
): VisibleRange {
  return embedded
    ? getEmbeddedVisibleRange(itemCount, scrollTop, viewportHeight, rowHeight, overscan)
    : getVisibleRange(itemCount, scrollTop, viewportHeight, rowHeight, overscan);
}

/**
 * Measures the spacer rather than the list root, so the root's padding is not counted as rows.
 * A container without a layout box, such as a hidden tab, keeps the last known offset.
 *
 * Client rects include CSS transforms, such as a popover's zoom-in animation, while scrollTop does not, so the rect
 * distance is divided by the spacer's vertical scale. The scale comes from the spacer because its layout height is
 * exactly `spacerHeight` (rows × row height). A ratio against offsetHeight would compare a fractional rect with an
 * integer-rounded height, and that small error grows with the scroll distance.
 */
function getSpacerOffset(container: HTMLElement, spacer: HTMLElement, spacerHeight: number, lastOffset: number): number {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.width === 0 && containerRect.height === 0) return lastOffset;
  const spacerRect = spacer.getBoundingClientRect();
  const scale = spacerHeight > 0 && spacerRect.height > 0 ? spacerRect.height / spacerHeight : 1;
  return (spacerRect.top - containerRect.top) / scale - container.clientTop + container.scrollTop;
}

function getScrollPaddingTop(container: HTMLElement): number {
  const value = Number.parseFloat(window.getComputedStyle(container).scrollPaddingTop);
  return Number.isFinite(value) ? value : 0;
}

/** Scrolls the least distance that shows the row below the scroll padding, such as a sticky header. */
function revealRow(frame: Readonly<ScrollFrame>, index: number, rowHeight: number, scrollPaddingTop: number): void {
  const { scroller, offset } = frame;
  const rowTop = offset + index * rowHeight;
  const rowBottom = rowTop + rowHeight;
  if (rowTop < scroller.scrollTop + scrollPaddingTop) scroller.scrollTop = Math.max(0, rowTop - scrollPaddingTop);
  else if (rowBottom > scroller.scrollTop + scroller.clientHeight) {
    scroller.scrollTop = Math.max(0, rowBottom - scroller.clientHeight);
  }
}

export function FixedSizeVirtualList<T>({
  id,
  items,
  itemKey,
  rowHeight,
  overscan = 4,
  ariaLabel,
  selectedKey,
  revealSelection = true,
  className,
  style,
  listRef,
  multiSelectable = true,
  role = "listbox",
  scrollContainer,
  onNavigate,
  onItemKeyDown,
  focusable = true,
  onVisibleRangeChange,
  renderOverlay,
  renderItem
}: FixedSizeVirtualListProps<T>): ReactNode {
  const scrollerRef = useRef<HTMLDivElement>(null);
  const setScrollerRef = useCallback((node: HTMLDivElement | null) => {
    scrollerRef.current = node;
    if (typeof listRef === "function") listRef(node);
    else if (listRef) listRef.current = node;
  }, [listRef]);
  const spacerRef = useRef<HTMLDivElement>(null);
  const embeddedOffsetRef = useRef(0);
  const previousSelectedKeyRef = useRef<string | null | undefined>(undefined);
  const previousRowHeightRef = useRef(rowHeight);
  // The browser clamps scrollTop as soon as the rows shrink, so a row height change reads the last scroll from here.
  const lastScrollTopRef = useRef(0);
  const embedded = scrollContainer !== undefined;
  const boundedOverscan = Math.max(0, overscan);
  const [visibleRange, setVisibleRange] = useState<VisibleRange>(() =>
    computeVisibleRange(embedded, items.length, 0, 0, rowHeight, boundedOverscan)
  );
  const visibleRangeRef = useRef<VisibleRange>(visibleRange);
  const [focusedKey, setFocusedKey] = useState<string | null>(null);
  /** The item that takes focus when its row mounts. A key, because an index can move to another item first. */
  const pendingFocusKeyRef = useRef<string | null>(null);
  const hasOnNavigate = Boolean(onNavigate);

  const updateVisibleRange = useCallback((nextRange: VisibleRange) => {
    const current = visibleRangeRef.current;
    if (current.start === nextRange.start && current.end === nextRange.end) return;
    visibleRangeRef.current = nextRange;
    setVisibleRange(nextRange);
  }, []);

  const getScrollFrame = useCallback((refreshEmbeddedOffset = true): ScrollFrame | null => {
    const spacer = spacerRef.current;
    if (scrollContainer === undefined) {
      const scroller = scrollerRef.current;
      if (!scroller) return null;
      const offset = spacer ? getSpacerOffset(scroller, spacer, items.length * rowHeight, 0) : 0;
      return { scroller, offset };
    }
    if (!scrollContainer || !spacer) return null;
    if (refreshEmbeddedOffset) {
      embeddedOffsetRef.current = getSpacerOffset(scrollContainer, spacer, items.length * rowHeight, embeddedOffsetRef.current);
    }
    return { scroller: scrollContainer, offset: embeddedOffsetRef.current };
  }, [items.length, rowHeight, scrollContainer]);

  const syncScrollState = useCallback((frame: Readonly<ScrollFrame>) => {
    updateVisibleRange(computeVisibleRange(
      embedded,
      items.length,
      frame.scroller.scrollTop - frame.offset,
      frame.scroller.clientHeight,
      rowHeight,
      boundedOverscan
    ));
  }, [boundedOverscan, embedded, items.length, rowHeight, updateVisibleRange]);

  const getScrollPadding = useCallback(
    (frame: Readonly<ScrollFrame>) => scrollContainer ? getScrollPaddingTop(frame.scroller) : 0,
    [scrollContainer]
  );

  /** Moves focus to the list before the browser drops it with an unmounted row. */
  const keepFocusInList = useCallback((nextRange: Readonly<VisibleRange>) => {
    const list = scrollerRef.current;
    const activeElement = document.activeElement;
    if (!list || !(activeElement instanceof HTMLElement) || !list.contains(activeElement)) return;
    if (!activeElement.matches('[role="option"], [role="treeitem"]')) return;
    const activeIndex = Number(activeElement.dataset.virtualIndex);
    if (Number.isFinite(activeIndex) && (activeIndex < nextRange.start || activeIndex >= nextRange.end)) {
      list.focus({ preventScroll: true });
    }
  }, []);

  const syncStandaloneViewport = useEffectEvent(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const offset = spacerRef.current ? getSpacerOffset(scroller, spacerRef.current, items.length * rowHeight, 0) : 0;
    embeddedOffsetRef.current = offset;
    const nextRange = getVisibleRange(
      items.length,
      scroller.scrollTop - offset,
      scroller.clientHeight,
      rowHeight,
      boundedOverscan
    );
    keepFocusInList(nextRange);
    updateVisibleRange(nextRange);
  });

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (embedded || !scroller) return;
    const handleResize = (): void => syncStandaloneViewport();

    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(handleResize);
      observer.observe(scroller);
      return () => observer.disconnect();
    }

    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [embedded]);

  const syncEmbeddedViewport = useEffectEvent((refreshOffset: boolean) => {
    const frame = getScrollFrame(refreshOffset);
    if (!frame) return;
    const nextRange = getEmbeddedVisibleRange(
      items.length,
      frame.scroller.scrollTop - frame.offset,
      frame.scroller.clientHeight,
      rowHeight,
      boundedOverscan
    );
    keepFocusInList(nextRange);
    updateVisibleRange(nextRange);
  });

  /** Keeps the top row in place when the rows change height, and a selected row that was in view stays in view. */
  const keepPlaceOnRowHeightChange = useEffectEvent((frame: Readonly<ScrollFrame>, previousRowHeight: number) => {
    const { scroller, offset } = frame;
    const previousTop = lastScrollTopRef.current;
    scroller.scrollTop = Math.max(0, offset + (previousTop - offset) * (rowHeight / previousRowHeight));
    const selectedIndex = selectedKey ? items.findIndex((item) => itemKey(item) === selectedKey) : -1;
    if (selectedIndex !== -1) {
      const previousCenter = offset + (selectedIndex + 0.5) * previousRowHeight;
      if (previousCenter >= previousTop && previousCenter <= previousTop + scroller.clientHeight) {
        revealRow(frame, selectedIndex, rowHeight, 0);
      }
    }
    lastScrollTopRef.current = scroller.scrollTop;
  });

  useLayoutEffect(() => {
    if (!embedded) {
      const scroller = scrollerRef.current;
      if (!scroller) return;
      const offset = spacerRef.current ? getSpacerOffset(scroller, spacerRef.current, items.length * rowHeight, 0) : 0;
      embeddedOffsetRef.current = offset;
      const previousRowHeight = previousRowHeightRef.current;
      previousRowHeightRef.current = rowHeight;
      if (previousRowHeight !== rowHeight) keepPlaceOnRowHeightChange({ scroller, offset }, previousRowHeight);
      const paddingBottom = Number.parseFloat(window.getComputedStyle(scroller).paddingBottom);
      const bottomInset = Number.isFinite(paddingBottom) ? paddingBottom : 0;
      const maxScrollTop = Math.max(0, offset + items.length * rowHeight + bottomInset - scroller.clientHeight);
      if (scroller.scrollTop > maxScrollTop) {
        scroller.scrollTop = maxScrollTop;
      }
      updateVisibleRange(
        getVisibleRange(items.length, scroller.scrollTop - offset, scroller.clientHeight, rowHeight, boundedOverscan)
      );
      return;
    }

    const frame = getScrollFrame(true);
    if (!frame) {
      updateVisibleRange(getEmbeddedVisibleRange(items.length, 0, 0, rowHeight, boundedOverscan));
      return;
    }
    syncScrollState(frame);
  }, [boundedOverscan, embedded, getScrollFrame, items.length, rowHeight, scrollContainer, syncScrollState, updateVisibleRange]);

  useEffect(() => {
    if (!scrollContainer) return;
    const container = scrollContainer;
    const handleScrollChange = (): void => syncEmbeddedViewport(false);
    const handleLayoutChange = (): void => syncEmbeddedViewport(true);
    container.addEventListener("scroll", handleScrollChange, { passive: true });

    if (typeof ResizeObserver !== "function") {
      window.addEventListener("resize", handleLayoutChange);
      return () => {
        container.removeEventListener("scroll", handleScrollChange);
        window.removeEventListener("resize", handleLayoutChange);
      };
    }

    // Content above the list, such as a sibling list that grows or a banner inserted later,
    // moves it without a scroll event.
    const observer = new ResizeObserver(handleLayoutChange);
    const observedChildren = new Set<Element>();
    const syncObservedChildren = (): void => {
      const currentChildren = new Set(Array.from(container.children));
      for (const child of observedChildren) {
        if (!currentChildren.has(child)) {
          observer.unobserve(child);
          observedChildren.delete(child);
        }
      }
      for (const child of currentChildren) {
        if (!observedChildren.has(child)) {
          observer.observe(child);
          observedChildren.add(child);
        }
      }
    };
    observer.observe(container);
    syncObservedChildren();
    let mutationObserver: MutationObserver | null = null;
    if (typeof MutationObserver === "function") {
      mutationObserver = new MutationObserver(() => {
        syncObservedChildren();
        handleLayoutChange();
      });
      mutationObserver.observe(container, { childList: true });
    }
    return () => {
      container.removeEventListener("scroll", handleScrollChange);
      mutationObserver?.disconnect();
      observer.disconnect();
    };
  }, [scrollContainer]);

  const findIndexByKey = useMemo(() => {
    let indexByKey: Map<string, number> | null = null;
    return (key: string | null | undefined): number => {
      if (!key) return -1;
      if (indexByKey === null) {
        indexByKey = new Map<string, number>();
        for (let index = 0; index < items.length; index += 1) {
          const currentKey = itemKey(items[index]!);
          if (!indexByKey.has(currentKey)) indexByKey.set(currentKey, index);
        }
      }
      return indexByKey.get(key) ?? -1;
    };
  }, [itemKey, items]);

  // A selection is revealed once, when it is made. One without a row yet, such as a parent commit opened from the
  // details card, is deliberately not revealed later: the list would jump while the user scrolls to load more rows.
  useLayoutEffect(() => {
    if (!selectedKey || selectedKey === previousSelectedKeyRef.current || !revealSelection) {
      previousSelectedKeyRef.current = selectedKey;
      return;
    }

    const frame = getScrollFrame(true);
    // An embedded list reveals the selection once its scroller is available.
    if (!frame) return;
    previousSelectedKeyRef.current = selectedKey;
    const index = findIndexByKey(selectedKey);
    if (index === -1) return;
    revealRow(frame, index, rowHeight, getScrollPadding(frame));
    syncScrollState(frame);
  }, [findIndexByKey, getScrollFrame, getScrollPadding, revealSelection, rowHeight, selectedKey, syncScrollState]);

  const range = useMemo<VisibleRange>(() => {
    if (items.length === 0) return EMPTY_RANGE;
    const start = Math.min(visibleRange.start, items.length);
    const end = Math.min(visibleRange.end, items.length);
    return start === visibleRange.start && end === visibleRange.end ? visibleRange : { start, end };
  }, [items.length, visibleRange]);
  const visibleItems = useMemo(() => items.slice(range.start, range.end), [items, range.end, range.start]);
  const notifyVisibleRange = useEffectEvent((nextRange: Readonly<VisibleRange>) => onVisibleRangeChange?.(nextRange));
  useEffect(() => notifyVisibleRange(range), [range]);
  const targetFocusKey = focusedKey ?? selectedKey ?? null;
  const focusIndex = useMemo(
    () => (hasOnNavigate ? findIndexByKey(targetFocusKey) : -1),
    [findIndexByKey, hasOnNavigate, targetFocusKey]
  );
  const tabStopIndex = focusIndex >= range.start && focusIndex < range.end ? focusIndex : range.start;

  useLayoutEffect(() => {
    const key = pendingFocusKeyRef.current;
    if (key === null) return;
    const index = findIndexByKey(key);
    const row = scrollerRef.current?.querySelector<HTMLElement>(`[data-virtual-index="${index}"]`);
    if (row || index === -1) pendingFocusKeyRef.current = null;
    row?.focus({ preventScroll: true });
  });

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!onNavigate || event.defaultPrevented || items.length === 0) return;
    const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>("[data-virtual-index]") : null;
    const index = row ? Number(row.dataset.virtualIndex) : Math.max(0, focusIndex);
    const item = items[index];
    if (item === undefined) return;
    let nextIndex = onItemKeyDown?.(item, index, event);
    if (nextIndex === undefined && !event.defaultPrevented) {
      if (event.key === "ArrowDown") nextIndex = Math.min(items.length - 1, index + 1);
      else if (event.key === "ArrowUp") nextIndex = Math.max(0, index - 1);
      else if (event.key === "Home") nextIndex = 0;
      else if (event.key === "End") nextIndex = items.length - 1;
    }
    const nextItem = nextIndex === undefined ? undefined : items[nextIndex];
    if (nextIndex === undefined || nextItem === undefined) return;
    event.preventDefault();
    const frame = getScrollFrame(true);
    if (!frame) return;
    revealRow(frame, nextIndex, rowHeight, getScrollPadding(frame));
    const nextKey = itemKey(nextItem);
    pendingFocusKeyRef.current = nextKey;
    syncScrollState(frame);
    setFocusedKey(nextKey);
    onNavigate(nextItem, event);
    // A boundary key can keep both state values unchanged.
    const mountedRow = scrollerRef.current?.querySelector<HTMLElement>(`[data-virtual-index="${nextIndex}"]`);
    if (mountedRow) {
      pendingFocusKeyRef.current = null;
      mountedRow.focus({ preventScroll: true });
    }
  };

  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    const scroller = event.currentTarget;
    lastScrollTopRef.current = scroller.scrollTop;
    const nextRange = getVisibleRange(
      items.length,
      scroller.scrollTop - embeddedOffsetRef.current,
      scroller.clientHeight,
      rowHeight,
      boundedOverscan
    );
    keepFocusInList(nextRange);
    updateVisibleRange(nextRange);
  };

  return (
    <div
      ref={setScrollerRef}
      id={id}
      className={embedded ? (className ? `${className} is-embedded` : "is-embedded") : className}
      style={style}
      role={role}
      aria-label={ariaLabel}
      aria-multiselectable={role === "list" ? undefined : multiSelectable}
      tabIndex={!focusable || (onNavigate && items.length > 0) ? -1 : 0}
      onKeyDown={handleKeyDown}
      onFocusCapture={onNavigate ? (event) => {
        const row = event.target.closest<HTMLElement>("[data-virtual-index]");
        const item = row ? items[Number(row.dataset.virtualIndex)] : undefined;
        if (item !== undefined) setFocusedKey(itemKey(item));
      } : undefined}
      onScroll={embedded ? undefined : handleScroll}
    >
      <div ref={spacerRef} className="virtual-list-spacer" style={{ height: `${items.length * rowHeight}px` }}>
        {renderOverlay?.(range)}
        {visibleItems.map((item, offset) => {
          const index = range.start + offset;
          return <Fragment key={itemKey(item)}>{renderItem(item, index, {
            ...(onNavigate ? { tabIndex: index === tabStopIndex ? 0 : -1 } : {}),
            style: {
              position: "absolute",
              top: `${index * rowHeight}px`,
              left: 0,
              right: 0,
              height: `${rowHeight}px`
            },
            "aria-posinset": index + 1,
            "aria-setsize": items.length
          })}</Fragment>;
        })}
      </div>
    </div>
  );
}
