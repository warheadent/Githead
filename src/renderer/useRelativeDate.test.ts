// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import { useRelativeDate } from "./useRelativeDate";

it("updates the label as time passes and renders only when its text changes", () => {
  vi.useFakeTimers({ now: Date.parse("2026-01-01T00:05:00Z") });
  let renders = 0;
  const { result, unmount } = renderHook(() => { renders += 1; return useRelativeDate("2026-01-01T00:00:00Z"); });
  expect(result.current).toBe("5 minutes ago");

  act(() => { vi.advanceTimersByTime(60_000); });
  expect(result.current).toBe("6 minutes ago");
  act(() => { vi.advanceTimersByTime(54 * 60_000); });
  expect(result.current).toBe("1 hour ago");
  const settled = renders;
  act(() => { vi.advanceTimersByTime(20 * 60_000); });
  expect(renders).toBe(settled);

  unmount();
  expect(vi.getTimerCount()).toBe(0);
  vi.useRealTimers();
});
