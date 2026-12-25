import { ArrowDown, ChevronDown, ChevronRight, Clipboard } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefCallback } from "react";
import { Button } from "@/components/ui/button";
import { formatOutcome, isActivityLogRunFailed, type ActivityLogBlock, type ActivityLogRun, type ActivityLogState } from "./activityLog";
import { formatLocaleDateTime, formatLocaleTime } from "./relativeTime";
import { usePersistentWorkspacePanelState } from "./workspacePanelState";
import { MotionPresence } from "./motion";

type LogRow = { key: string; block: ActivityLogBlock; run?: never } | { key: string; run: ActivityLogRun; block?: never };
interface PositionedRow { row: LogRow; top: number; height: number }
interface RowMeasurement { height: number; width: number; wrapped: boolean; content: unknown }

/** The run header row and the line height. Keep them equal to the CSS row heights. */
const RUN_HEADER_HEIGHT = 40;
const LINE_HEIGHT = 20;
const OVERSCAN_PX = 600;
/** The horizontal space beside the text: the stream label column, the gap and the row padding. */
const LINE_INSET = 100;
const CHARACTER_WIDTH = 7.2;

export function ActivityLogOutput({ log, wrapLines, onCopyRun, runId = null }: {
  log: ActivityLogState;
  wrapLines: boolean;
  onCopyRun: (runId: string) => void;
  /** Shows only this run's output, plus the notices, without run headers. Null shows every run. */
  runId?: string | null;
}): ReactNode {
  const outputRef = useRef<HTMLDivElement>(null);
  const [collapsed, setCollapsed] = usePersistentWorkspacePanelState<string[]>("activity-collapsed-runs", []);
  const [following, setFollowing] = usePersistentWorkspacePanelState("activity-follow-output", true);
  const followingRef = useRef(following);
  followingRef.current = following;
  const wrapLinesRef = useRef(wrapLines);
  wrapLinesRef.current = wrapLines;
  const [viewport, setViewport] = useState({ top: 0, height: 600, width: 0 });
  const [measurements, setMeasurements] = useState<Map<string, RowMeasurement>>(() => new Map());
  const programmaticScrollTop = useRef<number | null>(null);
  const previousLayout = useRef<PositionedRow[]>([]);
  const observerRef = useRef<ResizeObserver | null>(null);
  const mountedRowsRef = useRef<Set<HTMLElement>>(new Set());

  const collapsedSet = useMemo(() => new Set(collapsed), [collapsed]);

  const { rows, rowByKey } = useMemo(() => {
    const result: LogRow[] = [];
    const byKey = new Map<string, LogRow>();
    const pushRow = (row: LogRow): void => {
      result.push(row);
      byKey.set(row.key, row);
    };

    if (runId !== null) {
      for (const block of log.blocks) {
        if (block.kind === "notice") pushRow({ key: `block-${block.id}`, block });
      }
      for (const block of log.blocks) {
        if (block.kind === "output" && block.runId === runId) pushRow({ key: `block-${block.id}`, block });
      }
      return { rows: result, rowByKey: byKey };
    }

    const byRun = new Map<string, ActivityLogBlock[]>();
    for (const block of log.blocks) {
      if (block.kind === "notice") {
        pushRow({ key: `block-${block.id}`, block });
      }
      let blocks = byRun.get(block.runId);
      if (!blocks) {
        blocks = [];
        byRun.set(block.runId, blocks);
      }
      blocks.push(block);
    }
    for (const run of log.runs) {
      pushRow({ key: `run-${run.id}`, run });
      if (!collapsedSet.has(run.id)) {
        const runBlocks = byRun.get(run.id);
        if (runBlocks) {
          for (const block of runBlocks) pushRow({ key: `block-${block.id}`, block });
        }
      }
    }
    return { rows: result, rowByKey: byKey };
  }, [log.blocks, log.runs, collapsedSet, runId]);

  const rowByKeyRef = useRef(rowByKey);
  rowByKeyRef.current = rowByKey;

  const { layout, layoutByKey, totalHeight } = useMemo(() => {
    let top = 0;
    const positionedRows: PositionedRow[] = [];
    const byKey = new Map<string, PositionedRow>();
    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const measurement = measurements.get(row.key);
      const content = row.block?.html ?? row.run?.endedAt;
      const height = measurement && measurement.width === viewport.width && measurement.wrapped === wrapLines && measurement.content === content
        ? measurement.height
        : estimateHeight(row, wrapLines, viewport.width);
      const positioned: PositionedRow = { row, top, height };
      positionedRows.push(positioned);
      byKey.set(row.key, positioned);
      top += height;
    }
    return { layout: positionedRows, layoutByKey: byKey, totalHeight: top };
  }, [rows, measurements, viewport.width, wrapLines]);

  const visible = useMemo(
    () => findVisibleRows(layout, viewport.top - OVERSCAN_PX, viewport.top + viewport.height + OVERSCAN_PX),
    [layout, viewport.top, viewport.height]
  );

  const registerRowRef = useCallback<RefCallback<HTMLDivElement>>((node) => {
    if (!node) return;
    mountedRowsRef.current.add(node);
    observerRef.current?.observe(node);
    return () => {
      mountedRowsRef.current.delete(node);
      observerRef.current?.unobserve?.(node);
    };
  }, []);

  useLayoutEffect(() => {
    const output = outputRef.current;
    if (!output) return;
    const old = previousLayout.current;
    if (followingRef.current) {
      output.scrollTop = Math.max(0, totalHeight - output.clientHeight);
    } else {
      const anchor = findRowAtOffset(old, output.scrollTop);
      const next = anchor && layoutByKey.get(anchor.row.key);
      if (anchor && next) output.scrollTop += next.top - anchor.top;
    }
    programmaticScrollTop.current = output.scrollTop;
    previousLayout.current = layout;
    setViewport((current) => nextViewport(current, output, output.scrollTop));
  }, [layout, layoutByKey, totalHeight, viewport.height]);

  useLayoutEffect(() => {
    const output = outputRef.current;
    if (!output || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      const width = output.offsetWidth;
      const currentRows = rowByKeyRef.current;
      const wrapped = wrapLinesRef.current;
      setViewport((current) => nextViewport(current, output, current.top));
      setMeasurements((current) => {
        let next = current;
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.logRow;
          if (!key) continue;
          const row = currentRows.get(key);
          if (!row) continue;
          const height = entry.target.getBoundingClientRect().height;
          const content = row.block?.html ?? row.run?.endedAt;
          const previous = current.get(key);
          if (height > 0 && (previous?.height !== height || previous.width !== width || previous.wrapped !== wrapped || previous.content !== content)) {
            if (next === current) next = new Map(current);
            next.set(key, { height, width, wrapped, content });
          }
        }
        return next;
      });
    });
    observerRef.current = observer;
    observer.observe(output);
    for (const node of mountedRowsRef.current) observer.observe(node);
    return () => {
      observer.disconnect();
      observerRef.current = null;
    };
  }, []);

  useLayoutEffect(() => {
    const output = outputRef.current;
    if (!output) return;
    const width = output.offsetWidth;
    setMeasurements((current) => {
      let next = current;
      for (const node of mountedRowsRef.current) {
        const key = node.dataset.logRow;
        if (!key) continue;
        const row = rowByKey.get(key);
        if (!row) continue;
        const content = row.block?.html ?? row.run?.endedAt;
        const previous = current.get(key);
        if (previous && previous.width === width && previous.wrapped === wrapLines && previous.content === content) {
          continue;
        }
        const height = node.getBoundingClientRect().height;
        if (height > 0 && (previous?.height !== height || previous.width !== width || previous.wrapped !== wrapLines || previous.content !== content)) {
          if (next === current) next = new Map(current);
          next.set(key, { height, width, wrapped: wrapLines, content });
        }
      }
      return next;
    });
  }, [rowByKey, wrapLines, viewport.width]);

  useLayoutEffect(() => {
    setMeasurements((current) => {
      if (current.size === 0) return current;
      let pruned: Map<string, RowMeasurement> | null = null;
      for (const [key, value] of current) {
        if (!rowByKey.has(key)) {
          if (!pruned) {
            pruned = new Map();
            for (const [keptKey, keptValue] of current) {
              if (keptKey === key) break;
              pruned.set(keptKey, keptValue);
            }
          }
        } else if (pruned) {
          pruned.set(key, value);
        }
      }
      return pruned ?? current;
    });
  }, [rowByKey]);

  useLayoutEffect(() => {
    if (collapsed.length === 0) return;
    const runIds = new Set(log.runs.map((run) => run.id));
    if (collapsed.some((id) => !runIds.has(id))) setCollapsed(collapsed.filter((id) => runIds.has(id)));
  }, [log.runs, collapsed, setCollapsed]);

  const toggleRun = useCallback((id: string) => {
    // Collapsing output is an explicit reading action, so keep the selected header in place.
    setFollowing(false);
    setCollapsed((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
  }, [setCollapsed, setFollowing]);

  const latestRun = log.runs.at(-1);
  return <>
    <span className="sr-only" role="status">{latestRun ? `${latestRun.action}: ${formatOutcome(latestRun)}` : ""}</span>
    <div ref={outputRef} data-workspace-scroll-key="activity-output"
      className={`log-output activity-log-output${wrapLines ? " is-wrapped" : ""}`} role="log" aria-label="Command output" tabIndex={0}
      aria-live="off" onScroll={(event) => {
        const output = event.currentTarget;
        const focused = document.activeElement;
        const focusedRow = focused instanceof HTMLElement ? focused.closest<HTMLElement>("[data-log-row]") : null;
        const focusedKey = focusedRow?.dataset.logRow;
        const position = focusedKey ? layoutByKey.get(focusedKey) : undefined;
        if (position && (position.top + position.height < output.scrollTop - OVERSCAN_PX || position.top > output.scrollTop + output.clientHeight + OVERSCAN_PX)) output.focus({ preventScroll: true });
        setViewport((current) => current.top === output.scrollTop ? current : { ...current, top: output.scrollTop });
        if (programmaticScrollTop.current === null || Math.abs(programmaticScrollTop.current - output.scrollTop) > 1) {
          setFollowing(output.scrollHeight - output.scrollTop - output.clientHeight <= 12);
        }
        programmaticScrollTop.current = null;
      }}>
      {rows.length ? <div className="activity-log-virtual-space" role="list" style={{ height: totalHeight }}>
        {visible.map(({ row, top }) => (
          <ActivityLogVirtualRow
            key={row.key}
            rowKey={row.key}
            block={row.block}
            run={row.run}
            top={top}
            isCollapsed={row.run ? collapsedSet.has(row.run.id) : false}
            onToggleRun={toggleRun}
            onCopyRun={onCopyRun}
            rowRef={registerRowRef}
          />
        ))}
      </div> : <div className="activity-log-empty">No command output yet.</div>}
    </div>
    <MotionPresence present={!following && rows.length > 0} className="activity-log-jump" initial={false} initialY={4}><Button type="button" variant="outline" size="sm" onClick={() => {
      const output = outputRef.current;
      if (output) output.scrollTop = output.scrollHeight;
      setFollowing(true);
      setViewport((current) => {
        const top = output?.scrollTop ?? 0;
        return current.top === top ? current : { ...current, top };
      });
    }}><ArrowDown />Jump to latest</Button></MotionPresence>
  </>;
}

interface Viewport { top: number; height: number; width: number }

/**
 * Sizes the viewport by its border box. The client box loses a scrollbar's width or height when the scrollbar appears, and
 * the content decides whether it appears: keying layout on the client box let wrapped rows add a scrollbar at one width and
 * drop it at the next, re-running the layout effect until React aborted the render.
 */
function nextViewport(current: Viewport, output: HTMLElement, top: number): Viewport {
  const height = output.offsetHeight || current.height;
  const width = output.offsetWidth;
  return current.top === top && current.height === height && current.width === width ? current : { top, height, width };
}

function findVisibleRows(layout: readonly PositionedRow[], minBottom: number, maxTop: number): PositionedRow[] {
  const length = layout.length;
  if (length === 0) return [];
  let lo = 0;
  let hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const item = layout[mid]!;
    if (item.top + item.height < minBottom) lo = mid + 1;
    else hi = mid;
  }
  const start = lo;
  hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (layout[mid]!.top <= maxTop) lo = mid + 1;
    else hi = mid;
  }
  return layout.slice(start, lo);
}

