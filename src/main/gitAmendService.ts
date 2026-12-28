import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  GitAmendErrorKind,
  GitAmendExecuteRequest,
  GitAmendMode,
  GitAmendPreview,
  GitAmendPreviewRequest,
  GitAmendPreviewResult,
  GitAmendRecoveryPoint,
  GitAmendRestoreRequest,
  GitAmendRestoreResult,
  GitAmendResult,
  GitAmendStagedFile,
  GitRepositoryOperationState
} from "../shared/types";
import { gitOperationName } from "../shared/gitOperationName";
import { runAfterInterruption } from "./cancellableProcessRunner";
import { createGitAmendCommandPlan, normalizeCommitMessage } from "./gitAmendPlan";
import { GitOperationRecoveryService } from "./gitOperationRecovery";
import { LOCAL_OPERATION_TIMEOUT_MS } from "./operationTimeouts";
import type { ProcessOutput, ProcessResult, ProcessRunner } from "./processRunner";

const RECOVERY_REF_PREFIX = "refs/githead/amend-recovery/";
const RECOVERY_REF_LIMIT = 20;
const RECOVERY_REF_PATTERN = /^refs\/githead\/amend-recovery\/[0-9]{13}-[0-9a-f-]{36}$/;

interface HeadMetadata {
  oid: string;
  shortOid: string;
  subject: string;
  authorName: string;
  authorEmail: string;
  authorDate: string;
  commitDate: string;
  message: string;
  treeOid: string;
}

interface AmendSnapshot {
  repoPath: string;
  repositoryId: string;
  gitDir: string;
  commonDir: string;
  branch: string | null;
  head: HeadMetadata;
  indexFingerprint: string;
  indexTreeOid: string;
  stagedFiles: GitAmendStagedFile[];
  hasStagedChanges: boolean;
  upstream: string | null;
  publication: GitAmendPreview["publication"];
  publishedRefs: string[];
  operation: GitRepositoryOperationState | null;
}

/** "moved" means that HEAD changed but the new commit is not the confirmed amend. */
type CompletionVerification =
  | { state: "verified" | "moved" | "unchanged"; message: string; head: HeadMetadata }
  | { state: "unknown"; message: string };

export class GitAmendService {
  constructor(
    private readonly runner: ProcessRunner,
    private readonly recovery: GitOperationRecoveryService
  ) {}

  async preview(request: GitAmendPreviewRequest): Promise<GitAmendPreviewResult> {
    return this.createPreview(request, true);
  }

  private async createPreview(request: GitAmendPreviewRequest, readPublication: boolean): Promise<GitAmendPreviewResult> {
    try {
      const snapshot = await this.readSnapshot(request.repoPath, readPublication);
      const defaultMode = selectDefaultMode(request.source, snapshot.hasStagedChanges);
      const mode = request.mode ?? defaultMode;
      if (!isAmendMode(mode)) {
        return previewFailure("The amend mode is invalid.");
      }

      const blockingReasons: string[] = [];
      if (snapshot.operation) {
        blockingReasons.push(`Finish or abort the active ${gitOperationName(snapshot.operation.kind)} before amending.`);
      }
      if (mode !== "message-only" && !snapshot.hasStagedChanges) {
        blockingReasons.push("Stage at least one change before using this amend mode.");
      }

      const snapshotId = createSnapshotId(snapshot, mode);
      const recoveryPoints = await this.readRecoveryPoints(snapshot);
      const preview: GitAmendPreview = {
        repoPath: request.repoPath,
        repositoryId: snapshot.repositoryId,
        snapshotId,
        source: request.source,
        mode,
        defaultMode,
        currentBranch: snapshot.branch,
        headOid: snapshot.head.oid,
        shortHeadOid: snapshot.head.shortOid,
        subject: snapshot.head.subject,
        message: snapshot.head.message,
        authorName: snapshot.head.authorName,
        authorEmail: snapshot.head.authorEmail,
        commitDate: snapshot.head.commitDate,
        stagedFiles: snapshot.stagedFiles,
        indexFingerprint: snapshot.indexFingerprint,
        upstream: snapshot.upstream,
        publication: snapshot.publication,
        publishedRefs: snapshot.publishedRefs,
        blockingReasons,
        recoveryPoints
      };
      return {
        outcome: blockingReasons.length > 0 ? "blocked" : "ready",
        preview,
        message: blockingReasons.length > 0 ? blockingReasons.join(" ") : "Review and confirm the amend."
      };
    } catch (error) {
      return previewFailure(error instanceof Error ? error.message : "Unable to inspect the last commit.");
    }
  }

