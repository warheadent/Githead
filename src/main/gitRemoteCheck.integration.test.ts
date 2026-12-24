import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { CancellableProcessRunner } from "./cancellableProcessRunner";
import { GitService, type GitOutputHandler } from "./gitService";
import { COMMIT_REMOTE_CHECK_TIMEOUT_MS } from "./operationTimeouts";
import { NodeProcessRunner, type ProcessResult, type ProcessRunOptions, type ProcessRunner } from "./processRunner";
import { REMOTE_CHECK_FAILURE_MEMORY_MS } from "./remoteCheck";

const LEASE_MS = 120_000;
/** Every test starts dozens of Git processes, which is slow on a busy machine. */
const TEST_TIMEOUT_MS = 60_000;
const git = new NodeProcessRunner();
const roots: string[] = [];
const timedOut: ProcessResult = { exitCode: -1, stdout: "", stderr: "", error: "Command timed out.", terminationReason: "timedOut" };
const refused: ProcessResult = { exitCode: 128, stdout: "", stderr: "fatal: unable to access 'https://example.test/': Connection refused", terminationReason: "exited" };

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

async function commit(leaseMs = LEASE_MS, onOutput?: GitOutputHandler) {
  await stageChange(repo.local);
  return service.commitWithRemoteCheck({ repoPath: repo.local, message: "Local change" }, onOutput, leaseMs);
}

/** Resolves when a commit has read its upstream and says that it is now checking the remote. */
function remoteCheckAnnouncement() {
  let announce!: () => void;
  const announced = new Promise<void>((resolve) => { announce = resolve; });
  const onOutput: GitOutputHandler = (event) => {
    if (event.text === "Checking the remote before creating a commit.\n") announce();
  };
  return { announced, onOutput };
}

/** Holds the next `ls-remote` until released, then answers with its real or given result. */
function holdPrecheck(result?: ProcessResult) {
  let release!: () => void;
  let started!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const running = new Promise<void>((resolve) => { started = resolve; });
  runner.intercept = (command) => {
    if (command !== "ls-remote") return undefined;
    started();
    return released.then(() => result ?? git.run("git", ["-C", repo.local, "ls-remote", "origin", "refs/heads/master"]));
  };
  return { release, running };
}

