import { COMMIT_REMOTE_CHECK_TIMEOUT_MS } from "./operationTimeouts";
import type { ProcessRunner } from "./processRunner";

/** Proof that the tracked upstream matched its remote at one moment. */
export interface RemoteCheckLease {
  branchName: string;
  upstreamName: string;
  remoteName: string;
  upstreamOid: string;
  checkedAt: number;
}

/** How long a commit may skip a remote that just let an early check time out. */
export const REMOTE_TIMEOUT_MEMORY_MS = 30_000;

/**
 * Asks the remote, while the user writes a commit message, whether the tracked
 * upstream is still current. A yes becomes an ordinary lease, so the commit
 * does not wait for the network. In every other case the commit makes its own
 * check, except right after a timeout, when it warns without waiting again.
 *
 * It only reads: no refs, objects, or FETCH_HEAD change.
 */
export class EarlyRemoteCheck {
  private readonly running = new Set<string>();
  private readonly timeouts = new Map<string, RemoteCheckLease>();

  constructor(private readonly runner: ProcessRunner, private readonly leases: Map<string, RemoteCheckLease>) {}

  async run(repoPath: string, key: string, leaseDurationMs: number): Promise<void> {
    // Zero asks for a check inside every commit, so an earlier one cannot stand in for it.
    if (leaseDurationMs <= 0 || this.running.has(key)) return;
    this.running.add(key);
    try {
      await this.check(repoPath, key, leaseDurationMs);
    } finally {
      this.running.delete(key);
    }
  }

  timedOutRecently(key: string, branchName: string, upstreamName: string, remoteName: string, leaseDurationMs: number): boolean {
    const timeout = this.timeouts.get(key);
    const age = Date.now() - (timeout?.checkedAt ?? 0);
    return leaseDurationMs > 0
      && timeout?.branchName === branchName
      && timeout.upstreamName === upstreamName
      && timeout.remoteName === remoteName
      && age >= 0
      && age <= Math.min(leaseDurationMs, REMOTE_TIMEOUT_MEMORY_MS);
  }

  private async check(repoPath: string, key: string, leaseDurationMs: number): Promise<void> {
    const read = async (...args: string[]): Promise<string> => {
      const result = await this.runner.run("git", ["-C", repoPath, ...args]);
      return result.exitCode === 0 ? result.stdout.trim() : "";
    };
    const branchName = await read("symbolic-ref", "--quiet", "--short", "HEAD");
    if (!branchName) return;
    const [tracking, upstreamOid] = await Promise.all([
      read("for-each-ref", "--format=%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)", `refs/heads/${branchName}`),
      read("rev-parse", "--verify", "@{upstream}")
    ]);
    const [upstreamName, remoteName, remoteRef] = tracking.split("\0");
    if (!upstreamName || !remoteName || !remoteRef || !upstreamOid) return;

    const lease = this.leases.get(key);
    // Renew from half its age, so a lease does not run out while the user is still typing.
    if (lease?.branchName === branchName && lease.upstreamName === upstreamName && lease.remoteName === remoteName
      && lease.upstreamOid === upstreamOid && Date.now() - lease.checkedAt < leaseDurationMs / 2) return;

    // SSH can ask for a key approval that Githead cannot see or prevent, so it is left to the commit.
    if (!/^(?:https?|file):\/\//iu.test(await read("remote", "get-url", remoteName))) return;

    const checkedAt = Date.now();
    const result = await this.runner.run("git", [
      "-C", repoPath, "-c", "core.askPass=", "-c", "credential.interactive=false", "ls-remote", "--", remoteName, remoteRef
    ], { env: silentEnvironment(), timeoutMs: COMMIT_REMOTE_CHECK_TIMEOUT_MS, bestEffort: true });
    const observed = { branchName, upstreamName, remoteName, upstreamOid };
    if (result.terminationReason === "timedOut") this.timeouts.set(key, { ...observed, checkedAt: Date.now() });
    if (result.exitCode !== 0) return;
    this.timeouts.delete(key);
    // The pattern also matches longer ref names, so compare whole lines.
    if (result.stdout.split(/\r?\n/).includes(`${upstreamOid}\t${remoteRef}`)) this.leases.set(key, { ...observed, checkedAt });
    else this.leases.delete(key);
  }
}

/** Makes Git and its credential helpers fail instead of asking for a login. */
function silentEnvironment(): NodeJS.ProcessEnv {
  const { GIT_ASKPASS: _gitAskpass, SSH_ASKPASS: _sshAskpass, ...env } = process.env;
  return { ...env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never" };
}
