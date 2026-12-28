import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { readActionsConfig, saveActionsConfigFile } from "./actionsConfig";

const tempDirs: string[] = [];

afterEach(async () => {
  const dirs = tempDirs.splice(0);
  await Promise.all(dirs.map((dir) => fs.rm(dir, {
    recursive: true,
    force: true
  })));
});

describe("actionsConfig", () => {
  it("reads shared and local actions with local overrides in the effective list", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(githeadDir, "actions.toml"), [
      "[[actions]]",
      "name = \"Build\"",
      "description = \"Compile the application\"",
      "command = \"npm run build\"",
      "shell = \"powershell\"",
      "",
      "[[actions]]",
      "name = \"Test\"",
      "command = \"npm test\"",
      "shell = \"bash\"",
      ""
    ].join("\n"), "utf8");
    await fs.writeFile(path.join(githeadDir, "actions.local.toml"), [
      "[[actions]]",
      "name = \"test\"",
      "command = \"npm run test:local\"",
      "shell = \"cmd\"",
      "",
      "[[actions]]",
      "name = \"Lint\"",
      "command = \"npm run lint\"",
      "shell = \"powershell\"",
      ""
    ].join("\n"), "utf8");

    const config = await readActionsConfig(repoRoot);

    expect(config.error).toBe("");
    expect(config.shared.actions.map((action) => action.name)).toEqual([
      "Build",
      "Test"
    ]);
    expect(config.local.actions.map((action) => action.name)).toEqual([
      "test",
      "Lint"
    ]);
    expect(config.actions).toEqual([
      {
        name: "Build",
        description: "Compile the application",
        command: "npm run build",
        shell: "powershell"
      },
      {
        name: "test",
        description: "",
        command: "npm run test:local",
        shell: "cmd"
      },
      {
        name: "Lint",
        description: "",
        command: "npm run lint",
        shell: "powershell"
      }
    ]);
  });

  it("saves shared and local action files and creates .githead on first save", async () => {
    const repoRoot = await createTempRepoRoot();

    const sharedResult = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "shared",
      actions: [
        {
          name: "Build",
          description: "Compile the application",
          command: "npm run build",
          shell: "powershell"
        }
      ]
    });
    const localResult = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "local",
      actions: [
        {
          name: "Build",
          description: "",
          command: "npm run build:local",
          shell: "cmd"
        }
      ]
    });

    expect(sharedResult.exitCode).toBe(0);
    expect(localResult.exitCode).toBe(0);
    await expect(fs.stat(path.join(repoRoot, ".githead"))).resolves.toMatchObject({
      isDirectory: expect.any(Function)
    });
    expect(await fs.readFile(path.join(repoRoot, ".githead", "actions.toml"), "utf8")).toBe([
      "[[actions]]",
      "name = \"Build\"",
      "description = \"Compile the application\"",
      "command = \"npm run build\"",
      "shell = \"powershell\"",
      ""
    ].join("\n"));
    expect((await readActionsConfig(repoRoot)).actions).toEqual([
      {
        name: "Build",
        description: "",
        command: "npm run build:local",
        shell: "cmd"
      }
    ]);
  });

  it("blocks duplicate action names within one file", async () => {
    const repoRoot = await createTempRepoRoot();

    const result = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "shared",
      actions: [
        {
          name: "Build",
          description: "",
          command: "npm run build",
          shell: "powershell"
        },
        {
          name: "build",
          description: "",
          command: "npm run build:again",
          shell: "powershell"
        }
      ]
    });

    expect(result).toMatchObject({
      exitCode: -1,
      stderr: "Duplicate action name \"build\" in actions.toml."
    });
  });

  it("rejects non-string action descriptions", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(githeadDir, "actions.toml"), [
      "[[actions]]", "name = \"Build\"", "description = 42",
      "command = \"npm run build\"", "shell = \"powershell\"", ""
    ].join("\n"), "utf8");
    await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({
      error: 'actions.toml: Action "Build" has an invalid description.'
    });
  });

  it("reads and saves actions bound to Pull", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(githeadDir, "actions.toml"), [
      "[[actions]]", "name = \"Install\"", "command = \"npm install\"",
      "shell = \"bash\"", "bind_to_pull = true", ""
    ].join("\n"), "utf8");

    const config = await readActionsConfig(repoRoot);
    expect(config.actions).toEqual([{
      name: "Install",
      description: "",
      command: "npm install",
      shell: "bash",
      bindToPull: true
    }]);

    const result = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "shared",
      actions: config.shared.actions
    });
    expect(result.exitCode).toBe(0);
    expect(await fs.readFile(path.join(githeadDir, "actions.toml"), "utf8")).toContain("bind_to_pull = true");
  });

  it("rejects non-boolean bind_to_pull values", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(githeadDir, "actions.toml"), [
      "[[actions]]", "name = \"Install\"", "command = \"npm install\"",
      "shell = \"bash\"", "bind_to_pull = \"yes\"", ""
    ].join("\n"), "utf8");

    await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({
      error: 'actions.toml: Action "Install" has an invalid bind_to_pull value.'
    });
  });

  it.each([
    ["a quote in a multi-line string", 'command = """\necho 5" disk\n"""'],
    ["an apostrophe in a multi-line literal string", "command = '''\necho don't\n'''"],
    ["an escaped delimiter in a multi-line string", 'command = """\necho \\""" done\n"""'],
    ["one extra quote before the closing delimiter", 'command = """echo "disk""""'],
    ["two extra quotes before the closing delimiter", "command = '''echo 'a' ''b'''''"],
    ["an escaped backslash before a closing quote", 'command = "dir C:\\\\"'],
    ["a backslash at the end of a literal string", "command = 'dir C:\\'"],
    ["empty strings", "command = \"echo\"\ndescription = ''"]
  ])("keeps a comment that follows %s", async (_name, command) => {
    const repoRoot = await createTempRepoRoot();
    const filePath = path.join(repoRoot, ".githead", "actions.toml");
    const action = `[[actions]]\nname = "Build"\n${command}\nshell = "bash"\n`;
    await fs.mkdir(path.dirname(filePath));
    await fs.writeFile(filePath, action, "utf8");
    // Without a comment the file parses and can be edited.
    await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({ shared: { error: "", writable: true } });

    const commented = `${action}# keep this comment\n`;
    await fs.writeFile(filePath, commented, "utf8");
    await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({ shared: { error: "", writable: false } });
    await expect(saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "shared",
      actions: [{ name: "Build", description: "", command: "make", shell: "bash" }]
    })).resolves.toMatchObject({ exitCode: -1 });
    await expect(fs.readFile(filePath, "utf8")).resolves.toBe(commented);
  });

  it("does not mistake a # inside any kind of string for a comment", async () => {
    const repoRoot = await createTempRepoRoot();
    await fs.mkdir(path.join(repoRoot, ".githead"));
    await fs.writeFile(path.join(repoRoot, ".githead", "actions.toml"), [
      ["Basic", '"echo \\" # a"'],
      ["Literal", "'echo # b'"],
      ["Lines", '"""\n# c "" \\"""\n"""'],
      ["Literal lines", "'''\n# d ''\n'''"]
    ].map(([name, command]) => `[[actions]]\nname = "${name}"\ncommand = ${command}\nshell = "bash"\n`).join("\n"), "utf8");

    await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({ shared: { error: "", writable: true } });
  });

  it("blocks structured saves for commented or unknown-field files", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(githeadDir, "actions.toml"), [
      "# keep this",
      "[[actions]]",
      "name = \"Build\"",
      "command = \"npm run build\"",
      "shell = \"powershell\"",
      ""
    ].join("\n"), "utf8");
    await fs.writeFile(path.join(githeadDir, "actions.local.toml"), [
      "[[actions]]",
      "name = \"Deploy\"",
      "command = \"npm run deploy\"",
      "shell = \"powershell\"",
      "timeout = 30",
      ""
    ].join("\n"), "utf8");

    const commentedResult = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "shared",
      actions: []
    });
    const unknownResult = await saveActionsConfigFile(repoRoot, {
      repoPath: repoRoot,
      target: "local",
      actions: []
    });

    expect(commentedResult).toMatchObject({
      exitCode: -1,
      stderr: "actions.toml cannot be edited in Githead because it contains comments or fields Githead does not manage."
    });
    expect(unknownResult).toMatchObject({
      exitCode: -1,
      stderr: "actions.local.toml cannot be edited in Githead because it contains comments or fields Githead does not manage."
    });
  });

  it("reads script actions with inputs, resolves them, and saves them back unchanged", async () => {
    const repoRoot = await createTempRepoRoot();
    const githeadDir = path.join(repoRoot, ".githead");
    await fs.mkdir(path.join(repoRoot, "scripts"), { recursive: true });
    await fs.mkdir(githeadDir);
    await fs.writeFile(path.join(repoRoot, "scripts", "bump.mjs"), "// @param {patch|minor|major} [bump=patch] Bump type\n", "utf8");
    const text = [
      "[[actions]]",
      "name = \"Release > Version Bump\"",
      "description = \"Bump the version\"",
      "script = \"scripts/bump.mjs\"",
      "runner = \"node\"",
      "inputs_mode = \"explicit\"",
      "",
      "[[actions.inputs]]",
      "id = \"bump\"",
      "label = \"Bump type\"",
      "type = \"choice\"",
      "position = 1",
      "options = [\"patch\", \"minor\", \"major\"]",
      "default = \"patch\"",
      "required = true",
      "",
      "[[actions.inputs]]",
      "id = \"retries\"",
      "default = 2.5",
      "prompt = false",
      "",
      "[[actions]]",
      "name = \"Build\"",
      "command = \"vp run build\"",
      "shell = \"bash\"",
      ""
    ].join("\n");
    await fs.writeFile(path.join(githeadDir, "actions.toml"), text, "utf8");

    const config = await readActionsConfig(repoRoot);
    expect(config.error).toBe("");
    expect(config.shared.writable).toBe(true);
    expect(config.actions[0]).toMatchObject({
      name: "Release > Version Bump",
      command: "",
      script: "scripts/bump.mjs",
      runner: "node",
      inputsMode: "explicit",
      inputs: [
        { id: "bump", label: "Bump type", type: "choice", position: 1, options: ["patch", "minor", "major"], default: "patch", required: true },
        { id: "retries", default: 2.5, prompt: false }
      ],
      resolution: {
        runner: "node",
        invocation: ["node", path.join("scripts", "bump.mjs")],
        detectedCount: 0,
        error: ""
      }
    });
    expect(config.actions[0]?.resolution?.inputs.map((input) => [input.id, input.type, input.flag, input.position, input.prompt])).toEqual([
      ["bump", "choice", null, 1, true],
      ["retries", "number", "--retries", null, false]
    ]);
    expect(config.actions[1]).toEqual({ name: "Build", description: "", command: "vp run build", shell: "bash" });

    const result = await saveActionsConfigFile(repoRoot, { repoPath: repoRoot, target: "shared", actions: config.shared.actions });
    expect(result.exitCode).toBe(0);
    expect(await fs.readFile(path.join(githeadDir, "actions.toml"), "utf8")).toBe(text);
  });

  it("validates script action fields", async () => {
    const cases: [string[], string][] = [
      [["script = \"a.sh\"", "command = \"x\""], 'Action "A" sets both command and script. Use one of them.'],
      [["script = \"a.sh\"", "shell = \"bash\""], 'Action "A" sets shell on a script action. Use runner to choose how the script runs.'],
      [["command = \"x\"", "shell = \"bash\"", "runner = \"node\""], 'Action "A" sets runner, inputs_mode or inputs without a script.'],
      [["script = \"../a.sh\""], 'Action "A": Script path must stay inside the repository.'],
      [["script = \"a.sh\"", "runner = \"ruby\""], 'Action "A" has an invalid runner.'],
      [["script = \"a.sh\"", "inputs_mode = \"magic\""], 'Action "A" has an invalid inputs_mode. Use "auto" or "explicit".'],
      [["script = \"a.sh\"", "", "[[actions.inputs]]", "id = \"1x\""], 'Action "A" input "1x" has an invalid id. Use letters, digits, - and _, starting with a letter or _.'],
      [["script = \"a.sh\"", "", "[[actions.inputs]]", "id = \"x\"", "flag = \"--x\"", "position = 1"], 'Action "A" input "x" sets both flag and position. Use one of them.'],
      [["script = \"a.sh\"", "", "[[actions.inputs]]", "id = \"x\"", "type = \"date\""], 'Action "A" input "x" has an invalid type. Use string, choice, number or boolean.'],
      [["script = \"a.sh\"", "", "[[actions.inputs]]", "id = \"x\"", "", "[[actions.inputs]]", "id = \"X\""], 'Action "A" has a duplicate input "X".'],
      [["script = \"a.sh\"", "bind_to_pull = true", "", "[[actions.inputs]]", "id = \"x\"", "required = true"], 'Action "A" is bound to pull, so input "x" needs a default because pull-bound actions run without prompting.']
    ];
    for (const [lines, error] of cases) {
      const repoRoot = await createTempRepoRoot();
      await fs.mkdir(path.join(repoRoot, ".githead"));
      await fs.writeFile(path.join(repoRoot, ".githead", "actions.toml"), ["[[actions]]", "name = \"A\"", ...lines, ""].join("\n"), "utf8");
      await expect(readActionsConfig(repoRoot)).resolves.toMatchObject({ error: `actions.toml: ${error}` });
    }
  });

  it("keeps files with unmanaged input fields read-only", async () => {
    const repoRoot = await createTempRepoRoot();
    await fs.mkdir(path.join(repoRoot, ".githead"));
    await fs.writeFile(path.join(repoRoot, ".githead", "actions.toml"), [
      "[[actions]]", "name = \"A\"", "script = \"a.sh\"", "", "[[actions.inputs]]", "id = \"x\"", "secret = true", ""
    ].join("\n"), "utf8");

    const config = await readActionsConfig(repoRoot);
    expect(config.error).toBe("");
    expect(config.shared).toMatchObject({ writable: false, blockedReason: "actions.toml contains action fields Githead does not manage." });
    expect(config.actions[0]?.resolution?.error).toBe("Script a.sh was not found.");
  });
});

async function createTempRepoRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-actions-config-"));
  tempDirs.push(dir);
  return dir;
}
