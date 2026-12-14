import type { GitOperationResult, GitOutputEvent, GitRunResult } from "../shared/types";
import {
  appendActivityLogEvent, appendActivityOperationResult, createActivityLogState, getActivityLogRawText,
  type ActivityLogBlock, type ActivityLogRun, type ActivityLogState
} from "./activityLog";
import { getRepoPathKey } from "./repositorySnapshotCache";

type ActivityLogListener = () => void;
export type ActivityLogAttention = "error" | "none" | "unread";

export class ActivityLogStore {
  private state = createActivityLogState();
  private snapshot = this.state;
  private repository: string | null = null;
  private allRunsMatchRepository = true;
  private readonly listeners = new Set<ActivityLogListener>();
  private readonly attentionListeners = new Set<ActivityLogListener>();
  private readonly unreadRuns = new Map<string, ActivityLogAttention>();
  private attention: ActivityLogAttention = "none";
  private viewing = false;
  private cancelScheduledFlush: (() => void) | null = null;
  private hasPendingNotification = false;

  readonly getSnapshot = (): ActivityLogState => this.snapshot;
  readonly getAttentionSnapshot = (): ActivityLogAttention => this.attention;
  readonly subscribe = (listener: ActivityLogListener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) this.cancelPendingFlush();
    };
  };
  readonly subscribeAttention = (listener: ActivityLogListener): (() => void) => {
    this.attentionListeners.add(listener);
    return () => { this.attentionListeners.delete(listener); };
  };

  setRepository(repoPath: string, viewing = this.viewing): void {
    const key = getRepoPathKey(repoPath);
    this.viewing = viewing;
    if (this.repository === key) {
      this.publishAttention();
      return;
    }
    this.repository = key;
    this.allRunsMatchRepository = this.computeAllRunsMatchRepository();
    this.publishFull(true);
  }

  append(event: GitOutputEvent): void {
    const prevState = this.state;
    const next = appendActivityLogEvent(prevState, { ...event, repoPath: event.repoPath ?? this.repository ?? "" });
    if (next === prevState) return;
    this.state = next;
    const run = findRunByIdFromEnd(next.runs, event.runId);
    const runMatches = this.matchesRepository(run?.repoPath ?? "");
    if (!(this.viewing && runMatches)) {
      this.unreadRuns.set(event.runId, event.exitCode !== undefined && event.exitCode !== 0 ? "error" : this.unreadRuns.get(event.runId) ?? "unread");
    }
    this.publishAfterAppend(prevState, event, run, runMatches, event.exitCode !== undefined);
  }

  appendOperationResult(label: string, result: GitOperationResult): void {
    this.state = appendActivityOperationResult(this.state, label, result);
    const run = this.state.runs.at(-1);
    if (run && !(this.viewing && this.matchesRepository(run.repoPath))) {
      this.unreadRuns.set(run.id, result.exitCode === 0 ? "unread" : "error");
    }
    this.allRunsMatchRepository = this.computeAllRunsMatchRepository();
    this.publishFull(true);
  }

  /** Results also cover rejected commands which never emitted streamed output. */
  completeRun(result: GitRunResult): void {
    const existing = findRunByIdFromEnd(this.state.runs, result.runId);
    if (existing?.exitCode === result.exitCode && existing.endedAt === result.endedAt) return;
    const addedOperationOutput = !existing && !result.outputStreamed;
    if (addedOperationOutput) {
      this.state = appendActivityOperationResult(this.state, result.action, result, result.runId, result.startedAt);
    }
    const completionEvent: GitOutputEvent = {
      runId: result.runId, action: result.action, repoPath: result.repoPath, stream: "system", text: "",
      timestamp: result.endedAt, startedAt: result.startedAt, exitCode: result.exitCode
    };
    if (!addedOperationOutput) {
      this.append(completionEvent);
      return;
    }
    const next = appendActivityLogEvent(this.state, { ...completionEvent, repoPath: completionEvent.repoPath ?? this.repository ?? "" });
    this.state = next;
    const run = findRunByIdFromEnd(next.runs, result.runId);
    if (!(this.viewing && this.matchesRepository(run?.repoPath ?? ""))) {
      this.unreadRuns.set(result.runId, result.exitCode !== 0 ? "error" : this.unreadRuns.get(result.runId) ?? "unread");
    }
    this.allRunsMatchRepository = this.computeAllRunsMatchRepository();
    this.publishFull(true);
  }

  setViewing(viewing: boolean): void {
    this.viewing = viewing;
    this.publishAttention();
  }

  clear(): void {
    const removed = new Set(this.state.runs.filter((run) => this.matchesRepository(run.repoPath)).map((run) => run.id));
    if (!removed.size && !this.snapshot.trimmed) return;
    const runs = this.state.runs.filter((run) => !removed.has(run.id));
    const blocks: ActivityLogBlock[] = [];
    let rawTextLength = 0;
    let trimmed = false;
    for (const block of this.state.blocks) {
      const keep = block.kind === "notice" ? runs.length > 0 : !removed.has(block.runId);
      if (!keep) continue;
      blocks.push(block);
      rawTextLength += block.rawText.length;
      if (block.kind === "notice") trimmed = true;
    }
    // Keep parser state for active streams, so Clear does not break a partial ANSI sequence.
    this.state = { ...this.state, runs, blocks, rawTextLength, trimmed, version: this.state.version + 1 };
    for (const id of removed) this.unreadRuns.delete(id);
    this.allRunsMatchRepository = this.computeAllRunsMatchRepository();
    this.publishFull(true);
  }

  getRawText(runId?: string): string {
    return getActivityLogRawText(this.snapshot, runId);
  }

  private matchesRepository(repoPath: string): boolean {
    return this.repository === null || getRepoPathKey(repoPath) === this.repository;
  }

  private computeAllRunsMatchRepository(): boolean {
    if (this.repository === null) return true;
    for (const run of this.state.runs) {
      if (!this.matchesRepository(run.repoPath)) return false;
    }
    return true;
  }

  private pruneUnreadRuns(): void {
    if (this.unreadRuns.size === 0) return;
    const retained = new Set(this.state.runs.map((run) => run.id));
    for (const id of this.unreadRuns.keys()) if (!retained.has(id)) this.unreadRuns.delete(id);
  }

  private publishAfterAppend(
    prevState: ActivityLogState,
    event: GitOutputEvent,
    run: ActivityLogRun | undefined,
    runMatches: boolean,
    immediate: boolean
  ): void {
    const next = this.state;
    const runsEvicted = next.runs.length < prevState.runs.length
      || (prevState.runs.length > 0 && next.runs[0] !== prevState.runs[0]);
    if (runsEvicted) {
      this.pruneUnreadRuns();
      this.allRunsMatchRepository = this.computeAllRunsMatchRepository();
    } else if (this.allRunsMatchRepository && !runMatches) {
      this.allRunsMatchRepository = false;
    }

    if (this.allRunsMatchRepository && (next.runs.length > 0 || next.blocks.length === 0)) {
      const changed = this.snapshot === prevState
        ? (next.runs !== prevState.runs || next.blocks !== prevState.blocks || next.trimmed !== prevState.trimmed)
        : (
          next.runs.length !== this.snapshot.runs.length
          || next.blocks.length !== this.snapshot.blocks.length
          || next.runs.some((item, index) => item !== this.snapshot.runs[index])
          || next.blocks.some((item, index) => item !== this.snapshot.blocks[index])
        );
      if (changed) {
        this.snapshot = next;
        this.emitChange(immediate);
      } else if (immediate && this.hasPendingNotification) {
        this.emitChange(true);
      }
      this.publishAttention();
      return;
    }

    const prevBlocks = prevState.blocks;
    const nextBlocks = next.blocks;
    let blocksEvicted = nextBlocks.length < prevBlocks.length || next.trimmed !== prevState.trimmed;
    if (!blocksEvicted && prevBlocks.length > 0 && nextBlocks !== prevBlocks) {
      if (nextBlocks[0]?.id !== prevBlocks[0]!.id) {
        blocksEvicted = true;
      } else if (prevBlocks[0]!.kind === "notice" && prevBlocks.length > 1 && nextBlocks[1]?.id !== prevBlocks[1]!.id) {
        blocksEvicted = true;
      } else if (nextBlocks[prevBlocks.length - 1]?.id !== prevBlocks[prevBlocks.length - 1]!.id) {
        blocksEvicted = true;
      }
    }
    const prevRun = findRunByIdFromEnd(prevState.runs, event.runId);
    const repoChanged = Boolean(prevRun && run && prevRun.repoPath !== run.repoPath);

    if (runsEvicted || blocksEvicted || repoChanged || (this.snapshot.runs.length === 0 && next.trimmed)) {
      this.publishFull(immediate);
      return;
    }

    if (!runMatches) {
      if (immediate && this.hasPendingNotification) this.emitChange(true);
      this.publishAttention();
      return;
    }

    let snapRuns = this.snapshot.runs;
    if (run && next.runs !== prevState.runs) {
      if (!prevRun) {
        snapRuns = [...snapRuns, run];
      } else {
        const snapRunIndex = findRunIndexByIdFromEnd(snapRuns, run.id);
        if (snapRunIndex < 0) {
          this.publishFull(immediate);
          return;
        }
        snapRuns = snapRuns.slice();
        snapRuns[snapRunIndex] = run;
      }
    }

    let snapBlocks = this.snapshot.blocks;
    let rawTextLength = this.snapshot.rawTextLength;
    if (next.blocks !== prevState.blocks) {
      const prevLen = prevState.blocks.length;
      const lastReplaced = prevLen > 0 && next.blocks[prevLen - 1] !== prevState.blocks[prevLen - 1];
      if (lastReplaced && snapBlocks[snapBlocks.length - 1] !== prevState.blocks[prevLen - 1]) {
        this.publishFull(immediate);
        return;
      }
      snapBlocks = snapBlocks.slice();
      if (lastReplaced) snapBlocks[snapBlocks.length - 1] = next.blocks[prevLen - 1]!;
      for (let index = prevLen; index < next.blocks.length; index += 1) {
        snapBlocks.push(next.blocks[index]!);
      }
      rawTextLength += event.text.length;
    }

    const changed = snapRuns !== this.snapshot.runs || snapBlocks !== this.snapshot.blocks;
    if (changed) {
      this.snapshot = { ...next, runs: snapRuns, blocks: snapBlocks, rawTextLength };
      this.emitChange(immediate);
    } else if (immediate && this.hasPendingNotification) {
      this.emitChange(true);
    }
    this.publishAttention();
  }

  private publishFull(immediate: boolean): void {
    this.pruneUnreadRuns();
    if (this.allRunsMatchRepository && (this.state.runs.length > 0 || this.state.blocks.length === 0)) {
      const runs = this.state.runs;
      const blocks = this.state.blocks;
      const changed = runs.length !== this.snapshot.runs.length || blocks.length !== this.snapshot.blocks.length
        || runs.some((run, index) => run !== this.snapshot.runs[index])
        || blocks.some((block, index) => block !== this.snapshot.blocks[index]);
      if (changed) {
        this.snapshot = this.state;
        this.emitChange(immediate);
      } else if (immediate && this.hasPendingNotification) {
        this.emitChange(true);
      }
      this.publishAttention();
      return;
    }

    const runs = this.state.runs.filter((run) => this.matchesRepository(run.repoPath));
    const ids = new Set(runs.map((run) => run.id));
    const includeNotice = runs.length > 0;
    const blocks: ActivityLogBlock[] = [];
    let rawTextLength = 0;
    for (const block of this.state.blocks) {
      if ((block.kind === "notice" && includeNotice) || ids.has(block.runId)) {
        blocks.push(block);
        rawTextLength += block.rawText.length;
      }
    }
    const changed = runs.length !== this.snapshot.runs.length || blocks.length !== this.snapshot.blocks.length
      || runs.some((run, index) => run !== this.snapshot.runs[index])
      || blocks.some((block, index) => block !== this.snapshot.blocks[index]);
    if (changed) {
      this.snapshot = { ...this.state, runs, blocks, rawTextLength };
      this.emitChange(immediate);
    } else if (immediate && this.hasPendingNotification) {
      this.emitChange(true);
    }
    this.publishAttention();
  }

  private emitChange(immediate: boolean): void {
    if (this.listeners.size === 0) {
      this.cancelPendingFlush();
      return;
    }
    if (immediate) {
      this.cancelPendingFlush();
      this.notifyListeners();
      return;
    }
    if (this.cancelScheduledFlush === null) {
      this.notifyListeners();
      this.scheduleFlush();
    } else {
      this.hasPendingNotification = true;
    }
  }

  private scheduleFlush(): void {
    if (this.cancelScheduledFlush !== null || this.listeners.size === 0) return;
    const onFlush = (): void => {
      this.cancelScheduledFlush = null;
      if (!this.hasPendingNotification) return;
      this.hasPendingNotification = false;
      this.notifyListeners();
      if (this.listeners.size > 0) this.scheduleFlush();
    };
    if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
      const id = requestAnimationFrame(onFlush);
      this.cancelScheduledFlush = () => cancelAnimationFrame(id);
    } else {
      const timer = setTimeout(onFlush, 16);
      if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
        timer.unref();
      }
      this.cancelScheduledFlush = () => clearTimeout(timer);
    }
  }

  private cancelPendingFlush(): void {
    if (this.cancelScheduledFlush) {
      this.cancelScheduledFlush();
      this.cancelScheduledFlush = null;
    }
    this.hasPendingNotification = false;
  }

  private notifyListeners(): void {
    for (const listener of this.listeners) listener();
  }

  private publishAttention(): void {
    let attention: ActivityLogAttention = "none";
    for (const run of this.snapshot.runs) {
      if (this.viewing) this.unreadRuns.delete(run.id);
      const unread = this.unreadRuns.get(run.id);
      if (unread === "error" || (unread === "unread" && attention === "none")) attention = unread;
    }
    if (attention === this.attention) return;
    this.attention = attention;
    for (const listener of this.attentionListeners) listener();
  }
}

function findRunIndexByIdFromEnd(runs: readonly ActivityLogRun[], runId: string): number {
  for (let index = runs.length - 1; index >= 0; index -= 1) {
    if (runs[index]!.id === runId) return index;
  }
  return -1;
}

function findRunByIdFromEnd(runs: readonly ActivityLogRun[], runId: string): ActivityLogRun | undefined {
  const index = findRunIndexByIdFromEnd(runs, runId);
  return index >= 0 ? runs[index] : undefined;
}
