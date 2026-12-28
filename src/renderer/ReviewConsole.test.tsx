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
import { PULL_REQUEST_MOVED_MESSAGE } from "../shared/types";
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
  describe("images", () => {
    const url = "https://github.com/user-attachments/assets/00000000-0000-4000-8000-000000000001";
    const show = (body: string): void => {
      vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", body }), rateLimit: null });
      renderConsole();
    };

    it("shows images from pasted HTML and skips the rest of the HTML", async () => {
      show(`Intro <img width="320" alt="Inline" src="${url}" /> text\n\n<table><tr><td><img alt="Block" src="https://example.test/b.png" onerror="alert(1)"></td></tr></table>\n\n<!-- <img alt="Hidden" src="https://example.test/c.png"> -->\n\n<img alt="Unsafe" src="javascript:alert(1)">`);
      const inline = await screen.findByRole("img", { name: "Inline" });
      expect([inline.getAttribute("src"), inline.getAttribute("width")]).toEqual([url, "320"]);
      const block = screen.getByRole("img", { name: "Block" });
      expect(block.getAttribute("onerror")).toBeNull();
      expect(document.querySelector(".markdown-preview table")).toBeNull();
      expect(screen.queryByRole("img", { name: "Hidden" })).toBeNull();
      expect(screen.queryByRole("img", { name: "Unsafe" })).toBeNull();
    });

    it("loads a private attachment with the connected account after the direct load fails", async () => {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:attachment");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
      vi.mocked(githead.getGitHubImage).mockResolvedValue({ ok: true, data: { mimeType: "image/png", data: new Uint8Array([1]), byteLength: 1 }, rateLimit: null });
      show(`![Shot](${url})`);
      const direct = await screen.findByRole("img", { name: "Shot" });
      expect(githead.getGitHubImage).not.toHaveBeenCalled();
      fireEvent.error(direct);
      await waitFor(() => expect(screen.getByRole("img", { name: "Shot" }).getAttribute("src")).toBe("blob:attachment"));
      expect(githead.getGitHubImage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ repoPath, url }));
      fireEvent.error(screen.getByRole("img", { name: "Shot" }));
      expect(screen.getByText("Shot: Unable to display image.")).toBeTruthy();
      expect(githead.getGitHubImage).toHaveBeenCalledOnce();
    });

    it("explains why a private attachment could not load, and never sends other hosts to GitHub", async () => {
      vi.mocked(githead.getGitHubImage).mockResolvedValue({ ok: false, error: { kind: "unexpected", message: "Not shared.", retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "combined", rateLimit: null } });
      show(`![Shot](${url})\n\n![Other](https://example.test/a.png)`);
      fireEvent.error(await screen.findByRole("img", { name: "Shot" }));
      expect(await screen.findByText("Shot: Not shared.")).toBeTruthy();
      fireEvent.error(screen.getByRole("img", { name: "Other" }));
      expect(screen.getByText("Other: Unable to display image.")).toBeTruthy();
      expect(githead.getGitHubImage).toHaveBeenCalledOnce();
    });
  });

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

  it("says when lists are cut off and why the pull request cannot merge", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({
      ok: true,
      data: createPullRequestDetail({ number: 24, title: "Review console", commitCount: 240, canMerge: false, mergeStatus: "blocked", incompleteLists: { reviews: null, files: 3_000, checks: 1_001, commits: 240 } }),
      rateLimit: null
    });
    renderConsole();

    expect(await screen.findByText(/^Showing 0 of more than 0 reviews\./)).toBeTruthy();
    expect(screen.getByRole("complementary", { name: "Merge readiness" }).textContent).toContain("1 passed (not all loaded)");
    for (const [tab, count] of [["Files", "1 of 3,000"], ["Checks", "1 of 1,001"], ["Commits", "1 of 240"]] as const) {
      const trigger = screen.getByRole("tab", { name: new RegExp(`^${tab}`) });
      expect(trigger.textContent).toBe(`${tab}${count}`);
      await user.click(trigger);
      expect(screen.getByText(new RegExp(`^Showing ${count} ${tab.toLowerCase()}\\.`))).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Merge into main" }).hasAttribute("disabled")).toBe(true);
  });

  it("shows no cut-off notice when every list is complete", async () => {
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    renderConsole();
    await screen.findByRole("textbox", { name: "Write a comment" });
    expect(screen.queryByText(/^Showing /)).toBeNull();
    expect(screen.getByRole("tab", { name: /^Files/ }).textContent).toBe("Files1");
  });

  it("closes on Escape without trapping focus", async () => {
    const user = userEvent.setup();
    vi.mocked(githead.getGitHubPullRequestDetail).mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console" }), rateLimit: null });
    const { props } = renderConsole();
    const drawer = screen.getByRole("region", { name: "Review console" });
    const overview = within(drawer).getByRole("tab", { name: /Overview/ });
    overview.focus();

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

  describe("before the details load", () => {
    const author = { login: "taylor", avatarUrl: "", url: "https://github.com/taylor" };
    const withPreview = (number: number, body: string) => createPullRequest({ number, title: `Pull ${number}`, preview: { author, body, createdAt: "2026-05-30T10:00:00Z" } });
    type DetailResult = Awaited<ReturnType<typeof githead.getGitHubPullRequestDetail>>;
    const loaded = (number: number, body: string): DetailResult => ({ ok: true, data: createPullRequestDetail({ number, title: `Pull ${number}`, body }), rateLimit: null });
    const isDisabled = (name: string) => screen.getByRole("button", { name }).hasAttribute("disabled");

    it("shows the description from the list, and keeps its place when a newer one arrives", async () => {
      const pending = defer<DetailResult>();
      vi.mocked(githead.getGitHubPullRequestDetail).mockReturnValue(pending.promise);
      const { container } = renderConsole({ selection: { itemType: "pullRequest", item: withPreview(24, "First paragraph.\n\nOld ending.") } });

      const paragraph = await screen.findByText("First paragraph.");
      expect(isDisabled("Approve")).toBe(true);
      expect(isDisabled("Merge into main")).toBe(true);
      expect(screen.queryByRole("textbox", { name: "Write a comment" })).toBeNull();
      expect(screen.getByRole("complementary", { name: "Merge readiness" }).textContent).toContain("Loading");
      expect(screen.queryByText("No checks")).toBeNull();
      expect(screen.queryByText("No reviews")).toBeNull();
      const scroller = container.querySelector(".review-console-overview")!;
      scroller.scrollTop = 40;

      await act(async () => pending.resolve(loaded(24, "First paragraph.\n\nNew ending.")));

      await screen.findByText("New ending.");
      expect(screen.queryByText("Old ending.")).toBeNull();
      expect(screen.getByText("First paragraph.")).toBe(paragraph);
      expect(container.querySelector(".review-console-overview")).toBe(scroller);
      expect(scroller.scrollTop).toBe(40);
      expect(isDisabled("Approve")).toBe(false);
      expect(isDisabled("Merge into main")).toBe(false);
      expect(githead.getGitHubPullRequestDetail).toHaveBeenCalledTimes(1);
    });

    it("keeps the description and blocks review actions when the details fail, until a retry works", async () => {
      const user = userEvent.setup();
      vi.mocked(githead.getGitHubPullRequestDetail)
        .mockResolvedValueOnce({ ok: false, error: { kind: "authorization", message: "Checks are not accessible.", retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null } })
        .mockResolvedValue(loaded(24, "Why this changed."));
      renderConsole({ selection: { itemType: "pullRequest", item: withPreview(24, "Why this changed.") } });

      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain("Could not load comments, reviews, files, checks and commits: Checks are not accessible.");
      expect(await screen.findByText("Why this changed.")).toBeTruthy();
      expect(screen.getByRole("complementary", { name: "Merge readiness" }).textContent).toContain("Could not load");
      expect(screen.queryByText("No checks")).toBeNull();
      expect(isDisabled("Approve")).toBe(true);
      expect(isDisabled("Merge into main")).toBe(true);

      await user.click(screen.getByRole("tab", { name: "Checks" }));
      expect(screen.getByRole("alert").textContent).toContain("Checks are not accessible.");
      expect(screen.queryByText("No CI checks were returned.")).toBeNull();

      await user.click(screen.getByRole("button", { name: "Retry" }));
      await waitFor(() => expect(isDisabled("Approve")).toBe(false));
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("follows the selection when pull requests are switched quickly", async () => {
      const [first, second] = [defer<DetailResult>(), defer<DetailResult>()];
      vi.mocked(githead.getGitHubPullRequestDetail).mockImplementation(({ number }) => (number === 24 ? first : second).promise);
      const { container, props, rerender } = renderConsole({ selection: { itemType: "pullRequest", item: withPreview(24, "First description.") } });
      await screen.findByText("First description.");
      container.querySelector(".review-console-overview")!.scrollTop = 40;

      rerender(<TooltipProvider><ReviewConsole {...props} selection={{ itemType: "pullRequest", item: withPreview(25, "Second description.") }} /></TooltipProvider>);
      expect(screen.getByText("Second description.")).toBeTruthy();
      expect(screen.queryByText("First description.")).toBeNull();
      expect(container.querySelector(".review-console-overview")!.scrollTop).toBe(0);

      await act(async () => first.resolve(loaded(24, "Late first description.")));
      expect(screen.queryByText("Late first description.")).toBeNull();
      expect(isDisabled("Approve")).toBe(true);

      await act(async () => second.resolve(loaded(25, "Second description.")));
      await waitFor(() => expect(isDisabled("Approve")).toBe(false));
    });

    it("shows only the loading state when the list row has no description", async () => {
      vi.mocked(githead.getGitHubPullRequestDetail).mockReturnValue(new Promise(() => undefined));
      renderConsole();
      expect(screen.getByRole("status").textContent).toBe("Loading details");
      expect(screen.queryByText("No description provided.")).toBeNull();
      expect(isDisabled("Approve")).toBe(true);
    });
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

  it("asks the user to look again when the pull request moved before an approval", async () => {
    const user = userEvent.setup();
    const [shown, pushed] = ["a".repeat(40), "b".repeat(40)];
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: shown }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: pushed, commitCount: 7 }), rateLimit: null });
    vi.mocked(githead.approveGitHubPullRequest).mockResolvedValueOnce({
      ok: false,
      error: { kind: "validation", message: PULL_REQUEST_MOVED_MESSAGE, movedHeadSha: pushed, retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null }
    });
    renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Approve" }));

    expect((await screen.findByRole("alert")).textContent).toBe(PULL_REQUEST_MOVED_MESSAGE);
    expect(githead.approveGitHubPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ number: 24, sha: shown }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /Commits\s*7/ })).toBeTruthy());
    expect(githead.approveGitHubPullRequest).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(githead.approveGitHubPullRequest).toHaveBeenCalledTimes(2));
    expect(githead.approveGitHubPullRequest).toHaveBeenLastCalledWith(expect.objectContaining({ number: 24, sha: pushed }));
  });

  it("does not approve a commit that a refresh brought in until the user looks again", async () => {
    const user = userEvent.setup();
    const [shown, pushed] = ["a".repeat(40), "b".repeat(40)];
    vi.mocked(githead.getGitHubPullRequestDetail)
      .mockResolvedValueOnce({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: shown }), rateLimit: null })
      .mockResolvedValue({ ok: true, data: createPullRequestDetail({ number: 24, title: "Review console", sourceSha: pushed, commitCount: 7 }), rateLimit: null });
    renderConsole();
    await waitFor(() => expect(screen.getByRole("button", { name: "Approve" }).hasAttribute("disabled")).toBe(false));
    await user.click(screen.getByRole("button", { name: "Refresh details" }));
    await waitFor(() => expect(screen.getByRole("tab", { name: /Commits\s*7/ })).toBeTruthy());

    await user.click(screen.getByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toBe(PULL_REQUEST_MOVED_MESSAGE);
    expect(githead.approveGitHubPullRequest).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(githead.approveGitHubPullRequest).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ number: 24, sha: pushed })));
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
