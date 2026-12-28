// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Tabs } from "@/components/ui/tabs";
import { PersistentWorkspaceTabsContent, WorkspacePanelStateProvider, WorkspacePanelStateStore } from "./workspacePanelState";

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("keeps the saved scroll position when the panel closes before it was restored", () => {
  vi.useFakeTimers();
  const store = new WorkspacePanelStateStore();
  store.writeScrollPosition("/repo", "files", "key:list", { top: 300, left: 0 });
  const workspace = (view: string) => <WorkspacePanelStateProvider store={store} namespace="/repo"><Tabs value={view}>
    <PersistentWorkspaceTabsContent panelKey="files" active={view === "files"} preserveMount value="files">
      <div data-workspace-scroll-key="list" data-testid="list" />
    </PersistentWorkspaceTabsContent>
  </Tabs></WorkspacePanelStateProvider>;

  const { rerender } = render(workspace("files"));
  rerender(workspace("other"));
  expect(store.readScrollPosition("/repo", "files", "key:list")?.top).toBe(300);

  rerender(workspace("files"));
  act(() => { vi.advanceTimersByTime(34); });
  expect(screen.getByTestId("list").scrollTop).toBe(300);
  screen.getByTestId("list").scrollTop = 120;
  rerender(workspace("other"));
  expect(store.readScrollPosition("/repo", "files", "key:list")?.top).toBe(120);
});