describe("remote check before the commit", { timeout: TEST_TIMEOUT_MS }, () => {
  it("lets the commit skip the network after a finished check, and changes no refs", async () => {
    const before = await refs(repo.local);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(await refs(repo.local)).toBe(before);
    await expect(fs.stat(path.join(repo.local, ".git", "FETCH_HEAD"))).rejects.toThrow();

    expect((await commit()).outcome).toBe("committed");
    expect((await commit()).outcome).toBe("committed");
    expect(runner.network).toEqual(["ls-remote"]);
  });

  it("does not check again while its lease is fresh or a check is running", async () => {
    const held = holdPrecheck();
    const checks = [service.prepareRemoteCheck(repo.local, LEASE_MS)];
    await held.running;
    checks.push(service.prepareRemoteCheck(repo.local, LEASE_MS));
    held.release();
    await Promise.all(checks);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(runner.network).toEqual(["ls-remote"]);
  });

  it("makes the commit wait for a running check instead of starting a fetch", async () => {
    const held = holdPrecheck();
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await held.running;
    const waiting = remoteCheckAnnouncement();
    const committing = commit(LEASE_MS, waiting.onOutput);
    await waiting.announced;
    held.release();
    expect((await committing).outcome).toBe("committed");
    await check;
    expect(runner.network).toEqual(["ls-remote"]);
  });

  it.each(["before", "during"])("still stops the commit when the upstream moved %s the check", async (moment) => {
    if (moment === "before") await advanceRemote();
    const held = holdPrecheck();
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await held.running;
    if (moment === "during") await advanceRemote();
    held.release();
    await check;

    expect(await commit()).toMatchObject({ outcome: "remote-ahead", commitCreated: false, behind: 1 });
    expect(runner.network).toEqual(["ls-remote", "fetch"]);
  });

  it("drops an older lease when a later check finds that the upstream moved", async () => {
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await advanceRemote();
    vi.setSystemTime(Date.now() + LEASE_MS / 2 + 1);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect((await commit()).outcome).toBe("remote-ahead");
    expect(runner.network).toEqual(["ls-remote", "ls-remote", "fetch"]);
  });

  it("checks inside every commit when the reuse duration is zero", async () => {
    await service.prepareRemoteCheck(repo.local, 0);
    expect(runner.network).toEqual([]);

    const held = holdPrecheck();
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await held.running;
    // The setting changed to zero while a check was running: the commit must not wait for it or use it.
    expect((await commit(0)).outcome).toBe("committed");
    held.release();
    await check;
    expect((await commit(0)).outcome).toBe("committed");
    expect(runner.network).toEqual(["ls-remote", "fetch", "fetch"]);
  });

  it("ignores a check of another branch", async () => {
    const held = holdPrecheck();
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await held.running;
    await runGit(repo.local, ["checkout", "-b", "topic"]);
    await runGit(repo.local, ["push", "--set-upstream", "origin", "topic"]);
    expect((await commit()).outcome).toBe("committed");
    held.release();
    await check;
    expect(runner.network).toEqual(["ls-remote", "fetch"]);
  });

  it("does nothing on a branch without a remote upstream", async () => {
    await runGit(repo.local, ["branch", "--unset-upstream"]);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    await runGit(repo.local, ["checkout", "--detach"]);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(runner.network).toEqual([]);
  });

  it("stops waiting for a running check when the commit is cancelled", async () => {
    const cancellable = new CancellableProcessRunner(runner);
    service = new GitService(cancellable);
    const held = holdPrecheck();
    const check = service.prepareRemoteCheck(repo.local, LEASE_MS);
    await held.running;
    const head = await readHead(repo.local);
    const controller = new AbortController();
    const waiting = remoteCheckAnnouncement();
    const committing = cancellable.runWithSignal(controller.signal, () => commit(LEASE_MS, waiting.onOutput));
    await waiting.announced;
    controller.abort();
    expect(await committing).toMatchObject({ outcome: "fetch-failed", commitCreated: false });
    expect(await readHead(repo.local)).toBe(head);
    held.release();
    await check;
  });

  it("leaves the check to the commit when the background one is cancelled", async () => {
    const cancellable = new CancellableProcessRunner(runner);
    service = new GitService(cancellable);
    const controller = new AbortController();
    runner.intercept = (command, options) => command === "ls-remote"
      ? new Promise((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve({ exitCode: -1, stdout: "", stderr: "", terminationReason: "aborted" }));
        controller.abort();
      })
      : undefined;
    await cancellable.runWithSignal(controller.signal, () => service.prepareRemoteCheck(repo.local, LEASE_MS));
    const result = await commit();
    expect(result.outcome).toBe("committed");
    expect(result.remoteCheckWarning).toBeUndefined();
    expect(runner.network).toEqual(["ls-remote", "fetch"]);
  });
});

