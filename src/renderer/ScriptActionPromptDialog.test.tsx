// @vitest-environment jsdom
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GitActionInputDefinition, GitConfiguredAction } from "../shared/types";
import { ScriptActionPromptDialog } from "./ScriptActionPromptDialog";
import { readScriptActionValues, SCRIPT_ACTION_VALUES_STORAGE_KEY } from "./scriptActionValues";

const repoPath = "D:\\Work\\Githead";

function input(overrides: Partial<GitActionInputDefinition> & Pick<GitActionInputDefinition, "id">): GitActionInputDefinition {
  return {
    label: overrides.id,
    description: "",
    type: "string",
    flag: `--${overrides.id}`,
    position: null,
    options: [],
    default: null,
    required: false,
    prompt: true,
    booleanStyle: "switch",
    source: "config",
    ...overrides
  };
}

const action: GitConfiguredAction = {
  name: "Notes",
  description: "",
  command: "",
  shell: "powershell",
  script: "scripts/notes.mjs",
  inputs: [{ id: "channel" }],
  resolution: {
    runner: "node",
    runnerInferred: true,
    invocation: ["node", "scripts/notes.mjs"],
    inputs: [
      input({ id: "channel", label: "Channel", type: "choice", options: ["alpha", "beta", "gamma", "delta", "epsilon"], default: "alpha", required: true }),
      input({ id: "limit", label: "Limit", type: "number", default: 10 }),
      input({ id: "draft", label: "Draft", type: "boolean" })
    ],
    detectedFrom: null,
    detectedCount: 0,
    error: ""
  }
};

afterEach(() => {
  window.localStorage.removeItem(SCRIPT_ACTION_VALUES_STORAGE_KEY);
});

describe("ScriptActionPromptDialog", () => {
  it("updates the preview, validates numbers, and remembers values locally", async () => {
    const user = userEvent.setup();
    const onRun = vi.fn();
    const { rerender } = render(<ScriptActionPromptDialog repoPath={repoPath} action={action} onOpenChange={vi.fn()} onRun={onRun} />);

    const dialog = await screen.findByRole("dialog", { name: "Notes" });
    expect(within(dialog).getByText("Defined in actions.toml")).toBeTruthy();
    const preview = within(dialog).getByLabelText("Resolved invocation");
    expect(preview.textContent).toBe("node scripts/notes.mjs --channel alpha --limit 10");

    // Five options use a select instead of a segmented control.
    await user.selectOptions(within(dialog).getByLabelText(/^Channel/), "delta");
    await user.click(within(dialog).getByRole("checkbox", { name: /Draft/ }));
    expect(preview.textContent).toBe("node scripts/notes.mjs --channel delta --limit 10 --draft");

    const limit = within(dialog).getByLabelText(/^Limit/);
    await user.clear(limit);
    expect(preview.textContent).toBe("node scripts/notes.mjs --channel delta --draft");
    await user.type(limit, "25");
    expect(within(dialog).getByRole("button", { name: "Reset" }).hasAttribute("disabled")).toBe(false);

    await user.click(within(dialog).getByRole("checkbox", { name: "Remember values" }));
    await user.click(within(dialog).getByRole("button", { name: /Run script/ }));

    expect(onRun).toHaveBeenCalledWith(action, { channel: "delta", limit: "25", draft: true });
    expect(readScriptActionValues(repoPath, "notes")).toEqual({ channel: "delta", limit: "25", draft: true });

    rerender(<ScriptActionPromptDialog repoPath={repoPath} action={null} onOpenChange={vi.fn()} onRun={onRun} />);
    rerender(<ScriptActionPromptDialog repoPath={repoPath} action={action} onOpenChange={vi.fn()} onRun={onRun} />);
    const reopened = await screen.findByRole("dialog", { name: "Notes" });
    expect(within(reopened).getByLabelText("Resolved invocation").textContent).toBe("node scripts/notes.mjs --channel delta --limit 25 --draft");
    expect((within(reopened).getByRole("checkbox", { name: "Remember values" }) as HTMLInputElement).checked).toBe(true);

    await user.click(within(reopened).getByRole("button", { name: "Reset" }));
    expect(within(reopened).getByLabelText("Resolved invocation").textContent).toBe("node scripts/notes.mjs --channel alpha --limit 10");
  });
});
