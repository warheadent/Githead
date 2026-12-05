import { describe, expect, it } from "vite-plus/test";
import type { GitActionInputDefinition, GitConfiguredAction } from "./types";
import {
  buildScriptInputArguments,
  formatInvocation,
  getScriptInvocation,
  inferScriptRunner,
  mergeScriptInputs,
  needsInputPrompt,
  normalizeScriptPath,
  serializeConfiguredActionForComparison
} from "./scriptActions";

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
    source: "detected",
    ...overrides
  };
}

describe("inferScriptRunner", () => {
  it.each([
    ["scripts/deploy.ps1", "powershell"],
    ["build.SH", "bash"],
    ["tools\\run.cmd", "cmd"],
    ["run.bat", "cmd"],
    ["a.mjs", "node"],
    ["a.cjs", "node"],
    ["a.js", "node"],
    ["a.py", "python"],
    ["Makefile", null],
    ["a.rb", null]
  ] as const)("maps %s to %s", (script, runner) => {
    expect(inferScriptRunner(script)).toBe(runner);
  });
});

describe("normalizeScriptPath", () => {
  it("normalizes separators and dot segments inside the repository", () => {
    expect(normalizeScriptPath(" .\\scripts\\..\\tools/./run.ps1 ")).toEqual({ path: "tools/run.ps1", error: "" });
  });

  it.each([
    ["", "Script path is required."],
    ["../x.sh", "Script path must stay inside the repository."],
    ["a/../../x.sh", "Script path must stay inside the repository."],
    ["/etc/x.sh", "Script path must be relative to the repository root."],
    ["C:\\x.ps1", "Script path must be relative to the repository root."],
    ["~/x.sh", "Script path must be relative to the repository root."],
    ["-rf.sh", "Script path cannot start with \"-\"."]
  ])("rejects %j", (script, error) => {
    expect(normalizeScriptPath(script).error).toBe(error);
  });
});

describe("getScriptInvocation", () => {
  it("builds platform-specific runner commands", () => {
    expect(getScriptInvocation("cmd", "tools/run.cmd", "win32")).toEqual(["cmd.exe", "/d", "/c", "tools\\run.cmd"]);
    expect(getScriptInvocation("python", "a.py", "win32")).toEqual(["python", "a.py"]);
    expect(getScriptInvocation("python", "a.py", "darwin")).toEqual(["python3", "a.py"]);
    expect(getScriptInvocation("pwsh", "a.ps1", "linux")).toEqual(["pwsh", "-NoLogo", "-NoProfile", "-File", "a.ps1"]);
    expect(getScriptInvocation("node", "a.mjs", "linux")).toEqual(["node", "a.mjs"]);
  });
});

describe("buildScriptInputArguments", () => {
  const inputs = [
    input({ id: "env", type: "choice", options: ["dev", "prod"], default: "dev", required: true }),
    input({ id: "note", required: false }),
    input({ id: "count", type: "number", default: 4 }),
    input({ id: "dry", type: "boolean", flag: "-DryRun" }),
    input({ id: "verify", type: "boolean", flag: "-Verify", booleanStyle: "colon", default: true }),
    input({ id: "target", flag: null, position: 1, required: true }),
    input({ id: "secret", default: "fixed", prompt: false })
  ];

  it("passes each value as its own argument, flags first and positional arguments last", () => {
    const result = buildScriptInputArguments(inputs, {
      env: "prod",
      note: "a b; rm -rf / && $(whoami)",
      count: "8",
      dry: true,
      verify: false,
      target: "site",
      secret: "ignored because not prompted"
    }, "bash");
    expect(result.errors).toEqual({});
    expect(result.args).toEqual([
      "--env", "prod",
      "--note", "a b; rm -rf / && $(whoami)",
      "--count", "8",
      "-DryRun",
      "-Verify:$false",
      "--secret", "fixed",
      "site"
    ]);
  });

  it("uses defaults for missing values and omits empty optional inputs", () => {
    expect(buildScriptInputArguments(inputs, { target: "x" }, "node")).toEqual({
      args: ["--env", "dev", "--count", "4", "-Verify:$true", "--secret", "fixed", "x"],
      errors: {}
    });
  });

  it("reports required, choice, number and option-injection errors", () => {
    expect(buildScriptInputArguments(inputs, { env: "staging", count: "four", target: "" }, "node").errors).toEqual({
      env: "env must be one of dev, prod.",
      count: "count must be a number.",
      target: "target is required."
    });
    expect(buildScriptInputArguments(inputs, { target: "--delete" }, "node").errors).toEqual({
      target: "target cannot start with \"-\" because the script would read it as an option."
    });
  });

  it("rejects values cmd.exe would re-parse", () => {
    expect(buildScriptInputArguments([input({ id: "name", flag: "/name" })], { name: "a & calc" }, "cmd").errors.name)
      .toContain("cannot contain quotes");
    expect(buildScriptInputArguments([input({ id: "name", flag: "/name" })], { name: "a & calc" }, "node").errors).toEqual({});
  });
});

