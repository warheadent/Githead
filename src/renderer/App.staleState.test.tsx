// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  chooseSwitcherOption, createAiSettings, createPullRecovery, createRunResult, createStatusFile, createSummary, createTextDiff, defer, emitRepoChanged,
  flushRendererAsync, githead, openAddRepository, openSettings, repoPath, repositoryRecents, updateStateCallback, createUpdateState, waitForRepositoryWorkspace
} from "./AppTestHarness";
import { App } from "./App";
import type { AiSettings, GitFileDiff, GitHubConnectionStatus, RepositoryRecent } from "../shared/types";

describe("pull recovery after the repository changed", { timeout: 20_000 }, () => {
  it("reads what the recovery allows again after the working files are clean", async () => {
    const user = userEvent.setup();
    const dirty = createSummary({ branch: "feature/recovery", files: [createStatusFile("a.txt", { worktreeStatus: "M", isUnstaged: true })] });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(dirty);
    vi.mocked(githead.getPullRecovery).mockResolvedValue(createPullRecovery({ workingFiles: "changed" }));
    render(<App />);
    expect(await screen.findByRole("button", { name: "Reapply my 2 local commits" })).toHaveProperty("disabled", true);
    await user.click(screen.getByRole("button", { name: "Keep current branch" }));

    vi.mocked(githead.getRepoSummary).mockResolvedValue({ ...dirty, files: [] });
    vi.mocked(githead.getPullRecovery).mockResolvedValue(createPullRecovery());
    act(() => emitRepoChanged({ reason: "filesystem" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /a\.txt/ })).toBeNull());
    expect(screen.queryByRole("dialog", { name: "Remote branch history changed" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Resolve remote history change" }));
    expect(await screen.findByRole("button", { name: "Reapply my 2 local commits" })).toHaveProperty("disabled", false);
  });

  it("does not call the working files clean when Git could not check them", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ branch: "feature/recovery" }));
    vi.mocked(githead.getPullRecovery).mockResolvedValue(createPullRecovery({ workingFiles: "unknown" }));
    render(<App />);
    const dialog = await screen.findByRole("dialog", { name: "Remote branch history changed" });
    expect(within(dialog).queryByText("Clean")).toBeNull();
    expect(within(dialog).getByRole("status").textContent).toContain("Git could not check the working files");
    for (const name of ["Reapply my 2 local commits", "Match the remote branch"]) {
      expect(within(dialog).getByRole("button", { name })).toHaveProperty("disabled", true);
    }
  });

  it("keeps the recovery that a pull returned when an older read ends later", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ branch: "feature/recovery" }));
    const olderReads = defer<null>();
    vi.mocked(githead.getPullRecovery).mockReturnValue(olderReads.promise);
    vi.mocked(githead.runGitAction).mockResolvedValue({ ...createRunResult("pull", { exitCode: 1 }), pullRecovery: createPullRecovery() });
    render(<App />);
    await user.click(await screen.findByRole("button", { name: /^Pull$/ }));
    expect(await screen.findByRole("dialog", { name: "Remote branch history changed" })).toBeTruthy();

    vi.mocked(githead.getPullRecovery).mockReturnValue(new Promise(() => undefined));
    await act(async () => { olderReads.resolve(null); });
    await flushRendererAsync();
    expect(screen.getByRole("dialog", { name: "Remote branch history changed" })).toBeTruthy();
  });

  it("pulls on another branch instead of reopening the recovery of the first one", async () => {
    const user = userEvent.setup();
    const summary = createSummary({ branch: "feature/recovery" });
    vi.mocked(githead.getRepoSummary).mockResolvedValue(summary);
    vi.mocked(githead.getPullRecovery).mockResolvedValue(createPullRecovery());
    render(<App />);
    await user.click(await screen.findByRole("button", { name: "Keep current branch" }));

    vi.mocked(githead.getRepoSummary).mockResolvedValue({ ...summary, branch: "main" });
    vi.mocked(githead.getPullRecovery).mockResolvedValue(null);
    vi.mocked(githead.runGitAction).mockResolvedValue(createRunResult("pull"));
    act(() => emitRepoChanged({ reason: "filesystem-metadata" }));
    await user.click(await screen.findByRole("button", { name: /^Pull$/ }));
    await waitFor(() => expect(githead.runGitAction).toHaveBeenCalledWith(expect.objectContaining({ action: "pull" })));
  });
});

