// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsDialog, type SettingsDraft } from "./SettingsDialog";

afterEach(cleanup);

const savedDraft: SettingsDraft = {
  visualEffects: "standard",
  reduceMotion: "system",
  selectedProvider: "openrouter",
  commitPlanGranularity: "file",
  providerModels: { openrouter: "", openai: "", "codex-cli": "", anthropic: "", "claude-code": "" },
  commitPlanModels: { openrouter: "", openai: "", "codex-cli": "", anthropic: "", "claude-code": "" },
  commitPlanReasoningEfforts: { openrouter: "medium", openai: "medium", "codex-cli": "medium", anthropic: "medium", "claude-code": "medium" },
  prDescriptionModels: { openrouter: "", openai: "", "codex-cli": "", anthropic: "", "claude-code": "" },
  reasoningEfforts: { openrouter: "medium", openai: "medium", "codex-cli": "medium", anthropic: "medium", "claude-code": "medium" },
  prDescriptionReasoningEfforts: { openrouter: "medium", openai: "medium", "codex-cli": "medium", anthropic: "medium", "claude-code": "medium" },
  apiKeys: {},
  clearApiKeys: {},
  commitMessagePrompt: "Write a commit message.",
  prDescriptionPrompt: "Write a pull request description.",
  sourceControlWritingStyle: { mode: "conventional_commits", customInstructions: "" },
  autoFetchIntervalMinutes: "10",
  colorTheme: "githead",
  appearanceMode: "system",
  uiFont: "inter",
  codeFont: "system-mono",
  zoomFactor: 1,
  tagPushBehavior: "all",
  requireUpToDateUpstreamBeforeCommit: true,
  defaultCommitAction: "commit",
  remoteCheckLeaseSeconds: 120,
  allowCherryPickingContainedCommits: false,
  shareAnonymousDiagnostics: true,
  gitIdentityName: "Test User",
  gitIdentityEmail: "test@example.com",
  gitIdentityScope: "repository"
};

function dialog(draft: SettingsDraft, error = "", onOpenPerformanceDiagnostics = vi.fn()) {
  return (
    <SettingsDialog
      open
      draft={draft}
      aiSettings={null}
      saving={false}
      error={error}
      onOpenChange={vi.fn()}
      onDraftChange={vi.fn()}
      onSave={vi.fn()}
      onOpenPerformanceDiagnostics={onOpenPerformanceDiagnostics}
    />
  );
}

describe("SettingsDialog", () => {
  it("swaps saved, error, and dirty messages", () => {
    const view = render(dialog(savedDraft), { wrapper: TooltipProvider });

    view.rerender(dialog(savedDraft, "Unable to save settings."));
    expect(screen.getByRole("alert").textContent).toContain("Unable to save settings.");

    view.rerender(dialog({ ...savedDraft, autoFetchIntervalMinutes: "20" }));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("status").textContent).toContain("You have unsaved changes.");
  });

  it("shows unsaved and invalid categories in both navigation layouts", () => {
    const view = render(dialog(savedDraft), { wrapper: TooltipProvider });
    view.rerender(dialog({ ...savedDraft, zoomFactor: 1.25 }, "Enter a valid email."));

    expect(screen.getByRole("tab", { name: "Appearance", description: "Unsaved changes" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Appearance (Unsaved)" })).toBeTruthy();
    expect(screen.getByRole("tab", { name: "Git identity", description: "Error" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Git identity (Error)" })).toBeTruthy();

    view.rerender(dialog(savedDraft));
    expect(screen.getByRole("option", { name: "Appearance" })).toBeTruthy();
    expect(screen.getByRole("option", { name: "Git identity" })).toBeTruthy();
  });

  it("opens performance diagnostics from the Diagnostics category", () => {
    const onOpenPerformanceDiagnostics = vi.fn();
    render(dialog(savedDraft, "", onOpenPerformanceDiagnostics), { wrapper: TooltipProvider });

    fireEvent.change(screen.getByRole("combobox", { name: "Settings category" }), {
      target: { value: "diagnostics" }
    });
    fireEvent.click(screen.getByRole("button", { name: "Open performance diagnostics" }));

    expect(onOpenPerformanceDiagnostics).toHaveBeenCalledOnce();
  });

  it("always shows app-wide GitHub connection details and recovery actions in Integrations", () => {
    const onConnectGitHub = vi.fn();
    const onManageRemotes = vi.fn();
    render(
      <SettingsDialog
        open
        initialCategory="integrations"
        draft={savedDraft}
        aiSettings={null}
        saving={false}
        error=""
        githubConnection={{
          state: "anonymous",
          source: "anonymous",
          accountLogin: null,
          repositoryAccess: "unknown",
          message: "Public repositories use anonymous GitHub access with a lower rate limit.",
          failure: null
        }}
        githubRepository={null}
        onOpenChange={vi.fn()}
        onDraftChange={vi.fn()}
        onSave={vi.fn()}
        onOpenPerformanceDiagnostics={vi.fn()}
        onConnectGitHub={onConnectGitHub}
        onManageRemotes={onManageRemotes}
      />,
      { wrapper: TooltipProvider }
    );

    expect(screen.getByRole("tab", { name: "Integrations" })).toBeTruthy();
    expect(screen.getByText("No account")).toBeTruthy();
    expect(screen.getByText("Anonymous public access")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Connect GitHub" }));
    fireEvent.click(screen.getByRole("button", { name: "Manage remotes" }));
    expect(onConnectGitHub).toHaveBeenCalledOnce();
    expect(onManageRemotes).toHaveBeenCalledOnce();
  });

  it("renders tag push behavior as a select with the current default and explanatory warning", () => {
    render(
      <SettingsDialog
        open
        draft={savedDraft}
        aiSettings={null}
        saving={false}
        error=""
        onOpenChange={vi.fn()}
        onDraftChange={vi.fn()}
        onSave={vi.fn()}
        onOpenPerformanceDiagnostics={vi.fn()}
      />,
      { wrapper: TooltipProvider }
    );

    fireEvent.change(screen.getByRole("combobox", { name: "Settings category" }), {
      target: { value: "git-behaviors" }
    });

    const select = screen.getByRole("combobox", { name: "Tag push behavior" }) as HTMLSelectElement;
    expect(select.value).toBe("all");
    expect(screen.getByText(/may publish tags unrelated to the branch being pushed/)).toBeTruthy();
  });

  it("discards an unsaved Git Behaviors change through the existing cancel flow", () => {
    const onOpenChange = vi.fn();
    const view = render(
      <SettingsDialog
        open
        draft={savedDraft}
        aiSettings={null}
        saving={false}
        error=""
        onOpenChange={onOpenChange}
        onDraftChange={vi.fn()}
        onSave={vi.fn()}
        onOpenPerformanceDiagnostics={vi.fn()}
      />,
      { wrapper: TooltipProvider }
    );

    view.rerender(
      <SettingsDialog
        open
        draft={{ ...savedDraft, tagPushBehavior: "none" }}
        aiSettings={null}
        saving={false}
        error=""
        onOpenChange={onOpenChange}
        onDraftChange={vi.fn()}
        onSave={vi.fn()}
        onOpenPerformanceDiagnostics={vi.fn()}
      />
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));

    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
