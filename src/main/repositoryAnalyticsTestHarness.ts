import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { NodeProcessRunner, type ProcessRunner, type ProcessRunOptions } from "./processRunner";

export class RecordingRunner implements ProcessRunner {
  readonly commands: string[][] = [];
  /** Standard input of each `git log` command, in order. */
  readonly stdins: Array<string | undefined> = [];
  private readonly delegate = new NodeProcessRunner();

  run(command: string, args: string[], options?: ProcessRunOptions) {
    this.commands.push(args);
    if (args.includes("log")) this.stdins.push(typeof options?.stdin === "string" ? options.stdin : undefined);
    return this.delegate.run(command, args, options);
  }

  runBinary(command: string, args: string[], options: ProcessRunOptions & { maxBytes: number }) {
    this.commands.push(args);
    return this.delegate.runBinary(command, args, options);
  }

  logCommands(): string[][] {
    return this.commands.filter((args) => args.includes("log"));
  }

  revisionLists(): string[][] {
    return this.commands.filter((args) => args.includes("rev-list") && !args.includes("--count"));
  }
}

export async function withRepository(callback: (repo: string, git: (...args: string[]) => string, cacheDirectory: string) => Promise<void>): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-analytics-service-"));
  const repo = path.join(root, "repo");
  await fs.mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null" }
  });
  try {
    git("init", "-q", "-b", "main");
    git("config", "core.autocrlf", "false");
    await callback(repo, git, path.join(root, "cache"));
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 100 });
  }
}

export const pointer = (size: number) => `version https://git-lfs.github.com/spec/v1\noid sha256:${"e".repeat(64)}\nsize ${size}\n`;
