import { createHash } from "node:crypto";
import type {
  GitCherryPickPreview,
  GitForceWithLeaseOffer,
  GitIntegrationCommit,
  GitIntegrationExecuteRequest,
  GitIntegrationFile,
  GitIntegrationKind,
  GitIntegrationPreview,
  GitIntegrationPreviewRequest,
  GitIntegrationPreviewResult,
  GitIntegrationRef,
  GitIntegrationResult,
  GitMergePreview,
  GitRebasePreview,
  GitRepositoryOperationState
} from "../shared/types";
import { gitOperationName } from "../shared/gitOperationName";
import type { ProcessOutput, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { GitOperationRecoveryService, parseOperationStatus } from "./gitOperationRecovery";
import { LOCAL_OPERATION_TIMEOUT_MS } from "./operationTimeouts";

const OID_PATTERN = /^[0-9a-fA-F]{7,64}$/;
const BATCHED_COMMIT_LOG_RECORD_MARKER = "\x1e";
const BATCHED_COMMIT_LOG_FORMAT = "tformat:%x1e%x00%H%x00%h%x00%s%x00%an%x00%ae%x00%aI%x00%P";

interface RepositorySnapshot {
  branch: string | null;
  headOid: string | null;
  statusText: string;
  operation: GitRepositoryOperationState | null;
}

interface ResolvedRef {
  ref: GitIntegrationRef;
  fullName: string;
  oid: string;
}

interface ExecutionContextBase {
  kind: GitIntegrationKind;
  snapshotId: string;
  currentBranch: string | null;
  headOid: string | null;
  blockingReasons: string[];
}

interface MergeExecutionContext extends ExecutionContextBase {
  kind: "merge";
  source: GitIntegrationRef;
  sourceOid: string;
  alreadyUpToDate: boolean;
}

interface RebaseExecutionContext extends ExecutionContextBase {
  kind: "rebase";
  newBase: GitIntegrationRef;
  newBaseOid: string;
  upstream: string | null;
  upstreamOid: string | null;
}

interface CherryPickExecutionContext extends ExecutionContextBase {
  kind: "cherry-pick";
  commitOids: string[];
}

type ExecutionContext = MergeExecutionContext | RebaseExecutionContext | CherryPickExecutionContext;

type GitRunOptions = Pick<ProcessRunOptions, "onOutput" | "stdin" | "streamStdout" | "timeoutMs">;

export class GitIntegrationService {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly recovery: GitOperationRecoveryService
  ) {}

  async preview(request: GitIntegrationPreviewRequest): Promise<GitIntegrationPreviewResult> {
    try {
      if (request.kind === "merge") return await this.previewMerge(request.repoPath, request.source);
      if (request.kind === "rebase") return await this.previewRebase(request.repoPath, request.newBase);
      return await this.previewCherryPick(
        request.repoPath,
        request.commitOids,
        request.allowAlreadyContained === true
      );
    } catch (error) {
      return {
        outcome: "failed",
        preview: null,
        message: error instanceof Error ? error.message : "Unable to inspect the requested Git operation."
      };
    }
  }

  async execute(
    request: GitIntegrationExecuteRequest,
    onOutput?: (output: ProcessOutput) => void
  ): Promise<GitIntegrationResult> {
    let context: ExecutionContext;
    try {
      context = await this.prepareExecution(request);
    } catch (error) {
      return failure(
        request,
        error instanceof Error ? error.message : "Unable to inspect the requested Git operation."
      );
    }
    if (context.snapshotId !== request.expectedSnapshotId) {
      return failure(
        request,
        "The branch, HEAD, selected ref, or working tree changed after this confirmation opened. Review the refreshed preview and try again.",
        "stale",
        context.headOid
      );
    }
    if (context.blockingReasons.length > 0) {
      return failure(request, context.blockingReasons.join(" "), "failed", context.headOid);
    }

    const command = commandFor(request, context);
    onOutput?.({ stream: "stdout", text: `> git ${displayCommand(command)}\n` });
    const result = await this.runGit(request.repoPath, command, {
      timeoutMs: LOCAL_OPERATION_TIMEOUT_MS,
      ...(onOutput ? { onOutput } : {})
    });
    const [fresh, operation] = await Promise.all([
      this.readSnapshot(request.repoPath),
      this.recovery.detect(request.repoPath)
    ]);
    const stderr = appendIndexLockGuidance(result.error ? `${result.stderr}${result.error}` : result.stderr);

    if (operation) {
      const progress = await this.readProgress(request, context, fresh.headOid);
      return {
        repoPath: request.repoPath,
        kind: request.kind,
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr,
        outcome: "active",
        message: operation.phase === "conflicts"
          ? `${operation.summary} The operation was preserved for recovery.`
          : `${operation.summary} Use the recovery controls to continue or abort.`,
        previousHeadOid: context.headOid,
        headOid: fresh.headOid,
        completedCommitOids: progress.completed,
        stoppedCommitOid: progress.stopped,
        operationState: operation,
        forceWithLease: null
      };
    }

    if (result.exitCode !== 0) {
      // The working tree was clean before, so these conflicts come from this operation.
      const { conflictedPaths } = parseOperationStatus(fresh.statusText);
      if (conflictedPaths.length > 0) {
        const message = formatLeftoverConflictMessage(request, conflictedPaths);
        return {
          ...failure(request, message, "conflicts", fresh.headOid),
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: [stderr.trim(), message].filter(Boolean).join("\n"),
          previousHeadOid: context.headOid
        };
      }
      return {
        ...failure(request, stderr.trim() || "Git could not complete the operation.", "failed", fresh.headOid),
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr
      };
    }

    const verification = await this.verifyCompletion(request, context, fresh);
    return {
      repoPath: request.repoPath,
      kind: request.kind,
      exitCode: verification.ok ? 0 : -1,
      stdout: result.stdout,
      stderr: verification.ok ? stderr : verification.message,
      outcome: verification.outcome,
      message: verification.message,
      previousHeadOid: context.headOid,
      headOid: fresh.headOid,
      completedCommitOids: request.kind === "cherry-pick" ? request.commitOids : [],
      stoppedCommitOid: null,
      operationState: null,
      forceWithLease: createForceWithLeaseOffer(request, context, fresh.headOid, verification.outcome)
    };
  }

  private async prepareExecution(request: GitIntegrationExecuteRequest): Promise<ExecutionContext> {
    if (request.kind === "merge") {
      const base = await this.inspectMergeBase(request.repoPath, request.source);
      let alreadyUpToDate = false;
      if (
        base.snapshotId === request.expectedSnapshotId
        && base.blockingReasons.length === 0
        && request.mode !== "squash"
        && base.snapshot.headOid
      ) {
        const ancestor = await this.runGit(request.repoPath, ["merge-base", "--is-ancestor", base.resolved.oid, base.snapshot.headOid]);
        if (ancestor.exitCode !== 0 && ancestor.exitCode !== 1) {
          throw new Error(processMessage(ancestor, "Git could not build the operation preview."));
        }
        alreadyUpToDate = ancestor.exitCode === 0;
      }
      return {
        kind: "merge",
        snapshotId: base.snapshotId,
        currentBranch: base.snapshot.branch,
        headOid: base.snapshot.headOid,
        blockingReasons: base.blockingReasons,
        source: request.source,
        sourceOid: base.resolved.oid,
        alreadyUpToDate
      };
    }
    if (request.kind === "rebase") {
      const base = await this.inspectRebaseBase(request.repoPath, request.newBase);
      const { upstream, upstreamOid } = base.snapshotId === request.expectedSnapshotId && base.blockingReasons.length === 0
        ? await this.readUpstreamInfo(request.repoPath, base.snapshot.branch)
        : { upstream: null, upstreamOid: null };
      return {
        kind: "rebase",
        snapshotId: base.snapshotId,
        currentBranch: base.snapshot.branch,
        headOid: base.snapshot.headOid,
        blockingReasons: base.blockingReasons,
        newBase: request.newBase,
        newBaseOid: base.resolved.oid,
        upstream,
        upstreamOid
      };
    }
    const allowAlreadyContained = request.allowAlreadyContained === true;
    const base = await this.inspectCherryPickBase(request.repoPath, request.commitOids, allowAlreadyContained);
    if (base.snapshotId !== request.expectedSnapshotId) {
      return {
        kind: "cherry-pick",
        snapshotId: base.snapshotId,
        currentBranch: base.snapshot.branch,
        headOid: base.snapshot.headOid,
        blockingReasons: [],
        commitOids: base.commitOids
      };
    }
    const [mergeCommitOids, alreadyContainedCommitOids] = await Promise.all([
      this.readMergeCommitOids(request.repoPath, base.commitOids),
      !allowAlreadyContained && base.snapshot.headOid
        ? this.readContainedCommitOids(request.repoPath, base.snapshot.headOid, base.commitOids)
        : Promise.resolve([])
    ]);
    return {
      kind: "cherry-pick",
      snapshotId: base.snapshotId,
      currentBranch: base.snapshot.branch,
      headOid: base.snapshot.headOid,
      blockingReasons: cherryPickBlockingReasons(
        base.snapshot,
        mergeCommitOids,
        alreadyContainedCommitOids,
        allowAlreadyContained
      ),
      commitOids: base.commitOids
    };
  }

  private async inspectMergeBase(repoPath: string, source: GitIntegrationRef): Promise<{
    snapshot: RepositorySnapshot;
    resolved: ResolvedRef;
    blockingReasons: string[];
    snapshotId: string;
  }> {
    const [snapshot, resolved] = await Promise.all([this.readSnapshot(repoPath), this.resolveRef(repoPath, source)]);
    return {
      snapshot,
      resolved,
      blockingReasons: commonBlockingReasons(snapshot, true),
      snapshotId: snapshotId("merge", snapshot, { source, sourceOid: resolved.oid })
    };
  }

  private async inspectRebaseBase(repoPath: string, newBase: GitIntegrationRef): Promise<{
    snapshot: RepositorySnapshot;
    resolved: ResolvedRef;
    blockingReasons: string[];
    snapshotId: string;
  }> {
    const [snapshot, resolved] = await Promise.all([this.readSnapshot(repoPath), this.resolveRef(repoPath, newBase)]);
    return {
      snapshot,
      resolved,
      blockingReasons: commonBlockingReasons(snapshot, true),
      snapshotId: snapshotId("rebase", snapshot, { newBase, newBaseOid: resolved.oid })
    };
  }

  private async inspectCherryPickBase(
    repoPath: string,
    requestedOids: string[],
    allowAlreadyContained: boolean
  ): Promise<{
    snapshot: RepositorySnapshot;
    commitOids: string[];
    snapshotId: string;
  }> {
    if (requestedOids.length === 0) throw new Error("Select at least one commit to cherry-pick.");
    if (requestedOids.length > 100) throw new Error("Cherry-pick at most 100 commits at a time.");
    const normalizedOids = requestedOids.map((requested) => {
      const value = requested.trim();
      if (!OID_PATTERN.test(value)) throw new Error("A selected commit hash is invalid.");
      return value;
    });
    const [snapshot, commitOids] = await Promise.all([
      this.readSnapshot(repoPath),
      this.resolveCommits(repoPath, normalizedOids)
    ]);
    if (new Set(commitOids).size !== commitOids.length) {
      throw new Error("The cherry-pick selection contains the same commit more than once.");
    }
    return {
      snapshot,
      commitOids,
      snapshotId: snapshotId("cherry-pick", snapshot, { commitOids, allowAlreadyContained })
    };
  }

  private async previewMerge(repoPath: string, source: GitIntegrationRef): Promise<GitIntegrationPreviewResult> {
    const { snapshot, resolved, blockingReasons, snapshotId: id } = await this.inspectMergeBase(repoPath, source);
    const [warnings, counts, commitOids, files] = snapshot.headOid
      ? await Promise.all([
          this.worktreeWarnings(repoPath, resolved),
          this.runRequired(repoPath, ["rev-list", "--left-right", "--count", `${snapshot.headOid}...${resolved.oid}`]),
          this.readCommitOids(repoPath, ["rev-list", "--reverse", "--topo-order", `${snapshot.headOid}..${resolved.oid}`]),
          this.readChangedFiles(repoPath, ["diff", "--name-status", "-z", "-M", snapshot.headOid, resolved.oid])
        ])
      : [await this.worktreeWarnings(repoPath, resolved), { stdout: "0\t0" } as ProcessResult, [resolved.oid], []];
    const [ahead = 0, behind = 0] = counts.stdout.trim().split(/\s+/).map((value) => Number.parseInt(value, 10) || 0);
    const commits = await this.readCommits(repoPath, commitOids);
    const preview: GitMergePreview = {
      kind: "merge",
      repoPath,
      snapshotId: id,
      currentBranch: snapshot.branch,
      headOid: snapshot.headOid,
      clean: isClean(snapshot.statusText),
      blockingReasons,
      warnings,
      commits,
      files,
      source,
      sourceOid: resolved.oid,
      ahead,
      behind,
      canFastForward: ahead === 0 && behind > 0,
      alreadyUpToDate: behind === 0
    };
    return previewResult(preview);
  }

  private async previewRebase(repoPath: string, newBase: GitIntegrationRef): Promise<GitIntegrationPreviewResult> {
    const { snapshot, resolved, blockingReasons, snapshotId: id } = await this.inspectRebaseBase(repoPath, newBase);
    const [warnings, { upstream, upstreamOid }, commitOids, files, ancestor] = await Promise.all([
      this.worktreeWarnings(repoPath, resolved),
      this.readUpstreamInfo(repoPath, snapshot.branch),
      snapshot.headOid
        ? this.readCommitOids(repoPath, ["rev-list", "--reverse", "--topo-order", "--cherry-pick", "--right-only", `${resolved.oid}...${snapshot.headOid}`])
        : Promise.resolve([]),
      snapshot.headOid
        ? this.readChangedFiles(repoPath, ["diff", "--name-status", "-z", "-M", resolved.oid, snapshot.headOid])
        : Promise.resolve([]),
      snapshot.headOid
        ? this.runGit(repoPath, ["merge-base", "--is-ancestor", resolved.oid, snapshot.headOid])
        : Promise.resolve(null)
    ]);
    if (upstream) warnings.push(`This branch tracks ${upstream}. Rebasing rewrites commits and may require a separate force-with-lease push.`);
    const commits = await this.readCommits(repoPath, commitOids);
    const preview: GitRebasePreview = {
      kind: "rebase",
      repoPath,
      snapshotId: id,
      currentBranch: snapshot.branch,
      headOid: snapshot.headOid,
      clean: isClean(snapshot.statusText),
      blockingReasons,
      warnings,
      commits,
      files,
      newBase,
      newBaseOid: resolved.oid,
      upstream,
      upstreamOid,
      published: Boolean(upstream),
      expectedRewrittenCommitCount: commits.length,
      alreadyUpToDate: ancestor?.exitCode === 0
    };
    return previewResult(preview);
  }

  private async previewCherryPick(
    repoPath: string,
    requestedOids: string[],
    allowAlreadyContained: boolean
  ): Promise<GitIntegrationPreviewResult> {
    const { snapshot, commitOids, snapshotId: id } = await this.inspectCherryPickBase(
      repoPath,
      requestedOids,
      allowAlreadyContained
    );
    const [commits, alreadyContainedCommitOids] = await Promise.all([
      this.readCommits(repoPath, commitOids),
      snapshot.headOid
        ? this.readContainedCommitOids(repoPath, snapshot.headOid, commitOids)
        : Promise.resolve([])
    ]);
    const mergeCommitOids = commits.filter((commit) => commitParentCount(commit) > 1).map((commit) => commit.oid);
    const blockingReasons = cherryPickBlockingReasons(
      snapshot,
      mergeCommitOids,
      alreadyContainedCommitOids,
      allowAlreadyContained
    );
    const warnings = alreadyContainedCommitOids.length > 0 && allowAlreadyContained
      ? [`${formatContainedCommitMessage(alreadyContainedCommitOids)} Git may stop if the selected changes already exist.`]
      : [];
    const files = dedupeFiles(commits.flatMap((commit) => commit.files.map((file) => ({
      path: file.path,
      ...(file.originalPath ? { originalPath: file.originalPath } : {}),
      status: file.status
    }))));
    const preview: GitCherryPickPreview = {
      kind: "cherry-pick",
      repoPath,
      snapshotId: id,
      currentBranch: snapshot.branch,
      headOid: snapshot.headOid,
      clean: isClean(snapshot.statusText),
      blockingReasons,
      warnings,
      commits,
      files,
      commitOids,
      mergeCommitOids,
      alreadyContainedCommitOids
    };
    return previewResult(preview);
  }

  private async readUpstreamInfo(repoPath: string, branch: string | null): Promise<{ upstream: string | null; upstreamOid: string | null }> {
    if (!branch) return { upstream: null, upstreamOid: null };
    const upstreamResult = await this.runGit(repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
    const upstream = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() || null : null;
    if (!upstream) return { upstream: null, upstreamOid: null };
    const upstreamOidResult = await this.runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${upstream}^{commit}`]);
    const upstreamOid = upstreamOidResult.exitCode === 0 ? upstreamOidResult.stdout.trim() || null : null;
    return { upstream, upstreamOid };
  }

  private async readMergeCommitOids(repoPath: string, commitOids: string[]): Promise<string[]> {
    if (commitOids.length === 0) return [];
    const result = await this.runRequired(
      repoPath,
      ["rev-list", "--no-walk=unsorted", "--parents", "--stdin"],
      { stdin: `${commitOids.join("\n")}\n` }
    );
    const mergeCommitOids: string[] = [];
    for (const line of result.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split(/\s+/);
      if (parts.length > 2 && parts[0]) mergeCommitOids.push(parts[0]);
    }
    return mergeCommitOids;
  }

  private async readContainedCommitOids(repoPath: string, headOid: string, commitOids: string[]): Promise<string[]> {
    const contained = new Set<string>();
    let nextIndex = 0;
    const worker = async (): Promise<void> => {
      while (nextIndex < commitOids.length) {
        const oid = commitOids[nextIndex++];
        if (!oid) continue;
        if (oid === headOid) {
          contained.add(oid);
          continue;
        }
        const result = await this.runGit(repoPath, ["merge-base", "--is-ancestor", oid, headOid]);
        if (result.exitCode === 0) {
          contained.add(oid);
        } else if (result.exitCode !== 1) {
          throw new Error(processMessage(result, `Unable to check whether commit ${oid.slice(0, 7)} is already contained in HEAD.`));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, commitOids.length) }, worker));
    return commitOids.filter((oid) => contained.has(oid));
  }

  private async readSnapshot(repoPath: string): Promise<RepositorySnapshot> {
    const [branch, head, status] = await Promise.all([
      this.runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      this.runGit(repoPath, ["rev-parse", "--verify", "--quiet", "HEAD"]),
      this.runGit(repoPath, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"])
    ]);
    if (status.exitCode !== 0) throw new Error(processMessage(status, "Unable to read the working tree."));
    return {
      branch: branch.exitCode === 0 ? branch.stdout.trim() || null : null,
      headOid: head.exitCode === 0 ? head.stdout.trim() || null : null,
      statusText: status.stdout,
      operation: await this.recovery.detect(repoPath, status.stdout)
    };
  }

  private async resolveRef(repoPath: string, ref: GitIntegrationRef): Promise<ResolvedRef> {
    const name = ref.name.trim();
    if (!name || (ref.kind !== "local" && ref.kind !== "remote")) throw new Error("Select a valid local or fetched remote branch.");
    const fullName = ref.kind === "local" ? `refs/heads/${name}` : `refs/remotes/${name}`;
    const validation = await this.runGit(repoPath, ["check-ref-format", fullName]);
    if (validation.exitCode !== 0) throw new Error("The selected branch name is invalid.");
    const oid = await this.runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${fullName}^{commit}`]);
    if (oid.exitCode !== 0 || !oid.stdout.trim()) throw new Error("The selected branch no longer exists or does not point to a commit.");
    return { ref: { kind: ref.kind, name }, fullName, oid: oid.stdout.trim() };
  }

  private async resolveCommits(repoPath: string, normalizedOids: string[]): Promise<string[]> {
    if (normalizedOids.length === 0) return [];
    const stdin = `${normalizedOids.map((value) => `${value}^{commit}`).join("\n")}\n`;
    const result = await this.runGit(repoPath, ["cat-file", "--batch-check=%(objectname) %(objecttype)"], { stdin });
    if (result.exitCode !== 0) {
      throw new Error(processMessage(result, "Unable to verify selected commits."));
    }
    const lines = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    const resolved: string[] = [];
    for (let index = 0; index < normalizedOids.length; index += 1) {
      const value = normalizedOids[index]!;
      const line = lines[index] ?? "";
      const space = line.indexOf(" ");
      const oid = space === -1 ? "" : line.slice(0, space);
      const type = space === -1 ? "" : line.slice(space + 1);
      if (type !== "commit" || !OID_PATTERN.test(oid)) {
        throw new Error(`Commit ${value} no longer exists.`);
      }
      resolved.push(oid);
    }
    return resolved;
  }

  private async readCommits(repoPath: string, oids: string[]): Promise<GitIntegrationCommit[]> {
    if (oids.length === 0) return [];
    const parser = new BatchedCommitLogParser();
    let sawStdoutChunk = false;
    const result = await this.runRequired(
      repoPath,
      [
        "log",
        "--no-show-signature",
        "--no-walk=unsorted",
        "--stdin",
        "--root",
        "--name-status",
        "-z",
        "-M",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        `--format=${BATCHED_COMMIT_LOG_FORMAT}`
      ],
      {
        stdin: `${oids.join("\n")}\n`,
        streamStdout: true,
        onOutput: ({ stream, text }) => {
          if (stream === "stdout") {
            sawStdoutChunk = true;
            parser.push(text);
          }
        }
      }
    );
    if (!sawStdoutChunk && result.stdout) parser.push(result.stdout);
    const commits = parser.finish();
    if (commits.length === oids.length) return commits;
    const byOid = new Map(commits.map((commit) => [commit.oid, commit]));
    if (oids.every((oid) => byOid.has(oid))) {
      return oids.map((oid) => byOid.get(oid)!);
    }
    throw new Error("Unable to read commit details for the requested commits.");
  }

  private async readCommitOids(repoPath: string, args: string[]): Promise<string[]> {
    const result = await this.runRequired(repoPath, args);
    return result.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  }

  private async readChangedFiles(repoPath: string, args: string[]): Promise<GitIntegrationFile[]> {
    const result = await this.runRequired(repoPath, args);
    return parseNameStatusZ(result.stdout);
  }

  private async worktreeWarnings(repoPath: string, resolved: ResolvedRef): Promise<string[]> {
    if (resolved.ref.kind !== "local") return [];
    const result = await this.runGit(repoPath, ["worktree", "list", "--porcelain", "-z"]);
    if (result.exitCode !== 0) return [];
    const records = result.stdout.split("\0");
    let worktreePath = "";
    for (const record of records) {
      if (record.startsWith("worktree ")) worktreePath = record.slice("worktree ".length);
      if (record === `branch ${resolved.fullName}` && worktreePath) {
        return [`${resolved.ref.name} is checked out at ${worktreePath}. Githead will only read that branch ref; it will not modify the other worktree.`];
      }
    }
    return [];
  }

  private async verifyCompletion(
    request: GitIntegrationExecuteRequest,
    context: ExecutionContext,
    fresh: RepositorySnapshot
  ): Promise<{ ok: boolean; outcome: GitIntegrationResult["outcome"]; message: string }> {
    if (request.kind === "merge") {
      const merge = context as MergeExecutionContext;
      if (fresh.branch !== context.currentBranch) return invalid("Git finished, but the current branch changed unexpectedly.");
      if (request.mode === "squash") {
        if (fresh.headOid !== context.headOid) return invalid("Git finished the squash, but HEAD moved unexpectedly.");
        return isClean(fresh.statusText)
          ? { ok: true, outcome: "no-op", message: "Already up to date; there were no changes to stage." }
          : { ok: true, outcome: "staged", message: "Squash changes are staged. Review them in Changes, then create the commit in the commit composer." };
      }
      if (merge.alreadyUpToDate && fresh.headOid === context.headOid) return { ok: true, outcome: "no-op", message: "Already up to date." };
      if (!fresh.headOid || fresh.headOid === context.headOid) return invalid("Git reported success, but a fresh HEAD read did not confirm the merge.");
      return { ok: true, outcome: "completed", message: `Merged ${merge.source.name} into ${context.currentBranch}.` };
    }
    if (request.kind === "cherry-pick") {
      if (request.noCommit) {
        if (fresh.headOid !== context.headOid) return invalid("Git applied the commits without committing, but HEAD moved unexpectedly.");
        return isClean(fresh.statusText)
          ? { ok: true, outcome: "no-op", message: "The selected commits produced no working-tree changes." }
          : { ok: true, outcome: "staged", message: "The selected commits are applied without new commits. Review and commit the staged changes when ready." };
      }
      if (!fresh.headOid || fresh.headOid === context.headOid) return invalid("Git reported success, but a fresh HEAD read did not confirm new commits.");
      return { ok: true, outcome: "completed", message: `Cherry-picked ${request.commitOids.length} ${request.commitOids.length === 1 ? "commit" : "commits"}.` };
    }
    if (fresh.branch !== context.currentBranch) return invalid("Git finished, but the rebased branch is no longer checked out.");
    if (!fresh.headOid) return invalid("Git reported success, but Githead could not read the rebased HEAD.");
    const base = context as RebaseExecutionContext;
    const ancestor = await this.runGit(request.repoPath, ["merge-base", "--is-ancestor", base.newBaseOid, fresh.headOid]);
    if (ancestor.exitCode !== 0) return invalid("Git reported success, but the selected new base is not an ancestor of the fresh HEAD.");
    return fresh.headOid === context.headOid
      ? { ok: true, outcome: "no-op", message: "Already up to date; no commits needed replaying." }
      : { ok: true, outcome: "completed", message: `Rebased ${context.currentBranch} onto ${base.newBase.name}. No push was performed.` };
  }

  private async readProgress(
    request: GitIntegrationExecuteRequest,
    context: ExecutionContext,
    freshHead: string | null
  ): Promise<{ completed: string[]; stopped: string | null }> {
    if (request.kind !== "cherry-pick") {
      const stopped = request.kind === "rebase" ? await this.runGit(request.repoPath, ["rev-parse", "--verify", "--quiet", "REBASE_HEAD"]) : null;
      return { completed: [], stopped: stopped?.exitCode === 0 ? stopped.stdout.trim() || null : null };
    }
    let completedCount = 0;
    if (context.headOid && freshHead && context.headOid !== freshHead) {
      const result = await this.runGit(request.repoPath, ["rev-list", "--count", `${context.headOid}..${freshHead}`]);
      if (result.exitCode === 0) completedCount = Math.min(request.commitOids.length, Number.parseInt(result.stdout.trim(), 10) || 0);
    }
    const stoppedResult = await this.runGit(request.repoPath, ["rev-parse", "--verify", "--quiet", "CHERRY_PICK_HEAD"]);
    return {
      completed: request.commitOids.slice(0, completedCount),
      stopped: stoppedResult.exitCode === 0
        ? (stoppedResult.stdout.trim() || request.commitOids[completedCount] || null)
        : (request.commitOids[completedCount] ?? null)
    };
  }

  private async runRequired(repoPath: string, args: string[], options?: GitRunOptions): Promise<ProcessResult> {
    const result = await this.runGit(repoPath, args, options);
    if (result.exitCode !== 0) throw new Error(processMessage(result, "Git could not build the operation preview."));
    return result;
  }

  private runGit(repoPath: string, args: string[], options?: GitRunOptions): Promise<ProcessResult> {
    return this.runner.run("git", ["-C", repoPath, ...args], {
      ...(options?.onOutput ? { onOutput: options.onOutput } : {}),
      ...(options?.stdin !== undefined ? { stdin: options.stdin } : {}),
      ...(options?.streamStdout ? { streamStdout: true } : {}),
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      env: {
        ...process.env,
        GIT_EDITOR: "true",
        GIT_SEQUENCE_EDITOR: "true",
        GIT_MERGE_AUTOEDIT: "no"
      }
    });
  }
}

