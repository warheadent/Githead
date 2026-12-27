import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { GitService } from "./gitService";
import { COMMIT_REMOTE_CHECK_TIMEOUT_MS } from "./operationTimeouts";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";
import { REMOTE_TIMEOUT_MEMORY_MS } from "./earlyRemoteCheck";

const LEASE_MS = 120_000;
/** Every test starts dozens of Git processes, which is slow on a busy machine. */
const TEST_TIMEOUT_MS = 60_000;
const git = new NodeProcessRunner();
const roots: string[] = [];
const timedOut: ProcessResult = { exitCode: -1, stdout: "", stderr: "", error: "Command timed out.", terminationReason: "timedOut" };

type Network = "fetch" | "ls-remote" | "push";

/** Runs real Git, and records or replaces the commands that would reach the remote. */
class NetworkRunner implements ProcessRunner {
  readonly network: Network[] = [];
  readonly options: (ProcessRunOptions | undefined)[] = [];
  intercept: ((command: Network, options?: ProcessRunOptions) => Promise<ProcessResult> | undefined) | undefined;

  async run(command: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    const name = (["fetch", "ls-remote", "push"] as const).find((candidate) => args.includes(candidate));
    if (name) {
      this.network.push(name);
      this.options.push(options);
      const replaced = this.intercept?.(name, options);
      if (replaced) return replaced;
    }
    return git.run(command, args, options);
  }
}

let repo: { root: string; remote: string; local: string; other: string };
let runner: NetworkRunner;
let service: GitService;
let change = 0;

beforeEach(async () => {
  // Leases and remembered failures expire only when a test moves the clock.
  vi.useFakeTimers({ toFake: ["Date"] });
  repo = await createRepositories();
  runner = new NetworkRunner();
  service = new GitService(runner);
}, TEST_TIMEOUT_MS);

afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })));
}, TEST_TIMEOUT_MS);

async function commit(leaseMs = LEASE_MS) {
  await stageChange(repo.local);
  return service.commitWithRemoteCheck({ repoPath: repo.local, message: "Local change" }, undefined, leaseMs);
}

describe("early remote check", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lets commits skip the network, and changes no refs", async () => {
    const refs = await runGit(repo.local, ["for-each-ref"]);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect((await runGit(repo.local, ["for-each-ref"])).stdout).toBe(refs.stdout);
    await expect(fs.stat(path.join(repo.local, ".git", "FETCH_HEAD"))).rejects.toThrow();

    expect((await commit()).outcome).toBe("committed");
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect((await commit()).outcome).toBe("committed");
    expect(runner.network).toEqual(["ls-remote"]);
  });

  it("renews its result from half the reuse duration, and never outlives it", async () => {
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    vi.setSystemTime(Date.now() + LEASE_MS / 2);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    vi.setSystemTime(Date.now() + LEASE_MS + 1);
    await commit();
    expect(runner.network).toEqual(["ls-remote", "ls-remote", "fetch"]);
  });

  it("still stops the commit when the upstream has moved, even with an older result", async () => {
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await advanceRemote();
    vi.setSystemTime(Date.now() + LEASE_MS / 2);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(await commit()).toMatchObject({ outcome: "remote-ahead", commitCreated: false, behind: 1 });
    expect(runner.network).toEqual(["ls-remote", "ls-remote", "fetch"]);
  });

  it("does not hold up or replace the commit's own check while it is running", async () => {
    let release!: (result: ProcessResult) => void;
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    runner.intercept = (command) => command === "ls-remote"
      ? new Promise((resolve) => { release = resolve; started(); })
      : undefined;
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await running;
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await advanceRemote();
    expect((await commit()).outcome).toBe("remote-ahead");
    // The late answer describes the upstream before that fetch, so it must not vouch for the new one.
    release({ exitCode: 0, stdout: `${await readHead(repo.local)}\trefs/heads/master\n`, stderr: "" });
    await check;
    expect((await commit()).outcome).toBe("remote-ahead");
    expect(runner.network[0]).toBe("ls-remote");
    expect(runner.network.filter((command) => command === "ls-remote")).toHaveLength(1);
  });

  it("does not vouch for another branch", async () => {
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await runGit(repo.local, ["checkout", "-b", "topic"]);
    await runGit(repo.local, ["push", "--set-upstream", "origin", "topic"]);
    await commit();
    expect(runner.network).toEqual(["ls-remote", "fetch"]);
  });

  it("runs only when a commit could reuse it", async () => {
    await service.prepareRemoteCheck(repo.local, 0);
    await runGit(repo.local, ["checkout", "--detach"]);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await runGit(repo.local, ["checkout", "master"]);
    await runGit(repo.local, ["branch", "--unset-upstream"]);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(runner.network).toEqual([]);
  });

  it.each(["git@example.test:app.git", "ssh://git@example.test/app.git", "ext::run-anything", "git://example.test/app.git"])(
    "leaves %s to the commit, because Githead cannot tell whether it would ask the user",
    async (url) => {
      await runGit(repo.local, ["remote", "set-url", "origin", url]);
      await service.prepareRemoteCheck(repo.local, LEASE_MS);
      expect(runner.network).toEqual([]);
    }
  );

  it("never asks for a login, and leaves that to the commit", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=\"test\"" }).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const asked = path.join(repo.root, "asked");
      const askpass = path.join(repo.root, "askpass");
      await fs.writeFile(askpass, `#!/bin/sh\necho asked >> "${slashes(asked)}"\nexit 1\n`, { mode: 0o755 });
      await runGit(repo.local, ["config", "core.askPass", slashes(askpass)]);
      await runGit(repo.local, ["config", "credential.helper", ""]);
      await runGit(repo.local, ["remote", "set-url", "origin", `http://127.0.0.1:${(server.address() as AddressInfo).port}/app.git`]);
      vi.stubEnv("GIT_ASKPASS", slashes(askpass));
      vi.stubEnv("SSH_ASKPASS", slashes(askpass));

      await service.prepareRemoteCheck(repo.local, LEASE_MS);
      expect(runner.network).toEqual(["ls-remote"]);
      expect(runner.options[0]?.env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" });
      await expect(fs.stat(asked)).rejects.toThrow();

      await commit();
      expect(runner.network).toEqual(["ls-remote", "fetch"]);
      // Shows that the script would have run. Git for Windows may start it differently.
      if (process.platform !== "win32") expect(await fs.readFile(asked, "utf8")).toContain("asked");
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  });
});