  async execute(
    request: GitAmendExecuteRequest,
    onOutput?: (output: ProcessOutput) => void
  ): Promise<GitAmendResult> {
    // Publication only informs the dialog. It is not part of the snapshot ID, so confirming does not read it.
    const previewResult = await this.createPreview({
      repoPath: request.repoPath,
      source: request.source,
      mode: request.mode
    }, false);
    const preview = previewResult.preview;
    if (!preview) {
      return amendFailure(request.repoPath, previewResult.message, classifyPreviewFailure(previewResult.message));
    }
    if (preview.snapshotId !== request.expectedSnapshotId) {
      return amendFailure(
        request.repoPath,
        "The repository, branch, HEAD, or staged state changed. Reopen the amend dialog and review it again.",
        "stale",
        "stale",
        preview.headOid
      );
    }
    if (preview.blockingReasons.length > 0) {
      const kind: GitAmendErrorKind = preview.blockingReasons.some((reason) => reason.includes("active"))
        ? "operation-active"
        : "invalid-message";
      return amendFailure(request.repoPath, preview.blockingReasons.join(" "), kind, "failed", preview.headOid);
    }

    let plan;
    try {
      plan = createGitAmendCommandPlan(request.mode, request.message, preview.message);
    } catch (error) {
      return amendFailure(
        request.repoPath,
        error instanceof Error ? error.message : "The amend request is invalid.",
        "invalid-message",
        "failed",
        preview.headOid
      );
    }

    let before: AmendSnapshot;
    try {
      before = await this.readSnapshot(request.repoPath);
    } catch (error) {
      return amendFailure(
        request.repoPath,
        error instanceof Error ? error.message : "Unable to recheck the repository.",
        "stale",
        "stale",
        preview.headOid
      );
    }
    if (createSnapshotId(before, request.mode) !== request.expectedSnapshotId) {
      return amendFailure(
        request.repoPath,
        "The repository, branch, HEAD, or staged state changed. Reopen the amend dialog and review it again.",
        "stale",
        "stale",
        before.head.oid
      );
    }

    const workingFingerprint = await this.readWorkingFingerprint(request.repoPath);
    let recoveryRef: string;
    try {
      recoveryRef = await this.createRecoveryPoint(request.repoPath, before.head.oid);
    } catch (error) {
      return amendFailure(
        request.repoPath,
        error instanceof Error ? error.message : "Githead could not create the amend recovery point.",
        undefined,
        "failed",
        before.head.oid
      );
    }

    onOutput?.({ stream: "stdout", text: `> git ${plan.args.join(" ")}\n` });
    const result = await this.runGit(request.repoPath, plan.args, {
      ...(plan.stdin === undefined ? {} : { stdin: plan.stdin }),
      env: createNoninteractiveGitEnvironment(),
      timeoutMs: LOCAL_OPERATION_TIMEOUT_MS,
      ...(onOutput ? { onOutput } : {})
    });
    return runAfterInterruption(() => this.finishAmend(request, before, plan.expectedMessage, workingFingerprint, recoveryRef, result));
  }

