// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { useGitHubAutoRefresh } from "./useGitHubAutoRefresh";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useGitHubAutoRefresh", () => {
  it("polls on the configured cadence without overlapping requests", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    renderHook(() => useGitHubAutoRefresh({ enabled: true, intervalMs: 5_000, refresh }));

    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(refresh).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(refresh).toHaveBeenCalledTimes(1);

    await act(async () => { finish(); await Promise.resolve(); });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("pauses after blur and refreshes immediately when focus returns", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockResolvedValue(undefined);
    renderHook(() => useGitHubAutoRefresh({ enabled: true, intervalMs: 30_000, refresh }));

    act(() => window.dispatchEvent(new Event("blur")));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(refresh).not.toHaveBeenCalled();

    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await Promise.resolve();
    });
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops polling when disabled", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockResolvedValue(undefined);
    const { rerender } = renderHook(({ enabled }) => useGitHubAutoRefresh({ enabled, intervalMs: 5_000, refresh }), {
      initialProps: { enabled: true }
    });

    rerender({ enabled: false });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(refresh).not.toHaveBeenCalled();
  });

  it("stays paused when the interval changes during a poll that outlives the window's focus", async () => {
    vi.useFakeTimers();
    let finish!: () => void;
    const refresh = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const { rerender } = renderHook(({ intervalMs }) => useGitHubAutoRefresh({ enabled: true, intervalMs, refresh }), {
      initialProps: { intervalMs: 30_000 }
    });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(refresh).toHaveBeenCalledTimes(1);

    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    act(() => window.dispatchEvent(new Event("blur")));
    await act(async () => finish());
    rerender({ intervalMs: 60_000 });
    await act(() => vi.advanceTimersByTimeAsync(180_000));
    expect(refresh).toHaveBeenCalledTimes(1);

    vi.mocked(document.hasFocus).mockReturnValue(true);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("waits for focus when it starts in a visible window behind another one", async () => {
    vi.useFakeTimers();
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    const refresh = vi.fn().mockResolvedValue(undefined);
    renderHook(() => useGitHubAutoRefresh({ enabled: true, intervalMs: 5_000, refresh }));
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(refresh).not.toHaveBeenCalled();

    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(refresh).not.toHaveBeenCalled();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps the failure backoff when the interval changes", async () => {
    vi.useFakeTimers();
    const refresh = vi.fn().mockRejectedValue(new Error("Offline"));
    const { rerender } = renderHook(({ intervalMs }) => useGitHubAutoRefresh({ enabled: true, intervalMs, refresh }), {
      initialProps: { intervalMs: 5_000 }
    });
    await act(() => vi.advanceTimersByTimeAsync(5_000));
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(refresh).toHaveBeenCalledTimes(2);

    rerender({ intervalMs: 10_000 });
    await act(() => vi.advanceTimersByTimeAsync(39_999));
    expect(refresh).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(refresh).toHaveBeenCalledTimes(3);
  });
});
