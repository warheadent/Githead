// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { createWorkflowRun, createWorkflowRunDetail, defer, githead, repoPath } from "./AppTestHarness";
import { gitHubQueryStore } from "./useGitHubQueries";
import { WorkflowRunConsole } from "./WorkflowRunConsole";

function renderConsole(overrides: Partial<React.ComponentProps<typeof WorkflowRunConsole>> = {}) {
  const props: React.ComponentProps<typeof WorkflowRunConsole> = {
    repoPath,
    githubFullName: "openai/githead",
    run: createWorkflowRun(),
    active: false,
    onClose: vi.fn(),
    onOpenExternalUrl: vi.fn(),
    onRunChanged: vi.fn(),
    ...overrides
  };
  const result = render(<TooltipProvider><WorkflowRunConsole {...props} /></TooltipProvider>);
  return {
    ...result,
    props,
    rerenderConsole: (next: Partial<typeof props>) => result.rerender(<TooltipProvider><WorkflowRunConsole {...props} {...next} /></TooltipProvider>)
  };
}

function refreshRun(runId = "1"): Promise<void> {
  return gitHubQueryStore.refresh({
    repository: { repoPath, githubFullName: "openai/githead" },
    resource: "workflowRunDetail",
    params: { runId }
  });
}

const RUNNING = { status: "in_progress", conclusion: null };

/** Returns each detail in turn, then keeps returning the last one. */
function mockDetails(...details: Array<Parameters<typeof createWorkflowRunDetail>[0]>): void {
  let index = 0;
  vi.mocked(githead.getGitHubWorkflowRunDetail).mockImplementation(async () => ({
    ok: true,
    data: createWorkflowRunDetail(details[Math.min(index++, details.length - 1)]),
    rateLimit: null
  }));
}

function createJobs(conclusions: Record<string, string>) {
  const job = createWorkflowRunDetail().jobs[0]!;
  return Object.entries(conclusions).map(([id, conclusion]) => ({ ...job, id, name: `job-${id}`, conclusion }));
}

function expandedJobNames(): string[] {
  return screen.queryAllByRole("button", { name: /^job-/, expanded: true }).map((button) => button.querySelector("strong")?.textContent ?? "");
}

