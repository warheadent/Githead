import { Loader2 } from "lucide-react";
import { useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { OperationBanner } from "./OperationBanner";
import type { OperationProgressStore } from "./operationProgressStore";
import { MotionCollapse } from "./motion";

/** Operations that finish sooner never show the banner, so quick checkouts do not flash. */
export const PROGRESS_BANNER_DELAY_MS = 400;

const PHASE_LABELS: Readonly<Record<string, string>> = {
  // Git's name for files that pass through a filter driver.
  "Filtering content": "Processing Git LFS and filtered files"
};

export interface OperationProgressBannerProps {
  operationId: string;
  title: string;
  canceling: boolean;
  store: OperationProgressStore;
  /** "is-inline" draws the banner as a card, for example inside a dialog. */
  className?: string;
}

/** Shows what a running checkout is doing. Mount it with the operation ID as its key. */
export function OperationProgressBanner({ operationId, title, canceling, store, className }: OperationProgressBannerProps): ReactNode {
  const latest = useSyncExternalStore(store.subscribe, store.getSnapshot);
  // The store clears when the operation ends. The banner keeps the last progress while it animates out.
  const [progress, setProgress] = useState(latest?.operationId === operationId ? latest : null);
  if (latest) {
    const current = latest.operationId === operationId ? latest : null;
    if (current !== progress) setProgress(current);
  }
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setVisible(true), PROGRESS_BANNER_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const phase = progress ? PHASE_LABELS[progress.phase] ?? progress.phase : "";
  const description = canceling
    ? "Waiting for Git to stop…"
    : progress
      ? [phase, `${progress.completed.toLocaleString()} of ${progress.total.toLocaleString()}`, progress.throughput].filter(Boolean).join(" · ")
      : "Preparing files…";

  return (
    <MotionCollapse present={visible}>
      <OperationBanner
        ariaLabel="Checkout progress"
        tone="info"
        icon={<Loader2 className="animate-spin motion-reduce:animate-none" />}
        title={title}
        description={description}
        busy
        {...(className ? { className } : {})}
      >
        <div
          className="operation-progress-track"
          role="progressbar"
          aria-label={title}
          aria-valuetext={description}
          {...(progress ? { "aria-valuemin": 0, "aria-valuemax": 100, "aria-valuenow": progress.percent } : {})}
        >
          <div
            className="operation-progress-fill"
            data-indeterminate={progress ? undefined : "true"}
            style={progress ? { width: `${progress.percent}%` } : undefined}
          />
        </div>
        <span className="operation-progress-percent" aria-hidden="true">{progress ? `${progress.percent}%` : ""}</span>
      </OperationBanner>
    </MotionCollapse>
  );
}
