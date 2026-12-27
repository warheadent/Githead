// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GitOperationResult } from "../shared/types";
import { createSummary, defer, githead, gitOutputCallback, openWorkspaceView, repoPath } from "./AppTestHarness";
import { App } from "./App";

async function startCheckout() {
  const user = userEvent.setup();
  const pending = defer<GitOperationResult>();
  vi.mocked(githead.checkoutRemoteBranch).mockReturnValueOnce(pending.promise);
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
    remoteBranches: [{ name: "origin/feature/review", remote: "origin", branch: "feature/review" }]
  }));
  render(<App />);
  await screen.findByText("main");
  await user.click(screen.getByRole("button", { name: "Switch branch" }));
  await user.click(await screen.findByRole("option", { name: /feature\/review.*origin/ }));
  await waitFor(() => expect(githead.checkoutRemoteBranch).toHaveBeenCalledOnce());
  const { operationId } = vi.mocked(githead.checkoutRemoteBranch).mock.calls[0]![0];
  const emit = (text: string, runId = operationId): void => act(() => gitOutputCallback?.({
    repoPath, runId, action: "switch", stream: "stderr", text, timestamp: "2026-01-01T00:00:00Z", progressOnly: true
  }));
  const finish = (): Promise<void> => act(async () => {
    pending.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "Switched to a new branch 'feature/review'\n" });
    await pending.promise;
  });
  return { user, emit, finish };
}

describe("checkout progress", { timeout: 20_000 }, () => {
  // Good test: caught a progress banner that stayed after the checkout.
  it("shows live file progress and removes it when the checkout ends", async () => {
    const { user, emit, finish } = await startCheckout();
    const bar = await screen.findByRole("progressbar", { name: "Checking out origin/feature/review" });
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    expect(screen.getByText("Preparing files…")).toBeTruthy();

    emit("Updating files:  30% (300/1000)\rUpdating files:  4");
    emit("5% (450/1000)\r");
    expect(bar.getAttribute("aria-valuenow")).toBe("45");
    expect(screen.getByText("Updating files · 450 of 1,000")).toBeTruthy();
    emit("Updating files:  90% (900/1000)\r", "another-operation");
    expect(bar.hasAttribute("aria-valuenow")).toBe(false);
    emit("Updating files:  60% (600/1000)\r");
    expect(bar.getAttribute("aria-valuenow")).toBe("60");

    await finish();
    await waitFor(() => expect(screen.queryByRole("progressbar")).toBeNull());
    await openWorkspaceView("Activity log", user);
    const log = (await screen.findByRole("log")).textContent;
    expect(log).toContain("Switched to a new branch");
    expect(log).not.toContain("Updating files");
  });

  it("does not flash for a checkout that finishes at once", async () => {
    const { finish } = await startCheckout();
    await finish();
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 500)); });
    expect(screen.queryByRole("progressbar")).toBeNull();
  });
});