function commonBlockingReasons(snapshot: RepositorySnapshot, requireBranch: boolean): string[] {
  const reasons: string[] = [];
  if (requireBranch && !snapshot.branch) reasons.push("Check out a local branch first; merge and rebase are unavailable in detached HEAD state.");
  if (!snapshot.headOid) reasons.push("The repository does not have a commit at HEAD yet.");
  if (snapshot.operation) reasons.push(`Finish or abort the active ${gitOperationName(snapshot.operation.kind)} before starting another integration operation.`);
  if (!isClean(snapshot.statusText)) reasons.push("Commit or stash staged and unstaged changes before continuing. Githead will not stash them automatically.");
  return reasons;
}

function cherryPickBlockingReasons(
  snapshot: RepositorySnapshot,
  mergeCommitOids: string[],
  alreadyContainedCommitOids: string[],
  allowAlreadyContained: boolean
): string[] {
  const reasons = commonBlockingReasons(snapshot, false);
  if (mergeCommitOids.length > 0) {
    reasons.push("Merge commits require an explicit mainline parent and are not supported in this version.");
  }
  if (alreadyContainedCommitOids.length > 0 && !allowAlreadyContained) {
    reasons.push(formatContainedCommitMessage(alreadyContainedCommitOids));
  }
  return reasons;
}

