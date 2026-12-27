import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeAll } from "vite-plus/test";

// Tests that run real Git must not read or write the developer's global Git
// configuration. A global core.hooksPath would send test hooks into the user's
// real hooks directory, and global signing settings make test commits fail.
// Services under test inherit process.env, so this also covers their Git runs.
// Tests that need their own global config can still override it with vi.stubEnv.
// One file per worker process, written once, so no worker rewrites a file that
// another worker's Git process is reading. `test-global-setup.ts` creates the
// folder for the whole run and deletes it afterwards.
const runFolder = process.env.GITHEAD_TEST_RUN_FOLDER ?? os.tmpdir();
const globalConfigPath = path.join(runFolder, `gitconfig-${process.pid}`);
if (!fs.existsSync(globalConfigPath)) {
  fs.writeFileSync(globalConfigPath, "[commit]\n\tgpgSign = false\n[tag]\n\tgpgSign = false\n");
}
process.env.GIT_CONFIG_GLOBAL = globalConfigPath;

// Command-line config from the environment outranks every config file.
for (const name of ["GIT_CONFIG_COUNT", "GIT_CONFIG_PARAMETERS", "GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL"]) {
  delete process.env[name];
}

// Git copies this template into every repository a test creates or clones:
// - empty hooks and info folders instead of 14 sample files,
// - a committer identity, so fixtures need no extra `git config` processes,
// - no automatic maintenance, which otherwise starts another Git process after
//   commits and can change a repository while a test is reading it.
// Process starts dominate these tests on Windows. A test about a missing
// identity must unset user.name and user.email in its own repository.
const templatePath = path.join(runFolder, `template-${process.pid}`);
if (!fs.existsSync(path.join(templatePath, "config"))) {
  for (const folder of ["hooks", "info"]) fs.mkdirSync(path.join(templatePath, folder), { recursive: true });
  fs.writeFileSync(
    path.join(templatePath, "config"),
    "[user]\n\tname = Githead Test\n\temail = githead@example.test\n[maintenance]\n\tauto = false\n[gc]\n\tauto = 0\n"
  );
}
process.env.GIT_TEMPLATE_DIR = templatePath;

// Testing Library stops waiting after one second by default. A busy machine needs
// longer to load a lazy component, so tests failed there without a real problem.
// A passing test never waits for this limit.
if (typeof document !== "undefined") {
  beforeAll(async () => {
    const { configure } = await import("@testing-library/dom");
    configure({ asyncUtilTimeout: 5_000 });
  });
}
