// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vite-plus/test";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GitIdentitySettings } from "../shared/types";
import { githead } from "./AppTestHarness";
import { RepositorySettingsDialog } from "./RepositorySettingsDialog";

const identity = (name: string): GitIdentitySettings => ({
  name, email: "", scope: "repository", repositoryOverrideEnabled: true, repository: { name, email: "" }, global: { name: "", email: "" }
});

function dialog(repoPath: string) {
  return <RepositorySettingsDialog open={Boolean(repoPath)} repoPath={repoPath} onOpenChange={vi.fn()} />;
}

describe("RepositorySettingsDialog", () => {
  it("shows a failed load with Retry instead of another repository's values", async () => {
    vi.mocked(githead.getGitIdentity).mockImplementation(async (repoPath) => identity(repoPath === "/a" ? "Owner of A" : "Owner of B"));
    const view = render(dialog("/a"), { wrapper: TooltipProvider });
    expect((await screen.findByLabelText<HTMLInputElement>("Name")).value).toBe("Owner of A");
    view.rerender(dialog(""));

    vi.mocked(githead.getRepositorySyncSettings).mockRejectedValueOnce(new Error("The sync settings could not be read."));
    view.rerender(dialog("/b"));
    expect((await screen.findByRole("alert")).textContent).toContain("The sync settings could not be read.");
    expect(screen.queryByLabelText("Name")).toBeNull();
    await waitFor(() => expect(screen.queryByText("All changes are saved.")).toBeNull());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByLabelText<HTMLInputElement>("Name")).value).toBe("Owner of B");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("keeps an empty interval editable and reports it on the Sync category", async () => {
    vi.mocked(githead.getGitIdentity).mockResolvedValue(identity("Owner"));
    render(dialog("/a"), { wrapper: TooltipProvider });
    await screen.findByLabelText("Name");
    const tab = (name: string): HTMLElement => screen.getByRole("tab", { name });
    fireEvent.mouseDown(tab("Sync"));
    fireEvent.click(await screen.findByRole("checkbox", { name: /Use repository sync settings/ }));
    fireEvent.change(screen.getByLabelText("Auto-fetch interval"), { target: { value: "" } });
    expect(screen.getByLabelText<HTMLInputElement>("Auto-fetch interval").disabled).toBe(false);

    fireEvent.mouseDown(tab("Git identity"));
    expect((await screen.findByLabelText("Name")).getAttribute("aria-invalid")).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect((await screen.findByRole("alert")).textContent).toBe("Enter an auto-fetch interval.");
    expect(tab("Sync").title).toBe("Error");
    expect(tab("Git identity").title).toBe("");
    await waitFor(() => expect(tab("Sync").getAttribute("aria-selected")).toBe("true"));
    expect(githead.saveRepositorySyncSettings).not.toHaveBeenCalled();
  });
});