describe("selected diff", { timeout: 20_000 }, () => {
  it("does not show a late diff under another file", async () => {
    const files = ["a.txt", "b.txt"].map((path) => createStatusFile(path, { worktreeStatus: "M", isUnstaged: true }));
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files }));
    const pending = defer<GitFileDiff>();
    vi.mocked(githead.getFileDiff).mockReturnValue(pending.promise);
    render(<App />);
    const first = await screen.findByRole("option", { name: /a\.txt/ });
    fireEvent.click(screen.getByRole("option", { name: /b\.txt/ }));
    fireEvent.click(first, { ctrlKey: true });
    await waitFor(() => expect(githead.getFileDiff).toHaveBeenLastCalledWith(expect.objectContaining({ path: "a.txt" })));

    // Something outside Githead reverts a.txt, so b.txt becomes the primary selected file.
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [files[1]!] }));
    act(() => emitRepoChanged({ reason: "filesystem" }));
    await waitFor(() => expect(screen.queryByRole("option", { name: /a\.txt/ })).toBeNull());
    await act(async () => { pending.resolve(createTextDiff("a.txt", "content of a")); });
    expect(screen.queryByText(/content of a/)).toBeNull();
  });
});

describe("opening the open repository again", { timeout: 20_000 }, () => {
  it("keeps its sync settings and identity", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.chooseRepo).mockResolvedValue(repoPath);
    vi.mocked(githead.getGitIdentity).mockResolvedValue({
      scope: "global", repositoryOverrideEnabled: false, name: "Ada", email: "ada@example.test",
      repository: { name: "", email: "" }, global: { name: "Ada", email: "ada@example.test" }
    });
    render(<App />);
    await waitForRepositoryWorkspace();
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Open local folder…" }));
    await waitFor(() => expect(githead.getRepoIdentity).toHaveBeenCalledTimes(2));
    await flushRendererAsync();

    await openSettings(user);
    expect(screen.getByLabelText("Name")).toHaveProperty("value", "Ada");
  });
});

describe("settings", { timeout: 20_000 }, () => {
  it("returns to the stored preferences when two quick saves fail", async () => {
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({ files: [createStatusFile("a.txt", { worktreeStatus: "M", isUnstaged: true })] }));
    vi.mocked(githead.getFileDiff).mockResolvedValue(createTextDiff("a.txt", "text"));
    vi.mocked(githead.saveAppSettings).mockRejectedValue(new Error("The settings file is read-only."));
    render(<App />);
    fireEvent.click(await screen.findByRole("option", { name: /a\.txt/ }));
    const wrap = await screen.findByRole("button", { name: /wrap/i });
    const pressed = wrap.getAttribute("aria-pressed");
    fireEvent.click(wrap);
    fireEvent.keyDown(window, { key: "=", ctrlKey: true });
    await waitFor(() => expect(githead.saveAppSettings).toHaveBeenCalledTimes(2));
    await flushRendererAsync();
    expect(screen.getByRole("button", { name: /wrap/i }).getAttribute("aria-pressed")).toBe(pressed);
    expect(githead.setWindowZoomFactor).toHaveBeenLastCalledWith(1);
  });

  it("writes nothing while one section is invalid", async () => {
    const user = userEvent.setup();
    render(<App />);
    await openSettings(user);
    await user.click(screen.getByRole("tab", { name: "AI" }));
    await user.clear(screen.getByLabelText("Model"));
    await user.type(screen.getByLabelText("Model"), "vendor/other");
    await user.click(screen.getByRole("tab", { name: "Sync" }));
    await user.clear(screen.getByLabelText("Auto-fetch interval"));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Enter an auto-fetch interval.")).toBeTruthy();
    expect(githead.saveAiSettings).not.toHaveBeenCalled();
  });

  it("uses a saved section although a later one failed", async () => {
    const user = userEvent.setup();
    const saved: AiSettings = createAiSettings("anthropic");
    vi.mocked(githead.saveAiSettings).mockResolvedValue(saved);
    vi.mocked(githead.saveAppSettings).mockRejectedValue(new Error("Disk full."));
    render(<App />);
    await openSettings(user);
    await user.click(screen.getByRole("tab", { name: "AI" }));
    await user.selectOptions(screen.getByLabelText("Provider"), "anthropic");
    await user.click(screen.getByRole("tab", { name: "Sync" }));
    await user.clear(screen.getByLabelText("Auto-fetch interval"));
    await user.type(screen.getByLabelText("Auto-fetch interval"), "15");
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Disk full.")).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(await screen.findByRole("button", { name: "Discard changes" }));

    await openSettings(user);
    await user.click(screen.getByRole("tab", { name: "AI" }));
    expect(screen.getByLabelText("Provider")).toHaveProperty("value", "anthropic");
  });
});