describe("early remote check on a stalled remote", { timeout: TEST_TIMEOUT_MS }, () => {
  beforeEach(async () => {
    runner.intercept = () => Promise.resolve(timedOut);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(runner.options[0]).toMatchObject({ timeoutMs: COMMIT_REMOTE_CHECK_TIMEOUT_MS, bestEffort: true });
  });

  it("warns without waiting again, until the timeout is 30 seconds old", async () => {
    expect((await commit()).remoteCheckWarning).toContain("last fetched origin/master");
    expect(runner.network).toEqual(["ls-remote"]);
    vi.setSystemTime(Date.now() + REMOTE_TIMEOUT_MEMORY_MS + 1);
    await commit();
    expect(runner.network).toEqual(["ls-remote", "fetch"]);
  });

  it("forgets the timeout as soon as a later check gets an answer", async () => {
    runner.intercept = undefined;
    await advanceRemote();
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect((await commit()).outcome).toBe("remote-ahead");
    expect(runner.network).toEqual(["ls-remote", "ls-remote", "fetch"]);
  });

  it("still stops a commit when the last fetched upstream is ahead", async () => {
    await advanceRemote();
    await runGit(repo.local, ["fetch", "origin"]);
    expect(await commit()).toMatchObject({ outcome: "remote-ahead", commitCreated: false });
  });

  // Good test: caught a zero reuse duration that skipped the remote check.
  it("never lets Commit & Push or a zero reuse duration skip the remote", async () => {
    await stageChange(repo.local);
    const push = await service.commitAndPush({ repoPath: repo.local, message: "Push" }, undefined, { tagPushBehavior: "none", remoteCheckLeaseDurationMs: LEASE_MS });
    expect(push).toMatchObject({ outcome: "fetch-failed", commitCreated: false });
    await commit(0);
    expect(runner.network).toEqual(["ls-remote", "fetch", "fetch"]);
  });
});

function slashes(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

async function createRepositories() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-remote-check-"));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const local = path.join(root, "local");
  const other = path.join(root, "other");
  await runGit(root, ["init", "--bare", "--initial-branch=master", remote]);
  await runGit(root, ["clone", remote, local]);
  // A URL with a scheme, as hosted remotes have. Windows paths need the extra slash.
  await runGit(local, ["remote", "set-url", "origin", `file://${remote.startsWith("/") ? "" : "/"}${slashes(remote)}`]);
  await configureIdentity(local);
  await runGit(local, ["checkout", "-B", "master"]);
  await stageChange(local);
  await runGit(local, ["commit", "-m", "Initial commit"]);
  await runGit(local, ["push", "--set-upstream", "origin", "master"]);
  await runGit(root, ["clone", remote, other]);
  await configureIdentity(other);
  return { root, remote, local, other };
}

async function configureIdentity(repoPath: string): Promise<void> {
  await runGit(repoPath, ["config", "user.name", "Githead Test"]);
  await runGit(repoPath, ["config", "user.email", "githead@example.test"]);
}

async function advanceRemote(): Promise<void> {
  await fs.writeFile(path.join(repo.other, "remote.txt"), `remote ${change += 1}\n`, "utf8");
  await runGit(repo.other, ["add", "remote.txt"]);
  await runGit(repo.other, ["commit", "-m", "Remote advance"]);
  await runGit(repo.other, ["push"]);
}

async function stageChange(repoPath: string): Promise<void> {
  await fs.writeFile(path.join(repoPath, "local.txt"), `local ${change += 1}\n`, "utf8");
  await runGit(repoPath, ["add", "local.txt"]);
}

async function readHead(repoPath: string): Promise<string> {
  return (await runGit(repoPath, ["rev-parse", "HEAD"])).stdout.trim();
}

async function runGit(repoPath: string, args: string[]): Promise<ProcessResult> {
  const result = await git.run("git", ["-C", repoPath, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.error || `git ${args.join(" ")} failed`);
  return result;
}
