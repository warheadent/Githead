// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import type { GitStashDetails, GitStashEntry } from "../shared/types";
import { useGitStashes } from "./useGitStashes";

const entries: GitStashEntry[] = ["first", "second", "third"].map((message, index) => ({
  ref: `stash@{${index}}`, hash: message, message, sourceBranch: "main", createdAt: "2026-09-07T00:00:00Z"
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup() {
  let savedEntries = entries;
  const getStashes = vi.fn(async () => savedEntries);
  const getStashDetails = vi.fn(async ({ stashRef }: { stashRef: string }): Promise<GitStashDetails> => ({
    stash: savedEntries.find((entry) => entry.ref === stashRef)!, files: []
  }));
  vi.stubGlobal("githead", { getStashes, getStashDetails });
  const hook = renderHook(() => useGitStashes("/repo", true, true));
  return { ...hook, getStashes, getStashDetails, removeFirst: () => {
    savedEntries = entries.slice(1).map((entry, index) => ({ ...entry, ref: `stash@{${index}}` }));
  } };
}

it("keeps the selected stash by hash when another stash is removed", async () => {
  const { result, removeFirst } = setup();
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));
  await act(() => result.current.select("stash@{1}"));
  removeFirst();
  await act(() => result.current.refresh());
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("second"));
  expect(result.current.state.selectedRef).toBe("stash@{0}");
  expect(result.current.state.details?.stash.ref).toBe("stash@{0}");
});

it("reloads details when the selected stash is removed and its ref is reused", async () => {
  const { result, removeFirst } = setup();
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));
  removeFirst();
  await act(() => result.current.refresh());
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("second"));
  expect(result.current.state.selectedRef).toBe("stash@{0}");
});

it("ignores an old details response after refreshing renumbered stashes", async () => {
  const { result, removeFirst, getStashDetails } = setup();
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));
  let resolveDetails!: (details: GitStashDetails) => void;
  getStashDetails.mockImplementationOnce(() => new Promise((resolve) => { resolveDetails = resolve; }));
  let selection!: Promise<void>;
  act(() => { selection = result.current.select("stash@{1}"); });
  removeFirst();
  await act(() => result.current.refresh());
  await waitFor(() => expect(result.current.state.details?.stash.ref).toBe("stash@{0}"));
  await act(async () => {
    resolveDetails({ stash: entries[1]!, files: [] });
    await selection;
  });
  expect(result.current.state.details?.stash.ref).toBe("stash@{0}");
  expect(result.current.state.details?.stash.hash).toBe("second");
});


it("ignores details requested while a refresh is in flight", async () => {
  const { result, getStashes, getStashDetails, removeFirst } = setup();
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));
  let resolveList!: (entries: GitStashEntry[]) => void;
  let resolveDetails!: (details: GitStashDetails) => void;
  getStashes.mockImplementationOnce(() => new Promise((resolve) => { resolveList = resolve; }));
  getStashDetails.mockImplementationOnce(() => new Promise((resolve) => { resolveDetails = resolve; }));
  let refresh!: Promise<void>;
  let selection!: Promise<void>;
  act(() => { refresh = result.current.refresh(); });
  act(() => { selection = result.current.select("stash@{0}"); });
  removeFirst();
  await act(async () => {
    resolveList(entries.slice(1).map((entry, index) => ({ ...entry, ref: `stash@{${index}}` })));
    await refresh;
  });
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("second"));
  await act(async () => {
    resolveDetails({ stash: entries[0]!, files: [] });
    await selection;
  });
  expect(result.current.state.details?.stash.hash).toBe("second");
  expect(result.current.state.selectedRef).toBe("stash@{0}");
});

it("keeps a stash detail error until the user retries", async () => {
  const getStashes = vi.fn(async () => entries);
  const getStashDetails = vi.fn<({ stashRef }: { stashRef: string }) => Promise<GitStashDetails>>()
    .mockRejectedValueOnce(new Error("Unable to read stash objects"))
    .mockImplementation(() => new Promise(() => undefined));
  vi.stubGlobal("githead", { getStashes, getStashDetails });
  const { result } = renderHook(() => useGitStashes("/repo", true, true));

  await act(async () => undefined);
  expect(getStashDetails).toHaveBeenCalledTimes(1);
  expect(result.current.state.detailsError).toBe("Unable to read stash objects");
  expect(result.current.state.detailsLoading).toBe(false);

  getStashDetails.mockResolvedValueOnce({ stash: entries[0]!, files: [] });
  await act(() => result.current.select(entries[0]!.ref));
  expect(getStashDetails).toHaveBeenCalledTimes(2);
  expect(result.current.state.details?.stash.hash).toBe("first");
  expect(result.current.state.detailsError).toBe("");
});

it("ignores a refresh kept from the previous repository", async () => {
  const getStashes = vi.fn(async () => entries);
  const getStashDetails = vi.fn(async (): Promise<GitStashDetails> => ({ stash: entries[0]!, files: [] }));
  vi.stubGlobal("githead", { getStashes, getStashDetails });
  const { result, rerender } = renderHook(({ repoPath }) => useGitStashes(repoPath, true, true), { initialProps: { repoPath: "/a" } });
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));
  const refreshA = result.current.refresh;
  rerender({ repoPath: "/b" });
  await waitFor(() => expect(result.current.state.details?.stash.hash).toBe("first"));

  await act(() => refreshA());

  expect(result.current.state).toMatchObject({ loadedRepoPath: "/b", loading: false, selectedRef: "stash@{0}" });
  expect(result.current.state.details?.stash.hash).toBe("first");
  expect(getStashes).toHaveBeenCalledTimes(2);
});

it("reports a diff error and drops the diff when another stash is selected", async () => {
  const getStashFileDiff = vi.fn().mockRejectedValueOnce(new Error("Unable to read the blob"));
  vi.stubGlobal("githead", {
    getStashes: vi.fn(async () => entries),
    getStashDetails: vi.fn(async ({ stashRef }: { stashRef: string }): Promise<GitStashDetails> => ({
      stash: entries.find((entry) => entry.ref === stashRef)!, files: stashRef === "stash@{0}" ? [{ path: "a.ts", status: "M" }] : []
    })),
    getStashFileDiff
  });
  const { result } = renderHook(() => useGitStashes("/repo", true, true));
  await waitFor(() => expect(result.current.state).toMatchObject({ selectedFilePath: "a.ts", diffError: "Unable to read the blob", diffLoading: false }));

  const diff = { kind: "text", path: "a.ts", text: "+line" };
  getStashFileDiff.mockResolvedValueOnce(diff);
  await act(async () => result.current.selectFile("a.ts"));
  expect(result.current.state).toMatchObject({ diff, diffError: "", diffLoading: false });

  await act(() => result.current.select("stash@{1}"));
  expect(result.current.state).toMatchObject({ selectedRef: "stash@{1}", selectedFilePath: null, diff: null, diffError: "" });
});
