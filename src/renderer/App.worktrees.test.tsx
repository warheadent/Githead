// @vitest-environment jsdom
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitWorktree, RepositoryGroup } from "../shared/types";
import { createOperationResult, createSummary, defer, emitRepoChanged, flushRendererAsync, githead, openBranchSwitcher, repoPath, waitForRepositoryWorkspace } from "./AppTestHarness";
import { App } from "./App";
import { RECENT_BRANCHES_STORAGE_KEY, readRecentBranches } from "./recentBranches";
import { REPOSITORY_ORGANIZATION_KEY } from "./repositoryOrganization";

const linked = "D:\\worktrees\\Githead\\t3-0fd5f42d-2cfbfae684f7c7fe";

function worktree(path: string, branch: string, overrides: Partial<GitWorktree> = {}): GitWorktree {
  return { path, head: "abc", branch, isMain: false, isBare: false, isDetached: false, locked: false, lockReason: null, prunable: false, prunableReason: null, ...overrides };
}

function group(linkedWorktree: GitWorktree | null = worktree(linked, "feature")): RepositoryGroup {
  return {
    id: "d:\\githead\\.git", kind: "git", anchorPath: repoPath, lastUsedPath: repoPath, recentPaths: [repoPath], commonDir: "D:\\Githead\\.git", error: "",
    worktrees: [worktree(repoPath, "main", { isMain: true }), ...(linkedWorktree ? [linkedWorktree] : [])]
  };
}

const switcherName = (): string | null => screen.getByRole("button", { name: /^Switch repository/ }).getAttribute("aria-label");

