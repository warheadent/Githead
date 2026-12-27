import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Gives each test run one folder for its Git configuration, and deletes it at the end. */
export default function setup(): () => void {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "githead-test-run-"));
  process.env.GITHEAD_TEST_RUN_FOLDER = folder;
  return () => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
