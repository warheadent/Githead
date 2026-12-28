import {
  CheckCircle2,
  ChevronRight,
  ExternalLink,
  FileWarning,
  GitMerge,
  Loader2,
  RefreshCw
} from "lucide-react";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import type {
  GitConflictResolution,
  GitConflictResolutionSaveRequest,
  GitRepositoryOperationState
} from "../shared/types";
import { containsGitConflictMarkers } from "../shared/conflictMarkers";
import { classifyChangedLines, createConflictCodeLines, splitCodeLines, type ConflictCodeLine, type ConflictCodeLineKind } from "./conflictCodePresentation";
import { highlightCode, type HighlightedCode } from "./syntaxHighlighter";

export interface ConflictResolutionDialogProps {
  open: boolean;
  repoPath: string;
  initialPath: string | null;
  operation: GitRepositoryOperationState | null;
  /** Saving a resolution itself is running. */
  busy: boolean;
  /** Any operation is running, so a resolution cannot be saved. */
  blocked: boolean;
  onOpenChange(open: boolean): void;
  onOpenFile(path: string): void;
  onSave(request: GitConflictResolutionSaveRequest): Promise<string | null>;
}

export function ConflictResolutionDialog({
  open,
  repoPath,
  initialPath,
  operation,
  busy,
  blocked,
  onOpenChange,
  onOpenFile,
  onSave
}: ConflictResolutionDialogProps): ReactNode {
  const [selectedPath, setSelectedPath] = useState(initialPath ?? "");
  const [resolution, setResolution] = useState<GitConflictResolution | null>(null);
  const [resultText, setResultText] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [reloadGeneration, setReloadGeneration] = useState(0);
  const [notice, setNotice] = useState("");
  const loadGeneration = useRef(0);
  /** Unsaved results by path, with the working file each one was based on. */
  const drafts = useRef(new Map<string, { text: string; workingHash: string }>());
  /** The path whose editor is on screen, so a refresh can load behind it. */
  const loadedPath = useRef<string | null>(null);
  const conflictedPaths = operation?.conflictedPaths ?? [];
  const active = open && Boolean(operation);

  useEffect(() => {
    if (open && initialPath) setSelectedPath(initialPath);
  }, [initialPath, open]);

  useEffect(() => {
    if (!open || conflictedPaths.includes(selectedPath)) return;
    setSelectedPath(initialPath && conflictedPaths.includes(initialPath) ? initialPath : conflictedPaths[0] ?? "");
  }, [conflictedPaths, initialPath, open, selectedPath]);

  useEffect(() => {
    if (!active) return;
    return () => {
      drafts.current.clear();
      loadedPath.current = null;
    };
  }, [active, repoPath]);

  useEffect(() => {
    if (open && operation && conflictedPaths.length === 0) onOpenChange(false);
  }, [conflictedPaths.length, onOpenChange, open, operation]);

  useEffect(() => {
    if (!open || !operation || !selectedPath) return;
    const generation = ++loadGeneration.current;
    const requestId = `conflict-resolution:${generation}:${Date.now()}`;
    // Every repository refresh passes a new operation, even with the same state ID, and must reload the file
    // because outside edits do not change that ID. Keep the editor mounted so typing is not interrupted.
    if (loadedPath.current !== selectedPath) {
      loadedPath.current = null;
      setLoading(true);
      setResolution(null);
      setNotice("");
      setError("");
    }
    void window.githead.getConflictResolution({
      repoPath,
      path: selectedPath,
      expectedKind: operation.kind,
      expectedStateId: operation.stateId,
      requestId
    }).then((next) => {
      if (generation !== loadGeneration.current) return;
      setResolution(next);
      if (next.outcome === "ready") {
        const draft = drafts.current.get(selectedPath);
        const changedOnDisk = Boolean(draft && draft.workingHash !== next.workingHash);
        loadedPath.current = selectedPath;
        if (changedOnDisk) setError("");
        setResultText(draft?.text ?? next.workingText ?? "");
        setNotice(changedOnDisk
          ? "This file changed on disk after you started editing. Your edits are kept, and saving replaces the version on disk. Select Reload to discard your edits and load that version."
          : "");
      } else {
        loadedPath.current = null;
        setResultText("");
        setError(next.message);
      }
    }).catch((loadError: unknown) => {
      // The editor on screen still works, and saving checks the file again.
      if (generation !== loadGeneration.current || loadedPath.current === selectedPath) return;
      setError(loadError instanceof Error ? loadError.message : "Unable to load this conflict.");
    }).finally(() => {
      if (generation === loadGeneration.current) setLoading(false);
    });
    return () => {
      if (generation === loadGeneration.current) loadGeneration.current += 1;
      void window.githead.cancelRepositoryRead({ requestId }).catch(() => undefined);
    };
  }, [open, operation, reloadGeneration, repoPath, selectedPath]);

  const editResult = useCallback((text: string): void => {
    setResultText(text);
    if (!resolution?.workingHash) return;
    const draft = drafts.current.get(selectedPath);
    drafts.current.set(selectedPath, { text, workingHash: draft?.workingHash ?? resolution.workingHash });
  }, [resolution?.workingHash, selectedPath]);

  const reload = useCallback((): void => {
    drafts.current.delete(selectedPath);
    loadedPath.current = null;
    setReloadGeneration((value) => value + 1);
  }, [selectedPath]);

  const hasMarkers = containsGitConflictMarkers(resultText);
  const ready = resolution?.outcome === "ready" && Boolean(resolution.workingHash);
  const changed = ready && resultText !== (resolution.workingText ?? "");
  const position = Math.max(0, conflictedPaths.indexOf(selectedPath));
  const labels = useMemo(() => conflictSideLabels(operation?.kind), [operation?.kind]);

  const save = useCallback(async (): Promise<void> => {
    if (!operation || !resolution?.workingHash || hasMarkers) return;
    setError("");
    const saveError = await onSave({
      repoPath,
      path: selectedPath,
      expectedKind: operation.kind,
      expectedStateId: operation.stateId,
      expectedWorkingHash: resolution.workingHash,
      resolvedText: resultText
    });
    if (saveError) {
      setError(saveError);
      if (/changed|reload/i.test(saveError)) setReloadGeneration((value) => value + 1);
      return;
    }
    drafts.current.delete(selectedPath);
    // Closing discards every draft, so move on to a file that still has unsaved edits.
    const nextDraft = conflictedPaths.find((filePath) => drafts.current.has(filePath));
    if (nextDraft) setSelectedPath(nextDraft);
    else onOpenChange(false);
  }, [conflictedPaths, hasMarkers, onOpenChange, onSave, operation, repoPath, resolution?.workingHash, resultText, selectedPath]);

  return (
    <Dialog open={open && Boolean(operation)} onOpenChange={(nextOpen) => { if (!busy) onOpenChange(nextOpen); }}>
      <DialogContent
        className="h-[min(84vh,760px)] w-[min(94vw,1180px)] max-w-none grid-rows-[auto_minmax(0,1fr)_auto] gap-0 overflow-hidden p-0 sm:max-w-none"
        aria-busy={busy || loading}
      >
        <DialogHeader className="border-b px-5 py-4 pr-14">
          <div className="flex min-w-0 items-start gap-2.5">
            <GitMerge className="mt-0.5 size-4 shrink-0 text-status-conflict" aria-hidden="true" />
            <div className="min-w-0">
              <DialogTitle className="truncate">Resolve {selectedPath || "conflict"}</DialogTitle>
              <DialogDescription className="mt-1">
                {operation ? `${formatOperation(operation.kind)} recovery · Conflict ${position + 1} of ${conflictedPaths.length}` : "Conflict recovery"}
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <div className="grid min-h-0 grid-cols-[190px_minmax(0,1fr)]">
          <aside className="min-h-0 overflow-y-auto border-r bg-background p-2" aria-label="Unresolved files">
            <p className="eyebrow px-2 pt-1 pb-2">
              Unresolved files · {conflictedPaths.length}
            </p>
            <div className="grid gap-0.5">
              {conflictedPaths.map((filePath, index) => (
                <button
                  key={filePath}
                  type="button"
                  className={`flex h-8 min-w-0 items-center gap-2 rounded-md px-2 text-left text-xs transition-colors duration-[120ms] ease-(--ease-out) focus-visible:-outline-offset-2 disabled:opacity-50 ${filePath === selectedPath ? "bg-selected font-medium text-foreground" : "hover:bg-hover"}`}
                  aria-current={filePath === selectedPath ? "true" : undefined}
                  disabled={busy}
                  onClick={() => setSelectedPath(filePath)}
                >
                  <FileWarning className="size-3.5 shrink-0 text-status-conflict" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate" title={filePath}>{filePath}</span>
                  <span className="text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                  <ChevronRight className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
                </button>
              ))}
            </div>
          </aside>

          <main className="grid min-h-0 grid-rows-[auto_minmax(0,1fr)] overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b px-4 py-2">
              <p className="text-xs text-muted-foreground">
                Compare both sides, edit the result, then stage it. Nothing is selected automatically.
              </p>
              <div className="flex shrink-0 items-center gap-2">
                <Button type="button" size="sm" variant="ghost" disabled={busy || loading} onClick={reload}>
                  <RefreshCw />Reload
                </Button>
                <Button type="button" size="sm" variant="outline" disabled={blocked || !selectedPath} onClick={() => onOpenFile(selectedPath)}>
                  <ExternalLink />Open in editor
                </Button>
              </div>
            </div>

            {loading ? (
              <div className="flex min-h-0 items-center justify-center gap-2 text-sm text-muted-foreground">
                <Loader2 className="size-4 animate-spin" />Loading conflict versions…
              </div>
            ) : ready && resolution ? (
              <div className="grid min-h-0 grid-cols-3 divide-x">
                <ConflictSide
                  title={labels.current}
                  detail="Read-only"
                  filePath={selectedPath}
                  baseText={resolution.baseText}
                  text={resolution.currentText}
                  tone="current"
                />

                <section className="grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)] bg-surface" aria-label="Resolution result">
                  <div className="flex items-start justify-between gap-3 border-b border-t-2 border-t-status-added px-3 py-2.5">
                    <div>
                      <h3 className="text-xs font-semibold">Result</h3>
                      <p className="mt-0.5 text-xs text-muted-foreground">Editable working file</p>
                    </div>
                    <span className={`rounded-full px-2 py-0.5 text-xs leading-4 font-medium ${hasMarkers ? "bg-status-modified/15 text-status-modified" : "bg-status-added/15 text-status-added"}`}>
                      {hasMarkers ? "Markers remain" : "Ready to stage"}
                    </span>
                  </div>
                  <div className="grid h-10 grid-cols-3 items-center gap-1 border-b px-3">
                    <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => editResult(resolution.currentText ?? "")}>Use current</Button>
                    <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => editResult(joinConflictSides(resolution.currentText, resolution.incomingText))}>Use both</Button>
                    <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => editResult(resolution.incomingText ?? "")}>Use incoming</Button>
                  </div>
                  <ConflictResultEditor
                    filePath={selectedPath}
                    baseText={resolution.baseText}
                    value={resultText}
                    disabled={busy}
                    onChange={editResult}
                  />
                </section>

                <ConflictSide
                  title={labels.incoming}
                  detail="Read-only"
                  filePath={selectedPath}
                  baseText={resolution.baseText}
                  text={resolution.incomingText}
                  tone="incoming"
                />
              </div>
            ) : (
              <div className="flex min-h-0 flex-col items-center justify-center gap-3 p-8 text-center">
                <FileWarning className="size-8 text-status-conflict" aria-hidden="true" />
                <div>
                  <h3 className="text-sm font-semibold">This conflict cannot be edited here</h3>
                  <p className="mt-1 max-w-lg text-xs text-muted-foreground">{error || resolution?.message || "Reload the conflict or open it in your configured editor."}</p>
                </div>
                <Button type="button" variant="outline" disabled={blocked || !selectedPath} onClick={() => onOpenFile(selectedPath)}>
                  <ExternalLink />Open in editor
                </Button>
              </div>
            )}
          </main>
        </div>

        <footer className="flex items-center justify-between gap-4 border-t px-5 py-3">
          <div className="min-w-0">
            {error && ready ? <p className="dialog-error whitespace-pre-wrap" role="alert">{error}</p> : null}
            {!error && notice && ready ? <p className="text-xs text-status-modified" role="alert">{notice}</p> : null}
            {!error && !notice && ready ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                {hasMarkers
                  ? <><FileWarning className="size-3.5 text-status-modified" aria-hidden="true" />Remove every conflict marker before staging.</>
                  : <><CheckCircle2 className="size-3.5 text-status-added" aria-hidden="true" />The result has no conflict markers{changed ? " and is ready to save." : "."}</>}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="button" disabled={blocked || loading || !ready || hasMarkers} onClick={() => { void save(); }}>
              {busy ? <Loader2 className="animate-spin" /> : <CheckCircle2 />}
              Save and stage
            </Button>
          </div>
        </footer>
      </DialogContent>
    </Dialog>
  );
}

