import type { CommitHistoryOrder, GitCommitGraphRow } from "../shared/types";

export interface CommitHistoryListing {
  rows: GitCommitGraphRow[];
  /** Identifies the listing the rows came from, so later pages can extend it. */
  tipsToken: string | null;
  hasMore: boolean;
  /** Without a version tag there is nothing to group releases by. */
  hasVersionTags: boolean;
  /** The order the rows are in. It lags the grouping choice until the rows are read again. */
  order: CommitHistoryOrder;
}

interface KeptListing extends CommitHistoryListing {
  /** The repository changed after the rows were read, so they need a new read. */
  stale: boolean;
}

export type CommitHistoryList =
  | { status: "empty" }
  /** `invalidated` means the repository changed during the read, so its result can already be outdated. */
  | { status: "loading"; requestId: number; more: boolean; invalidated: boolean; listing: KeptListing | null }
  /** `preloaded` marks rows read while idle that opening History can use once without another read. */
  | { status: "ready"; listing: KeptListing; preloaded: boolean }
  | { status: "failed"; error: string; listing: KeptListing | null };

export const EMPTY_HISTORY_LIST: CommitHistoryList = { status: "empty" };
const NO_ROWS: GitCommitGraphRow[] = [];

export function getHistoryListing(list: CommitHistoryList): KeptListing | null {
  return list.status === "empty" ? null : list.listing;
}

export function getHistoryRows(list: CommitHistoryList): GitCommitGraphRow[] {
  return getHistoryListing(list)?.rows ?? NO_ROWS;
}

/** Whether the rows can be used without another read. */
export function isHistoryCurrent(list: CommitHistoryList): boolean {
  return getHistoryListing(list)?.stale === false;
}

function keepListing(listing: CommitHistoryListing, stale: boolean): KeptListing {
  // Without rows there is nothing a next page could extend.
  return { ...listing, hasMore: listing.hasMore && listing.rows.length > 0, stale };
}

export function readyHistory(listing: CommitHistoryListing): CommitHistoryList {
  return { status: "ready", listing: keepListing(listing, false), preloaded: false };
}

export function startHistoryLoad(list: CommitHistoryList, requestId: number, more: boolean): CommitHistoryList {
  return { status: "loading", requestId, more, invalidated: false, listing: getHistoryListing(list) };
}

type LoadingHistory = Extract<CommitHistoryList, { status: "loading" }>;

function isPending(list: CommitHistoryList, requestId: number): list is LoadingHistory {
  return list.status === "loading" && list.requestId === requestId;
}

export function finishHistoryLoad(list: CommitHistoryList, requestId: number, listing: CommitHistoryListing, preloaded: boolean): CommitHistoryList {
  return isPending(list, requestId)
    ? { status: "ready", listing: keepListing(listing, list.invalidated), preloaded: preloaded && !list.invalidated }
    : list;
}

/** Rows that are already on screen stay there beside the error. Outdated rows stay outdated. */
export function failHistoryLoad(list: CommitHistoryList, requestId: number, error: string): CommitHistoryList {
  if (!isPending(list, requestId)) return list;
  const { listing } = list;
  return { status: "failed", error, listing: listing?.rows.length ? listing : null };
}

/** Ends a read whose result cannot be used and returns to the rows from before it. */
export function abandonHistoryLoad(list: CommitHistoryList, requestId: number): CommitHistoryList {
  if (!isPending(list, requestId)) return list;
  return list.listing ? { status: "ready", listing: list.listing, preloaded: false } : EMPTY_HISTORY_LIST;
}

/** Marks the rows as outdated, including those of a read that is still running. */
export function invalidateHistoryList(list: CommitHistoryList): CommitHistoryList {
  const kept = getHistoryListing(list);
  const listing = kept ? { ...kept, stale: true } : null;
  if (list.status === "loading") return { ...list, invalidated: true, listing };
  return listing ? { status: "ready", listing, preloaded: false } : EMPTY_HISTORY_LIST;
}

export function isHistoryPreloaded(list: CommitHistoryList): boolean {
  return list.status === "ready" && list.preloaded && !list.listing.stale;
}

/** A preload counts only until the repository changes or History opens. */
export function consumeHistoryPreload(list: CommitHistoryList): CommitHistoryList {
  return list.status === "ready" && list.preloaded ? { ...list, preloaded: false } : list;
}
