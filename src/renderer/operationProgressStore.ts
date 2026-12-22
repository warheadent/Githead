import { readGitProgress, type GitProgress } from "../shared/gitProgress";
import type { GitOutputEvent } from "../shared/types";

export interface OperationProgress extends GitProgress {
  operationId: string;
}

/**
 * Holds the latest progress of the running operation outside App state, so
 * that a redraw every percent renders only the progress display.
 */
export class OperationProgressStore {
  private snapshot: OperationProgress | null = null;
  private operationId = "";
  private tail = "";
  private readonly listeners = new Set<() => void>();

  readonly getSnapshot = (): OperationProgress | null => this.snapshot;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  append(event: GitOutputEvent): void {
    if (event.runId !== this.operationId) {
      this.operationId = event.runId;
      this.tail = "";
    }
    const { tail, progress } = readGitProgress(this.tail, event.text);
    this.tail = tail;
    if (!progress) return;
    this.snapshot = { ...progress, operationId: event.runId };
    for (const listener of this.listeners) listener();
  }
}
