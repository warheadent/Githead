// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { createStatusFile, createSummary, defer, emitRepoChanged, githead, repoPath, repositoryRecents, switchToRepository } from "./AppTestHarness";
import { App } from "./App";
import type { GitBehaviorSettings, RepoSummary } from "../shared/types";

const staged = [createStatusFile("src/a.ts", { indexStatus: "M", isStaged: true })];
const unstaged = [createStatusFile("src/a.ts", { worktreeStatus: "M", isUnstaged: true })];

async function renderComposer(summary: Partial<RepoSummary>, gitBehaviors: Partial<GitBehaviorSettings> = {}): Promise<HTMLElement> {
  const settings = await githead.getAppSettings();
  vi.mocked(githead.getAppSettings).mockResolvedValue({ ...settings, gitBehaviors: { ...settings.gitBehaviors, ...gitBehaviors } });
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ branch: "main", upstream: "origin/main", ...summary }));
  render(<App />);
  await screen.findByRole("option", { name: /src\/a\.ts/ });
  return screen.getByRole("textbox", { name: "Commit message" });
}

describe("Remote check before a commit", { timeout: 15_000 }, () => {
  it("starts once when the user begins a commit message, not once per key", async () => {
    const user = userEvent.setup();
    const message = await renderComposer({ files: staged });
    expect(githead.prepareRemoteCheck).not.toHaveBeenCalled();

    await user.type(message, "fix: a longer message");
    expect(githead.prepareRemoteCheck).toHaveBeenCalledTimes(1);
    expect(githead.prepareRemoteCheck).toHaveBeenCalledWith({ repoPath, operationId: expect.any(String) });
  });

  it("asks again for the next message, so a remote that recovered is noticed", async () => {
    const user = userEvent.setup();
    const message = await renderComposer({ files: staged });
    await user.type(message, "a");
    await user.click(screen.getByRole("button", { name: "Commit 1 file" }));
    await waitFor(() => expect(message).toHaveProperty("value", ""));
    await user.type(message, "b");
    expect(githead.prepareRemoteCheck).toHaveBeenCalledTimes(2);
  });

  it("asks again while the user keeps typing for a long time", async () => {
    const user = userEvent.setup();
    const message = await renderComposer({ files: staged });
    await user.type(message, "a");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 15_001);
    try {
      await user.type(message, "b");
      expect(githead.prepareRemoteCheck).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("starts when files are staged after the message was written", async () => {
    const user = userEvent.setup();
    const message = await renderComposer({ files: unstaged });
    await user.type(message, "fix: message first");
    expect(githead.prepareRemoteCheck).not.toHaveBeenCalled();

    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ branch: "main", upstream: "origin/main", files: staged }));
    act(() => emitRepoChanged());
    await waitFor(() => expect(githead.prepareRemoteCheck).toHaveBeenCalledTimes(1));
  });

  it.each<[string, Partial<RepoSummary>, Partial<GitBehaviorSettings>]>([
    ["nothing is staged", { files: unstaged }, {}],
    ["the branch has no upstream", { files: staged, upstream: null }, {}],
    ["the check is turned off", { files: staged }, { requireUpToDateUpstreamBeforeCommit: false }],
    ["every commit must make its own check", { files: staged }, { remoteCheckLeaseSeconds: 0 }]
  ])("stays quiet when %s", async (_name, summary, gitBehaviors) => {
    const user = userEvent.setup();
    const message = await renderComposer(summary, gitBehaviors);
    await user.type(message, "fix: message");
    expect(githead.prepareRemoteCheck).not.toHaveBeenCalled();
  });

  it("does not hold up the commit button, and is cancelled when the repository changes", async () => {
    const user = userEvent.setup();
    const otherPath = "D:\\Other";
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(repoPath, otherPath));
    vi.mocked(githead.prepareRemoteCheck).mockReturnValue(defer<void>().promise);
    const message = await renderComposer({ files: staged });
    await user.type(message, "fix: message");
    expect(screen.getByRole("button", { name: "Commit 1 file" }).hasAttribute("disabled")).toBe(false);

    const { operationId } = vi.mocked(githead.prepareRemoteCheck).mock.calls[0]![0];
    await switchToRepository(otherPath, user);
    await waitFor(() => expect(githead.cancelGitOperation).toHaveBeenCalledWith({ operationId }));
  });
});