const ConflictSide = memo(function ConflictSide({
  title,
  detail,
  filePath,
  baseText,
  text,
  tone
}: {
  title: string;
  detail: string;
  filePath: string;
  baseText: string | null;
  text: string | null;
  tone: "current" | "incoming";
}): ReactNode {
  const lines = useMemo(() => text === null ? [] : createConflictCodeLines({
    filePath,
    baseText,
    text,
    tone
  }), [baseText, filePath, text, tone]);

  return (
    <section className="grid min-h-0 grid-rows-[auto_auto_minmax(0,1fr)] bg-background" aria-label={title}>
      <div className={`border-b border-t-2 px-3 py-2.5 ${tone === "current" ? "border-t-status-renamed" : "border-t-status-conflict"}`}>
        <h3 className="text-xs font-semibold">{title}</h3>
        <p className="mt-0.5 text-xs text-muted-foreground">{detail}</p>
      </div>
      <div className="h-10 border-b" aria-hidden="true" />
      {text === null ? (
        <div className="p-3 text-xs italic text-muted-foreground">File deleted on this side</div>
      ) : (
        <div className="conflict-code-scroll selectable-text">
          <ConflictCodeRows lines={lines} />
        </div>
      )}
    </section>
  );
});

const ConflictResultEditor = memo(function ConflictResultEditor({
  filePath,
  baseText,
  value,
  disabled,
  onChange
}: {
  filePath: string;
  baseText: string | null;
  value: string;
  disabled: boolean;
  onChange(value: string): void;
}): ReactNode {
  const deferredValue = useDeferredValue(value);
  const codeLayerRef = useRef<HTMLDivElement>(null);

  // Defer both O(M×N) LCS diff classification and full-file syntax highlighting so
  // urgent keystrokes avoid blocking the main thread and LCS runs once per settled edit.
  const deferredPresentation = useMemo(() => ({
    filePath,
    text: deferredValue,
    textLines: splitCodeLines(deferredValue),
    changedLines: classifyChangedLines(baseText, deferredValue),
    highlightedLines: highlightCode(filePath, deferredValue)
  }), [baseText, deferredValue, filePath]);

  const lines = useMemo(() => {
    if (deferredPresentation.text === value && deferredPresentation.filePath === filePath) {
      return createConflictCodeLines({
        filePath,
        baseText,
        text: value,
        tone: "result",
        changedLines: deferredPresentation.changedLines,
        highlightedLines: deferredPresentation.highlightedLines
      });
    }

    const textLines = splitCodeLines(value);
    const canReuseHighlight = deferredPresentation.filePath === filePath;
    const urgentHighlightedLines: HighlightedCode[] = textLines.map((lineText, index) => (
      canReuseHighlight && deferredPresentation.textLines[index] === lineText
        ? deferredPresentation.highlightedLines[index] ?? { kind: "plain", value: lineText }
        : { kind: "plain", value: lineText }
    ));

    // Reuse deferred change flags across the whole file only when line counts match;
    // after a line insert/delete, keep flags only for the unchanged prefix so markers
    // below the edit do not shift off-by-one before the deferred LCS pass lands.
    let urgentChangedLines: readonly boolean[];
    if (deferredPresentation.textLines.length === textLines.length) {
      urgentChangedLines = deferredPresentation.changedLines;
    } else {
      let unchangedPrefix = 0;
      while (
        unchangedPrefix < textLines.length
        && unchangedPrefix < deferredPresentation.textLines.length
        && textLines[unchangedPrefix] === deferredPresentation.textLines[unchangedPrefix]
      ) {
        unchangedPrefix += 1;
      }
      urgentChangedLines = textLines.map((_, index) => (
        index < unchangedPrefix ? (deferredPresentation.changedLines[index] ?? false) : false
      ));
    }

    return createConflictCodeLines({
      filePath,
      baseText,
      text: value,
      tone: "result",
      changedLines: urgentChangedLines,
      highlightedLines: urgentHighlightedLines
    });
  }, [baseText, deferredPresentation, filePath, value]);

  return (
    <div className="conflict-code-editor">
      <div className="conflict-code-editor-clip" aria-hidden="true">
        <div className="conflict-code-editor-layer" ref={codeLayerRef}>
          <ConflictCodeRows lines={lines} />
        </div>
      </div>
      <Textarea
        aria-label="Resolved file content"
        className="conflict-code-input"
        spellCheck={false}
        wrap="off"
        value={value}
        disabled={disabled}
        onScroll={(event) => {
          const layer = codeLayerRef.current;
          if (!layer) return;
          layer.style.transform = `translate(${-event.currentTarget.scrollLeft}px, ${-event.currentTarget.scrollTop}px)`;
        }}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
    </div>
  );
});

