/** Formatters are built once at module scope; constructing them per row is costly. */
const RELATIVE_TIME_FORMAT = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
const DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const LOCALE_DATE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  second: "numeric"
});
const LOCALE_TIME_FORMAT = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "numeric",
  second: "numeric"
});

/** Formats an ISO timestamp relative to now, for example "2 hours ago". Returns the input when it cannot be parsed. */
export function formatRelativeDate(value: string): string {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) return value || "unknown";
  const seconds = Math.round((timestamp - Date.now()) / 1_000);
  const absolute = Math.abs(seconds);
  if (absolute < 60) return RELATIVE_TIME_FORMAT.format(seconds, "second");
  if (absolute < 3_600) return RELATIVE_TIME_FORMAT.format(Math.round(seconds / 60), "minute");
  if (absolute < 86_400) return RELATIVE_TIME_FORMAT.format(Math.round(seconds / 3_600), "hour");
  if (absolute < 2_592_000) return RELATIVE_TIME_FORMAT.format(Math.round(seconds / 86_400), "day");
  if (absolute < 31_536_000) return RELATIVE_TIME_FORMAT.format(Math.round(seconds / 2_592_000), "month");
  return RELATIVE_TIME_FORMAT.format(Math.round(seconds / 31_536_000), "year");
}

/** Formats an ISO timestamp as a medium date and short time. Returns the input when it cannot be parsed. */
export function formatDateTime(value: string, fallback = "unknown time"): string {
  if (!value) return fallback;
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) return value;
  return DATE_TIME_FORMAT.format(parsed);
}

/** Formats a timestamp or Date with the system locale date and time using a cached formatter. */
export function formatLocaleDateTime(value: string | Date, fallback = ""): string {
  if (typeof value === "string") {
    if (!value) return fallback;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? LOCALE_DATE_TIME_FORMAT.format(parsed) : value;
  }
  return Number.isFinite(value.getTime()) ? LOCALE_DATE_TIME_FORMAT.format(value) : fallback || value.toString();
}

/** Formats a timestamp or Date with the system locale time using a cached formatter. */
export function formatLocaleTime(value: string | Date, fallback = ""): string {
  if (typeof value === "string") {
    if (!value) return fallback;
    const parsed = new Date(value);
    return Number.isFinite(parsed.getTime()) ? LOCALE_TIME_FORMAT.format(parsed) : value;
  }
  return Number.isFinite(value.getTime()) ? LOCALE_TIME_FORMAT.format(value) : fallback || value.toString();
}

/** Formats a Unix timestamp in seconds as a compact age such as "now", "12m", "3h", "4d", "2w", "5mo", or "1y". */
export function formatCompactRelativeUnix(unixSeconds: number, nowMs = Date.now()): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return "";
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - unixSeconds * 1_000) / 1_000));
  if (elapsedSeconds < 60) return "now";
  if (elapsedSeconds < 3_600) return `${Math.floor(elapsedSeconds / 60)}m`;
  if (elapsedSeconds < 86_400) return `${Math.floor(elapsedSeconds / 3_600)}h`;
  if (elapsedSeconds < 1_209_600) return `${Math.floor(elapsedSeconds / 86_400)}d`;
  if (elapsedSeconds < 5_184_000) return `${Math.floor(elapsedSeconds / 604_800)}w`;
  if (elapsedSeconds < 31_536_000) return `${Math.floor(elapsedSeconds / 2_592_000)}mo`;
  return `${Math.floor(elapsedSeconds / 31_536_000)}y`;
}

/** Formats a millisecond timestamp as a short elapsed label for status controls such as "just now" or "5m ago". */
export function formatShortElapsedMs(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return "";
  const compact = formatCompactRelativeUnix(Math.floor(timestampMs / 1_000), nowMs);
  return compact === "now" ? "just now" : compact ? `${compact} ago` : "";
}