describe("unreachable remotes", { timeout: TEST_TIMEOUT_MS }, () => {
  it.each([
    ["stalled", timedOut],
    ["refused", refused]
  ])("waits for a %s remote once, then warns at once until it expires", async (_name, failure) => {
    runner.intercept = () => Promise.resolve(failure);
    for (let index = 0; index < 3; index += 1) {
      const result = await commit();
      expect(result.outcome).toBe("committed");
      expect(result.remoteCheckWarning).toContain("last fetched origin/master");
    }
    expect(runner.network).toEqual(["fetch"]);

    runner.intercept = undefined;
    vi.setSystemTime(Date.now() + REMOTE_CHECK_FAILURE_MEMORY_MS + 1);
    expect((await commit()).remoteCheckWarning).toBeUndefined();
    expect(runner.network).toEqual(["fetch", "fetch"]);
  });

  it("uses a stalled background check, with the commit's own time limit", async () => {
    runner.intercept = () => Promise.resolve(timedOut);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(runner.options[0]).toMatchObject({ timeoutMs: COMMIT_REMOTE_CHECK_TIMEOUT_MS, bestEffort: true });
    expect((await commit()).remoteCheckWarning).toBeDefined();
    expect(runner.network).toEqual(["ls-remote"]);
  });

  it("still stops a commit when the last fetched upstream is ahead", async () => {
    await advanceRemote();
    await runGit(repo.local, ["fetch", "origin"]);
    runner.intercept = () => Promise.resolve(timedOut);
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect(await commit()).toMatchObject({ outcome: "remote-ahead", commitCreated: false });
  });

  it("never lets Commit & Push or a zero reuse duration skip the remote", async () => {
    runner.intercept = () => Promise.resolve(timedOut);
    await commit();
    await stageChange(repo.local);
    const push = await service.commitAndPush({ repoPath: repo.local, message: "Push" }, undefined, { tagPushBehavior: "none", remoteCheckLeaseDurationMs: LEASE_MS });
    expect(push).toMatchObject({ outcome: "fetch-failed", commitCreated: false });
    await commit(0);
    expect(runner.network).toEqual(["fetch", "fetch", "fetch"]);
  });

  it("notices a recovered remote through a background check", async () => {
    runner.intercept = () => Promise.resolve(timedOut);
    await commit();
    runner.intercept = undefined;
    await advanceRemote();
    await service.prepareRemoteCheck(repo.local, LEASE_MS);
    expect((await commit()).outcome).toBe("diverged");
    expect(runner.network).toEqual(["fetch", "ls-remote", "fetch"]);
  });

  it("notices a recovered remote through an explicit fetch", async () => {
    runner.intercept = () => Promise.resolve(timedOut);
    expect((await commit()).remoteCheckWarning).toBeDefined();
    runner.intercept = undefined;
    await service.runGitAction({ repoPath: repo.local, action: "fetch" });
    expect((await commit()).remoteCheckWarning).toBeUndefined();
    expect(runner.network).toEqual(["fetch", "fetch"]);
  });
});

describe("remote checks from other operations", { timeout: TEST_TIMEOUT_MS }, () => {
  it("reuses Fetch, Pull, and Push", async () => {
    await advanceRemote();
    await service.runGitAction({ repoPath: repo.local, action: "fetch" });
    expect((await commit()).outcome).toBe("remote-ahead");
    await runGit(repo.local, ["reset", "--hard"]);
    await service.runGitAction({ repoPath: repo.local, action: "pull" });
    expect((await commit()).outcome).toBe("committed");
    await service.runGitAction({ repoPath: repo.local, action: "push" }, undefined, { tagPushBehavior: "none" });
    expect((await commit()).outcome).toBe("committed");
    expect(runner.network.filter((command) => command !== "push")).toEqual(["fetch"]);
  });

  it("does not trust a fetch that skipped the tracked remote", async () => {
    await runGit(repo.local, ["remote", "add", "fork", repo.other]);
    await runGit(repo.local, ["config", "remote.origin.skipFetchAll", "true"]);
    await service.runGitAction({ repoPath: repo.local, action: "fetch" });
    await commit();
    expect(runner.network).toEqual(["fetch", "fetch"]);
  });

  it("does not trust a fetch that no longer found the branch", async () => {
    await runGit(repo.local, ["checkout", "-b", "gone"]);
    await runGit(repo.local, ["push", "--set-upstream", "origin", "gone"]);
    await runGit(repo.other, ["push", "origin", "--delete", "gone"]);
    await runGit(repo.local, ["config", "fetch.prune", "false"]);
    await service.runGitAction({ repoPath: repo.local, action: "fetch" });
    await commit();
    expect(runner.network.filter((command) => command === "fetch").length).toBeGreaterThan(1);
  });

  it.each([
    ["another remote", async () => {
      await runGit(repo.root, ["clone", "--bare", repo.remote, "fork.git"]);
      await runGit(repo.local, ["remote", "add", "fork", path.join(repo.root, "fork.git")]);
      await runGit(repo.local, ["config", "remote.pushDefault", "fork"]);
    }],
    ["another URL", async () => {
      await runGit(repo.root, ["clone", "--bare", repo.remote, "fork.git"]);
      await runGit(repo.local, ["remote", "set-url", "--push", "origin", path.join(repo.root, "fork.git")]);
    }]
  ])("does not trust a push to %s", async (_name, configure) => {
    await configure();
    const push = await service.runGitAction({ repoPath: repo.local, action: "push" }, undefined, { tagPushBehavior: "none" });
    expect(push.exitCode, push.stderr).toBe(0);
    await commit();
    expect(runner.network).toEqual(["push", "fetch"]);
  });

  it("does not trust a push to another branch", async () => {
    await service.runGitAction({
      repoPath: repo.local, action: "push", pushTarget: { sourceBranch: "master", remoteName: "origin", destinationBranch: "copy" }
    }, undefined, { tagPushBehavior: "none" });
    await commit();
    expect(runner.network).toEqual(["push", "fetch"]);
  });
});

