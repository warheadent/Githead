// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { createGitheadMock } from "./AppTestHarness";
import { useMarkdownFilePreview } from "./useFilePreview";
import type { GitFilePreview } from "@/shared/types";

afterEach(cleanup);
it("keeps cached text during refresh, ignores cancelled replies, and retries after a failure", async () => {
  window.githead = createGitheadMock();
  const request = { repoPath: "/repo", path: "README.md", source: { kind: "working" } as const };
  const pending: ((value: GitFilePreview) => void)[] = [];
  vi.mocked(window.githead.getFilePreview).mockResolvedValueOnce({ path: request.path, text: "# Original" })
    .mockImplementation(() => new Promise((resolve) => pending.push(resolve)));
  const { result, rerender } = renderHook(({ version, enabled }) => useMarkdownFilePreview(request, version, enabled), { initialProps: { version: 1, enabled: true } });
  await waitFor(() => expect(result.current.text).toBe("# Original"));
  rerender({ version: 1, enabled: false });
  rerender({ version: 1, enabled: true });
  expect(window.githead.getFilePreview).toHaveBeenCalledTimes(1);
  rerender({ version: 2, enabled: true });
  expect(result.current.text).toBe("# Original");
  expect(result.current.loading).toBe(true);
  rerender({ version: 3, enabled: true });
  await act(async () => pending[0]!({ path: request.path, text: "# Stale" }));
  expect(result.current.text).toBe("# Original");
  await act(async () => pending[1]!({ path: request.path, text: "# Latest" }));
  expect(result.current.text).toBe("# Latest");
  vi.mocked(window.githead.getFilePreview).mockRejectedValueOnce(new Error("Read failed"));
  rerender({ version: 4, enabled: true });
  await waitFor(() => expect(result.current.error).toBe("Read failed"));
  expect(result.current.text).toBe("# Latest");
  vi.mocked(window.githead.getFilePreview).mockResolvedValueOnce({ path: request.path, text: "# Recovered" });
  rerender({ version: 4, enabled: false });
  rerender({ version: 4, enabled: true });
  await waitFor(() => expect(result.current.text).toBe("# Recovered"));
});

it("reports loading only while a read runs", () => {
  window.githead = createGitheadMock();
  vi.mocked(window.githead.getFilePreview).mockReturnValue(new Promise(() => undefined));
  const readme = { repoPath: "/repo", path: "README.md", source: { kind: "working" } as const };
  const { result, rerender } = renderHook(({ request, enabled }: { request: typeof readme | null; enabled: boolean }) => useMarkdownFilePreview(request, 1, enabled), {
    initialProps: { request: readme as typeof readme | null, enabled: true }
  });
  expect(result.current.loading).toBe(true);
  rerender({ request: readme, enabled: false });
  expect(result.current.loading).toBe(false);
  rerender({ request: null, enabled: true });
  expect(result.current).toMatchObject({ loading: false, text: null, error: "" });
});
