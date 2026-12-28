import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { AiSettingsService } from "./aiSettingsService";
import { GitService } from "./gitService";
import { PrDescriptionService } from "./prDescriptionService";
import { DEFAULT_PROCESS_MAX_OUTPUT_BYTES, NodeProcessRunner, type ProcessRunner } from "./processRunner";

const FILES = 1_500;
let repo = "";

const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const file = (name: string, content: string) => `M 100644 inline ${name}\ndata ${content.length}\n${content}\n`;
const commit = (branch: string, message: string, from: string, files: string) =>
  `commit refs/heads/${branch}\ncommitter Githead <githead@example.com> 0 +0000\ndata ${message.length}\n${message}\n${from ? `from refs/heads/${from}\n` : ""}${files}\n`;

/** Runs a real Git and returns the prompt that a stubbed AI CLI received. */
async function generate(kind: "generatePrDescription" | "generatePrTitle", headRef: string) {
  const processes = new NodeProcessRunner();
  let prompt = "";
  const cli: ProcessRunner = {
    run: async (_command, _args, options) => {
      prompt = String(options?.stdin);
      return { exitCode: 0, stdout: "Generated text", stderr: "" };
    }
  };
  const settings = {
    selectedProvider: "claude-code",
    providers: { "claude-code": { model: "stub", prDescriptionModel: "", reasoningEffort: "low", prDescriptionReasoningEffort: "low" } },
    cliStatus: { "claude-code": { detected: true, authenticated: true, message: "" } },
    prDescriptionPrompt: "",
    sourceControlWritingStyle: { mode: "conventional_commits", customInstructions: "" }
  };
  const service = new PrDescriptionService(
    new GitService(processes),
    { getGenerationSettings: async () => settings } as unknown as AiSettingsService,
    fetch,
    cli
  );
  const result = await service[kind]({ repoPath: repo, baseRef: "base", headRef });
  return { result, prompt };
}

beforeAll(async () => {
  repo = await fs.mkdtemp(path.join(os.tmpdir(), "githead-pr-range-"));
  git("init", "-q");
  // One fast-import, because separate file writes and commits are slow on Windows.
  const input = [
    commit("base", "base", "", file("base.txt", "base\n")),
    commit("large", "Add generated files", "base", Array.from({ length: FILES }, (_, i) =>
      file(`src/file${i}.ts`, `export const v${i} = 1;\n`.repeat(420))).join("")),
    ...Array.from({ length: 1_000 }, (_, i) =>
      commit("long-log", `Commit ${i} ${"x".repeat(9_000)}`, i ? "" : "base", file("base.txt", `${i}\n`))),
    commit("small", "Edit base", "base", file("base.txt", "edited\n") + file("new.ts", "export {};\n"))
  ].join("");
  execFileSync("git", ["-C", repo, "fast-import", "--quiet"], { input });
}, 60_000);

afterAll(async () => {
  await fs.rm(repo, { recursive: true, force: true });
});

describe("pull request text from a real branch", () => {
  it.each(["generatePrDescription", "generatePrTitle"] as const)("%s samples a 15 MB branch diff", async (kind) => {
    expect(git("diff", "base...large").length).toBeGreaterThan(14_000_000);
    const { result, prompt } = await generate(kind, "large");
    expect(result).toMatchObject({ exitCode: 0, stdout: "Generated text" });
    expect(prompt).toContain("The diff was truncated.");
    expect(prompt).toContain("diff --git a/src/file0.ts b/src/file0.ts");
    expect(prompt).toContain("- Add generated files");
    expect(prompt.length).toBeLessThan(65_000);
  });

  it("keeps the newest commits when the commit log is over the output limit", async () => {
    expect(git("log", "--format=- %s", "base..long-log").length).toBeGreaterThan(DEFAULT_PROCESS_MAX_OUTPUT_BYTES);
    const { result, prompt } = await generate("generatePrDescription", "long-log");
    expect(result.exitCode).toBe(0);
    expect(prompt).toContain("- Commit 999 ");
    expect(prompt).toContain("x\n[remaining commits omitted]\n");
    expect(prompt.length).toBeLessThan(65_000);
  });

  it("sends the complete diff and log of a small branch", async () => {
    const { prompt } = await generate("generatePrDescription", "small");
    const diff = git("diff", "--no-color", "--no-ext-diff", "--no-textconv", "base...small").trim();
    expect(prompt.endsWith(`Head branch: small\nCommits on the branch:\n- Edit base\nDiff against the base branch:\n${diff}`)).toBe(true);
  });
});