function findRowAtOffset(layout: readonly PositionedRow[], offset: number): PositionedRow | undefined {
  if (layout.length === 0 || offset < 0) return undefined;
  let lo = 0;
  let hi = layout.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const item = layout[mid]!;
    if (item.top + item.height <= offset) lo = mid + 1;
    else if (item.top > offset) hi = mid - 1;
    else return item;
  }
  return undefined;
}

const ActivityLogVirtualRow = memo(function ActivityLogVirtualRow({
  rowKey,
  block,
  run,
  top,
  isCollapsed,
  onToggleRun,
  onCopyRun,
  rowRef
}: {
  rowKey: string;
  block: ActivityLogBlock | undefined;
  run: ActivityLogRun | undefined;
  top: number;
  isCollapsed: boolean;
  onToggleRun: (id: string) => void;
  onCopyRun: (runId: string) => void;
  rowRef: RefCallback<HTMLDivElement>;
}): ReactNode {
  return (
    <div ref={rowRef} data-log-row={rowKey} className="activity-log-virtual-row" style={{ top }} role="listitem">
      {run ? (
        <div className="activity-log-run-header">
          <Button variant="ghost" size="sm" aria-expanded={!isCollapsed} onClick={() => onToggleRun(run.id)}>
            {isCollapsed ? <ChevronRight /> : <ChevronDown />}
            {run.action}
          </Button>
          <time dateTime={run.startedAt} title={formatLocaleDateTime(run.startedAt)}>{formatLocaleTime(run.startedAt)}</time>
          <span className="activity-log-run-outcome" data-failed={isActivityLogRunFailed(run)}>
            {formatOutcome(run)}
          </span>
          <Button variant="ghost" size="icon-sm" aria-label={`Copy ${run.action} run`} onClick={() => onCopyRun(run.id)}><Clipboard /></Button>
        </div>
      ) : block ? (
        <ActivityLogBlockView block={block} />
      ) : null}
    </div>
  );
});

