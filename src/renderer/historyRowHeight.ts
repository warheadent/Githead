import { useCallback, useState } from "react";
import { COMMIT_GRAPH_ROW_HEIGHT } from "./commitGraph";

export type HistoryRowHeight = "comfortable" | "compact";

export const HISTORY_ROW_HEIGHT_STORAGE_KEY = "githead.history.row-height";

/** Row heights in pixels. The stylesheet sets the same heights on .history-row. */
export const HISTORY_ROW_HEIGHTS: Readonly<Record<HistoryRowHeight, number>> = {
  comfortable: COMMIT_GRAPH_ROW_HEIGHT,
  compact: 28
};

export const HISTORY_ROW_HEIGHT_OPTIONS = [
  { value: "comfortable", label: "Comfortable" },
  { value: "compact", label: "Compact" }
] as const satisfies readonly { value: HistoryRowHeight; label: string }[];

function readStoredRowHeight(): HistoryRowHeight {
  try {
    return window.localStorage.getItem(HISTORY_ROW_HEIGHT_STORAGE_KEY) === "compact" ? "compact" : "comfortable";
  } catch {
    return "comfortable";
  }
}

/** The History row height, shared by every repository like the column choices. */
export function usePersistentHistoryRowHeight(): [HistoryRowHeight, (rowHeight: HistoryRowHeight) => void] {
  const [rowHeight, setRowHeight] = useState(readStoredRowHeight);
  const updateRowHeight = useCallback((next: HistoryRowHeight) => {
    setRowHeight(next);
    try {
      window.localStorage.setItem(HISTORY_ROW_HEIGHT_STORAGE_KEY, next);
    } catch {
      // A read-only storage area keeps the choice for this session only.
    }
  }, []);
  return [rowHeight, updateRowHeight];
}
