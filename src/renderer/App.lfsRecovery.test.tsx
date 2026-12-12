// @vitest-environment jsdom
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import type { GitFileDiff, GitImageSide, GitOperationResult } from "../shared/types";
import { createStatusFile, createSummary, defer, githead, repoPath } from "./AppTestHarness";
import { App } from "./App";

const filePath = "assets/image.png";
function imageDiff(after: GitImageSide): GitFileDiff {
  return { path: filePath, side: "unstaged", kind: "image", text: "", before: { status: "absent" }, after };
}

function setImageDiff(diff: GitFileDiff): void {
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile(filePath, { isUnstaged: true, worktreeStatus: "M" })] }));
  vi.mocked(githead.getFileDiff).mockResolvedValue(diff);
}

it("downloads a missing LFS video on request, allows a retry, and opens the player after success", async () => {
  const user = userEvent.setup();
  const file = createStatusFile("clip.mp4", { isUnstaged: true, worktreeStatus: "M" });
  vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [file] }));
  vi.mocked(githead.getFileDiff).mockResolvedValue({ path: file.path, kind: "text", side: "unstaged", text: "LFS pointer diff" });
  vi.mocked(githead.getFilePreviewVideo)
    .mockResolvedValueOnce({ status: "lfs-missing", byteLength: 12500000, downloadId: "selected-video" })
    .mockResolvedValueOnce({ status: "available", url: "githead-video://preview/clip.mp4" });
  const download = defer<GitOperationResult>();
  vi.mocked(githead.fetchLfsVideo)
    .mockResolvedValueOnce({ repoPath, exitCode: 1, stdout: "", stderr: "Remote unavailable" })
    .mockReturnValueOnce(download.promise);
  render(<App />);
  await user.click(await screen.findByRole("option", { name: /clip\.mp4/ }));
  await user.click(await screen.findByRole("button", { name: "Preview" }));
  const button = await screen.findByRole("button", { name: "Download missing Git LFS video preview" });
  expect(screen.getByText(/12.5 MB/)).toBeTruthy();
  expect(githead.fetchLfsVideo).not.toHaveBeenCalled();
  await user.click(button);
  expect(await screen.findByText(/Unable to download the video/)).toBeTruthy();
  expect(githead.fetchLfsVideo).toHaveBeenCalledWith({ repoPath, downloadId: "selected-video", operationId: expect.any(String) });
  expect(githead.fetchLfsImageVersions).not.toHaveBeenCalled();
  await user.click(button);
  expect(button.hasAttribute("disabled")).toBe(true);
  expect(githead.getFilePreviewVideo).toHaveBeenCalledTimes(1);
  act(() => download.resolve({ repoPath, exitCode: 0, stdout: "", stderr: "" }));
  expect(await screen.findByLabelText("Video preview for clip.mp4")).toBeTruthy();
  expect(githead.getFilePreviewVideo).toHaveBeenCalledTimes(2);
});

describe("Git LFS image recovery", () => {
  it("repairs a corrupt preview only when the user activates Retry preview", async () => {
    const user = userEvent.setup();
    setImageDiff(imageDiff({ status: "lfs-corrupt", byteLength: 76047, fetchable: true }));
    vi.mocked(githead.fetchLfsImageVersions).mockResolvedValue({ repoPath, exitCode: 0, stdout: "Downloaded LFS image preview.", stderr: "" });
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /assets\/image\.png/ }));
    expect(await screen.findByText(/Local LFS image is corrupt/)).toBeTruthy();
    expect(githead.fetchLfsImageVersions).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Retry corrupt Git LFS image preview" }));
    await waitFor(() => expect(githead.fetchLfsImageVersions).toHaveBeenCalledWith({ context: "status", repoPath, path: filePath, side: "unstaged", operationId: expect.any(String) }));
    await waitFor(() => expect(githead.getFileDiff).toHaveBeenCalledTimes(2));
  });

  it("shows an uncommitted corrupt version without a download action", async () => {
    const user = userEvent.setup();
    setImageDiff(imageDiff({ status: "lfs-corrupt", byteLength: 76047, fetchable: false }));
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /assets\/image\.png/ }));
    expect(await screen.findByText(/Local LFS image is corrupt/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry corrupt Git LFS image preview" })).toBeNull();
    expect(githead.fetchLfsImageVersions).not.toHaveBeenCalled();
  });

  it.each([
    { reason: "oversized" as const, message: "Image is larger than the 10 MiB preview limit. Open the file in an external image viewer." }
  ])("shows $reason guidance without a download action", async ({ reason, message }) => {
    const user = userEvent.setup();
    setImageDiff(imageDiff({ status: "unavailable", reason, message }));
    render(<App />);
    await user.click(await screen.findByRole("option", { name: /assets\/image\.png/ }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Git LFS image preview/ })).toBeNull();
    expect(githead.fetchLfsImageVersions).not.toHaveBeenCalled();
  });
});
