import { createContext, Fragment, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { GitDiffSide } from "../shared/types";
import { createHunkPatch, createSelectedLinesPatch, hasHunkPatch, isChangedLine, type DiffRow, type DiffRowGroup } from "./diffParser";
import { createDiffProcessingSession, getCachedProcessedDiff } from "./diffProcessingClient";
import { parseDiffGroups } from "./diffProcessingPlain";
import { DIFF_ROW_GUTTER_PX, planDiffRender, type DiffRenderChunk, type DiffRenderPlan } from "./diffRenderPlan";
import { canHighlightDiff, type HighlightedCode } from "./syntaxHighlighter";
import { selectionIntersectsElement, useSelectionSafeValue } from "./useSelectionSafeValue";

export interface DiffHunkAction {
  onDiscard?: ((patch: string) => void) | undefined;
  side: GitDiffSide;
  disabled: boolean;
  onApply: (patch: string) => void;
}

/** Rows that mount with the processed diff, enough to fill a tall viewport. */
const INITIAL_MOUNT_ROWS = 256;
/** Script time that one background mount step aims for, so each frame stays well under 50 ms. */
const MOUNT_STEP_TARGET_MS = 8;
const MIN_MOUNT_STEP_ROWS = 64;
const MAX_MOUNT_STEP_ROWS = 2048;

type DiffActionVerb = "Stage" | "Unstage";

/** Keeps hunk-toolbar disabled updates out of chunk props so toggling disabled skips chunk re-renders. */
const HunkActionStateContext = createContext<"enabled" | "disabled" | "selecting">("enabled");

function hasHighlightedCode(highlightedRows: readonly (readonly HighlightedCode[])[]): boolean {
  for (const groupRows of highlightedRows) {
    for (const row of groupRows) {
      if (row.kind === "highlighted") return true;
    }
  }
  return false;
}

interface MountProgress {
  plan: DiffRenderPlan | null;
  /** 1 for each chunk that renders its rows. Other chunks are sized placeholders. */
  mounted: Uint8Array;
  pending: number;
}

function createMountProgress(plan: DiffRenderPlan | null, priority: ReadonlySet<number>): MountProgress {
  if (!plan) return { plan, mounted: new Uint8Array(0), pending: 0 };
  return mountChunks({ plan, mounted: new Uint8Array(plan.chunks.length), pending: plan.chunks.length }, INITIAL_MOUNT_ROWS, priority);
}

/** Mounts the priority chunks, then the first pending chunks in display order up to the row budget. */
function mountChunks(progress: MountProgress, rowBudget: number, priority: ReadonlySet<number>): MountProgress {
  const { plan } = progress;
  if (!plan || progress.pending === 0) return progress;
  const mounted = progress.mounted.slice();
  let pending = progress.pending;
  let rows = 0;
  const mount = (index: number): void => {
    if (mounted[index] !== 0) return;
    mounted[index] = 1;
    pending -= 1;
    rows += plan.chunks[index]?.rowCount ?? 0;
  };
  for (const index of priority) {
    if (index >= 0 && index < mounted.length) mount(index);
  }
  for (let index = 0; index < mounted.length && rows < rowBudget; index += 1) mount(index);
  return { plan, mounted, pending };
}

function mountAllChunks(progress: MountProgress): MountProgress {
  return progress.pending === 0 ? progress : { plan: progress.plan, mounted: progress.mounted.slice().fill(1), pending: 0 };
}

function countMountedRows(previous: MountProgress, next: MountProgress): number {
  let rows = 0;
  next.mounted.forEach((value, index) => {
    if (value !== 0 && previous.mounted[index] === 0) rows += next.plan?.chunks[index]?.rowCount ?? 0;
  });
  return rows;
}

/** Runs the callback after the next frame is presented, so each mount step gets its own frame. */
function scheduleAfterNextFrame(callback: () => void): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  if (typeof requestAnimationFrame !== "function") {
    timer = setTimeout(callback, 16);
    return () => clearTimeout(timer!);
  }
  const frame = requestAnimationFrame(() => {
    timer = setTimeout(callback, 0);
  });
  return () => {
    cancelAnimationFrame(frame);
    if (timer !== null) clearTimeout(timer);
  };
}

function findScrollContainer(element: HTMLElement): HTMLElement | null {
  const view = element.ownerDocument.defaultView;
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = view?.getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "overlay") return parent;
  }
  return null;
}

