/** How long a commit trusts that the remote is still unreachable after a check found it so. */
export const REMOTE_CHECK_FAILURE_MEMORY_MS = 30_000;

/** The remote branch the current branch follows, and where its tracking ref points now. */
export interface TrackedUpstream {
  branchName: string;
  upstreamName: string;
  remoteName: string;
  /** The branch's full ref name on the remote. */
  mergeRef: string;
  upstreamOid: string;
}

export interface RemoteCheckLease {
  upstream: TrackedUpstream;
  checkedAt: number;
}

export function isSameTrackedBranch(left: TrackedUpstream, right: TrackedUpstream): boolean {
  return left.branchName === right.branchName
    && left.upstreamName === right.upstreamName
    && left.remoteName === right.remoteName
    && left.mergeRef === right.mergeRef;
}

export function isRemoteCheckLeaseCurrent(
  lease: RemoteCheckLease | undefined,
  upstream: TrackedUpstream,
  maxAgeMs: number,
  now = Date.now()
): boolean {
  return isRecentForBranch(lease, upstream, maxAgeMs, now) && lease?.upstream.upstreamOid === upstream.upstreamOid;
}

/** A failure says nothing about the commit the upstream points to, so only the branch and remote have to match. */
export function isRemoteCheckFailureCurrent(
  failure: RemoteCheckLease | undefined,
  upstream: TrackedUpstream,
  leaseDurationMs: number,
  now = Date.now()
): boolean {
  return isRecentForBranch(failure, upstream, Math.min(leaseDurationMs, REMOTE_CHECK_FAILURE_MEMORY_MS), now);
}

function isRecentForBranch(check: RemoteCheckLease | undefined, upstream: TrackedUpstream, maxAgeMs: number, now: number): boolean {
  return maxAgeMs > 0
    && check !== undefined
    && check.checkedAt <= now
    && now - check.checkedAt <= maxAgeMs
    && isSameTrackedBranch(check.upstream, upstream);
}

/** Reads one ref from `git ls-remote` output. Its patterns also match longer ref names, so compare in full. */
export function findRemoteRefOid(output: string, ref: string): string | null {
  for (const line of output.split(/\r?\n/)) {
    const [oid, name] = line.split("\t");
    if (oid && name === ref) return oid;
  }
  return null;
}

/** True when FETCH_HEAD records that the last fetch read this upstream's current commit from this URL. */
export function fetchHeadConfirmsUpstream(fetchHead: string, fetchUrl: string, upstream: TrackedUpstream): boolean {
  const branch = /^refs\/heads\/(.+)$/u.exec(upstream.mergeRef)?.[1];
  if (!branch || !fetchUrl) return false;
  const source = `branch '${branch}' of ${fetchHeadUrl(fetchUrl)}`;
  return fetchHead.split(/\r?\n/).some((line) => {
    const [oid, , description] = line.split("\t");
    return oid === upstream.upstreamOid && description === source;
  });
}

/** Git records URLs without credentials, trailing slashes, or the `.git` suffix. */
function fetchHeadUrl(url: string): string {
  return url
    .replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/@]*@/iu, "$1")
    .replace(/^[^/:@]+@(?=[^/]*:)/u, "")
    .replace(/\/+$/u, "")
    .replace(/(?<=.)\.git$/u, "");
}

/**
 * Builds the environment for a Git network command the user did not start, so
 * that Git, its credential helpers, and SSH fail instead of asking for input.
 * Returns null when the transport is one that cannot be held to that.
 */
export function unattendedRemoteEnvironment(
  remoteUrl: string,
  sshConfig: { command?: string | undefined; variant?: string | undefined },
  baseEnv: NodeJS.ProcessEnv = process.env
): NodeJS.ProcessEnv | null {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    // An empty value also overrides core.askPass and SSH_ASKPASS.
    GIT_ASKPASS: "",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    SSH_ASKPASS_REQUIRE: "never",
    LC_ALL: "C"
  };
  const transport = remoteTransport(remoteUrl);
  if (transport === "other") return null;
  if (transport === "plain") return env;

  const variant = baseEnv.GIT_SSH_VARIANT || sshConfig.variant || "auto";
  const configuredCommand = baseEnv.GIT_SSH_COMMAND || sshConfig.command;
  // GIT_SSH names a program that takes no extra options.
  if (!configuredCommand && baseEnv.GIT_SSH) return null;
  const command = configuredCommand || "ssh";
  const program = openSshProgram(command);
  if (!/^(?:auto|ssh)$/iu.test(variant) || !program) return null;
  // SSH keeps the first value it reads for an option, so ours goes before the user's.
  return { ...env, GIT_SSH_COMMAND: `${program} -o BatchMode=yes${command.slice(program.length)}` };
}

function remoteTransport(url: string): "plain" | "ssh" | "other" {
  if (/^(?:https?|git|file):\/\//iu.test(url)) return "plain";
  if (/^(?:ssh|git\+ssh|ssh\+git):\/\//iu.test(url)) return "ssh";
  // `helper::address` runs an arbitrary remote helper.
  if (/^[^/]*::/u.test(url) || url.includes("://")) return "other";
  if (/^[a-z]:[\\/]/iu.test(url)) return "plain";
  return /^[^/\\]+:/u.test(url) ? "ssh" : "plain";
}

/** The leading program of an SSH command as written, with any quotes, or null when it is not OpenSSH. */
function openSshProgram(command: string): string | null {
  const match = /^\s*(?:"([^"]+)"|'([^']+)'|(\S+))(?=\s|$)/u.exec(command);
  const program = match?.[1] ?? match?.[2] ?? match?.[3] ?? "";
  return match && /^ssh(?:\.exe)?$/iu.test(program.split(/[\\/]/u).at(-1) ?? "") ? match[0] : null;
}
