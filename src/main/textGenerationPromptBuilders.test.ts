import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_COMMIT_MESSAGE_PROMPT } from "../shared/commitMessagePrompt";
import {
  createCommitMessageSystemPrompt,
  createCommitMessageUserPrompt,
  prepareMessageDiff
} from "./commitMessagePromptBuilder";
import {
  createPrDescriptionSystemPrompt,
  createPrTitleSystemPrompt
} from "./prDescriptionPromptBuilder";

describe("text generation prompts", () => {
  it("keeps file names and later patch samples after a very large file", () => {
    const diff = `diff --git a/Design/skilltree.pen b/Design/skilltree.pen\nnew file mode 100644\n${"+design data\n".repeat(300_000)}diff --git a/app.ts b/app.ts\n+fixLaterFile();`;
    const result = prepareMessageDiff(diff);
    expect(result.text.length).toBeLessThanOrEqual(60_000);
    expect(result.text).toContain("Design/skilltree.pen");
    expect(result.text).toContain("new file mode 100644");
    expect(result.text).toContain("+fixLaterFile();");
    expect(result.text).toContain("Do not invent details");
    expect(result.warning).toContain("truncated");
  });

  it("falls back to bounded file names when patches cannot fit", () => {
    const diff = Array.from({ length: 2_000 }, (_, index) =>
      `diff --git a/file-${index}.ts b/file-${index}.ts\n+change\n`
    ).join("");
    const result = prepareMessageDiff(diff);
    expect(result.text.length).toBeLessThanOrEqual(60_000);
    expect(result.text).toContain("diff --git a/file-0.ts b/file-0.ts");
    expect(result.text).toContain("remaining file names omitted");
  });

  it("bounds diffs without Git headers, including a single long line", () => {
    const result = prepareMessageDiff("x".repeat(4_000_000));
    expect(result.text.length).toBeLessThanOrEqual(60_000);
    expect(result.text).toContain("The diff was truncated");
  });

  it("applies the Conventional Commits format to pull request titles", () => {
    const systemPrompt = createPrTitleSystemPrompt();
    expect(systemPrompt).toContain("Use Conventional Commits format: type(scope): subject");
  });

  it("skips the title format for pull request descriptions", () => {
    const systemPrompt = createPrDescriptionSystemPrompt();
    expect(systemPrompt).not.toContain("Use Conventional Commits format");
  });

  it("uses recent commit subjects for repository conventions", () => {
    const style = { mode: "repo_conventions" as const, customInstructions: "" };
    const systemPrompt = createCommitMessageSystemPrompt(style);
    const userPrompt = createCommitMessageUserPrompt(
      DEFAULT_COMMIT_MESSAGE_PROMPT,
      "diff --git a/a.ts b/a.ts",
      undefined,
      style,
      ["Add source control settings", "Fix settings migration"]
    );

    expect(systemPrompt).toContain("repository's established commit message style");
    expect(systemPrompt).not.toContain("Use Conventional Commits format");
    expect(userPrompt).toContain("Recent commit subjects from this repository:");
    expect(userPrompt).toContain("- Fix settings migration");
  });

  it("applies custom instructions to commit and pull request generation", () => {
    const style = {
      mode: "custom" as const,
      customInstructions: "Use sentence case and lead with user impact."
    };

    expect(createCommitMessageSystemPrompt(style)).toContain(style.customInstructions);
    expect(createPrTitleSystemPrompt(style)).toContain(style.customInstructions);
    expect(createPrDescriptionSystemPrompt(style)).toContain(style.customInstructions);
  });
});