describe("mergeScriptInputs", () => {
  it("overrides only the fields a TOML input sets and appends config-only inputs", () => {
    const merged = mergeScriptInputs(
      [input({ id: "Environment", flag: "-Environment", type: "choice", options: ["a", "b"], default: "a" })],
      [{ id: "environment", label: "Env", prompt: false }, { id: "extra", default: true }],
      "pwsh"
    );
    expect(merged.error).toBe("");
    expect(merged.inputs).toEqual([
      expect.objectContaining({ id: "Environment", label: "Env", type: "choice", options: ["a", "b"], default: "a", prompt: false, source: "merged" }),
      expect.objectContaining({ id: "extra", label: "Extra", type: "boolean", flag: "-extra", default: true, source: "config" })
    ]);
  });

  it("rejects reused positions and choice inputs without options", () => {
    expect(mergeScriptInputs([], [{ id: "a", position: 1 }, { id: "b", position: 1 }], "node").error).toBe('Input "b" reuses position 1.');
    expect(mergeScriptInputs([], [{ id: "a", type: "choice" }], "node").error).toBe('Input "a" is a choice without options.');
  });
});

describe("needsInputPrompt and serialization", () => {
  const scriptAction: GitConfiguredAction = {
    name: "Deploy",
    description: "",
    command: "",
    shell: "powershell",
    script: "deploy.ps1",
    resolution: {
      runner: "powershell",
      runnerInferred: true,
      invocation: ["pwsh", "-File", "deploy.ps1"],
      inputs: [input({ id: "env" })],
      detectedFrom: "param-block",
      detectedCount: 1,
      error: ""
    }
  };

  it("prompts only for script actions with prompted inputs", () => {
    expect(needsInputPrompt(scriptAction)).toBe(true);
    expect(needsInputPrompt({ ...scriptAction, resolution: { ...scriptAction.resolution!, inputs: [input({ id: "env", prompt: false })] } })).toBe(false);
    expect(needsInputPrompt({ name: "Build", description: "", command: "make", shell: "bash" })).toBe(false);
  });

  it("detects a changed script parameter in the comparison key", () => {
    const changed = { ...scriptAction, resolution: { ...scriptAction.resolution!, inputs: [input({ id: "env", flag: "--other" })] } };
    expect(serializeConfiguredActionForComparison(changed)).not.toBe(serializeConfiguredActionForComparison(scriptAction));
    expect(serializeConfiguredActionForComparison({ ...scriptAction, name: " deploy " })).toBe(serializeConfiguredActionForComparison(scriptAction));
  });

  it("formats invocations for display", () => {
    expect(formatInvocation(["node", "a.mjs", "--note", "a b"])).toBe('node a.mjs --note "a b"');
  });
});