/**
 * Renders a text diff in chunks of rows. The first rows mount with the processed diff and the rest
 * mount over the following frames, nearest the viewport first, so no frame pays for the whole diff.
 * Every chunk ends up in the DOM, which keeps text selection, copy, and find across the whole diff.
 * Off-screen chunks use content-visibility, so the browser skips their layout and paint.
 */
export const DiffRows = memo(function DiffRows({
  filePath,
  text,
  truncated,
  hunkAction,
  groups: parsedGroups
}: {
  filePath: string;
  text: string;
  truncated: boolean;
  hunkAction?: DiffHunkAction | undefined;
  groups?: DiffRowGroup[] | undefined;
}): ReactNode {
  const [discardTarget, setDiscardTarget] = useState<{ patch: string; filePath: string; text: string } | null>(null);
  const discardTargetCurrent = discardTarget?.filePath === filePath && discardTarget.text === text;
  const sessionRef = useRef<ReturnType<typeof createDiffProcessingSession> | null>(null);
  const {
    value: highlightedValue,
    requestValue: requestHighlightedValue,
    rootRef,
    onPointerDownCapture
  } = useSelectionSafeValue<{
    filePath: string;
    text: string;
    truncated: boolean;
    highlightedRows: HighlightedCode[][];
  } | null>(null);

  const fallbackGroups = useMemo(
    () => parsedGroups ? null : parseDiffGroups({ filePath, text, truncated }),
    [filePath, parsedGroups, text, truncated]
  );
  const groups = parsedGroups ?? fallbackGroups!;
  const plan = useMemo(() => planDiffRender(groups), [groups]);

  const needsHighlighting = canHighlightDiff(filePath);
  // Read the cache at most once per (filePath, text, truncated) input so an active
  // text selection on plain rows cannot be disrupted by a later re-render observing
  // a newly populated cache entry outside useSelectionSafeValue.
  const initialCachedHighlightedRows = useMemo(() => {
    if (!needsHighlighting) return null;
    const cached = getCachedProcessedDiff({ filePath, text, truncated });
    return cached && hasHighlightedCode(cached.highlightedRows) ? cached.highlightedRows : null;
  }, [filePath, needsHighlighting, text, truncated]);

  useEffect(() => {
    const session = createDiffProcessingSession();
    sessionRef.current = session;
    return () => {
      session.dispose();
      if (sessionRef.current === session) sessionRef.current = null;
    };
  }, []);

  useEffect(() => {
    const session = sessionRef.current;
    if (!session || !needsHighlighting || initialCachedHighlightedRows) return;
    let cancelled = false;

    void session.process({ filePath, text, truncated }).then((result) => {
      if (!cancelled && result && hasHighlightedCode(result.highlightedRows)) {
        requestHighlightedValue({
          filePath,
          text,
          truncated,
          highlightedRows: result.highlightedRows
        });
      }
    });

    return () => {
      cancelled = true;
      session.cancel();
    };
  }, [filePath, initialCachedHighlightedRows, needsHighlighting, requestHighlightedValue, text, truncated]);

  const highlightedRows = initialCachedHighlightedRows ?? (
    highlightedValue?.filePath === filePath
      && highlightedValue.text === text
      && highlightedValue.truncated === truncated
      ? highlightedValue.highlightedRows
      : undefined
  );

  // Chunks near the viewport, from the IntersectionObserver. A new plan mounts them first.
  const nearViewportRef = useRef(new Set<number>());
  const [storedProgress, setProgress] = useState<MountProgress>(() => createMountProgress(plan, nearViewportRef.current));
  let progress = storedProgress;
  if (storedProgress.plan !== plan) {
    progress = createMountProgress(plan, nearViewportRef.current);
    setProgress(progress);
  }
  const stepRowsRef = useRef(INITIAL_MOUNT_ROWS);

  useEffect(() => {
    if (!plan || progress.plan !== plan || progress.pending === 0) return;
    return scheduleAfterNextFrame(() => {
      const next = mountChunks(progress, stepRowsRef.current, nearViewportRef.current);
      const started = performance.now();
      flushSync(() => setProgress(next));
      const elapsed = performance.now() - started;
      const rows = countMountedRows(progress, next);
      if (rows > 0 && elapsed > 0) {
        const fitted = (rows * MOUNT_STEP_TARGET_MS) / elapsed;
        stepRowsRef.current = Math.round(Math.min(MAX_MOUNT_STEP_ROWS, Math.max(MIN_MOUNT_STEP_ROWS, (stepRowsRef.current + fitted) / 2)));
      }
    });
  }, [plan, progress]);

  // Copying a selection that reaches pending chunks mounts them first, so the copy has every row.
  useEffect(() => {
    const root = rootRef.current;
    if (!root || progress.pending === 0) return;
    const ownerDocument = root.ownerDocument;
    const handleCopy = (): void => {
      if (!selectionIntersectsElement(ownerDocument.getSelection(), root)) return;
      flushSync(() => setProgress(mountAllChunks(progress)));
    };
    ownerDocument.addEventListener("copy", handleCopy, true);
    return () => ownerDocument.removeEventListener("copy", handleCopy, true);
  }, [progress, rootRef]);

  useEffect(() => {
    const root = rootRef.current;
    const nearViewport = nearViewportRef.current;
    if (!plan || !root || typeof IntersectionObserver !== "function") return;
    nearViewport.clear();
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        const index = Number((entry.target as HTMLElement).dataset.diffChunk);
        if (!Number.isInteger(index)) continue;
        if (entry.isIntersecting) nearViewport.add(index);
        else nearViewport.delete(index);
      }
    }, { root: findScrollContainer(root), rootMargin: "100% 0px" });
    for (const chunk of root.querySelectorAll("[data-diff-chunk]")) observer.observe(chunk);
    return () => observer.disconnect();
  }, [plan, rootRef]);

  // Rows read the action through refs and toolbars read `disabled` through context, so a background
  // refresh that toggles `disabled` re-renders only the hunk toolbars without touching chunks or rows.
  // The fieldset disables every line action at once.
  const hunkActionRef = useRef(hunkAction);
  useLayoutEffect(() => {
    hunkActionRef.current = hunkAction;
  });
  const applyHunk = useCallback((group: DiffRowGroup): void => {
    const action = hunkActionRef.current;
    if (!action || action.disabled) return;
    const patch = createHunkPatch(group);
    if (patch) action.onApply(patch);
  }, []);
  const requestDiscard = useCallback((group: DiffRowGroup): void => {
    const patch = createHunkPatch(group);
    if (patch) setDiscardTarget({ patch, filePath, text });
  }, [filePath, text]);

  const actionVerb: DiffActionVerb | null = hunkAction ? (hunkAction.side === "unstaged" ? "Stage" : "Unstage") : null;
  const actionsDisabled = Boolean(hunkAction?.disabled);
  const canDiscard = Boolean(hunkAction?.onDiscard);

  const { selected, selectedChunks, toggleLine, selectAll, total } = useDiffLineSelection(groups, plan, actionVerb);
  const selectAllRef = useRef<HTMLInputElement>(null);
  useLayoutEffect(() => {
    if (selectAllRef.current) selectAllRef.current.indeterminate = selected.size > 0 && selected.size < total;
  }, [selected.size, total]);
  const applySelection = (): void => {
    if (!hunkAction || hunkAction.disabled) return;
    const patch = createSelectedLinesPatch(groups, selected, hunkAction.side);
    if (patch) hunkAction.onApply(patch);
  };

  return (
    <div className={actionVerb ? "diff-rows is-selectable" : "diff-rows"} ref={rootRef} aria-busy={progress.pending > 0}
      onPointerDownCapture={onPointerDownCapture}
      onKeyDown={(event) => {
        if (event.key === "Escape" && selected.size && !event.defaultPrevented) {
          event.stopPropagation();
          selectAll(false);
        }
      }}>
      <Dialog open={Boolean(discardTarget && discardTargetCurrent && hunkAction?.onDiscard)} onOpenChange={(open) => { if (!open) setDiscardTarget(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Discard this hunk?</DialogTitle>
            <DialogDescription>The changes in this hunk will be discarded. Other hunks and staged changes will be kept.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDiscardTarget(null)}>Cancel</Button>
            <Button type="button" variant="destructive" disabled={hunkAction?.disabled || !discardTargetCurrent} onClick={() => {
              if (discardTarget && discardTargetCurrent && !hunkAction?.disabled) hunkAction?.onDiscard?.(discardTarget.patch);
              setDiscardTarget(null);
            }}>Discard changes</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <fieldset className="diff-rows-content" role="presentation" disabled={actionsDisabled}>
        <HunkActionStateContext.Provider value={actionsDisabled ? "disabled" : selected.size ? "selecting" : "enabled"}>
          {plan.chunks.map((chunk) => {
            const mounted = progress.mounted[chunk.index] !== 0;
            return (
              <DiffRowChunk
                key={chunk.index}
                chunk={chunk}
                groups={groups}
                highlightedRows={mounted ? highlightedRows : undefined}
                mounted={mounted}
                actionVerb={actionVerb}
                canDiscard={canDiscard}
                onApplyHunk={applyHunk}
                onRequestDiscard={requestDiscard}
                selected={selectedChunks.has(chunk.index) ? selected : undefined}
                onToggleLine={toggleLine}
              />
            );
          })}
        </HunkActionStateContext.Provider>
      </fieldset>
      {total > 0 && (
        <div className="diff-selection-bar">
          <label className="diff-selection-count">
            <input type="checkbox" aria-label="Select all changed lines" disabled={actionsDisabled}
              checked={selected.size === total}
              ref={selectAllRef}
              onChange={(event) => selectAll(event.target.checked)} />
            <span aria-live="polite">{selected.size ? `${selected.size} ${selected.size === 1 ? "line" : "lines"} selected` : "Select lines"}</span>
          </label>
          {selected.size > 0 && (
            <Button type="button" variant="ghost" size="sm" onClick={() => {
              selectAll(false);
              selectAllRef.current?.focus();
            }}>Clear</Button>
          )}
          <Button type="button" size="sm" disabled={actionsDisabled || !selected.size} onClick={applySelection}>
            {actionVerb} selected {selected.size === 1 ? "line" : "lines"}
          </Button>
        </div>
      )}
    </div>
  );
});