function isClean(statusText: string): boolean {
  return statusText.split("\0").every((record) => !record || record.startsWith("# "));
}

function snapshotId(kind: string, snapshot: RepositorySnapshot, selection: unknown): string {
  return createHash("sha256")
    .update(kind).update("\0")
    .update(snapshot.branch ?? "").update("\0")
    .update(snapshot.headOid ?? "").update("\0")
    .update(snapshot.statusText).update("\0")
    .update(snapshot.operation?.stateId ?? "").update("\0")
    .update(JSON.stringify(selection))
    .digest("hex")
    .slice(0, 24);
}

function previewResult<T extends GitIntegrationPreview>(preview: T): GitIntegrationPreviewResult {
  return {
    outcome: preview.blockingReasons.length > 0 ? "blocked" : "ready",
    preview,
    message: preview.blockingReasons[0] ?? "Review the preview before continuing."
  };
}

function formatContainedCommitMessage(commitOids: string[]): string {
  if (commitOids.length === 1) {
    return `Commit ${commitOids[0]!.slice(0, 7)} is already contained in the current branch.`;
  }
  return `${commitOids.length} selected commits are already contained in the current branch.`;
}

/** Git keeps no merge or cherry-pick state for a squash merge or for one commit picked without committing. */
function formatLeftoverConflictMessage(request: GitIntegrationExecuteRequest, conflictedPaths: string[]): string {
  const operation = request.kind === "merge" && request.mode === "squash"
    ? "squash merge"
    : request.kind === "cherry-pick" && request.noCommit ? "cherry-pick without a commit" : request.kind;
  const shown = conflictedPaths.slice(0, 5).join(", ");
  const files = conflictedPaths.length === 1 ? "1 file" : `${conflictedPaths.length} files`;
  const list = conflictedPaths.length > 5 ? `${shown}, and ${conflictedPaths.length - 5} more` : shown;
  return `The ${operation} left conflicts in ${files}: ${list}. They are in your working tree, and there is no operation to continue or abort. `
    + "Resolve them in an editor, stage the files, and then commit. To drop the changes instead, hard reset the branch to its current commit.";
}

