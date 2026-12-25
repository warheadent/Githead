import { describe, expect, it } from "vite-plus/test";
import {
  fetchHeadConfirmsUpstream,
  findRemoteRefOid,
  isRemoteCheckFailureCurrent,
  isRemoteCheckLeaseCurrent,
  unattendedRemoteEnvironment,
  type TrackedUpstream
} from "./remoteCheck";

const oid = "a".repeat(40);
const upstream: TrackedUpstream = {
  branchName: "topic", upstreamName: "origin/topic", remoteName: "origin", mergeRef: "refs/heads/topic", upstreamOid: oid
};

describe("remote check leases", () => {
  it("binds a lease to its branch, upstream, remote, commit, and duration", () => {
    const lease = { upstream, checkedAt: 1_000 };
    expect(isRemoteCheckLeaseCurrent(lease, upstream, 500, 1_500)).toBe(true);
    expect(isRemoteCheckLeaseCurrent(lease, upstream, 500, 1_501)).toBe(false);
    expect(isRemoteCheckLeaseCurrent(lease, upstream, 500, 999)).toBe(false);
    expect(isRemoteCheckLeaseCurrent(lease, upstream, 0, 1_000)).toBe(false);
    expect(isRemoteCheckLeaseCurrent(undefined, upstream, 500, 1_000)).toBe(false);
    for (const change of [
      { branchName: "other" }, { upstreamName: "fork/topic" }, { remoteName: "fork" },
      { mergeRef: "refs/heads/other" }, { upstreamOid: "b".repeat(40) }
    ]) {
      expect(isRemoteCheckLeaseCurrent(lease, { ...upstream, ...change }, 500, 1_500), JSON.stringify(change)).toBe(false);
    }
  });

  it("remembers an unreachable remote for 30 seconds, or for a shorter reuse duration, and never for zero", () => {
    const failure = { upstream, checkedAt: 0 };
    expect(isRemoteCheckFailureCurrent(failure, { ...upstream, upstreamOid: "b".repeat(40) }, 120_000, 30_000)).toBe(true);
    expect(isRemoteCheckFailureCurrent(failure, upstream, 120_000, 30_001)).toBe(false);
    expect(isRemoteCheckFailureCurrent(failure, upstream, 10_000, 10_001)).toBe(false);
    expect(isRemoteCheckFailureCurrent(failure, upstream, 0, 0)).toBe(false);
    expect(isRemoteCheckFailureCurrent(failure, { ...upstream, remoteName: "fork" }, 120_000, 1)).toBe(false);
  });
});

describe("remote ref output", () => {
  it("matches only the full ref name", () => {
    const output = `${"b".repeat(40)}\trefs/heads/x/refs/heads/topic\n${oid}\trefs/heads/topic\n`;
    expect(findRemoteRefOid(output, "refs/heads/topic")).toBe(oid);
    expect(findRemoteRefOid(output, "refs/heads/missing")).toBeNull();
  });

  it.each([
    ["https://user:token@example.test/team/app.git/", "https://example.test/team/app"],
    ["git@example.test:team/app.git", "example.test:team/app"],
    ["ssh://git@example.test/team/app", "ssh://example.test/team/app"],
    ["/srv/git/app.git", "/srv/git/app"]
  ])("recognizes how FETCH_HEAD records %s", (url, recorded) => {
    const line = (value: string, branch: string, source: string) => `${value}\tnot-for-merge\tbranch '${branch}' of ${source}\n`;
    expect(fetchHeadConfirmsUpstream(line(oid, "topic", recorded), url, upstream)).toBe(true);
    expect(fetchHeadConfirmsUpstream(line("b".repeat(40), "topic", recorded), url, upstream)).toBe(false);
    expect(fetchHeadConfirmsUpstream(line(oid, "other", recorded), url, upstream)).toBe(false);
    expect(fetchHeadConfirmsUpstream(line(oid, "topic", "https://fork.test/app"), url, upstream)).toBe(false);
  });
});

describe("unattended remote environment", () => {
  it("turns off every prompt for HTTP remotes", () => {
    expect(unattendedRemoteEnvironment("https://example.test/app.git", {}, { GIT_ASKPASS: "/usr/bin/ask", PATH: "/bin" })).toMatchObject({
      PATH: "/bin", GIT_ASKPASS: "", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", SSH_ASKPASS_REQUIRE: "never"
    });
  });

  it.each([
    [{}, {}, "ssh -o BatchMode=yes"],
    [{ command: "ssh -i ~/.ssh/work" }, {}, "ssh -o BatchMode=yes -i ~/.ssh/work"],
    [{ command: "ssh -o BatchMode=no" }, {}, "ssh -o BatchMode=yes -o BatchMode=no"],
    [{ command: "\"C:/Program Files/OpenSSH/ssh.exe\"" }, {}, "\"C:/Program Files/OpenSSH/ssh.exe\" -o BatchMode=yes"],
    [{ command: "ssh -4" }, { GIT_SSH_COMMAND: "/opt/ssh -6" }, "/opt/ssh -o BatchMode=yes -6"]
  ])("runs SSH in batch mode with %j and %j", (config, env, expected) => {
    for (const url of ["git@example.test:app.git", "ssh://git@example.test/app.git"]) {
      expect(unattendedRemoteEnvironment(url, config, env)?.GIT_SSH_COMMAND).toBe(expected);
    }
  });

  it("refuses transports that could still ask for input", () => {
    const ssh = "git@example.test:app.git";
    expect(unattendedRemoteEnvironment(ssh, { command: "plink" }, {})).toBeNull();
    expect(unattendedRemoteEnvironment(ssh, { command: "/opt/ssh-wrapper.sh" }, {})).toBeNull();
    expect(unattendedRemoteEnvironment(ssh, { variant: "putty" }, {})).toBeNull();
    expect(unattendedRemoteEnvironment(ssh, {}, { GIT_SSH: "/opt/wrapper" })).toBeNull();
    expect(unattendedRemoteEnvironment("ext::run-anything", {}, {})).toBeNull();
    expect(unattendedRemoteEnvironment("s3://bucket/app", {}, {})).toBeNull();
    expect(unattendedRemoteEnvironment("C:\\repos\\app.git", { command: "plink" }, {})).not.toBeNull();
  });
});
