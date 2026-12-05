---
name: githead-actions
description: Configure or explain Githead repository actions. Use for adding or editing .githead/actions.toml or .githead/actions.local.toml; script actions and their input parameters; resolving shared and local overrides or ordering; or diagnosing action validation and editability errors.
---

# Githead Actions

Githead repository actions are inline commands or repository script files in the Actions menu. Use this workflow for each request.

## 1. Inspect the repository

- Read `.githead/actions.toml` and `.githead/actions.local.toml` when they exist.
- Find reusable commands in repository files such as `package.json`, build scripts, task files, and project documentation.
- Use an explicit command from the user as written unless its selected shell requires different syntax.

This step is complete when every affected existing action is known and each requested command comes from repository evidence or an explicit user instruction.

## 2. Select the target file

- Use `.githead/actions.toml` for shared actions that belong in the repository.
- Use `.githead/actions.local.toml` for private machine-local actions and local overrides. Keep it out of version control. Prefer `.git/info/exclude` when the ignore rule must remain local to one clone.
- Treat names as equal after trimming and case-insensitive comparison. A local action with the same name replaces the shared action in its current position. A new local-only action follows the shared actions.

This step is complete when the target file and the effect on the final action list are clear.

## 3. Change or explain the action

Each action is a `[[actions]]` TOML table. An action runs either an inline `command` or a repository `script`, never both.

Fields for every action:

- `name`: required, non-empty, and unique within its file after normalized name comparison.
- `description`: optional string shown in the tooltip.
- `bind_to_pull`: optional boolean. Set it to `true` to show the action in the Pull dropdown. Githead runs it only after Git Pull succeeds.

Command actions:

- `command`: required, non-empty, and valid for the selected shell.
- `shell`: required; use `powershell`, `cmd`, or `bash`.

Script actions:

- `script`: required repository-relative path to the script file. It must stay inside the repository after `..` segments and symbolic links are resolved, and it cannot start with `-`.
- `runner`: optional. Githead infers it from the extension: `.ps1` → `powershell`, `.sh`/`.bash` → `bash`, `.cmd`/`.bat` → `cmd`, `.js`/`.mjs`/`.cjs` → `node`, `.py` → `python`. Set it for other extensions or to override the inference. Values: `powershell` (Windows PowerShell on Windows, `pwsh` elsewhere), `pwsh`, `cmd`, `bash`, `sh`, `node`, `python` (`python3` outside Windows). Do not set `shell` on a script action.
- `inputs_mode`: optional; `"auto"` (default) detects parameters from the script, `"explicit"` uses only `[[actions.inputs]]`.
- `[[actions.inputs]]`: optional input tables, written after their action's fields and before the next `[[actions]]`.

Githead detects script parameters by reading the file as text and never runs a script to inspect it:

- PowerShell scripts: the script-level `param(...)` block. `[string]` → string, numeric types → number, `[switch]` → boolean presence flag, `[bool]` → boolean passed as `-Name:$true`/`-Name:$false`, `[ValidateSet(...)]` → choice, `[Parameter(Mandatory)]` → required, literal defaults, and descriptions from `.PARAMETER` help, `HelpMessage`, or adjacent `#` comments. Each parameter is passed as `-Name value`.
- Any script, including PowerShell without a `param` block: JSDoc-style `@param` comment lines (`#`, `//`, `*`, `::` or `REM`):

  ```sh
  # @param {string} --from          Required flag
  # @param {number} [--count=4]     Optional flag with a default
  # @param {patch|minor|major} [bump=patch]  Positional choice
  # @param {boolean} [--dry-run]    Presence switch
  ```

  A name with `-`, `--` or `/` is a flag; any other name is the next positional argument. Brackets make an input optional and can carry `=default`.

Each `[[actions.inputs]]` table overrides the detected parameter with the same `id` (case-insensitive) for only the fields it sets, or adds a config-only input:

- `id`: required; letters, digits, `-` and `_`, starting with a letter or `_`. Unique within the action.
- `label`, `description`: optional strings for the prompt.
- `type`: optional; `string`, `choice`, `number`, or `boolean`. Config-only inputs infer it from `options` or `default`.
- `flag` or `position`: optional and mutually exclusive. `flag` looks like `--name`, `-Name` or `/name`; `position` is a whole number from 1 to 99. Config-only inputs without either use `-id` for PowerShell, `/id` for cmd, and `--id` otherwise.
- `options`: list of unique non-empty strings; required for `choice`.
- `default`: string, number, or boolean matching the type; a choice default must be one of its options.
- `required`: optional boolean.
- `prompt`: optional boolean, default `true`. `false` hides the input from the prompt and always uses its default. A required input that is not prompted needs a default.