const ConflictCodeRows = memo(function ConflictCodeRows({ lines }: { lines: readonly ConflictCodeLine[] }): ReactNode {
  return (
    <div className="conflict-code-lines">
      {lines.map((line) => (
        <ConflictCodeRow
          key={line.number}
          number={line.number}
          kind={line.kind}
          marker={line.marker}
          highlightedKind={line.highlighted.kind}
          highlightedValue={line.highlighted.value}
        />
      ))}
    </div>
  );
});

const ConflictCodeRow = memo(function ConflictCodeRow({
  number,
  kind,
  marker,
  highlightedKind,
  highlightedValue
}: {
  number: number;
  kind: ConflictCodeLineKind;
  marker: ConflictCodeLine["marker"];
  highlightedKind: HighlightedCode["kind"];
  highlightedValue: string;
}): ReactNode {
  return (
    <div className={`conflict-code-line ${kind}`}>
      <span className="conflict-code-line-number">{number}</span>
      <span className="conflict-code-marker">{marker}</span>
      {highlightedKind === "highlighted"
        ? <span className="conflict-code-text hljs" dangerouslySetInnerHTML={{ __html: highlightedValue || "&nbsp;" }} />
        : <span className="conflict-code-text">{highlightedValue || "\u00a0"}</span>}
    </div>
  );
});

function joinConflictSides(current: string | null, incoming: string | null): string {
  const left = current ?? "";
  const right = incoming ?? "";
  if (!left) return right;
  if (!right) return left;
  return `${left}${left.endsWith("\n") ? "" : "\n"}${right}`;
}

function conflictSideLabels(kind: GitRepositoryOperationState["kind"] | undefined): { current: string; incoming: string } {
  if (kind === "rebase") return { current: "Target branch", incoming: "Replayed commit" };
  if (kind === "cherry-pick") return { current: "Current branch", incoming: "Picked commit" };
  if (kind === "revert") return { current: "Current branch", incoming: "Reverted result" };
  if (kind === "am") return { current: "Current branch", incoming: "Patch" };
  return { current: "Current branch", incoming: "Incoming branch" };
}

function formatOperation(kind: GitRepositoryOperationState["kind"]): string {
  if (kind === "cherry-pick") return "Cherry-pick";
  if (kind === "am") return "Patch series";
  return `${kind[0]?.toUpperCase() ?? ""}${kind.slice(1)}`;
}
