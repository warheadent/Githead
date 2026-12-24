import { describe, expect, it } from "vite-plus/test";
import {
  ACTIVITY_LOG_MAX_BLOCKS,
  ACTIVITY_LOG_MAX_RAW_CHARS
} from "../renderer/activityLog";
import { REPOSITORY_SNAPSHOT_MAX_RETAINED_ITEMS } from "../renderer/repositorySnapshotCache";
import {
  DEFAULT_PERFORMANCE_DIAGNOSTIC_SAMPLE_LIMIT,
  PERFORMANCE_DIAGNOSTIC_PROCESS_METRIC_LIMIT
} from "./performanceDiagnostics";
import { DEFAULT_PROCESS_MAX_OUTPUT_BYTES } from "./processRunner";
import { IMMUTABLE_READ_CACHE_MAX_BYTES, IMMUTABLE_READ_CACHE_MAX_ENTRY_BYTES } from "./immutableReadCache";
import {
  HISTORY_PAGE_CACHE_IDLE_TTL_MS,
  HISTORY_PAGE_CACHE_MAX_BYTES,
  HISTORY_PAGE_CACHE_MAX_SESSIONS,
  HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES
} from "./gitHistoryPageCache";
import { REPO_PROBE_CACHE_MAX_ENTRIES } from "./gitRepoProbeCache";

describe("deterministic performance contracts", () => {
  it("keeps buffered text process output at or below eight MiB", () => {
    expect(DEFAULT_PROCESS_MAX_OUTPUT_BYTES).toBeLessThanOrEqual(8 * 1024 * 1024);
  });

  it("keeps renderer retained-item limits explicit and finite", () => {
    expect(REPOSITORY_SNAPSHOT_MAX_RETAINED_ITEMS).toBeLessThanOrEqual(20_000);
    expect(ACTIVITY_LOG_MAX_BLOCKS).toBeLessThanOrEqual(3_000);
    expect(ACTIVITY_LOG_MAX_RAW_CHARS).toBeLessThanOrEqual(2_000_000);
  });

  it("keeps diagnostic retention limits explicit and finite", () => {
    expect(DEFAULT_PERFORMANCE_DIAGNOSTIC_SAMPLE_LIMIT).toBeLessThanOrEqual(600);
    expect(PERFORMANCE_DIAGNOSTIC_PROCESS_METRIC_LIMIT).toBeLessThanOrEqual(64);
  });

  it("keeps the immutable Git read cache bounded by bytes", () => {
    expect(IMMUTABLE_READ_CACHE_MAX_BYTES).toBeLessThanOrEqual(64 * 1024 * 1024);
    expect(IMMUTABLE_READ_CACHE_MAX_ENTRY_BYTES).toBeLessThanOrEqual(IMMUTABLE_READ_CACHE_MAX_BYTES / 4);
  });

  it("keeps the commit history page cache explicitly bounded by bytes, sessions, and idle TTL", () => {
    expect(HISTORY_PAGE_CACHE_MAX_BYTES).toBeLessThanOrEqual(32 * 1024 * 1024);
    expect(HISTORY_PAGE_CACHE_MAX_SESSIONS).toBeLessThanOrEqual(16);
    expect(HISTORY_PAGE_CACHE_IDLE_TTL_MS).toBeLessThanOrEqual(120_000);
    expect(HISTORY_REF_FINGERPRINT_MAX_LOOSE_ENTRIES).toBeLessThanOrEqual(10_000);
  });

  it("keeps the saved repository probe cache bounded by entries", () => {
    expect(REPO_PROBE_CACHE_MAX_ENTRIES).toBeLessThanOrEqual(2_048);
  });
});