Clicking a script action with prompted inputs opens a prompt with typed fields and a live invocation preview; an action without prompted inputs runs immediately. Githead passes the runner, its fixed options, the script path and each input as separate process arguments, flags first in definition order and positional arguments last; it never builds a shell command string from input values. It validates required inputs, choices and numbers before it starts the script, rejects free-text positional values that start with `-`, and rejects quotes, line breaks and `& | < > ^ % !` in values for `cmd` scripts. Remembered prompt values stay in local app storage and never change the actions files.

A script action with `bind_to_pull = true` runs after Pull without prompting, using input defaults. Every required `[[actions.inputs]]` entry on such an action needs a `default`; a detected required parameter without a default makes the pull-bound run fail with a validation message in the Activity Log.

Use `>` between name segments to create nested Actions menus. Githead trims whitespace around each segment and supports paths at any depth, such as `Packaging > Windows > Package`. A name with an empty segment, such as `Packaging > > Package`, remains a regular flat action name.

Create the `.githead` directory at the repository root when it is absent. The two action files can contain zero or more action tables. An absent or empty file defines no actions.

Use repository-relative commands because Githead runs each action from the repository root.

When you edit an existing file, preserve its comments, order, and fields that are outside the request. Githead reads comments and unknown fields, but its action manager makes these files read-only. For files that users must edit through the action manager, use only the managed fields listed above and omit comments.

Use this minimal form for a new action:

```toml
[[actions]]
name = "Build"
description = "Compile the application and check the output."
command = "vp run build"
shell = "powershell"
```

Use this form for a script action with an explicit input:

```toml
[[actions]]
name = "Release > Version Bump"
script = "scripts/version-bump.mjs"

[[actions.inputs]]
id = "bump"
label = "Bump type"
type = "choice"
options = ["patch", "minor", "major"]
default = "patch"
position = 1
required = true
```

For an explanation-only request, report the source file, effective command or script and runner, inputs, and override behavior, and then stop.

This step is complete when the requested edit is present or the explanation accounts for every relevant field and override.

## 4. Verify the effective result

- Parse or re-read each changed TOML file.
- Confirm that every action has a name and either a command with a supported shell, or a repository-relative script that exists and has an inferable or explicit runner.
- For script actions, confirm that detected parameters and `[[actions.inputs]]` merge into the intended inputs, with defaults for every input that is not prompted.
- Confirm that normalized names are unique within each file.
- Resolve the final order: shared actions first; local matches replace them in place; new local actions append.
- Confirm that referenced repository commands exist when they can be inspected.
- Run the repository's existing targeted validation when it covers action configuration.

The work is complete when the requested action appears once in the intended effective position, is configured with the intended command and shell, and all unrelated actions keep their prior behavior.

Configured actions use Githead's workspace trust prompt and Activity Log flow.

## Action contract

- The configuration root is a TOML table. `actions` is the only managed top-level field.
- Each action uses an `[[actions]]` array table. Other action shapes are invalid.
- Managed action fields: `name`, `description`, `command`, `shell`, `bind_to_pull`, `script`, `runner`, `inputs_mode`, `inputs`. Managed input fields: `id`, `label`, `description`, `type`, `flag`, `position`, `options`, `default`, `required`, `prompt`.
- Githead trims `name`, `description`, `command`, `shell`, `script`, `runner`, and input string values when it reads them.
- `name` must be a string with content after trimming. `description`, when present, must be a string.
- A command action needs `command` and `shell` strings with content after trimming. A script action needs `script`, and cannot set `command` or `shell`. `runner`, `inputs_mode` and `inputs` require `script`.
- Action names must be unique within one file after trimming and case-insensitive comparison.
- The supported shell values are exactly `powershell`, `cmd`, and `bash`.
- `bind_to_pull`, when present, must be a boolean. Missing or `false` keeps the action out of the Pull dropdown.
- Githead reads the shared file first and the local file second. A matching local name replaces the shared action in place. A new local name appends after all shared actions.
- A parse or validation error in either file prevents Githead from producing the effective action list until the error is fixed.
- Comments and unknown fields, including unknown `[[actions.inputs]]` fields, remain readable, but they prevent edits through Githead's action manager. Manual edits must preserve this content.
- Script problems found while reading, such as a missing file, a path that resolves outside the repository, an unknown runner, or invalid merged inputs, do not block the action list. Githead shows the action and reports the problem when it runs.
- Before running, Githead re-reads the files and the script parameters. If the action or its resolved inputs changed after the menu displayed it, Githead refuses to run and asks for a refresh.