function commandFor(request: GitIntegrationExecuteRequest, context: ExecutionContext): string[] {
  if (request.kind === "merge") {
    const source = context as MergeExecutionContext;
    const mode = request.mode === "ff-only" ? ["--ff-only"]
      : request.mode === "no-ff" ? ["--no-ff"]
        : request.mode === "squash" ? ["--squash"] : [];
    return ["merge", "--no-edit", ...mode, source.sourceOid];
  }
  if (request.kind === "cherry-pick") {
    return ["cherry-pick", ...(request.noCommit ? ["--no-commit"] : []), ...request.commitOids];
  }
  const rebase = context as RebaseExecutionContext;
  return ["rebase", ...(request.preserveMerges ? ["--rebase-merges"] : []), rebase.newBaseOid];
}

function displayCommand(args: string[]): string {
  return args.map((arg) => /^[A-Za-z0-9._:/=-]+$/.test(arg) ? arg : JSON.stringify(arg)).join(" ");
}

function failure(
  request: Pick<GitIntegrationExecuteRequest, "kind" | "repoPath">,
  message: string,
  outcome: GitIntegrationResult["outcome"] = "failed",
  headOid: string | null = null
): GitIntegrationResult {
  return {
    repoPath: request.repoPath,
    kind: request.kind,
    exitCode: -1,
    stdout: "",
    stderr: message,
    outcome,
    message,
    previousHeadOid: headOid,
    headOid,
    completedCommitOids: [],
    stoppedCommitOid: null,
    operationState: null,
    forceWithLease: null
  };
}