interface LineSelection {
  changes: ReadonlyMap<DiffRow, number>;
  rows: ReadonlySet<DiffRow>;
  anchor: DiffRow | null;
}

function useDiffLineSelection(groups: readonly DiffRowGroup[], plan: DiffRenderPlan, actionVerb: DiffActionVerb | null) {
  // Include pending chunks so a range and Select all always cover the complete diff.
  const changes = useMemo(() => {
    const chunkByRow = new Map<DiffRow, number>();
    if (!actionVerb) return chunkByRow;
    for (const chunk of plan.chunks) {
      for (const piece of chunk.pieces) {
        const group = groups[piece.groupIndex]!;
        if (group.kind !== "hunk") continue;
        for (const index of piece.rowIndexes) {
          const row = group.rows[index]!;
          if (isChangedLine(row)) chunkByRow.set(row, chunk.index);
        }
      }
    }
    return chunkByRow;
  }, [actionVerb, groups, plan]);

  const empty = useMemo<LineSelection>(() => ({ changes, rows: new Set(), anchor: null }), [changes]);
  const [selection, setSelection] = useState(empty);
  if (selection.changes !== changes) setSelection(empty);
  const selected = selection.rows;
  // Preserve memoization for chunks without any checks.
  const selectedChunks = useMemo(() => {
    const chunks = new Set<number>();
    for (const row of selected) chunks.add(changes.get(row)!);
    return chunks;
  }, [changes, selected]);

  const selectAll = (checked: boolean): void => {
    setSelection(checked ? { changes, rows: new Set(changes.keys()), anchor: null } : empty);
  };
  const toggleLine = useCallback((row: DiffRow, range: boolean) => {
    setSelection((current) => {
      const rows = new Set(current.rows);
      const remove = rows.has(row);
      let targets = [row];
      if (range && current.anchor && current.anchor !== row) {
        const ordered = Array.from(changes.keys());
        const start = ordered.indexOf(current.anchor);
        const end = ordered.indexOf(row);
        targets = ordered.slice(Math.min(start, end), Math.max(start, end) + 1);
      }
      for (const target of targets) {
        if (remove) rows.delete(target);
        else rows.add(target);
      }
      return { changes, rows, anchor: row };
    });
  }, [changes]);

  return { selected, selectedChunks, toggleLine, selectAll, total: changes.size };
}