const ActivityLogBlockView = memo(function ActivityLogBlockView({ block }: { block: ActivityLogBlock }): ReactNode {
  return <div className={`activity-log-block${block.kind === "notice" ? " activity-log-notice" : ""}`} data-stream={block.stream}>
    {/* A continuation segment carries on the previous segment's stream, so it repeats no label. */}
    {block.kind === "output" ? <span className="activity-log-stream-label">
      {block.continuation ? null : block.stream === "system" ? block.rawText.trimStart().startsWith(">") ? "cmd" : "sys" : block.stream}
    </span> : null}
    <span className="activity-log-line" dangerouslySetInnerHTML={{ __html: block.html || "&nbsp;" }} />
  </div>;
});

const estimatedBlockHeights = new WeakMap<ActivityLogBlock, { width: number; wrapped: boolean; height: number }>();

function estimateHeight(row: LogRow, wrapped: boolean, width: number): number {
  if (row.run) return RUN_HEADER_HEIGHT;
  const previous = estimatedBlockHeights.get(row.block);
  if (previous && previous.width === width && previous.wrapped === wrapped) return previous.height;
  const columns = wrapped ? Math.max(20, Math.floor((width - LINE_INSET) / CHARACTER_WIDTH)) : Infinity;
  const lines = row.block.rawText.replace(/\n$/, "").split("\n");
  const height = Math.max(LINE_HEIGHT, lines.reduce((count, line) => count + Math.max(1, Math.ceil(line.length / columns)), 0) * LINE_HEIGHT);
  estimatedBlockHeights.set(row.block, { width, wrapped, height });
  return height;
}