  /** Reports what the amend did to HEAD. Git can move HEAD and still fail or be stopped, for example in a slow hook. */
  private async finishAmend(
    request: GitAmendExecuteRequest,
    before: AmendSnapshot,
    expectedMessage: string,
    workingFingerprint: string,
    recoveryRef: string,
    result: ProcessResult
  ): Promise<GitAmendResult> {
    const verification = await this.verifyAmend(before, request.mode, expectedMessage, workingFingerprint);
    const stderr = processErrorText(result);

    if (verification.state === "verified") {
      await this.cleanupRecoveryPoints(request.repoPath, recoveryRef);
      return {
        repoPath: request.repoPath,
        exitCode: 0,
        stdout: result.stdout,
        stderr,
        outcome: "completed",
        message: result.exitCode === 0
          ? "The last commit was amended. No push was started."
          : "The last commit was amended, but Git did not finish normally. A hook that runs after the commit may be incomplete. No push was started.",
        previousHeadOid: before.head.oid,
        headOid: verification.head.oid,
        recoveryRef
      };
    }

    if (verification.state === "unknown") {
      return amendFailure(
        request.repoPath,
        [
          stderr,
          `Githead could not check whether the commit was amended. ${verification.message} Check History before you try again. The recovery point was kept.`
        ].filter(Boolean).join("\n"),
        "verification-failed",
        "failed",
        null,
        before.head.oid,
        recoveryRef,
        result
      );
    }

    if (verification.state === "moved") {
      return amendFailure(
        request.repoPath,
        `Git changed HEAD, but Githead could not verify the amend. ${verification.message} The recovery point was kept.`,
        "verification-failed",
        "failed",
        verification.head.oid,
        before.head.oid,
        recoveryRef,
        result
      );
    }

    const classified = await this.classifyCommitFailure(request.repoPath, result);
    return amendFailure(
      request.repoPath,
      classified.message || stderr || verification.message || "Git could not amend the commit.",
      classified.kind,
      classified.outcome,
      before.head.oid,
      before.head.oid,
      recoveryRef,
      result
    );
  }

  async restore(
    request: GitAmendRestoreRequest,
    onOutput?: (output: ProcessOutput) => void
  ): Promise<GitAmendRestoreResult> {
    if (!RECOVERY_REF_PATTERN.test(request.recoveryRef)) {
      return restoreFailure(request.repoPath, "The amend recovery reference is invalid.");
    }

    let before: AmendSnapshot;
    try {
      before = await this.readSnapshot(request.repoPath);
    } catch (error) {
      return restoreFailure(request.repoPath, error instanceof Error ? error.message : "Unable to inspect the repository.");
    }
    if (before.operation) {
      return restoreFailure(request.repoPath, `Finish or abort the active ${gitOperationName(before.operation.kind)} before restoring.`);
    }
    const points = await this.readRecoveryPoints(before);
    const selected = points.find((point) => point.ref === request.recoveryRef);
    if (!selected || selected.restoreToken !== request.expectedRestoreToken) {
      return restoreFailure(
        request.repoPath,
        "The repository or recovery point changed. Reopen the amend dialog and review it again.",
        "stale",
        before.head.oid
      );
    }
    if (selected.oid === before.head.oid) {
      return restoreFailure(request.repoPath, "HEAD already points to this recovery commit.", "stale", before.head.oid);
    }

    const workingFingerprint = await this.readWorkingFingerprint(request.repoPath);
    const safetyRef = await this.createRecoveryPoint(request.repoPath, before.head.oid).catch(() => null);
    if (!safetyRef) {
      return restoreFailure(request.repoPath, "Githead could not create a recovery point for the current commit.");
    }

    onOutput?.({ stream: "stdout", text: "> git reset --soft <amend-recovery>\n" });
    const result = await this.runGit(request.repoPath, ["reset", "--soft", selected.oid], {
      env: createNoninteractiveGitEnvironment(),
      timeoutMs: LOCAL_OPERATION_TIMEOUT_MS,
      ...(onOutput ? { onOutput } : {})
    });
    const [head, indexFingerprint, afterWorking, operation] = await runAfterInterruption(() => Promise.all([
      this.readHeadMetadata(request.repoPath).catch(() => null),
      this.readIndexFingerprint(request.repoPath).catch(() => ""),
      this.readWorkingFingerprint(request.repoPath).catch(() => ""),
      this.recovery.detect(request.repoPath).catch(() => null)
    ]));
    const verified = result.exitCode === 0
      && head?.oid === selected.oid
      && indexFingerprint === before.indexFingerprint
      && afterWorking === workingFingerprint
      && operation === null;
    if (!verified) {
      return restoreFailure(
        request.repoPath,
        "Githead could not verify the restore. The current-commit recovery point was kept.",
        "failed",
        head?.oid ?? null,
        before.head.oid,
        safetyRef,
        result
      );
    }

    await this.cleanupRecoveryPoints(request.repoPath, safetyRef);
    return {
      repoPath: request.repoPath,
      exitCode: 0,
      stdout: result.stdout,
      stderr: processErrorText(result),
      outcome: "completed",
      message: "The old commit is HEAD again. The index and working files were kept. Changes from the amended commit may now be staged.",
      previousHeadOid: before.head.oid,
      headOid: selected.oid,
      recoveryRef: safetyRef
    };
  }

