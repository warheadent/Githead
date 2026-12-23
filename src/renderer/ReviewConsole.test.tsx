// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  createIssue,
  createIssueDetail,
  createPullRequest,
  createPullRequestDetail,
  defer,
  githead,
  repoPath
} from "./AppTestHarness";
import { ReviewConsole } from "./ReviewConsole";

const pullRequest = createPullRequest({ number: 24, title: "Review console", url: "https://github.com/openai/githead/pull/24" });

function renderConsole(overrides: Partial<React.ComponentProps<typeof ReviewConsole>> = {}) {
  const props: React.ComponentProps<typeof ReviewConsole> = {
    repoPath,
    githubFullName: "openai/githead",
    selection: { itemType: "pullRequest", item: pullRequest },
    onClose: vi.fn(),
    onCheckout: vi.fn(),
    onOpenExternalUrl: vi.fn(),
    onMerged: vi.fn(),
    ...overrides
  };
  return { ...render(<TooltipProvider><ReviewConsole {...props} /></TooltipProvider>), props };
}

describe("ReviewConsole", () => {
  it("rechecks merge availability when details change during confirmation", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", canMerge: false, mergeStatus: "blocked" }), rateLimit: null });
    renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Merge into main" }));
    await user.click(screen.getByRole("button", { name: "Refresh details" }));
    await screen.findByText("Blocked");

    const confirm = screen.getByRole("button", { name: "Confirm merge" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    await user.click(confirm);
    expect(githead.mergeGitHubPullRequest).not.toHaveBeenCalled();
  });

  it.each(["unknown outcome", "connection failure"] as const)("keeps a comment draft and explains recovery after %s", async (outcome) => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    if (outcome === "connection failure") vi.mocked(githead.commentOnGitHubItem).mockRejectedValue(new Error("Connection lost."));
    else vi.mocked(githead.commentOnGitHubItem).mockResolvedValue({
      ok: false,
      error: { kind: "timeout", message: "Connection lost.", retryable: false, retryAfterAt: null, outcomeUnknown: true, source: "rest", rateLimit: null }
    });
    renderConsole();
    const input = await screen.findByRole("textbox", { name: "Write a comment" });
    await user.type(input, "Please keep this comment draft.");
    await user.click(screen.getByRole("button", { name: "Add comment" }));

    expect((await screen.findByRole("alert")).textContent).toContain("GitHub may have accepted the request.");
    expect(screen.getByRole("alert").textContent).toContain("Refresh details or check GitHub before trying again.");
    expect((input as HTMLTextAreaElement).value).toBe("Please keep this comment draft.");
    expect(githead.commentOnGitHubItem).toHaveBeenCalledTimes(1);
  });

  it("focuses each console's own comment input when its label is clicked", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    vi.mocked(githead.getGitHubIssueDetail).mockResolvedValue({ ok: true, data: createIssueDetail({ number: 12, title: "Issue console" }), rateLimit: null });
    renderConsole();
    await screen.findByRole("textbox", { name: "Write a comment" });
    renderConsole({ selection: { itemType: "issue", item: createIssue({ number: 12, title: "Issue console" }) } });
    const issueConsole = within(await screen.findByRole("region", { name: "Issue console" }));
    const issueInput = await issueConsole.findByRole("textbox");

    await user.click(issueConsole.getByText("Write a comment"));
    expect(document.activeElement).toBe(issueInput);

    const pullRequestConsole = within(screen.getByRole("region", { name: "Review console" }));
    await user.click(pullRequestConsole.getByText("Write a comment"));
    expect(document.activeElement).toBe(pullRequestConsole.getByRole("textbox", { name: "Write a comment" }));
    expect(issueConsole.getByRole("textbox", { name: "Write a comment" })).toBe(issueInput);
  });

  it("ignores comment results after switching repositories with the same item number", async () => {
    const user = userEvent.setup();
    const pending = defer<Awaited<ReturnType<typeof githead.commentOnGitHubItem>>>();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    vi.mocked(githead.commentOnGitHubItem).mockReturnValue(pending.promise);
    const { props, rerender } = renderConsole();
    await user.type(await screen.findByRole("textbox", { name: "Write a comment" }), "First repository comment.");
    await user.click(screen.getByRole("button", { name: "Add comment" }));

    rerender(<TooltipProvider><ReviewConsole {...props} repoPath="/other-repo" githubFullName="openai/other" /></TooltipProvider>);
    const input = await screen.findByRole("textbox", { name: "Write a comment" });
    expect((input as HTMLTextAreaElement).value).toBe("");
    await user.type(input, "Second repository draft.");
    await act(async () => { pending.resolve({ ok: true, data: { number: 24, url: pullRequest.url, merged: false, message: "Comment added." }, rateLimit: null }); });

    expect((input as HTMLTextAreaElement).value).toBe("Second repository draft.");
    expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(2);
  });

  it("refreshes cached details, keeps them visible on failure, and retries", async () => {
    const user = userEvent.setup();
    const pending = defer<Awaited<ReturnType<typeof githead.getGitHubPullRequestDetail>>>();
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Updated review" }), rateLimit: null });
    renderConsole();
    await screen.findByRole("textbox", { name: "Write a comment" });

    await user.click(screen.getByRole("button", { name: "Refresh details" }));
    expect(screen.getByRole("button", { name: "Refresh details" }).hasAttribute("disabled")).toBe(true);
    expect(screen.getByRole("region", { name: "Review console" })).toBeTruthy();
    pending.resolve({ ok: false, error: { kind: "offline", message: "Network unavailable.", retryable: true, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null } });

    expect((await screen.findByText(/Showing cached details/)).textContent).toContain("Network unavailable.");
    expect(screen.getByRole("textbox", { name: "Write a comment" })).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("region", { name: "Updated review" });
    expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(3);
  });

  it("shows GitHub-style added and removed line totals in pull request details", async () => {
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({
      ok: true,
      data: createPullRequestDetail({ number: 24, title: "Review console", additions: 18, deletions: 7 }),
      rateLimit: null
    });
    renderConsole();

    const drawer = await screen.findByRole("region", { name: "Review console" });
    expect(within(drawer).getByRole("group", { name: "Line changes" })).toBeTruthy();
    expect(within(drawer).getByLabelText("18 lines added").textContent).toBe("+18");
    expect(within(drawer).getByLabelText("7 lines removed").textContent).toBe("−7");
  });

  it("supports tab keyboard navigation and Escape without trapping focus", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    const { props } = renderConsole();
    const drawer = screen.getByRole("region", { name: "Review console" });
    expect(within(drawer).getAllByRole("button", { name: /Open on GitHub/ })).toHaveLength(1);
    expect(within(drawer).queryByRole("button", { name: "Comment" })).toBeNull();
    const overview = within(drawer).getByRole("tab", { name: /Overview/ });
    overview.focus();
    await user.keyboard("{ArrowRight}");
    expect(within(drawer).getByRole("tab", { name: /Files/ }).getAttribute("aria-selected")).toBe("true");

    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);
    outside.remove();
  });

  it("names the merge target before details load and checks out from the footer", async () => {
    const user = userEvent.setup();
    const pending = defer<Awaited<ReturnType<typeof githead.getGitHubPullRequestDetail>>>();
    vi.mocked(githead.getGitHubPullRequestDetail).mockReturnValue(pending.promise);
    const { props } = renderConsole({ selection: { itemType: "pullRequest", item: createPullRequest({ number: 24, title: "Review console", targetBranch: "release" }) } });

    const merge = screen.getByRole("button", { name: "Merge into release" });
    expect(merge.hasAttribute("disabled")).toBe(true);

    await user.click(screen.getByRole("button", { name: "Check out" }));
    expect(props.onCheckout).toHaveBeenCalledWith(expect.objectContaining({ number: 24 }));
    await act(async () => pending.resolve({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", targetBranch: "release" }), rateLimit: null }));
  });

  it("shows approve progress and mutation errors inside the drawer", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    const pending = defer<Awaited<ReturnType<typeof githead.approveGitHubPullRequest>>>();
    vi.mocked(githead.approveGitHubPullRequest).mockReturnValue(pending.promise);
    renderConsole();

    const approve = await screen.findByRole("button", { name: "Approve" });
    await user.click(approve);
    expect(approve.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText("Approving pull request")).toBeTruthy();

    pending.resolve({
      ok: false,
      error: { kind: "authorization", message: "Approval is not permitted.", retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null }
    });
    expect((await screen.findByRole("alert")).textContent).toBe("Approval is not permitted.");
  });

  it("submits comments and refreshes detail after success", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    renderConsole();

    await user.type(await screen.findByRole("textbox", { name: "Write a comment" }), "Looks good to me.");
    await user.click(screen.getByRole("button", { name: "Add comment" }));

    await waitFor(() => expect(githead.commentOnGitHubItem).toHaveBeenCalledWith(expect.objectContaining({
      repoPath,
      itemType: "pullRequest",
      number: 24,
      body: "Looks good to me.",
      operationId: expect.any(String)
    })));
    await waitFor(() => expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(2));
    expect((screen.getByRole("textbox", { name: "Write a comment" }) as HTMLTextAreaElement).value).toBe("");
  });

  it("submits issue comments from the footer Comment button and focuses an empty composer", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubIssueDetail).mockResolvedValue({ ok: true, data: createIssueDetail({ number: 12, title: "Issue console" }), rateLimit: null });
    renderConsole({ selection: { itemType: "issue", item: createIssue({ number: 12, title: "Issue console" }) } });

    const drawer = within(await screen.findByRole("region", { name: "Issue console" }));
    const input = await drawer.findByRole("textbox", { name: "Write a comment" });
    expect(drawer.queryByRole("button", { name: "Add comment" })).toBeNull();
    const commentButton = drawer.getByRole("button", { name: "Comment" });

    await user.click(commentButton);
    expect(document.activeElement).toBe(input);
    expect(githead.commentOnGitHubItem).not.toHaveBeenCalled();

    await user.type(input, "Reproduced on Windows.");
    await user.click(commentButton);
    await waitFor(() => expect(githead.commentOnGitHubItem).toHaveBeenCalledWith(expect.objectContaining({
      repoPath,
      itemType: "issue",
      number: 12,
      body: "Reproduced on Windows."
    })));
    await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe(""));
    expect(githead.commentOnGitHubItem).toHaveBeenCalledTimes(1);
  });

  it("shows supported issue metadata and backed external links", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubIssueDetail).mockResolvedValue({ ok: true, data: createIssueDetail({
      number: 12,
      title: "Issue console",
      state: "closed",
      closedAt: "2026-05-31T10:00:00Z",
      comments: [{ id: "comment-1", kind: "issue", author: { login: "alex", avatarUrl: "", url: "https://github.com/alex" }, body: "Tracked here.", createdAt: "2026-05-30T11:00:00Z", updatedAt: "2026-05-30T11:00:00Z", url: "comment-url", path: null, line: null, side: null, diffHunk: null }],
      assignees: [{ login: "alex", avatarUrl: "", url: "https://github.com/alex" }],
      labels: [{ name: "enhancement", color: "84b6eb" }],
      milestone: { number: 2, title: "Next", url: "https://github.com/openai/githead/milestone/2" },
      linkedPullRequests: [{ number: 31, title: "Fix issue", state: "open", url: "https://github.com/openai/githead/pull/31" }]
    }), rateLimit: null });
    const { props } = renderConsole({ selection: { itemType: "issue", item: createIssue({ number: 12, title: "Issue console", state: "closed" }) } });

    const drawer = await screen.findByRole("region", { name: "Issue console" });
    expect(within(drawer).queryByRole("tab")).toBeNull();
    expect(within(drawer).getByRole("heading", { name: "Activity" })).toBeTruthy();
    expect(within(drawer).getByText("1 comment")).toBeTruthy();
    expect(within(drawer).getByText("Tracked here.")).toBeTruthy();
    expect(within(drawer).getByText("enhancement")).toBeTruthy();
    expect(within(drawer).queryByRole("button", { name: /^Merge/ })).toBeNull();
    expect(within(drawer).queryByRole("button", { name: "Check out" })).toBeNull();
    expect(within(drawer).getByRole("button", { name: "Comment" })).toBeTruthy();

    await user.click(within(drawer).getByRole("button", { name: "alex" }));
    await user.click(within(drawer).getByRole("button", { name: "Next" }));
    await user.click(within(drawer).getByRole("button", { name: /#31 Fix issue/ }));
    expect(props.onOpenExternalUrl).toHaveBeenNthCalledWith(1, "https://github.com/alex");
    expect(props.onOpenExternalUrl).toHaveBeenNthCalledWith(2, "https://github.com/openai/githead/milestone/2");
    expect(props.onOpenExternalUrl).toHaveBeenNthCalledWith(3, "https://github.com/openai/githead/pull/31");
  });

  it("merges only the commit that was shown when the question opened", async () => {
    const user = userEvent.setup();
    const [shown, pushed] = ["a".repeat(40), "b".repeat(40)];
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: shown }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: pushed }), rateLimit: null });
    vi.mocked(githead.mergeGitHubPullRequest).mockResolvedValueOnce({
      ok: false,
      error: { kind: "unexpected", message: "Head branch was modified. Review and try the merge again.", retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null }
    });
    const { props } = renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Merge into main" }));
    await user.click(screen.getByRole("button", { name: "Refresh details" }));
    await waitFor(() => expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(2));

    await user.click(screen.getByRole("button", { name: "Confirm merge" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Head branch was modified.");
    expect(githead.mergeGitHubPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ number: 24, sha: shown }));
    await waitFor(() => expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(3));
    expect(props.onMerged).not.toHaveBeenCalled();

    await user.click(await screen.findByRole("button", { name: "Merge into main" }));
    await user.click(screen.getByRole("button", { name: "Confirm merge" }));
    await waitFor(() => expect(props.onMerged).toHaveBeenCalledTimes(1));
    expect(githead.mergeGitHubPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ number: 24, sha: pushed }));
  });

  it("does not merge when a double-click opens the confirmation", async () => {
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(false));

    // Browsers count the second click of a double-click even when another button has replaced the first one.
    fireEvent.click(screen.getByRole("button", { name: "Merge into main" }), { detail: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }), { detail: 2 });
    expect(githead.mergeGitHubPullRequest).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: "Confirm merge" })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Confirm merge" }), { detail: 1 });
    await waitFor(() => expect(githead.mergeGitHubPullRequest).toHaveBeenCalledTimes(1));
  });

  it("does not approve when a double-click dismisses the merge confirmation", async () => {
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(false));
    fireEvent.click(screen.getByRole("button", { name: "Merge into main" }), { detail: 1 });

    fireEvent.click(within(screen.getByRole("group", { name: "Confirm merge" })).getByRole("button", { name: "Cancel" }), { detail: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }), { detail: 2 });
    expect(githead.approveGitHubPullRequest).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Approve" }), { detail: 1 });
    await waitFor(() => expect(githead.approveGitHubPullRequest).toHaveBeenCalledTimes(1));
  });

  it("keeps the cursor in an empty issue composer when Comment is double-clicked", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubIssueDetail).mockResolvedValue({ ok: true, data: createIssueDetail({ number: 12, title: "Issue console" }), rateLimit: null });
    renderConsole({ selection: { itemType: "issue", item: createIssue({ number: 12, title: "Issue console" }) } });
    const input = await screen.findByRole("textbox", { name: "Write a comment" });

    await user.dblClick(screen.getByRole("button", { name: "Comment" }));

    expect(document.activeElement).toBe(input);
    expect(githead.commentOnGitHubItem).not.toHaveBeenCalled();
  });

  it("requires confirmation, disables non-mergeable requests, and reports successful merges", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    const onMerged = vi.fn();
    const { unmount } = renderConsole({ onMerged });
    await waitFor(() => expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Merge into main" }));
    expect(githead.mergeGitHubPullRequest).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Confirm merge" }));
    await waitFor(() => expect(githead.mergeGitHubPullRequest).toHaveBeenCalledWith(expect.objectContaining({ number: 24, operationId: expect.any(String) })));
    await waitFor(() => expect(onMerged).toHaveBeenCalledTimes(1));
    unmount();

    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 25, title: "Conflicting", mergeable: false, mergeStatus: "conflicting", canMerge: false }), rateLimit: null });
    renderConsole({ selection: { itemType: "pullRequest", item: createPullRequest({ number: 25, title: "Conflicting" }) } });
    const merge = await screen.findByRole("button", { name: "Merge into main" });
    expect(merge.hasAttribute("disabled")).toBe(true);
    await screen.findByLabelText("GitHub reports merge conflicts.");
    const trigger = merge.parentElement!;
    expect(trigger.tabIndex).toBe(0);
    trigger.focus();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("conflicts");
    expect(trigger.getAttribute("aria-describedby")).toBe(tooltip.id);
  });

  it("renders file patches through DiffRows in the Files tab", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({
      ok: true,
      data: createPullRequestDetail({
        number: 24,
        title: "Review console",
        files: [
          {
            path: "src/example.ts",
            previousPath: null,
            status: "modified",
            additions: 1,
            deletions: 1,
            patch: "@@ -1,1 +1,1 @@\n-const before = 1;\n+const after = 2;",
            url: "https://github.com/openai/githead/blob/main/src/example.ts"
          }
        ]
      }),
      rateLimit: null
    });
    renderConsole();

    await user.click(await screen.findByRole("tab", { name: /Files/ }));
    const diffRegion = screen.getByRole("region", { name: "Diff for src/example.ts" });
    await waitFor(() => expect(within(diffRegion).getByText(/const after = 2;/)).toBeTruthy());
  });

  it("preserves an unsent pull request comment draft when switching tabs", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({
      ok: true,
      data: createPullRequestDetail({ number: 24, title: "Review console" }),
      rateLimit: null
    });
    renderConsole();

    const input = await screen.findByLabelText("Write a comment");
    await user.type(input, "half written draft");

    await user.click(screen.getByRole("tab", { name: /Files/ }));
    expect(screen.queryByLabelText("Write a comment")).toBeNull();

    await user.click(screen.getByRole("tab", { name: /Overview/ }));
    const restored = await screen.findByLabelText<HTMLTextAreaElement>("Write a comment");
    expect(restored.value).toBe("half written draft");
  });

  it("clears the remounted pull request composer when an in-flight comment succeeds after switching tabs", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({
      ok: true,
      data: createPullRequestDetail({ number: 24, title: "Review console" }),
      rateLimit: null
    });
    let resolveComment!: (result: Awaited<ReturnType<typeof githead.commentOnGitHubItem>>) => void;
    vi.mocked(githead.commentOnGitHubItem).mockImplementation(() => new Promise((resolve) => {
      resolveComment = resolve;
    }));
    renderConsole();

    const input = await screen.findByLabelText("Write a comment");
    await user.type(input, "submitted before tab switch");
    await user.click(screen.getByRole("button", { name: "Add comment" }));

    await user.click(screen.getByRole("tab", { name: /Files/ }));
    await user.click(screen.getByRole("tab", { name: /Overview/ }));
    const remounted = await screen.findByLabelText<HTMLTextAreaElement>("Write a comment");
    expect(remounted.value).toBe("submitted before tab switch");

    resolveComment({ ok: true, data: { number: 24, url: "https://github.com/openai/githead/pull/24", merged: false, message: "Comment added." }, rateLimit: null });
    await waitFor(() => expect(remounted.value).toBe(""));
  });
});