function createForceWithLeaseOffer(
  request: GitIntegrationExecuteRequest,
  context: ExecutionContext,
  freshHeadOid: string | null,
  outcome: GitIntegrationResult["outcome"]
): GitForceWithLeaseOffer | null {
  if (request.kind !== "rebase" || context.kind !== "rebase" || outcome !== "completed" || !freshHeadOid || !context.currentBranch || !context.upstream || !context.upstreamOid) return null;
  const separator = context.upstream.indexOf("/");
  if (separator <= 0 || separator === context.upstream.length - 1) return null;
  return {
    branchName: context.currentBranch,
    remoteName: context.upstream.slice(0, separator),
    remoteBranchName: context.upstream.slice(separator + 1),
    expectedRemoteOid: context.upstreamOid,
    expectedHeadOid: freshHeadOid
  };
}

function invalid(message: string): { ok: false; outcome: "failed"; message: string } {
  return { ok: false, outcome: "failed", message };
}

function processMessage(result: ProcessResult, fallback: string): string {
  return result.stderr.trim() || result.error || fallback;
}

function appendIndexLockGuidance(stderr: string): string {
  return /(?:index\.lock|another git process)/i.test(stderr)
    ? `${stderr.trimEnd()}\nGithead did not remove any lock file. Close the other Git process, verify it stopped, and retry.`
    : stderr;
}