  /** Without `readPublication`, `publication` and `publishedRefs` are placeholders and must not be shown. */
  private async readSnapshot(repoPath: string, readPublication = false): Promise<AmendSnapshot> {
    const layout = await this.runGit(repoPath, [
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir"
    ]);
    if (layout.exitCode !== 0) throw new Error(processMessage(layout, "Select a valid Git repository."));
    const [gitDir = "", commonDir = ""] = layout.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (!gitDir || !commonDir) throw new Error("Unable to identify the Git worktree.");

    const headMetadata = this.readHeadMetadata(repoPath);
    const [branchResult, head, indexFingerprint, indexTree, stagedResult, stagedCheck, operation, upstreamResult, containingRefs] = await Promise.all([
      this.runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      headMetadata,
      this.readIndexFingerprint(repoPath),
      this.runGit(repoPath, ["write-tree"]),
      this.runGit(repoPath, ["diff", "--cached", "--name-status", "-z", "-M", "HEAD", "--"]),
      this.runGit(repoPath, ["diff", "--cached", "--quiet", "--no-ext-diff", "HEAD", "--"]),
      this.recovery.detect(repoPath),
      this.runGit(repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
      readPublication ? this.readPublishedRefs(repoPath, commonDir, headMetadata) : []
    ]);
    if (indexTree.exitCode !== 0) {
      throw new Error(processMessage(indexTree, "The index contains unresolved entries and cannot be amended."));
    }
    if (stagedResult.exitCode !== 0 || (stagedCheck.exitCode !== 0 && stagedCheck.exitCode !== 1)) {
      throw new Error(processMessage(stagedResult.exitCode !== 0 ? stagedResult : stagedCheck, "Unable to inspect staged changes."));
    }

    const upstream = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() || null : null;
    const publishedRefs = containingRefs ?? [];
    let publication: GitAmendPreview["publication"] = !containingRefs ? "unchecked" : publishedRefs.length > 0 ? "published" : upstream ? "unknown" : "local";
    if (readPublication && publication === "unknown" && upstream) {
      const counts = await this.runGit(repoPath, ["rev-list", "--left-right", "--count", `${upstream}...HEAD`]);
      if (counts.exitCode === 0) {
        const [, aheadText = "0"] = counts.stdout.trim().split(/\s+/);
        publication = Number.parseInt(aheadText, 10) > 0 ? "local-ahead" : "unknown";
      }
    }

    const resolvedGitDir = path.resolve(repoPath, gitDir);
    const resolvedCommonDir = path.resolve(repoPath, commonDir);
    return {
      repoPath,
      repositoryId: hashParts(resolvedGitDir, resolvedCommonDir),
      gitDir: resolvedGitDir,
      commonDir: resolvedCommonDir,
      branch: branchResult.exitCode === 0 ? branchResult.stdout.trim() || null : null,
      head,
      indexFingerprint,
      indexTreeOid: indexTree.stdout.trim(),
      stagedFiles: parseNameStatus(stagedResult.stdout),
      hasStagedChanges: stagedCheck.exitCode === 1,
      upstream,
      publication,
      publishedRefs,
      operation
    };
  }

  /** Lists the fetched remote refs that contain HEAD, or null when Git cannot tell. */
  private async readPublishedRefs(repoPath: string, commonDir: string, headMetadata: Promise<HeadMetadata>): Promise<string[] | null> {
    // `--contains` is fast when the repository has a commit-graph. Shallow and grafted histories are left to it too.
    const useContains = await Promise.all([
      "objects/info/commit-graph", "objects/info/commit-graphs/commit-graph-chain", "shallow", "info/grafts"
    ].map((name) => fs.stat(path.resolve(repoPath, commonDir, name)).then(() => true, () => false)));
    const walked = useContains.includes(true) ? null : await this.walkPublishedRefs(repoPath, (await headMetadata).oid);
    if (walked) return walked;
    const contains = await this.runGit(repoPath, ["for-each-ref", "--format=%(refname:short)", "--contains=HEAD", "refs/remotes"]);
    return contains.exitCode === 0 ? contains.stdout.split(/\r?\n/).map((value) => value.trim()).filter(Boolean) : null;
  }

  /**
   * Finds what `for-each-ref --contains` does with one history walk instead of one per ref, which takes
   * seconds with thousands of refs. Returns null for anything but plain commits, or when a command fails.
   * `rev-list HEAD --not --remotes` is no substitute: skewed commit dates can make it miss a published HEAD.
   */
  private async walkPublishedRefs(repoPath: string, headOid: string): Promise<string[] | null> {
    const listing = await this.runGit(repoPath, ["for-each-ref", "--format=%(objecttype) %(objectname) %(refname) %(refname:short)", "refs/remotes", "refs/replace"]);
    if (listing.exitCode !== 0) return null;
    const refs = listing.stdout.split(/\r?\n/).filter(Boolean).map((line) => /^commit ([0-9a-f]{40,64}) refs\/remotes\/\S+ (\S+)$/.exec(line));
    if (refs.includes(null)) return null;
    if (refs.length === 0) return [];
    // Walk from the tips just listed, so a fetch between the two commands cannot hide a ref.
    const walk = await this.runGit(repoPath, ["rev-list", "--ancestry-path", "--stdin"], {
      stdin: `^${headOid}\n${[...new Set(refs.map((ref) => ref![1]))].join("\n")}\n`
    });
    if (walk.exitCode !== 0) return null;
    const containing = new Set(walk.stdout.split(/\r?\n/)).add(headOid);
    return refs.filter((ref) => containing.has(ref![1]!)).map((ref) => ref![2]!);
  }

  private async readHeadMetadata(repoPath: string): Promise<HeadMetadata> {
    const result = await this.runGit(repoPath, [
      "show",
      "-s",
      "--format=%H%x00%h%x00%s%x00%an%x00%ae%x00%aI%x00%cI%x00%B%x00%T",
      "HEAD"
    ]);
    if (result.exitCode !== 0) {
      throw new Error("This repository has no commit to amend.");
    }
    const [oid = "", shortOid = "", subject = "", authorName = "", authorEmail = "", authorDate = "", commitDate = "", message = "", treeOid = ""] = result.stdout.split("\0");
    if (!oid.trim() || !treeOid.trim()) throw new Error("Unable to read the current commit.");
    return {
      oid: oid.trim(),
      shortOid: shortOid.trim(),
      subject,
      authorName,
      authorEmail,
      authorDate,
      commitDate,
      message: normalizeCommitMessage(message),
      treeOid: treeOid.trim()
    };
  }

  private async readIndexFingerprint(repoPath: string): Promise<string> {
    const result = await this.runGit(repoPath, ["ls-files", "--stage", "-v", "-z"]);
    if (result.exitCode !== 0) throw new Error(processMessage(result, "Unable to fingerprint the index."));
    return hashParts(result.stdout);
  }

  private async readWorkingFingerprint(repoPath: string): Promise<string> {
    const [diff, untracked] = await Promise.all([
      this.runGit(repoPath, ["diff", "--no-ext-diff", "--binary"]),
      this.runGit(repoPath, ["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    if (diff.exitCode !== 0 || untracked.exitCode !== 0) {
      throw new Error(processMessage(diff.exitCode !== 0 ? diff : untracked, "Unable to inspect working files."));
    }
    return hashParts(diff.stdout, untracked.stdout);
  }

  private async verifyAmend(
    before: AmendSnapshot,
    mode: GitAmendMode,
    expectedMessage: string,
    workingFingerprint: string
  ): Promise<CompletionVerification> {
    const [head, indexFingerprint, afterWorking, operation, stagedCheck] = await Promise.all([
      this.readHeadMetadata(before.repoPath).catch(() => null),
      this.readIndexFingerprint(before.repoPath).catch(() => ""),
      this.readWorkingFingerprint(before.repoPath).catch(() => ""),
      this.recovery.detect(before.repoPath).catch(() => null),
      this.runGit(before.repoPath, ["diff", "--cached", "--quiet", "--no-ext-diff", "HEAD", "--"])
    ]);
    if (!head) return { state: "unknown", message: "HEAD could not be read after Git returned." };
    if (head.oid === before.head.oid) return { state: "unchanged", message: "HEAD did not change.", head };
    const moved = (message: string): CompletionVerification => ({ state: "moved", message, head });
    if (normalizeCommitMessage(head.message) !== normalizeCommitMessage(expectedMessage)) {
      return moved("The replacement commit message is not the confirmed message.");
    }
    const expectedTree = mode === "message-only" ? before.head.treeOid : before.indexTreeOid;
    if (head.treeOid !== expectedTree) return moved("The replacement commit tree is not the confirmed tree.");
    if (indexFingerprint !== before.indexFingerprint) return moved("The index changed during amend.");
    if (afterWorking !== workingFingerprint) return moved("Unstaged or untracked working state changed during amend.");
    if (mode !== "message-only" && stagedCheck.exitCode !== 0) {
      return moved("The confirmed staged changes are still staged after amend.");
    }
    if (operation) return moved("A Git operation remains active after amend.");
    return { state: "verified", message: "The amended commit was verified.", head };
  }

  private async createRecoveryPoint(repoPath: string, oid: string): Promise<string> {
    const recoveryRef = `${RECOVERY_REF_PREFIX}${Date.now()}-${randomUUID()}`;
    const result = await this.runGit(repoPath, ["update-ref", "--create-reflog", recoveryRef, oid]);
    if (result.exitCode !== 0) {
      throw new Error(processMessage(result, "Githead could not create a durable amend recovery point."));
    }
    return recoveryRef;
  }

  private async readRecoveryPoints(snapshot: AmendSnapshot): Promise<GitAmendRecoveryPoint[]> {
    const result = await this.runGit(snapshot.repoPath, [
      "for-each-ref",
      "--sort=-refname",
      "--count=20",
      "--format=%(refname)%00%(objectname)%00%(objectname:short)%00%(subject)%00%(committerdate:iso-strict)",
      RECOVERY_REF_PREFIX
    ]);
    if (result.exitCode !== 0) return [];
    return result.stdout.split(/\r?\n/).flatMap((line) => {
      const [ref = "", oid = "", shortOid = "", subject = "", commitDate = ""] = line.split("\0");
      if (!RECOVERY_REF_PATTERN.test(ref) || !oid) return [];
      return [{
        ref,
        oid,
        shortOid,
        subject,
        commitDate,
        restoreToken: hashParts(snapshot.repositoryId, snapshot.branch ?? "", snapshot.head.oid, snapshot.indexFingerprint, ref, oid)
      }];
    });
  }

  private async cleanupRecoveryPoints(repoPath: string, keepRef: string): Promise<void> {
    const result = await this.runGit(repoPath, [
      "for-each-ref",
      "--sort=-refname",
      "--format=%(refname)%00%(objectname)",
      RECOVERY_REF_PREFIX
    ]);
    if (result.exitCode !== 0) return;
    const refs = result.stdout.split(/\r?\n/).flatMap((line) => {
      const [ref = "", oid = ""] = line.split("\0");
      return RECOVERY_REF_PATTERN.test(ref) && oid ? [{ ref, oid }] : [];
    });
    const retained = new Set(refs.slice(0, RECOVERY_REF_LIMIT).map((entry) => entry.ref));
    retained.add(keepRef);
    await Promise.all(refs.filter((entry) => !retained.has(entry.ref)).map((entry) =>
      this.runGit(repoPath, ["update-ref", "-d", entry.ref, entry.oid]).then(() => undefined)
    ));
  }

  /** Explains a failed amend. Call it only after a check showed that HEAD did not change. */
  private async classifyCommitFailure(
    repoPath: string,
    result: ProcessResult
  ): Promise<{ kind?: GitAmendErrorKind; outcome: GitAmendResult["outcome"]; message: string }> {
    const text = processErrorText(result);
    if (result.terminationReason === "aborted") {
      return { kind: "cancelled", outcome: "cancelled", message: "The amend was cancelled. Githead verified that HEAD did not change. The recovery point was kept." };
    }
    if (result.terminationReason === "timedOut") {
      return { kind: "timed-out", outcome: "timed-out", message: "The amend timed out. Githead verified that HEAD did not change. The recovery point was kept." };
    }
    if (/author identity unknown|unable to auto-detect email address|please tell me who you are/i.test(text)) {
      return { kind: "missing-author-identity", outcome: "failed", message: "Git needs an author name and email before it can amend this commit." };
    }
    if (/failed to sign|gpg failed|signing failed|cannot run gpg|no secret key|pinentry/i.test(text)) {
      return { kind: "signing-failed", outcome: "failed", message: `Git could not sign the amended commit. ${text}`.trim() };
    }
    if (/terminal prompts disabled|could not read username|device not configured|editor.*(cannot|failed)|unable to start editor/i.test(text)) {
      return { kind: "noninteractive-prompt", outcome: "failed", message: "Git requested an editor or prompt that cannot run through Githead. Check the activity log and Git configuration." };
    }
    if (await this.hasCommitHook(repoPath)) {
      return { kind: "hook-rejected", outcome: "failed", message: `A commit hook rejected the amend. ${text}`.trim() };
    }
    return { outcome: "failed", message: text };
  }

  private async hasCommitHook(repoPath: string): Promise<boolean> {
    const hookNames = ["pre-commit", "prepare-commit-msg", "commit-msg"];
    const paths = await Promise.all(hookNames.map(async (name) => {
      const result = await this.runGit(repoPath, ["rev-parse", "--git-path", `hooks/${name}`]);
      return result.exitCode === 0 ? result.stdout.trim() : "";
    }));
    for (const hookPath of paths) {
      if (!hookPath) continue;
      const resolved = path.isAbsolute(hookPath) ? hookPath : path.resolve(repoPath, hookPath);
      const stat = await fs.stat(resolved).catch(() => null);
      if (stat?.isFile() && (process.platform === "win32" || (stat.mode & 0o111) !== 0)) return true;
    }
    return false;
  }

  private runGit(
    repoPath: string,
    args: string[],
    options: Parameters<ProcessRunner["run"]>[2] = {}
  ): Promise<ProcessResult> {
    return this.runner.run("git", ["-C", repoPath, ...args], options);
  }
}

function selectDefaultMode(source: GitAmendPreviewRequest["source"], hasStagedChanges: boolean): GitAmendMode {
  return hasStagedChanges && source === "composer" ? "staged-edit" : "message-only";
}

function isAmendMode(value: unknown): value is GitAmendMode {
  return value === "message-only" || value === "staged-edit" || value === "staged-keep";
}

function createSnapshotId(snapshot: AmendSnapshot, mode: GitAmendMode): string {
  return hashParts(
    snapshot.repositoryId,
    snapshot.gitDir,
    snapshot.commonDir,
    snapshot.branch ?? "DETACHED",
    snapshot.head.oid,
    snapshot.head.message,
    snapshot.indexFingerprint,
    snapshot.indexTreeOid,
    mode
  );
}

function hashParts(...parts: string[]): string {
  const hash = createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
}

function parseNameStatus(text: string): GitAmendStagedFile[] {
  const tokens = text.split("\0").filter(Boolean);
  const files: GitAmendStagedFile[] = [];
  for (let index = 0; index < tokens.length;) {
    const status = tokens[index++] ?? "";
    if (/^[RC][0-9]+/.test(status)) {
      const originalPath = tokens[index++] ?? "";
      const filePath = tokens[index++] ?? "";
      if (filePath) files.push({ path: filePath, originalPath, status: status[0] ?? status });
      continue;
    }
    const filePath = tokens[index++] ?? "";
    if (filePath) files.push({ path: filePath, status: status[0] ?? status });
  }
  return files;
}

function createNoninteractiveGitEnvironment(): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_EDITOR: "true",
    GIT_SEQUENCE_EDITOR: "true",
    GIT_MERGE_AUTOEDIT: "no",
    GIT_TERMINAL_PROMPT: "0",
    GCM_INTERACTIVE: "Never",
    LC_ALL: "C"
  };
}

function processErrorText(result: ProcessResult): string {
  return `${result.stderr}${result.error ?? ""}`.trim();
}

function processMessage(result: ProcessResult, fallback: string): string {
  return processErrorText(result) || fallback;
}

function previewFailure(message: string): GitAmendPreviewResult {
  return { outcome: "failed", preview: null, message };
}

function classifyPreviewFailure(message: string): GitAmendErrorKind | undefined {
  if (/no commit to amend/i.test(message)) return "no-head";
  if (/active .* before amending/i.test(message)) return "operation-active";
  return undefined;
}

function amendFailure(
  repoPath: string,
  message: string,
  amendErrorKind?: GitAmendErrorKind,
  outcome: GitAmendResult["outcome"] = "failed",
  headOid: string | null = null,
  previousHeadOid: string | null = null,
  recoveryRef: string | null = null,
  processResult?: ProcessResult
): GitAmendResult {
  return {
    repoPath,
    exitCode: processResult?.exitCode ?? -1,
    stdout: processResult?.stdout ?? "",
    stderr: message,
    outcome,
    message,
    previousHeadOid,
    headOid,
    recoveryRef,
    ...(amendErrorKind ? { amendErrorKind } : {})
  };
}

function restoreFailure(
  repoPath: string,
  message: string,
  outcome: GitAmendRestoreResult["outcome"] = "failed",
  headOid: string | null = null,
  previousHeadOid: string | null = null,
  recoveryRef: string | null = null,
  processResult?: ProcessResult
): GitAmendRestoreResult {
  return {
    repoPath,
    exitCode: processResult?.exitCode ?? -1,
    stdout: processResult?.stdout ?? "",
    stderr: message,
    outcome,
    message,
    previousHeadOid,
    headOid,
    recoveryRef
  };
}