interface DiffRowActionProps {
  actionVerb: DiffActionVerb | null;
  onToggleLine: (row: DiffRow, range: boolean) => void;
}

const DiffRowChunk = memo(function DiffRowChunk({
  chunk,
  groups,
  highlightedRows,
  mounted,
  actionVerb,
  canDiscard,
  onApplyHunk,
  onRequestDiscard,
  selected,
  onToggleLine
}: DiffRowActionProps & {
  selected: ReadonlySet<DiffRow> | undefined;
  chunk: DiffRenderChunk;
  groups: readonly DiffRowGroup[];
  highlightedRows: readonly (readonly HighlightedCode[])[] | undefined;
  mounted: boolean;
  canDiscard: boolean;
  onApplyHunk: (group: DiffRowGroup) => void;
  onRequestDiscard: (group: DiffRowGroup) => void;
}): ReactNode {
  const style = {
    "--diff-chunk-width": `calc(${DIFF_ROW_GUTTER_PX}px + ${chunk.columns}ch)`,
    "--diff-chunk-height": `${chunk.estimatedHeight}px`
  } as CSSProperties;

  return (
    <div className="diff-chunk" data-diff-chunk={chunk.index} data-pending={mounted ? undefined : ""} style={style}>
      {mounted ? chunk.pieces.map((piece) => {
        const group = groups[piece.groupIndex];
        if (!group) return null;
        const rows = piece.rowIndexes.map((rowIndex) => {
          const row = group.rows[rowIndex]!;
          return (
            <DiffRowView
              key={`${rowIndex}:${row.kind}:${row.oldLine ?? ""}:${row.newLine ?? ""}`}
              row={row}
              selected={selected?.has(row) ?? false}
              highlighted={highlightedRows?.[piece.groupIndex]?.[rowIndex]}
              actionVerb={actionVerb}
              onToggleLine={onToggleLine}
            />
          );
        });

        if (group.kind !== "hunk") return <Fragment key={piece.groupIndex}>{rows}</Fragment>;
        return (
          <div className="diff-hunk-block" key={piece.groupIndex}>
            {piece.startsHunk ? (
              <DiffHunkToolbar
                group={group}
                actionVerb={actionVerb}
                canDiscard={canDiscard}
                onApply={onApplyHunk}
                onRequestDiscard={onRequestDiscard}
              />
            ) : null}
            {rows}
          </div>
        );
      }) : null}
    </div>
  );
});

