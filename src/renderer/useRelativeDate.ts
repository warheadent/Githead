import { useSyncExternalStore } from "react";
import { formatRelativeDate } from "./relativeTime";

const RELATIVE_DATE_INTERVAL_MS = 30_000;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  timer ??= setInterval(() => listeners.forEach((notify) => notify()), RELATIVE_DATE_INTERVAL_MS);
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearInterval(timer);
    timer = undefined;
  };
}

/** Keeps a label such as "5 minutes ago" correct. The component renders again only when the text changes. */
export function useRelativeDate(value: string): string {
  return useSyncExternalStore(subscribe, () => formatRelativeDate(value));
}