describe("GitHub connection", { timeout: 20_000 }, () => {
  it("replaces the first check when the user connects from the add-repository popover", async () => {
    const user = userEvent.setup();
    const connected: GitHubConnectionStatus = { state: "authenticated", source: "githubApp", accountLogin: "octocat", repositoryAccess: "granted", message: "Connected.", failure: null };
    vi.mocked(githead.beginGitHubDeviceFlow).mockResolvedValue({ flowId: "flow", userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", intervalSeconds: 0, expiresAt: "2099-01-01T00:00:00Z" });
    vi.mocked(githead.pollGitHubDeviceFlow).mockResolvedValue({ state: "connected", connection: connected });
    vi.mocked(githead.getGitHubConnection).mockResolvedValue(connected);
    render(<App />);
    await waitForRepositoryWorkspace();
    await openAddRepository(user);
    await user.click(await screen.findByRole("button", { name: "Connect GitHub" }));
    expect(await screen.findByText(/octocat/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText(/Checking GitHub connection/)).toBeNull());
    await waitFor(() => expect(screen.queryByText("ABCD-1234")).toBeNull());
  });
});

describe("change upstream", { timeout: 20_000 }, () => {
  it("opens without the error of an earlier attempt", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepoSummary).mockResolvedValue(createSummary({
      remoteBranches: [{ name: "origin/main", remote: "origin", branch: "main" }, { name: "origin/feature", remote: "origin", branch: "feature" }]
    }));
    vi.mocked(githead.setBranchUpstream).mockResolvedValue({ repoPath, exitCode: 1, stdout: "", stderr: "Unable to set upstream." });
    render(<App />);
    await chooseSwitcherOption(/^Change upstream…/, user);
    await user.click(screen.getByRole("option", { name: /^origin\/feature/ }));
    expect(await within(screen.getByRole("dialog", { name: "Quick switcher" })).findByRole("alert")).toBeTruthy();
    await user.keyboard("{Escape}{Escape}{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Quick switcher" })).toBeNull());

    await chooseSwitcherOption(/^Change upstream…/, user);
    expect(within(screen.getByRole("dialog", { name: "Quick switcher" })).queryByRole("alert")).toBeNull();
  });
});

describe("app update", { timeout: 20_000 }, () => {
  it("still offers a known update after a request that never reached the main process", async () => {
    const user = userEvent.setup();
    const available = createUpdateState({ enabled: true, status: "available", availableVersion: "2.0.0" });
    vi.mocked(githead.getUpdateState).mockResolvedValue(available);
    vi.mocked(githead.downloadUpdate).mockRejectedValue(new Error("Connection to the main process was lost."));
    render(<App />);
    await waitForRepositoryWorkspace();
    await user.click(await screen.findByRole("button", { name: "Update available" }));
    const failed = await screen.findByRole("button", { name: /Connection to the main process was lost/ });
    await user.click(failed);
    await waitFor(() => expect(githead.downloadUpdate).toHaveBeenCalledTimes(2));

    act(() => updateStateCallback!({ ...available, status: "downloaded", downloadedVersion: "2.0.0" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: /Connection to the main process was lost/ })).toBeNull());
  });
});

describe("repository order on the setup screen", { timeout: 20_000 }, () => {
  const paths = ["D:\\One", "D:\\Two", "D:\\Three", "D:\\Four"];

  async function renderSetup(): Promise<void> {
    vi.mocked(githead.getRepoRecents).mockResolvedValue(repositoryRecents(...paths));
    vi.mocked(githead.getRepoSummary).mockImplementation(async (path) => ({ ...createSummary({ repoPath: path }), isValid: false, validationErrors: ["Not a repository."] }));
    render(<App />);
    await screen.findByRole("button", { name: `Reorder ${paths[0]}` });
  }
  const order = (): string[] => screen.getAllByRole("button", { name: /^Reorder D:/ }).map((button) => button.getAttribute("aria-label")!.replace("Reorder ", ""));

  it("ignores the reply to an earlier move", async () => {
    await renderSetup();
    const first = defer<RepositoryRecent[]>();
    const second = defer<RepositoryRecent[]>();
    vi.mocked(githead.reorderRepoRecents).mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    fireEvent.keyDown(screen.getByRole("button", { name: `Reorder ${paths[0]}` }), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("button", { name: `Reorder ${paths[0]}` }), { key: "ArrowDown" });
    const moved = [paths[1]!, paths[2]!, paths[0]!, paths[3]!];
    expect(order()).toEqual(moved);

    await act(async () => { first.resolve(repositoryRecents(paths[1]!, paths[0]!, paths[2]!, paths[3]!)); });
    expect(order()).toEqual(moved);
    // A failed last save returns to the order that was stored, not to the one from before both moves.
    await act(async () => { second.reject(new Error("Unable to write.")); });
    expect(order()).toEqual([paths[1], paths[0], paths[2], paths[3]]);
  });

  it("does not move a repository after a press that was not a drag", async () => {
    await renderSetup();
    fireEvent.mouseDown(screen.getByRole("button", { name: `Reorder ${paths[0]}` }), { button: 2 });
    fireEvent.mouseUp(screen.getByRole("button", { name: `Reorder ${paths[2]}` }));
    fireEvent.mouseDown(screen.getByRole("button", { name: `Reorder ${paths[0]}` }), { button: 0 });
    fireEvent.mouseUp(document.body);
    fireEvent.mouseUp(screen.getByRole("button", { name: `Reorder ${paths[2]}` }));
    expect(githead.reorderRepoRecents).not.toHaveBeenCalled();
  });
});
