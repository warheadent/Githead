// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vite-plus/test";
import type { GitHubIssueTemplate } from "../shared/types";
import { githead, repoPath } from "./AppTestHarness";
import { CreateIssueDialog } from "./CreateIssueDialog";

const template = (name: string, unsupportedFeatures: string[] = []): GitHubIssueTemplate => ({
  filename: `${name}.md`, kind: "markdown", name, description: "", title: `[${name}]`, labels: [name], assignees: [], body: "", fields: [], unsupportedFeatures
});

it("leaves an unsupported template behind when the user goes back to the chooser", async () => {
  vi.mocked(githead.getGitHubIssueTemplates).mockResolvedValue({
    ok: true, data: { templates: [template("Project", ["projects"]), template("Bug")], blankIssuesEnabled: true, contactLinks: [] }, rateLimit: null
  });
  const onSubmit = vi.fn();
  render(<CreateIssueDialog open repoPath={repoPath} repositoryName="openai/githead" repositoryUrl="https://github.com/openai/githead"
    busy={false} error="" outcomeUnknown={false} unknownOutcomeReviewed={false} onOpenChange={vi.fn()} onOpenExternalUrl={vi.fn()}
    onReviewUnknownOutcome={vi.fn()} onClearError={vi.fn()} onSubmit={onSubmit} />);

  fireEvent.click(await screen.findByRole("button", { name: /Project/ }));
  expect(screen.getByRole("button", { name: "Open on GitHub" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Back to templates" }));
  expect(screen.queryByRole("button", { name: "Open on GitHub" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: /Bug/ }));
  fireEvent.click(screen.getByRole("button", { name: "Create issue" }));
  expect(onSubmit).toHaveBeenCalledWith({ title: "[Bug]", body: "", labels: ["Bug"], assignees: [] });
});