const DiffHunkToolbar = memo(function DiffHunkToolbar({
  group,
  actionVerb,
  canDiscard,
  onApply,
  onRequestDiscard
}: {
  group: DiffRowGroup;
  actionVerb: DiffActionVerb | null;
  canDiscard: boolean;
  onApply: (group: DiffRowGroup) => void;
  onRequestDiscard: (group: DiffRowGroup) => void;
}): ReactNode {
  const state = useContext(HunkActionStateContext);
  const disabled = state !== "enabled";
  const header = group.rows[0]?.text ?? "";
  const actionable = hasHunkPatch(group);
  const label = actionVerb === "Stage" ? "Stage hunk" : "Unstage hunk";
  return (
    <div className="diff-hunk-toolbar">
      <span className="diff-hunk-header">{header}</span>
      <span className="diff-hunk-actions" title={state === "selecting" ? "Clear the line selection to use hunk actions" : undefined}>
        {canDiscard && actionable ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="diff-hunk-action"
            disabled={disabled}
            onClick={() => onRequestDiscard(group)}
          >
            Discard hunk
          </Button>
        ) : null}
        {actionVerb && actionable ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="diff-hunk-action"
            aria-label={label}
            disabled={disabled}
            onClick={() => onApply(group)}
          >
            {label}
          </Button>
        ) : null}
      </span>
    </div>
  );
});

function diffLineActionLabel(row: DiffRow): string {
  const lineNumber = row.newLine ?? row.oldLine;
  const changeKind = row.kind === "add" ? "added" : "deleted";
  return Number.isInteger(lineNumber) ? `Select ${changeKind} line ${lineNumber}` : `Select ${changeKind} line`;
}

const DiffRowView = memo(function DiffRowView({
  row,
  selected,
  highlighted,
  actionVerb,
  onToggleLine
}: DiffRowActionProps & {
  row: DiffRow;
  selected: boolean;
  highlighted: HighlightedCode | undefined;
}): ReactNode {
  const label = actionVerb && isChangedLine(row) ? diffLineActionLabel(row) : null;
  return (
    <div className={`diff-row ${row.kind}${selected ? " is-selected" : ""}`}>
      <span className="diff-line-number old-line">{row.oldLine === null ? "" : row.oldLine}</span>
      <span className="diff-line-number new-line">{row.newLine === null ? "" : row.newLine}</span>
      {actionVerb && <span className="diff-line-selector">
        {label && <input
          type="checkbox"
          aria-label={label}
          title={`${label} (Shift-click to select a range)`}
          checked={selected}
          onChange={(event) => {
            if (!event.currentTarget.matches(":disabled")) {
              onToggleLine(row, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey);
            }
          }}
        />}
      </span>}
      <span className="diff-marker">{row.marker}</span>
      <DiffCode highlighted={highlighted} text={row.text} />
    </div>
  );
});

function DiffCode({ highlighted, text }: { highlighted: HighlightedCode | undefined; text: string }): ReactNode {
  if (highlighted?.kind === "highlighted") {
    return <span className="diff-code hljs" dangerouslySetInnerHTML={{ __html: highlighted.value }} />;
  }

  return <span className="diff-code">{highlighted?.value ?? text}</span>;
}