describe("WorkflowRunConsole", () => {
  it("updates elapsed run, job, and step times without waiting for another GitHub response", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-07T12:00:10Z"));
    const run = createWorkflowRun({ status: "in_progress", conclusion: null, startedAt: "2026-09-07T12:00:00Z", updatedAt: "2026-09-07T12:00:02Z" });
    const detail = createWorkflowRunDetail({ ...run });
    detail.jobs = [{ ...detail.jobs[0]!, startedAt: run.startedAt, completedAt: "", status: "in_progress", conclusion: null, steps: [{ number: 1, name: "Build", status: "in_progress", conclusion: null, startedAt: run.startedAt, completedAt: "" }] }];
    vi.mocked(githead.getGitHubWorkflowRunDetail).mockResolvedValue({ ok: true, data: detail, rateLimit: null });
    const { rerenderConsole } = renderConsole({ run, active: true });
    await act(async () => { await Promise.resolve(); });
    expect(screen.getAllByText("10s", { exact: false })).toHaveLength(3);

    await act(() => vi.advanceTimersByTimeAsync(1_000));
    expect(screen.getAllByText("11s", { exact: false })).toHaveLength(3);
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(1);

    rerenderConsole({ run, active: false });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.queryByText("13s", { exact: false })).toBeNull();
    rerenderConsole({ run, active: true });
    expect(screen.getAllByText("13s", { exact: false })).toHaveLength(3);
  });

  it.each(["run", "repository", "origin", "unmount"] as const)("ignores a completed action after changing %s", async (change) => {
    const user = userEvent.setup();
    const pending = defer<Awaited<ReturnType<typeof githead.rerunGitHubWorkflowRun>>>();
    vi.mocked(githead.rerunGitHubWorkflowRun).mockReturnValue(pending.promise);
    const { props, rerenderConsole, unmount } = renderConsole();
    await screen.findByRole("main", { name: "Workflow jobs" });
    await user.click(screen.getByRole("button", { name: "Re-run all jobs" }));

    if (change === "unmount") unmount();
    else {
      rerenderConsole(change === "run" ? { run: createWorkflowRun({ id: "2" }) }
        : change === "repository" ? { repoPath: "D:\\Other" }
          : { githubFullName: "openai/other" });
      await waitFor(() => expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(2));
      await screen.findByRole("main", { name: "Workflow jobs" });
    }
    const requestCount = vi.mocked(githead.getGitHubWorkflowRunDetail).mock.calls.length;

    await act(async () => pending.resolve({
      ok: true,
      data: { runId: "1", url: props.run.url, message: "Old run was restarted." },
      rateLimit: null
    }));

    expect(props.onRunChanged).not.toHaveBeenCalled();
    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(requestCount);
    expect(screen.queryByText("Old run was restarted.")).toBeNull();
  });

  it.each(["failure", "rejection"] as const)("ignores an old cancellation %s while a new run action is pending", async (outcome) => {
    const user = userEvent.setup();
    const run = createWorkflowRun({ status: "in_progress", conclusion: null });
    vi.mocked(githead.getGitHubWorkflowRunDetail).mockImplementation(async ({ runId }) => ({
      ok: true,
      data: createWorkflowRunDetail({ ...run, id: runId }),
      rateLimit: null
    }));
    const oldPending = defer<Awaited<ReturnType<typeof githead.cancelGitHubWorkflowRun>>>();
    const newPending = defer<Awaited<ReturnType<typeof githead.cancelGitHubWorkflowRun>>>();
    vi.mocked(githead.cancelGitHubWorkflowRun).mockReturnValueOnce(oldPending.promise).mockReturnValueOnce(newPending.promise);
    const { props, rerenderConsole } = renderConsole({ run });
    await screen.findByRole("main", { name: "Workflow jobs" });

    const cancelRun = async (): Promise<void> => {
      await user.click(screen.getByRole("button", { name: "Cancel run" }));
      await user.click(within(screen.getByRole("group", { name: "Confirm workflow cancellation" })).getByRole("button", { name: "Cancel run" }));
    };
    await cancelRun();
    rerenderConsole({ run: { ...run, id: "2" } });
    await screen.findByRole("main", { name: "Workflow jobs" });
    await cancelRun();

    await act(async () => {
      if (outcome === "rejection") oldPending.reject(new Error("Old run cancellation failed."));
      else oldPending.resolve({
        ok: false,
        error: { kind: "authorization", message: "Old run cancellation failed.", retryable: false, retryAfterAt: null, outcomeUnknown: false, source: "rest", rateLimit: null }
      });
    });

    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel run" }).hasAttribute("disabled")).toBe(true);
    expect(props.onRunChanged).not.toHaveBeenCalled();
    await act(async () => newPending.resolve({
      ok: true,
      data: { runId: "2", url: run.url, message: "New run cancellation requested." },
      rateLimit: null
    }));
    expect(props.onRunChanged).toHaveBeenCalledTimes(1);
    expect(screen.getAllByText("New run cancellation requested.")).toHaveLength(2);
  });

  it("shows the initial job expanded without rendering it collapsed first", async () => {
    const { container, rerenderConsole } = renderConsole();
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(container, { attributes: true, attributeFilter: ["aria-expanded"], subtree: true });

    await screen.findByRole("list", { name: "build-linux steps" });
    rerenderConsole({ run: createWorkflowRun({ id: "2" }) });
    await screen.findByRole("list", { name: "build-linux steps" });

    changes.push(...observer.takeRecords());
    observer.disconnect();
    expect(changes).toHaveLength(0);
  });

  it("keeps all jobs collapsed when details refresh and initializes jobs for the next run", async () => {
    const user = userEvent.setup();
    const { rerenderConsole } = renderConsole();
    const job = await screen.findByRole("button", { name: /build-linux/ });
    expect(job.getAttribute("aria-expanded")).toBe("true");
    await user.click(job);
    expect(screen.queryByRole("list", { name: "build-linux steps" })).toBeNull();

    await act(() => refreshRun());

    expect(githead.getGitHubWorkflowRunDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: /build-linux/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("list", { name: "build-linux steps" })).toBeNull();

    rerenderConsole({ run: createWorkflowRun({ id: "2" }) });
    expect((await screen.findByRole("button", { name: /build-linux/ })).getAttribute("aria-expanded")).toBe("true");
  });

  it("initializes failed jobs when jobs arrive after an empty response", async () => {
    const initial = createWorkflowRunDetail();
    const failedJob = { ...initial.jobs[0]!, id: "12", name: "build-windows", conclusion: "failure" };
    vi.mocked(githead.getGitHubWorkflowRunDetail)
      .mockResolvedValueOnce({ ok: true, data: { ...initial, jobs: [], jobCount: 0 }, rateLimit: null })
      .mockResolvedValue({ ok: true, data: { ...initial, jobs: [...initial.jobs, failedJob], jobCount: 2 }, rateLimit: null });
    renderConsole();
    await screen.findByText("GitHub returned no jobs for this run.");

    await act(() => refreshRun());

    expect(screen.getByRole("button", { name: /build-linux/ }).getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByRole("button", { name: /build-windows/ }).getAttribute("aria-expanded")).toBe("true");
  });

  it("expands the new jobs when the selected run advances to another attempt", async () => {
    const initial = createWorkflowRunDetail();
    vi.mocked(githead.getGitHubWorkflowRunDetail)
      .mockResolvedValueOnce({ ok: true, data: initial, rateLimit: null })
      .mockResolvedValue({ ok: true, data: { ...initial, attempt: 2, jobs: [{ ...initial.jobs[0]!, id: "12" }] }, rateLimit: null });
    renderConsole();
    await screen.findByRole("list", { name: "build-linux steps" });

    await act(() => refreshRun());

    expect(screen.getByRole("button", { name: /build-linux/ }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("list", { name: "build-linux steps" })).toBeTruthy();
  });

  it("expands the new attempt's jobs when they arrive after the previous attempt's jobs", async () => {
    const jobs = createJobs({ "11": "success", "12": "failure" });
    mockDetails({ jobs }, { attempt: 2, jobs }, { attempt: 2, jobs: createJobs({ "21": "success", "22": "failure" }) });
    const user = userEvent.setup();
    renderConsole();
    await screen.findByRole("list", { name: "job-12 steps" });

    await act(() => refreshRun());
    await act(() => refreshRun());
    expect(expandedJobNames()).toEqual(["job-22"]);

    await user.click(screen.getByRole("button", { name: /job-22/ }));
    await act(() => refreshRun());
    expect(expandedJobNames()).toEqual([]);
  });

  it("keeps the user's open and closed jobs when a re-run replaces only some jobs", async () => {
    const jobs = createJobs({ "11": "success", "12": "failure", "13": "failure" });
    mockDetails({ attempt: 2, jobs }, { attempt: 2, jobs: createJobs({ "11": "success", "13": "failure", "22": "failure" }) });
    const user = userEvent.setup();
    renderConsole();
    await screen.findByRole("list", { name: "job-12 steps" });
    await user.click(screen.getByRole("button", { name: /job-11/ }));
    await user.click(screen.getByRole("button", { name: /job-13/ }));

    await act(() => refreshRun());

    expect(expandedJobNames()).toEqual(["job-11", "job-22"]);
  });

  it("expands a re-run job instead of an unrelated job that the user closed", async () => {
    mockDetails(
      { attempt: 2, jobs: createJobs({ "11": "success", "12": "failure" }) },
      { attempt: 2, jobs: createJobs({ "11": "success", "22": "success" }) }
    );
    const user = userEvent.setup();
    renderConsole();
    await screen.findByRole("list", { name: "job-12 steps" });
    await user.click(screen.getByRole("button", { name: /job-11/ }));
    await user.click(screen.getByRole("button", { name: /job-11/ }));

    await act(() => refreshRun());

    expect(expandedJobNames()).toEqual(["job-22"]);
  });

  it("expands only the re-run job when other jobs were listed later or are still listed", async () => {
    mockDetails(
      { jobs: createJobs({ "11": "success" }) },
      { jobs: createJobs({ "11": "success", "14": "failure" }) },
      { attempt: 2, jobs: createJobs({ "21": "success", "14": "failure" }) },
      { attempt: 3, jobs: createJobs({ "21": "success", "34": "failure" }) }
    );
    renderConsole();
    await screen.findByRole("list", { name: "job-11 steps" });

    await act(() => refreshRun());
    expect(expandedJobNames()).toEqual(["job-11"]);
    await act(() => refreshRun());
    expect(expandedJobNames()).toEqual(["job-21"]);
    await act(() => refreshRun());
    expect(expandedJobNames()).toEqual(["job-21", "job-34"]);
  });

  it("keeps the user's open and closed jobs when only the attempt number changes", async () => {
    const jobs = createJobs({ "21": "success", "22": "failure" });
    mockDetails({ jobs }, { attempt: 2, jobs });
    const user = userEvent.setup();
    renderConsole();
    await screen.findByRole("list", { name: "job-22 steps" });
    await user.click(screen.getByRole("button", { name: /job-21/ }));
    await user.click(screen.getByRole("button", { name: /job-22/ }));

    await act(() => refreshRun());

    expect(expandedJobNames()).toEqual(["job-21"]);
  });

  it("closes the cancel confirmation when the run finishes without letting the same click re-run it", async () => {
    const user = userEvent.setup();
    mockDetails(RUNNING, {}, { ...RUNNING, attempt: 2 });
    const { props } = renderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("main", { name: "Workflow jobs" });
    await user.click(screen.getByRole("button", { name: "Cancel run" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Keep running" }));

    await act(() => refreshRun());

    expect(screen.queryByRole("group", { name: "Confirm workflow cancellation" })).toBeNull();
    const rerun = screen.getByRole("button", { name: "Re-run all jobs" });
    expect(rerun.hasAttribute("disabled")).toBe(true);
    await waitFor(() => expect(rerun.hasAttribute("disabled")).toBe(false), { timeout: 5_000 });
    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    await act(() => refreshRun());
    expect(screen.queryByRole("group", { name: "Confirm workflow cancellation" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel run" })).toBeTruthy();
  });

  it("does not cancel the run when a double-click opens the confirmation", async () => {
    mockDetails(RUNNING);
    renderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("main", { name: "Workflow jobs" });

    // Browsers count the second click of a double-click even when another button has replaced the first one.
    fireEvent.click(screen.getByRole("button", { name: "Cancel run" }), { detail: 1 });
    const confirmation = screen.getByRole("group", { name: "Confirm workflow cancellation" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel run" }), { detail: 2 });
    expect(githead.cancelGitHubWorkflowRun).not.toHaveBeenCalled();
    expect(confirmation.isConnected).toBe(true);

    await act(async () => { fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel run" }), { detail: 1 }); });
    expect(githead.cancelGitHubWorkflowRun).toHaveBeenCalledTimes(1);
  });

  it("closes only the cancel confirmation on the first Escape", async () => {
    const user = userEvent.setup();
    mockDetails(RUNNING);
    const { props } = renderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("main", { name: "Workflow jobs" });
    await user.click(screen.getByRole("button", { name: "Cancel run" }));

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("group", { name: "Confirm workflow cancellation" })).toBeNull();
    expect(props.onClose).not.toHaveBeenCalled();

    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(githead.cancelGitHubWorkflowRun).not.toHaveBeenCalled();
  });

  it("pauses re-running only when the shown run finishes, not when another run is selected", async () => {
    vi.mocked(githead.getGitHubWorkflowRunDetail).mockImplementation(async ({ runId }) => ({
      ok: true,
      data: createWorkflowRunDetail(runId === "1" ? RUNNING : { id: runId }),
      rateLimit: null
    }));
    const { rerenderConsole } = renderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("main", { name: "Workflow jobs" });

    rerenderConsole({ run: createWorkflowRun({ id: "2" }) });
    expect(screen.getByRole("button", { name: "Re-run all jobs" }).hasAttribute("disabled")).toBe(false);

    rerenderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("button", { name: "Cancel run" });
    mockDetails({});
    await act(() => refreshRun());
    expect(screen.getByRole("button", { name: "Re-run all jobs" }).hasAttribute("disabled")).toBe(true);

    rerenderConsole({ run: createWorkflowRun({ id: "2" }) });
    expect(screen.getByRole("button", { name: "Re-run all jobs" }).hasAttribute("disabled")).toBe(false);
  });

  it("closes the cancel confirmation when the run has already moved to another attempt", async () => {
    const user = userEvent.setup();
    mockDetails(RUNNING, { ...RUNNING, attempt: 2 });
    renderConsole({ run: createWorkflowRun(RUNNING) });
    await screen.findByRole("main", { name: "Workflow jobs" });
    await user.click(screen.getByRole("button", { name: "Cancel run" }));

    await act(() => refreshRun());

    expect(screen.queryByRole("group", { name: "Confirm workflow cancellation" })).toBeNull();
    expect(screen.getByRole("button", { name: "Cancel run" })).toBeTruthy();
  });

  it("lists jobs under a heading and offers only the run actions GitHub supports", async () => {
    renderConsole();
    const jobs = await screen.findByRole("main", { name: "Workflow jobs" });

    expect(within(jobs).getByRole("heading", { name: "Jobs" })).toBeTruthy();
    expect(within(screen.getByRole("complementary", { name: "Run details" })).getByText("Duration")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Re-run all jobs" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Re-run failed/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Open on GitHub" })).toBeTruthy();
  });

  it("closes with Escape only when focus is inside the console", async () => {
    const user = userEvent.setup();
    const { props } = renderConsole();
    await screen.findByRole("main", { name: "Workflow jobs" });
    expect(screen.queryByRole("tab")).toBeNull();
    screen.getByRole("button", { name: /build-linux/ }).focus();
    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);

    const outside = document.createElement("button");
    document.body.append(outside);
    outside.focus();
    await user.keyboard("{Escape}");
    expect(props.onClose).toHaveBeenCalledTimes(1);
    outside.remove();
  });
});