describe("App worktrees", () => {
  beforeEach(() => {
    window.localStorage.removeItem(RECENT_BRANCHES_STORAGE_KEY);
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([group()]);
    vi.mocked(githead.getRepoSummary).mockImplementation(async (path) => createSummary({
      repoPath: path,
      ...(path === linked ? { mainWorktreePath: repoPath } : {}),
      branch: path === linked ? "feature" : "main",
      branches: [
        { name: "main", current: path === repoPath, upstream: null, worktreePath: repoPath },
        { name: "feature", current: path === linked, upstream: null, worktreePath: linked }
      ]
    }));
  });

  function openLinkedAtStartup(): void {
    vi.mocked(githead.getRepoRecents).mockResolvedValue([{ anchorPath: repoPath, lastUsedPath: linked }]);
  }

  it("names the repository in the header when a linked worktree opens from the branch switcher", async () => {
    const user = userEvent.setup();
    render(<App />);
    await waitForRepositoryWorkspace();
    expect(switcherName()).toBe("Switch repository: Githead");

    const branches = await openBranchSwitcher(user);
    await user.click(within(branches).getByRole("option", { name: "feature, Opens worktree t3-0fd5f42d-2cfbfae684f7c7fe" }));

    await waitFor(() => expect(switcherName()).toBe(`Switch repository: Githead, worktree at ${linked}`));
    expect(githead.switchBranch).not.toHaveBeenCalled();
  });

  it("uses the repository's alias for a worktree before the first group scan finishes", async () => {
    window.localStorage.setItem(REPOSITORY_ORGANIZATION_KEY, JSON.stringify({
      version: 1, projects: [], expandedWorktrees: [],
      repositories: { [repoPath.toLowerCase()]: { alias: "My repo", pinned: false, hidden: false, projectId: "" } }
    }));
    openLinkedAtStartup();
    vi.mocked(githead.getRepositoryGroups).mockReturnValue(defer<RepositoryGroup[]>().promise);
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(switcherName()).toBe(`Switch repository: My repo, worktree at ${linked}`));
  });

  it("shares recent branches between a worktree and its main checkout", async () => {
    openLinkedAtStartup();
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(readRecentBranches(repoPath)).toEqual(["feature"]));
    expect(readRecentBranches(linked)).toEqual([]);
  });

  it("opens the main checkout at startup when the last used worktree was deleted", async () => {
    const user = userEvent.setup();
    openLinkedAtStartup();
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([group(null)]);
    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => request.repoPath === linked
      ? { ...await readIdentity(request), isValid: false, folderMissing: true, validationErrors: ["No such file or directory"] }
      : readIdentity(request));

    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(switcherName()).toBe("Switch repository: Githead"));
    const notice = await screen.findByRole("region", { name: "Worktree folder missing" });
    expect(notice.textContent).toContain(linked);
    await waitFor(() => expect(githead.addRepoRecent).toHaveBeenCalledWith({ repoPath, anchorPath: repoPath }));

    await user.click(within(notice).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Worktree folder missing" })).toBeNull());
  });

  it("opens the main checkout when the open worktree is deleted, which also ends its inherited trust", async () => {
    const user = userEvent.setup();
    openLinkedAtStartup();
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(switcherName()).toBe(`Switch repository: Githead, worktree at ${linked}`));
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalled());
    await flushRendererAsync();

    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    vi.mocked(githead.getRepoTrust).mockImplementation(async (request) => ({ trusted: request.repoPath !== linked }));
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => request.repoPath === linked
      ? { ...await readIdentity(request), isValid: false, folderMissing: true, validationErrors: ["No such file or directory"] }
      : readIdentity(request));
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([group(worktree(linked, "feature", { prunable: true }))]);
    act(() => emitRepoChanged({ repoPath: linked, reason: "filesystem" }));

    await screen.findByRole("region", { name: "Worktree folder missing" }, { timeout: 5_000 });
    await waitFor(() => expect(switcherName()).toBe("Switch repository: Githead"));
    expect(githead.addRepoTrust).not.toHaveBeenCalled();
    // The worktree list is read again, so the branch no longer offers to open the deleted folder.
    const branches = await openBranchSwitcher(user);
    expect(await within(branches).findByRole("option", { name: /^feature, Missing worktree/ })).toBeTruthy();
  });

  it("shows an error when the open worktree's folder stays behind without its repository", async () => {
    openLinkedAtStartup();
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(switcherName()).toBe(`Switch repository: Githead, worktree at ${linked}`));
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalled());
    await flushRendererAsync();
    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    vi.mocked(githead.getRepoTrust).mockImplementation(async (request) => ({ trusted: request.repoPath !== linked }));
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => (
      { ...await readIdentity(request), isValid: false, validationErrors: ["Selected folder is not a Git repository."] }));
    act(() => emitRepoChanged({ repoPath: linked, reason: "filesystem" }));

    expect(await screen.findByText(/Selected folder is not a Git repository/, undefined, { timeout: 5_000 })).toBeTruthy();
    expect(githead.addRepoTrust).not.toHaveBeenCalled();
  });

  it("recovers when the open worktree was invalid only for a moment", async () => {
    openLinkedAtStartup();
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(switcherName()).toBe(`Switch repository: Githead, worktree at ${linked}`));
    await waitFor(() => expect(githead.getRepoStatus).toHaveBeenCalled());
    await flushRendererAsync();
    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    let trusted = false;
    let valid = false;
    vi.mocked(githead.getRepoTrust).mockImplementation(async (request) => ({ trusted: request.repoPath !== linked || trusted }));
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => valid
      ? readIdentity(request)
      : { ...await readIdentity(request), isValid: false, validationErrors: ["Selected folder is not a Git repository."] });
    act(() => emitRepoChanged({ repoPath: linked, reason: "filesystem" }));
    await screen.findByText(/Selected folder is not a Git repository/, undefined, { timeout: 5_000 });

    trusted = true;
    valid = true;
    await waitFor(() => expect(screen.queryByText(/Selected folder is not a Git repository/)).toBeNull(), { timeout: 5_000 });
    expect(switcherName()).toBe(`Switch repository: Githead, worktree at ${linked}`);
    expect(githead.addRepoTrust).not.toHaveBeenCalled();
  });

  it("asks for trust once when the user declines it for a linked worktree", async () => {
    openLinkedAtStartup();
    vi.mocked(githead.getRepoTrust).mockResolvedValue({ trusted: false });
    vi.mocked(githead.addRepoTrust).mockResolvedValue({ trusted: false });
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(githead.addRepoTrust).toHaveBeenCalledTimes(1));
    for (let count = 0; count < 3; count += 1) {
      // Closing the native dialog focuses the window again.
      act(() => { window.dispatchEvent(new Event("blur")); window.dispatchEvent(new Event("focus")); });
      await flushRendererAsync();
    }
    expect(githead.addRepoTrust).toHaveBeenCalledTimes(1);
  });

  it("opens the main checkout after a deletion that was still running when Githead noticed", async () => {
    openLinkedAtStartup();
    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    let reads = 0;
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => {
      const identity = await readIdentity(request);
      if (request.repoPath !== linked) return identity;
      reads += 1;
      return { ...identity, isValid: false, validationErrors: ["Not a repository"], ...(reads > 2 ? { folderMissing: true } : {}) };
    });
    render(<App />);
    await screen.findByRole("region", { name: "Worktree folder missing" }, { timeout: 5_000 });
    await waitFor(() => expect(switcherName()).toBe("Switch repository: Githead"));
  });

  it("shows the setup screen when the main checkout is missing too", async () => {
    openLinkedAtStartup();
    const readIdentity = vi.mocked(githead.getRepoIdentity).getMockImplementation()!;
    vi.mocked(githead.getRepoIdentity).mockImplementation(async (request) => (
      { ...await readIdentity(request), isValid: false, folderMissing: true, validationErrors: ["No such file or directory"] }));
    render(<App />);
    expect(await screen.findByRole("button", { name: "Open repository" })).toBeTruthy();
    expect(vi.mocked(githead.getRepoIdentity).mock.calls.map(([request]) => request.repoPath)).toEqual([linked, repoPath]);
  });

  it("clears a missing worktree from the branch it still reserves", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getRepositoryGroups).mockResolvedValue([group(worktree(linked, "feature", { prunable: true, prunableReason: "gitdir file points to non-existent location" }))]);
    vi.mocked(githead.checkWorktreeRemoval).mockResolvedValue({ repoPath, worktreePath: linked, canRemove: true, canForceRemove: false, isClean: true, reason: "", folderMissing: true });
    vi.mocked(githead.removeWorktree).mockResolvedValue(createOperationResult());
    render(<App />);
    await waitForRepositoryWorkspace();
    await waitFor(() => expect(githead.getRepositoryGroups).toHaveBeenCalled());

    const branches = await openBranchSwitcher(user);
    await user.click(await within(branches).findByRole("option", { name: "feature, Missing worktree t3-0fd5f42d-2cfbfae684f7c7fe" }));
    const dialog = await screen.findByRole("dialog", { name: "Remove missing worktree?" });
    const remove = within(dialog).getByRole("button", { name: "Remove worktree" }) as HTMLButtonElement;
    await waitFor(() => expect(remove.disabled).toBe(false));
    await user.click(remove);
    await waitFor(() => expect(githead.removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ repoPath, worktreePath: linked, force: false, recordOnly: true })));
  });
});