describe.skipIf(process.platform === "win32")("background checks never ask for input", { timeout: TEST_TIMEOUT_MS }, () => {
  it("does not run askpass for a remote that needs a login, but the commit still does", async () => {
    const server = http.createServer((_request, response) => {
      response.writeHead(401, { "WWW-Authenticate": "Basic realm=\"test\"" }).end();
    });
    await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
    try {
      const asked = path.join(repo.root, "asked");
      const askpass = await writeScript(path.join(repo.root, "askpass"), `echo asked >> "${asked}"\nexit 1\n`);
      await runGit(repo.local, ["config", "core.askPass", askpass]);
      await runGit(repo.local, ["config", "credential.helper", ""]);
      await runGit(repo.local, ["remote", "set-url", "origin", `http://127.0.0.1:${(server.address() as AddressInfo).port}/app.git`]);
      vi.stubEnv("GIT_ASKPASS", undefined);

      await service.prepareRemoteCheck(repo.local, LEASE_MS);
      expect(runner.network).toEqual(["ls-remote"]);
      await expect(fs.stat(asked)).rejects.toThrow();

      // The missing login is not remembered as an unreachable remote.
      await commit();
      expect(runner.network).toEqual(["ls-remote", "fetch"]);
      expect(await fs.readFile(asked, "utf8")).toContain("asked");
    } finally {
      vi.unstubAllEnvs();
      server.close();
    }
  });

  it("runs SSH in batch mode", async () => {
    const calls = path.join(repo.root, "ssh-calls");
    await fs.mkdir(path.join(repo.root, "bin"));
    const ssh = await writeScript(path.join(repo.root, "bin", "ssh"), `echo "$*" >> "${calls}"\nfor last; do :; done\nexec sh -c "$last"\n`);
    await runGit(repo.local, ["config", "core.sshCommand", ssh]);
    await runGit(repo.local, ["remote", "set-url", "origin", `ssh://git@example.test${repo.remote}`]);
    vi.stubEnv("GIT_SSH_COMMAND", undefined);
    vi.stubEnv("GIT_SSH", undefined);
    try {
      await service.prepareRemoteCheck(repo.local, LEASE_MS);
      expect(await fs.readFile(calls, "utf8")).toContain("-o BatchMode=yes");
      expect((await commit()).outcome).toBe("committed");
      expect(runner.network).toEqual(["ls-remote"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

async function writeScript(filePath: string, body: string): Promise<string> {
  await fs.writeFile(filePath, `#!/bin/sh\n${body}`, { mode: 0o755 });
  return filePath;
}

async function createRepositories() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "githead-remote-check-"));
  roots.push(root);
  const remote = path.join(root, "remote.git");
  const local = path.join(root, "local");
  const other = path.join(root, "other");
  await runGit(root, ["init", "--bare", "--initial-branch=master", remote]);
  await runGit(root, ["clone", remote, local]);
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

async function refs(repoPath: string): Promise<string> {
  return (await runGit(repoPath, ["for-each-ref"])).stdout;
}

async function runGit(repoPath: string, args: string[]): Promise<ProcessResult> {
  const result = await git.run("git", ["-C", repoPath, ...args]);
  if (result.exitCode !== 0) throw new Error(result.stderr || result.error || `git ${args.join(" ")} failed`);
  return result;
}