export class BatchedCommitLogParser {
  private readonly commits: GitIntegrationCommit[] = [];
  private readonly pending: string[] = [];
  private mode: "expectRecord" | "header" | "fileStatus" | "fileFirstPath" | "fileSecondPath" = "expectRecord";
  private headerFields: string[] = [];
  private currentCommit: GitIntegrationCommit | null = null;
  private firstFileOfCommit = false;
  private pendingStatus = "";
  private pendingFirstPath = "";

  push(text: string): void {
    let start = 0;
    while (start < text.length) {
      const nul = text.indexOf("\0", start);
      if (nul === -1) {
        this.pending.push(text.slice(start));
        return;
      }
      const token = this.pending.length > 0
        ? `${this.pending.join("")}${text.slice(start, nul)}`
        : text.slice(start, nul);
      this.pending.length = 0;
      this.handleToken(token);
      start = nul + 1;
    }
  }

  finish(): GitIntegrationCommit[] {
    if (this.pending.length > 0) {
      this.handleToken(this.pending.join(""));
      this.pending.length = 0;
    }
    this.flushCommit();
    return this.commits;
  }

  private flushCommit(): void {
    if (!this.currentCommit) return;
    this.commits.push(this.currentCommit);
    this.currentCommit = null;
  }

  private handleToken(token: string): void {
    if (this.mode === "expectRecord") {
      if (token === BATCHED_COMMIT_LOG_RECORD_MARKER) {
        this.headerFields = [];
        this.mode = "header";
      }
      return;
    }
    if (this.mode === "header") {
      this.headerFields.push(token);
      if (this.headerFields.length === 7) {
        const [
          fullOid = "",
          shortOid = "",
          subject = "",
          authorName = "",
          authorEmail = "",
          authorDate = "",
          parents = ""
        ] = this.headerFields;
        this.currentCommit = {
          oid: fullOid,
          shortOid: shortOid || fullOid.slice(0, 7),
          parentOids: parents.trim() ? parents.trim().split(/\s+/) : [],
          subject,
          authorName,
          authorEmail,
          authorDate,
          files: []
        };
        this.headerFields = [];
        this.firstFileOfCommit = true;
        this.mode = "fileStatus";
      }
      return;
    }
    if (this.mode === "fileStatus") {
      if (token === BATCHED_COMMIT_LOG_RECORD_MARKER) {
        this.flushCommit();
        this.headerFields = [];
        this.mode = "header";
        return;
      }
      const status = this.firstFileOfCommit ? token.replace(/^\r?\n/, "") : token;
      this.firstFileOfCommit = false;
      if (!status) return;
      this.pendingStatus = status;
      this.mode = "fileFirstPath";
      return;
    }
    if (this.mode === "fileFirstPath") {
      this.pendingFirstPath = token;
      if (this.pendingStatus.startsWith("R") || this.pendingStatus.startsWith("C")) {
        this.mode = "fileSecondPath";
      } else {
        if (this.currentCommit && this.pendingFirstPath) {
          this.currentCommit.files.push({
            path: this.pendingFirstPath,
            status: this.pendingStatus,
            additions: 0,
            deletions: 0
          });
        }
        this.mode = "fileStatus";
      }
      return;
    }
    if (this.currentCommit && this.pendingFirstPath && token) {
      this.currentCommit.files.push({
        path: token,
        originalPath: this.pendingFirstPath,
        status: this.pendingStatus,
        additions: 0,
        deletions: 0
      });
    }
    this.mode = "fileStatus";
  }
}

export function parseBatchedCommitLog(text: string): GitIntegrationCommit[] {
  const parser = new BatchedCommitLogParser();
  parser.push(text);
  return parser.finish();
}

export function parseNameStatusZ(text: string): GitIntegrationFile[] {
  const records = text.split("\0");
  const files: GitIntegrationFile[] = [];
  for (let index = 0; index < records.length;) {
    const status = records[index++] ?? "";
    if (!status) continue;
    const firstPath = records[index++] ?? "";
    if (!firstPath) continue;
    if (status.startsWith("R") || status.startsWith("C")) {
      const nextPath = records[index++] ?? "";
      if (nextPath) files.push({ path: nextPath, originalPath: firstPath, status });
    } else {
      files.push({ path: firstPath, status });
    }
  }
  return files;
}

function dedupeFiles(files: GitIntegrationFile[]): GitIntegrationFile[] {
  const byPath = new Map<string, GitIntegrationFile>();
  for (const file of files) byPath.set(file.path, file);
  return [...byPath.values()];
}

function commitParentCount(commit: GitIntegrationCommit): number {
  return commit.parentOids.length;
}
