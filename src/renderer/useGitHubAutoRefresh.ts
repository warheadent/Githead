import { useEffect, useRef } from "react";

const MAX_AUTO_REFRESH_DELAY_MS = 60_000;

export interface GitHubAutoRefreshOptions {
  enabled: boolean;
  intervalMs: number;
  refreshing?: boolean;
  refresh: () => Promise<unknown>;
}

type PollerState =
  /** The window is hidden or another window has focus. */
  | { kind: "paused" }
  | { kind: "scheduled"; timer: number }
  /** `foreground` is false when the window lost focus during the poll. */
  | { kind: "polling"; foreground: boolean }
  | { kind: "stopped" };

interface Poller {
  intervalChanged: () => void;
  stop: () => void;
}

/** A visible window can still be behind another one, and then no blur event arrives to say so. */
function isWindowInForeground(): boolean {
  return document.visibilityState !== "hidden" && document.hasFocus();
}

function startPoller(getIntervalMs: () => number, isRefreshing: () => boolean, refresh: () => Promise<unknown>): Poller {
  let state: PollerState = { kind: "paused" };
  let consecutiveFailures = 0;

  const enter = (next: PollerState): void => {
    if (state.kind === "scheduled") window.clearTimeout(state.timer);
    state = next;
  };
  const schedule = (): void => {
    const delay = Math.min(getIntervalMs() * (2 ** consecutiveFailures), MAX_AUTO_REFRESH_DELAY_MS);
    enter({ kind: "scheduled", timer: window.setTimeout(() => { void poll(); }, delay) });
  };
  const poll = async (): Promise<void> => {
    if (isRefreshing()) {
      schedule();
      return;
    }

    enter({ kind: "polling", foreground: true });
    try {
      await refresh();
      consecutiveFailures = 0;
    } catch {
      consecutiveFailures += 1;
    }
    if (state.kind !== "polling") return;
    if (state.foreground) schedule();
    else enter({ kind: "paused" });
  };
  const pause = (): void => {
    if (state.kind === "scheduled") enter({ kind: "paused" });
    else if (state.kind === "polling") enter({ kind: "polling", foreground: false });
  };
  const resume = (): void => {
    if (state.kind === "paused") void poll();
    else if (state.kind === "polling") enter({ kind: "polling", foreground: true });
  };
  const handleVisibilityChange = (): void => {
    if (isWindowInForeground()) resume();
    else pause();
  };

  window.addEventListener("blur", pause);
  window.addEventListener("focus", resume);
  document.addEventListener("visibilitychange", handleVisibilityChange);
  if (isWindowInForeground()) schedule();

  return {
    intervalChanged: () => { if (state.kind === "scheduled") schedule(); },
    stop: () => {
      enter({ kind: "stopped" });
      window.removeEventListener("blur", pause);
      window.removeEventListener("focus", resume);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    }
  };
}

export function useGitHubAutoRefresh({
  enabled,
  intervalMs,
  refreshing = false,
  refresh
}: GitHubAutoRefreshOptions): void {
  const optionsRef = useRef({ intervalMs, refreshing, refresh });
  optionsRef.current = { intervalMs, refreshing, refresh };
  const pollerRef = useRef<Poller | null>(null);

  useEffect(() => {
    if (!enabled) return;
    const poller = startPoller(
      () => optionsRef.current.intervalMs,
      () => optionsRef.current.refreshing,
      () => optionsRef.current.refresh()
    );
    pollerRef.current = poller;
    return () => {
      pollerRef.current = null;
      poller.stop();
    };
  }, [enabled]);

  // The interval changes after an error or a finished run. The poller keeps its pause and backoff through that.
  useEffect(() => { pollerRef.current?.intervalChanged(); }, [intervalMs]);
}
