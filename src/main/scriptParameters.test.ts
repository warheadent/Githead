import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import {
  clearScriptParameterCache,
  detectScriptParameters,
  parseParameterAnnotations,
  parsePowerShellParameters,
  readScriptParameters,
  resolveScriptAction
} from "./scriptParameters";

const tempDirs: string[] = [];

afterEach(async () => {
  clearScriptParameterCache();
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function createRepo(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-script-params-"));
  tempDirs.push(dir);
  return dir;
}

describe("parsePowerShellParameters", () => {
  it.each([
    ["an expandable", '@"\nit is 5" wide)\n  "@ is still text\n"@'],
    ["a literal", "@'\nit's # not a comment)\n  '@ is still text\n'@"],
    ["a Windows", '@" \t\r\nit is 5" wide\r\n"@'],
    ["an empty", '@"\n"@']
  ])("reads the inputs around %s here-string default", (_name, hereString) => {
    const inputs = parsePowerShellParameters(`param(
  [string]$Message = ${hereString}, # shown first
  [int]$Count = 3
)
Write-Host "done"
`);
    expect(inputs).toEqual([
      expect.objectContaining({ id: "Message", type: "string", default: null, description: "shown first" }),
      expect.objectContaining({ id: "Count", type: "number", default: 3 })
    ]);
  });

  it("does not read a param block inside a here-string", () => {
    expect(parsePowerShellParameters('$template = @"\nsay "hi"\nparam([string]$Fake)\n"@\n')).toBeNull();
  });

  it("reads types, ValidateSet choices, mandatory flags, defaults and help comments", () => {
    const inputs = parsePowerShellParameters(`<#
.SYNOPSIS
Deploys a build.
.PARAMETER Version
Release tag to deploy.
#>
[CmdletBinding()]
param(
  # Target environment
  [Parameter(Mandatory = $true)]
  [ValidateSet("dev", 'staging', "prod")]
  [string]$Environment = "staging",

  [string]$Version = 'v0.14.2',
  [int]$Concurrency = 4, # parallel workers
  [double]$Ratio,
  [switch]$DryRun,
  [bool]$Verify = $true,
  [Parameter(Mandatory, HelpMessage = "Ticket id")]
  [string]$Ticket,
  [string[]]$Tags = @("a", "b")
)

function Inner { param([string]$Ignored) }
Write-Host "param(\${Environment})"
`);

    expect(inputs).toEqual([
      expect.objectContaining({ id: "Environment", label: "Environment", type: "choice", flag: "-Environment", options: ["dev", "staging", "prod"], default: "staging", required: true, description: "Target environment", source: "detected" }),
      expect.objectContaining({ id: "Version", type: "string", default: "v0.14.2", required: false, description: "Release tag to deploy." }),
      expect.objectContaining({ id: "Concurrency", type: "number", default: 4, description: "parallel workers" }),
      expect.objectContaining({ id: "Ratio", type: "number", default: null }),
      expect.objectContaining({ id: "DryRun", label: "Dry run", type: "boolean", booleanStyle: "switch", default: null, required: false }),
      expect.objectContaining({ id: "Verify", type: "boolean", booleanStyle: "colon", default: true }),
      expect.objectContaining({ id: "Ticket", type: "string", required: true, description: "Ticket id" }),
      expect.objectContaining({ id: "Tags", type: "string", default: null })
    ]);
  });

  it("ignores param blocks inside functions, strings and comments", () => {
    expect(parsePowerShellParameters(`
# param([string]$Commented)
$text = "param([string]$Quoted)"
function Run { param([string]$Inner) }
Write-Host $text
`)).toBeNull();
  });

  it("does not treat a mandatory flag set to false as required", () => {
    expect(parsePowerShellParameters("param([Parameter(Mandatory=$false)][string]$Name)")).toEqual([
      expect.objectContaining({ id: "Name", required: false })
    ]);
  });

  it("keeps expression defaults out of the prompt", () => {
    expect(parsePowerShellParameters("param([string]$Root = (Get-Location).Path, [string]$Name = \"$env:USERNAME\")")).toEqual([
      expect.objectContaining({ id: "Root", default: null }),
      expect.objectContaining({ id: "Name", default: null })
    ]);
  });
});

describe("parseParameterAnnotations", () => {
  it("reads flags, positional arguments, choices, defaults and descriptions", () => {
    expect(parseParameterAnnotations(`#!/usr/bin/env bash
# @param {string} --from  Since tag
# @param {number} [--count=4] - How many entries
# @param {patch|minor|major} [bump=patch] Bump type
# @param {boolean} [--dry-run] Preview only
# @param target Deploy target
echo "$@"
`)).toEqual([
      expect.objectContaining({ id: "from", type: "string", flag: "--from", position: null, required: true, description: "Since tag" }),
      expect.objectContaining({ id: "count", type: "number", flag: "--count", default: 4, required: false, description: "How many entries" }),
      expect.objectContaining({ id: "bump", type: "choice", flag: null, position: 1, options: ["patch", "minor", "major"], default: "patch" }),
      expect.objectContaining({ id: "dry-run", label: "Dry run", type: "boolean", flag: "--dry-run", required: false }),
      expect.objectContaining({ id: "target", type: "string", position: 2, required: true })
    ]);
  });

  it("accepts JavaScript, Python and cmd comment styles and skips duplicates", () => {
    expect(parseParameterAnnotations([
      "// @param {string} --name Name",
      " * @param {choice:a|b} --mode Mode */",
      "REM @param /out Output folder",
      "# @param {string} --name Duplicate",
      "// @param {string} --9bad Invalid id"
    ].join("\n")).map((input) => [input.id, input.flag, input.type])).toEqual([
      ["name", "--name", "string"],
      ["mode", "--mode", "choice"],
      ["out", "/out", "string"]
    ]);
  });
});

describe("detectScriptParameters", () => {
  it("uses the param block for PowerShell and annotations for other runners", () => {
    const script = "# @param --fallback\nparam([string]$Name)";
    expect(detectScriptParameters(script, "powershell")).toMatchObject({ from: "param-block", inputs: [{ id: "Name" }] });
    expect(detectScriptParameters(script, "node")).toMatchObject({ from: "annotations", inputs: [{ id: "fallback" }] });
    expect(detectScriptParameters("console.log(1)", "node")).toEqual({ from: null, inputs: [] });
  });
});

describe("resolveScriptAction", () => {
  it("infers the runner, detects parameters and merges TOML overrides", async () => {
    const repo = await createRepo();
    await fs.mkdir(path.join(repo, "scripts"));
    await fs.writeFile(path.join(repo, "scripts", "deploy.ps1"), "param([ValidateSet('dev','prod')][string]$Environment = 'dev', [switch]$DryRun, [string]$Internal = 'x')");

    const resolution = await resolveScriptAction(repo, {
      script: "./scripts/deploy.ps1",
      inputs: [
        { id: "environment", label: "Target" },
        { id: "Internal", prompt: false },
        { id: "note", position: 1 }
      ]
    }, "linux");

    expect(resolution).toMatchObject({
      runner: "powershell",
      runnerInferred: true,
      invocation: ["pwsh", "-NoLogo", "-NoProfile", "-File", "scripts/deploy.ps1"],
      detectedFrom: "param-block",
      detectedCount: 3,
      error: ""
    });
    expect(resolution.inputs.map((input) => [input.id, input.label, input.source, input.prompt, input.flag, input.position])).toEqual([
      ["Environment", "Target", "merged", true, "-Environment", null],
      ["DryRun", "Dry run", "detected", true, "-DryRun", null],
      ["Internal", "Internal", "merged", false, "-Internal", null],
      ["note", "Note", "config", true, null, 1]
    ]);
  });

  it("skips detection in explicit mode and uses Windows executables on win32", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "run.ps1"), "param([string]$Name)");
    const resolution = await resolveScriptAction(repo, { script: "run.ps1", inputsMode: "explicit", inputs: [{ id: "Mode" }] }, "win32");
    expect(resolution.invocation).toEqual(["powershell.exe", "-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "run.ps1"]);
    expect(resolution.inputs.map((input) => [input.id, input.flag])).toEqual([["Mode", "-Mode"]]);
    expect(resolution.detectedCount).toBe(0);
  });

  it("rejects scripts outside the repository, including through a symbolic link", async () => {
    const repo = await createRepo();
    const outside = await createRepo();
    await fs.writeFile(path.join(outside, "evil.sh"), "echo evil");
    await fs.symlink(path.join(outside, "evil.sh"), path.join(repo, "linked.sh"));

    await expect(resolveScriptAction(repo, { script: "../evil.sh" })).resolves.toMatchObject({ error: "Script path must stay inside the repository." });
    await expect(resolveScriptAction(repo, { script: path.join(outside, "evil.sh") })).resolves.toMatchObject({ error: "Script path must be relative to the repository root." });
    await expect(resolveScriptAction(repo, { script: "linked.sh" })).resolves.toMatchObject({ error: "Script linked.sh resolves outside the repository." });
  });

  it("reports missing scripts and unknown extensions", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "tool.rb"), "puts 1");
    await expect(resolveScriptAction(repo, { script: "missing.sh" })).resolves.toMatchObject({ error: "Script missing.sh was not found." });
    await expect(resolveScriptAction(repo, { script: "tool.rb" })).resolves.toMatchObject({ runner: null, error: expect.stringContaining("cannot infer a runner") });
    await expect(resolveScriptAction(repo, { script: "tool.rb", runner: "bash" })).resolves.toMatchObject({ runner: "bash", error: "" });
  });

  it("reports invalid merged inputs", async () => {
    const repo = await createRepo();
    await fs.writeFile(path.join(repo, "run.sh"), "# @param {a|b} --mode\n");
    await expect(resolveScriptAction(repo, { script: "run.sh", inputs: [{ id: "mode", default: "c" }] }))
      .resolves.toMatchObject({ error: 'Input "mode" has a default that is not one of its options.' });
    await expect(resolveScriptAction(repo, { script: "run.sh", inputs: [{ id: "mode", prompt: false }] }))
      .resolves.toMatchObject({ error: 'Input "mode" is required, is not prompted, and has no default.' });
  });
});

describe("readScriptParameters", () => {
  it("reuses parsed parameters until the file changes", async () => {
    const repo = await createRepo();
    const file = path.join(repo, "run.sh");
    await fs.writeFile(file, "# @param --one\n");
    const first = await readScriptParameters(file, "bash");
    expect(await readScriptParameters(file, "bash")).toBe(first);

    await fs.writeFile(file, "# @param --one\n# @param --two\n");
    await fs.utimes(file, new Date(), new Date(Date.now() + 5_000));
    expect((await readScriptParameters(file, "bash")).inputs.map((input) => input.id)).toEqual(["one", "two"]);
  });
});
