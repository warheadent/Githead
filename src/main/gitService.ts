import { EarlyRemoteCheck, type RemoteCheckLease } from "./earlyRemoteCheck";
import { gitSyncArgs } from "./gitSyncConfig";
import type { GitTagListRequest, GitTagCheckoutRequest, GitCheckoutTag } from "../shared/types";
import { isVersionTag } from "../shared/versionTag";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { availableParallelism, devNull, tmpdir } from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { COMMIT_REMOTE_CHECK_TIMEOUT_MS, CONFIGURED_ACTION_TIMEOUT_MS, LOCAL_OPERATION_TIMEOUT_MS, NETWORK_OPERATION_TIMEOUT_MS } from "./operationTimeouts";
import { stripGitProgress } from "../shared/gitProgress";
import { classifyGitOperationError } from "./gitOperationFailure";
import { findMainWorktreePath } from "./mainWorktree";
import { isGitIndexLockError } from "../shared/gitIndexLock";
import { getRepoPathKey, normalizeRepoPath } from "./repoPath";
import type {
  CommitHistoryOrder,
  CommitHistoryScope,
  CommitRef,
  GitBranch,
  GitBranchRequest,
  GitRemoteBranchCheckoutRequest,
  GitHubPullRequestCheckoutRequest,
  GitRenameBranchRequest,
  GitDeleteBranchRequest,
  GitDeleteRemoteBranchesRequest,
  GitAddRemoteRequest,
  GitAmendExecuteRequest,
  GitAmendPreviewRequest,
  GitAmendPreviewResult,
  GitAmendRestoreRequest,
  GitAmendRestoreResult,
  GitAmendResult,
  GitCloneRequest,
  GitConfiguredAction,
  GitConfiguredActionRunRequest,
  GitConfiguredActionSaveRequest,
  GitConfiguredActionScriptInspectRequest,
  GitScriptActionResolution,
  GitConflictResolution,
  GitConflictResolutionRequest,
  GitConflictResolutionSaveRequest,
  GitConflictResolutionSaveResult,
  GitCommitChangedFile,
  GitCommitDetails,
  GitCommitDetailsRequest,
  GitCommitFileDiffRequest,
  GitCommitFileResetRequest,
  GitCommitGraphRow,
  GitCommitHashRequest,
  GitCommitHistoryRequest,
  GitCommitHistoryPage,
  GitCommitHistoryPageRequest,
  GitCommitAndPushResult,
  GitCommitWithRemoteCheckResult,
  GitQuickCommitRequest,
  GitQuickCommitChange,
  GitCommitRequest,
  GitCreateTagRequest,
  GitDeleteTagRequest,
  GitDiffSide,
  GitFileChangesRequest,
  GitForceWithLeaseRequest,
  GitFileDiff,
  GitFileDiffFingerprint,
  GitFileDiffRequest,
  GitFileHistoryRequest,
  GitFileHistoryResult,
  GitFileBlameRequest,
  GitFileBlameResult,
  GitFilePreview,
  GitImageSide,
  GitImageVersion,
  GitFilePreviewRequest,
  GitHunkRequest,
  GitLfsImageFetchRequest,
  GitIgnorePathRequest,
  GitIntegrationExecuteRequest,
  GitIntegrationPreviewRequest,
  GitIntegrationPreviewResult,
  GitIntegrationResult,
  GitOperationResult,
  GitRepositoryOperationActionRequest,
  GitRepositoryOperationActionResult,
  GitRepositoryOperationState,
  GitOutputEvent,
  GitPathRequest,
  GitPublishBranchRequest,
  GitPullRecovery,
  GitPullRecoveryRequest,
  GitPullRecoveryResult,
  GitPushCommitCount,
  GitPushCommitCountRequest,
  GitRemoveRemoteRequest,
  GitRemoteConfig,
  GitRenameRemoteRequest,
  GitRemoteBranch,
  GitRemote,
  GitRepositoryAccessCheckRequest,
  GitRepositoryAccessCheckResult,
  GitResetCommitRequest,
  GitRunRequest,
  GitRunResult,
  GitPushResultDetails,
  GitSafeDirectoryInfo,
  GitSafeDirectoryRequest,
  GitSetRemoteUrlRequest,
  RepoSyncStatus,
  RepoIdentitySection,
  RepoMetadataSection,
  RepoSectionRequest,
  RepoStatusSection,
  GitStatusFile,
  GitStashBranchRequest,
  GitStashCreateRequest,
  GitStashDetails,
  GitStashDetailsRequest,
  GitStashEntry,
  GitStashFileDiffRequest,
  GitStashListRequest,
  GitStashRefRequest,
  GitStashSelection,
  GitSubmodule,
  GitSubmoduleRequest,
  GitUpstreamRequest,
  GitUndoCommitRequest,
  GitWorktree,
  GitWorktreeCreateRequest,
  GitWorktreeList,
  GitWorktreeRemovalCheck,
  GitWorktreeRequest,
  GitWorktreeRemoveRequest,
  GitHubRepository,
  RepoSummary
} from "../shared/types";
import { getSupportedGitHubOrigin, parseGitHubRemoteUrl } from "../shared/githubRemote";
import { DEFAULT_TAG_PUSH_BEHAVIOR, gitCapabilities, isGitAction, type TagPushBehavior } from "../shared/types";
import { createEmptyActionsConfig, getActionKey, readActionsConfig, saveActionsConfigFile } from "./actionsConfig";
import { resolveScriptAction } from "./scriptParameters";
import { buildScriptInputArguments, formatInvocation, serializeConfiguredActionForComparison } from "../shared/scriptActions";
import { combineHunkPatches, createCommitPlanChanges, type PreparedCommitPlanChange } from "./commitPlanChanges";
import { mapWithConcurrency } from "./asyncMap";
import { createUnstageParser } from "./gitUnstagePlan";
import { createStageIndexParser, createStageWorktreeParser, isPlainStagePath, stageWalkPathspecs } from "./gitStagePlan";
import { createRawChangesParser, findReplacedUntrackedFiles, type RawChanges } from "./replacedUntrackedFiles";
import { canMatchListedPaths, createRecordParser, DISCARD_LISTING_MIN_PATHS, type GitRecordParser } from "./gitDiscardListing";
import { validateCloneRequest } from "./cloneValidation";
import type { ProcessOutput, ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { mapRepoSyncStatuses } from "./repoSyncStatus";
import { completeStatusRecords, GIT_STATUS_MAX_OUTPUT_BYTES, GIT_STATUS_OUTPUT_OPTIONS } from "./gitStatusOutput";
import { IMAGE_PREVIEW_LIMIT, imageFallbackText, imageVersionFromBytes, isPreviewableImagePath, isPreviewableRasterImagePath, type ImageReadResult } from "./imageDiff";
import { escapeLfsIncludePath, formatGitLfsPointer, localLfsObjectPath, openLocalLfsVideo, isGitLfsPointerDiff, parseGitLfsPointer, parseLocalMediaDir, resolveLocalLfsImage, type GitLfsPointer } from "./gitLfs";
import { exportVideoFile, openVideoFile, validateVideoPath, type VideoFile } from "./videoPreview";
import { resolvePreviewFile, validatePreviewPath, readMarkdownPreviewFile, validateMarkdownPreviewPath, validateMarkdownPreviewText } from "./filePreview";
import { sanitizeCommitHash, sanitizeHistoryLimit, sanitizeHistorySkip, sanitizeSingleRepoPath, uniqueRepoFilePaths } from "./gitReadValidation";
import { readGitFileHistory } from "./gitFileHistory";
import { createGitDiffFingerprint, hashFile, readWorktreeIdentity } from "./gitDiffFingerprint";
import { readGitFileBlame } from "./gitBlame";
import { GIT_CONFIG_LIST_ARGS, GIT_INDEX_REFRESH_ARGS, indexChecksumUnusable, indexSkipHashEnabled, observeWorkingTreeRewrites, type GitIndexRefreshObserver } from "./gitIndexRefresh";
import { ImmutableReadCache, immutableRepoKey, observeInterruptions, readRepoFingerprint, repoFingerprintPaths, RepoReadContextCache, trackProcessInterruptions, type ImmutableLoadResult, type RepoReadPaths, type StatLike } from "./immutableReadCache";
import { CommitHistoryPageCache, readHistoryRefStoreFingerprintResult, type HistoryTipsSnapshot } from "./gitHistoryPageCache";
import type { HistoryCommitGraphSidecar } from "./gitHistoryCommitGraph";
import { isInBackgroundProcessLane } from "./laneProcessRunner";
import { readLargeUntrackedFileDiff } from "./gitLargeNewFileDiff";
import { selectPatchSectionsForPath, splitPatchSectionsByPath } from "./gitPatchSections";
import { preferredCommitFile } from "../shared/commitFileSelection";
import { runEffect } from "../shared/effectRuntime";
import { runProcessEffect } from "./processEffect";
import { GIT_STASH_LIST_FORMAT, isGitStashRef, parseGitStashFiles, parseGitStashList } from "./gitStash";
import { formatRevertCommitMessage } from "../shared/revertCommitMessage";
import { GitOperationRecoveryService } from "./gitOperationRecovery";
import { GitAmendService } from "./gitAmendService";
import { GitIntegrationService } from "./gitIntegrationService";
import { isOperationInterrupted, runAfterInterruption } from "./cancellableProcessRunner";
import { readCommitOutcome, readHeadOid } from "./commitOutcome";
import { planGitPush, validateGitPushRemoteName, type GitPushCommandPlan, type ValidatedGitPushTarget } from "./gitPushPlan";

const PULL_BASE_REF_PREFIX = "refs/githead/pull-base";
const PULL_HEAD_REF_PREFIX = "refs/githead/pull-head";
const PULL_RECOVERY_REF_PREFIX = "refs/githead/recovery";
/** Remote-tracking ref listing; short names are derived by `shortenRemoteRefName`. */
const REMOTE_REF_FORMAT = "%(refname)%09%(symref)";

/** More workers than this add little and compete with the rest of the app for disk and CPU. */
const MAX_CHECKOUT_WORKERS = 8;
export type GitOutputHandler = (event: GitOutputEvent) => void;

export interface GitPushExecutionOptions {
  signal?: AbortSignal;
  tagPushBehavior: TagPushBehavior;
  remoteCheckLeaseDurationMs?: number;
}

interface GitPushExecutionResult extends ProcessResult {
  push: GitPushResultDetails;
}

interface CommitRemotePreflightReady {
  ready: true;
  runId: string;
  /** Null when HEAD is detached, which only a commit without a push allows. */
  branchName: string | null;
  ahead: number | null;
  behind: number | null;
  stdout: string;
  /** Set when the remote could not be reached and the last fetched upstream was used. */
  warning?: string;
  /** True when a recent check stood in for asking the remote now. */
  reusedLease: boolean;
}

interface CommitRemotePreflightBlocked {
  ready: false;
  outcome: "remote-ahead" | "diverged" | "fetch-failed" | "preflight-failed";
  branchName: string | null;
  ahead: number | null;
  behind: number | null;
  stdout: string;
  stderr: string;
}

type CommitRemotePreflightResult = CommitRemotePreflightReady | CommitRemotePreflightBlocked;

export interface GitBranchRangeRequest {
  repoPath: string;
  baseRef: string;
  headRef: string;
}

export interface GitBranchRangeContext {
  diff: GitOperationResult;
  log: GitOperationResult;
}

export interface GitCommitPlanDiffRequest {
  side?: GitDiffSide;
  repoPath: string;
  paths: string[];
  signal?: AbortSignal;
  statusFiles?: readonly GitStatusFile[];
  /** Reads staged diffs from this index file instead of the real index. */
  indexFile?: string;
}

/**
 * A private copy of the index with selected working-tree files staged into
 * it. Staging runs each file's clean filter once; the prompt diff and the
 * commit then read blobs from this index instead of filtering again.
 */
export interface GitIndexSnapshot {
  repoPath: string;
  paths: string[];
  /** The real index's tree when the snapshot was taken. */
  baseTree: string;
  /** The private index's tree: `baseTree` plus the selected files. */
  tree: string;
  indexFile: string;
  directory: string;
  realIndexFile: string;
  /** SHA-256 of the real index when copied, or null when it did not exist. */
  originalIndexDigest: string | null;
}

interface PullRecoverySnapshot {
  branchName: string;
}

/**
 * The state of one branch's pull recovery refs. "obsolete" means that they no longer describe the branch, for example
 * because the user reset it to the rewritten upstream. "none" also covers refs that could not be read.
 */
type PullRecoveryRecord =
  | { status: "none" }
  | { status: "obsolete" }
  | { status: "pending"; recovery: GitPullRecovery };

const emptySummary = (
  repoPath: string,
  validationErrors: string[],
  safeDirectory: GitSafeDirectoryInfo | null = null
): RepoSummary => ({
  repoPath,
  kind: "git",
  capabilities: gitCapabilities(),
  isValid: false,
  branch: null,
  upstream: null,
  branches: [],
  hasHead: false,
  remotes: [],
  remoteBranches: [],
  defaultRemoteBranch: null,
  commitsAheadOfDefaultBranch: null,
  githubRepository: null,
  ahead: null,
  behind: null,
  files: [],
  operationState: null,
  safeDirectory,
  actionsConfig: createEmptyActionsConfig(),
  validationErrors
});

/**
 * Git's report of a commit-graph it could not use, as in "error: commit-graph
 * signature ... does not match" or "error: improper chunk offset(s) ...".
 * Matched in English only: the history read keeps the user's locale because
 * relative dates are localized, so translated messages go undetected here
 * (the sidecar's checksum check still catches damaged files).
 */
const MALFORMED_COMMIT_GRAPH_WARNING = /^(?:error|warning|fatal): (?:.*commit-graph|improper chunk offset)/m;

const DIFF_TEXT_LIMIT = 250_000;
// UTF-8 needs at most 3 bytes per UTF-16 code unit, so a cut at this byte
// count still decodes to more than DIFF_TEXT_LIMIT characters.
const DIFF_OUTPUT_LIMIT_BYTES = DIFF_TEXT_LIMIT * 3 + 4;
/** How much of the end of each output stream a Repository Action result keeps. */
const CONFIGURED_ACTION_RESULT_TAIL_BYTES = 256 * 1024;
/** Working-tree files hashed at once for a discard snapshot. */
const DISCARD_SNAPSHOT_HASH_CONCURRENCY = 8;
const DISCARD_CHECK_FAILED = "Unable to check the selected files before discard.";
// Keep status pathspec arguments well below CreateProcessW's command-line
// limit. The cost estimate allows room for quoting and the fixed Git args.
const GIT_STATUS_PATHSPEC_CHARACTER_BUDGET = 12_000;
/** Most pathspecs staging passes to `ls-files`; larger selections read the whole index or coarser directories. */
const STAGE_PATHSPEC_READ_LIMIT = 32;
/**
 * Below this many paths `git add` costs about the same as reading the
 * worktree and config to prove update-index equivalent (within a few ms on a
 * 32k-file index), so small stages keep the simpler path. From here on
 * update-index wins: 100 paths 46 vs 62 ms, 500 paths 52 vs 170 ms.
 */
export const STAGE_UPDATE_INDEX_MIN_PATHS = 100;
/**
 * Below about this many paths, `git restore --staged` costs no more than the
 * listings that let update-index do its work. Both sides grow with the index
 * size, so the break-even count barely depends on it.
 */
export const UNSTAGE_UPDATE_INDEX_MIN_PATHS = 1_000;
const REPOSITORY_ACCESS_CHECK_TIMEOUT_MS = 30_000;
const INDEX_REFRESH_TIMEOUT_MS = 120_000;
const SUBMODULE_CHECKOUT_SNAPSHOT_LIMIT = 16;

interface DiscardListing {
  /** The selected paths, sorted. */
  paths: string[];
  /** `ls-files --stage` records. */
  index: string[];
  /** `diff --raw` records. */
  diff: string[];
}

interface RepoReadContext {
  repoKey: string;
  /** Null when Git did not report absolute metadata paths; disables caching. */
  paths: RepoReadPaths | null;
  /** True when this read reused a validation from an earlier read. */
  reused: boolean;
}

export interface GitServiceOptions {
  immutableReadCache?: ImmutableReadCache;
  historyPageCache?: CommitHistoryPageCache;
  /** App-owned commit-graphs that let paged `--topo-order` history reads stream. */
  historyCommitGraph?: HistoryCommitGraphSidecar;
  /** Overrides the stat used for history-rewriting input fingerprints. */
  fingerprintStat?: StatLike;
  /** Observes status reads and working-tree rewrites to keep the index stat data fresh. */
  indexRefresh?: GitIndexRefreshObserver;
}

function isGitAttributesPath(filePath: string): boolean {
  const name = filePath.slice(filePath.lastIndexOf("/") + 1);
  return name.toLowerCase() === ".gitattributes";
}

export class GitService {
  private readonly remoteCheckLeases = new Map<string, RemoteCheckLease>();
  private readonly earlyRemoteCheck: EarlyRemoteCheck;
  /**
   * The upstream and local commits of the pull recovery last returned for each branch, for requests that do not say
   * what the user reviewed. A fetch or a new commit can change both after the review.
   */
  private readonly reviewedPullRecoveries = new Map<string, string>();
  private readonly submoduleCheckoutSnapshots = new Map<string, { configText: string; statuses: SubmoduleCheckoutStatuses }>();
  private readonly operationRecovery: GitOperationRecoveryService;
  private readonly integration: GitIntegrationService;
  private readonly amend: GitAmendService;
  private readonly runner: ProcessRunner;
  private readonly immutableReads: ImmutableReadCache;
  private readonly historyPages: CommitHistoryPageCache;
  private readonly historyCommitGraph: HistoryCommitGraphSidecar | undefined;
  private readonly fingerprintStat: StatLike | undefined;
  private readonly indexRefresh: GitIndexRefreshObserver | undefined;
  /** Successful read validations keyed by normalized repository path. */
  private readonly readContexts = new RepoReadContextCache<Omit<RepoReadContext, "reused">>();

  constructor(runner: ProcessRunner, operationRecovery?: GitOperationRecoveryService, options: GitServiceOptions = {}) {
    const indexRefresh = options.indexRefresh;
    this.indexRefresh = indexRefresh;
    if (indexRefresh) runner = observeWorkingTreeRewrites(runner, (repoPath) => indexRefresh.workingTreeRewritten(repoPath));
    this.runner = trackProcessInterruptions(runner);
    this.earlyRemoteCheck = new EarlyRemoteCheck(this.runner, this.remoteCheckLeases);
    this.immutableReads = options.immutableReadCache ?? new ImmutableReadCache();
    this.historyPages = options.historyPageCache ?? new CommitHistoryPageCache();
    this.historyCommitGraph = options.historyCommitGraph;
    this.fingerprintStat = options.fingerprintStat;
    this.operationRecovery = operationRecovery ?? new GitOperationRecoveryService(runner);
    this.integration = new GitIntegrationService(runner, this.operationRecovery);
    this.amend = new GitAmendService(runner, this.operationRecovery);
  }

  async getRepoSummary(repoPath: string): Promise<RepoSummary> {
    const request = { repoPath, generation: 0 };
    const identity = await this.getRepoIdentity(request);
    if (!identity.isValid) return emptySummary(repoPath, identity.validationErrors, identity.safeDirectory);
    const [status, metadata] = await Promise.all([this.getRepoStatus(request), this.getRepoMetadata(request)]);
    return { ...identity, ...status, ...metadata };
  }

  async getRepoIdentity(request: RepoSectionRequest): Promise<RepoIdentitySection> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      const folderMissing = await isMissingPath(request.repoPath);
      return { repoPath: request.repoPath, ...(folderMissing ? { folderMissing } : {}), generation: request.generation, kind: "git", capabilities: gitCapabilities(), isValid: false, branch: null, hasHead: false, safeDirectory: validation.safeDirectory, validationErrors: validation.validationErrors };
    }
    const mainWorktreePath = await findMainWorktreePath(request.repoPath);
    const [branch, head] = await runEffect(Effect.all([
      this.runGitEffect(request.repoPath, ["branch", "--show-current"]),
      this.runGitEffect(request.repoPath, ["rev-parse", "--verify", "HEAD"])
    ], { concurrency: "unbounded" }));
    const currentTag = !branch.stdout.trim() && head.exitCode === 0
      ? await this.runGit(request.repoPath, ["describe", "--tags", "--exact-match", "HEAD"])
      : null;
    return { repoPath: request.repoPath, ...(mainWorktreePath ? { mainWorktreePath } : {}), generation: request.generation, kind: "git", capabilities: gitCapabilities(), isValid: true, branch: branch.stdout.trim() || null, currentTag: currentTag?.exitCode === 0 ? currentTag.stdout.trim() : null, hasHead: head.exitCode === 0, safeDirectory: null, validationErrors: [] };
  }

  async getRepoStatus(request: RepoSectionRequest): Promise<RepoStatusSection> {
    const indexRefresh = this.indexRefresh;
    let finishStatusRead: (() => void) | undefined;
    // Time the Git process from spawn, so a busy process host or a slow
    // process start does not look like a stale index.
    const options: ProcessRunOptions = indexRefresh
      ? { ...GIT_STATUS_OUTPUT_OPTIONS, onInputReady: (input) => {
        input.end();
        finishStatusRead = indexRefresh.statusReadStarted(request.repoPath);
      } }
      : GIT_STATUS_OUTPUT_OPTIONS;
    const result = await this.runGitStatus(request.repoPath, ["--porcelain=v2", "-z", "--branch", "--untracked-files=all"], options);
    if (result.exitCode !== 0 || result.exceededLimit || (result.terminationReason && result.terminationReason !== "exited")) {
      throw new Error(result.stderr.trim() || result.error || "Unable to read repository file status.");
    }
    finishStatusRead?.();
    const truncated = Boolean(result.stdoutTruncated);
    const records = completeStatusRecords(result);
    const status = parsePorcelainStatus(records, { truncated });
    const [submodules, operationState] = await Promise.all([
      this.getSubmodules(request.repoPath, status.files, request.statusOnly === true),
      this.operationRecovery.detect(request.repoPath, records)
    ]);
    // Git lists tracked changes before untracked files, so any untracked entry
    // means every staged, modified, and conflicted file was read.
    const statusTruncation = truncated
      ? { shownFileCount: status.files.length, outputLimitBytes: GIT_STATUS_MAX_OUTPUT_BYTES, trackedComplete: status.files.some((file) => file.indexStatus === "?") }
      : null;
    return { repoPath: request.repoPath, generation: request.generation, ahead: status.ahead, behind: status.behind, files: status.files, operationState, submodules, statusTruncation };
  }

  async getRepositoryOperationState(repoPath: string): Promise<GitRepositoryOperationState | null> {
    const validation = await this.validateRepo(repoPath);
    return validation.isValid ? this.operationRecovery.detect(repoPath) : null;
  }

  async resolveRepositoryOperation(request: GitRepositoryOperationActionRequest): Promise<GitRepositoryOperationActionResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return {
        ...this.createOperationFailure(request.repoPath, validation.validationErrors.join(" ")),
        outcome: "failed",
        state: null
      };
    }
    const result = await this.operationRecovery.runAction(request);
    if (request.expectedKind === "rebase" && request.action !== "abort" && result.outcome === "completed") {
      await this.settlePullRecovery(request.repoPath);
    }
    return result;
  }

  async getConflictResolution(request: GitConflictResolutionRequest): Promise<GitConflictResolution> {
    const validation = await this.validateRepo(request.repoPath);
    return validation.isValid
      ? this.operationRecovery.readConflict(request)
      : {
          outcome: "failed",
          path: request.path,
          state: null,
          baseText: null,
          currentText: null,
          incomingText: null,
          workingText: null,
          workingHash: null,
          message: validation.validationErrors.join(" ")
        };
  }

  async saveConflictResolution(request: GitConflictResolutionSaveRequest): Promise<GitConflictResolutionSaveResult> {
    const validation = await this.validateRepo(request.repoPath);
    return validation.isValid
      ? this.operationRecovery.saveConflict(request)
      : {
          ...this.createOperationFailure(request.repoPath, validation.validationErrors.join(" ")),
          outcome: "failed",
          state: null
        };
  }

  resolveMutationScope(repoPath: string): Promise<string> {
    return this.operationRecovery.resolveMutationScope(repoPath);
  }

  /**
   * Whether staging may run beside `git fetch`. Fetch itself never writes the
   * index, but the hooks it can run might, and its automatic gc keeps newly
   * staged objects only through the default expiry. False on any doubt.
   */
  async fetchLeavesIndexAlone(repoPath: string): Promise<boolean> {
    const [config, hooksPath] = await Promise.all([
      this.runGit(repoPath, ["config", "--get-regexp", "^(hook\\..*\\.event|gc\\.pruneexpire)$"]),
      this.runGit(repoPath, ["rev-parse", "--git-path", "hooks"])
    ]);
    // Exit code 1 means that no such key is set.
    if (config.exitCode !== 1 || config.error || hooksPath.exitCode !== 0) return false;
    try {
      const hooks = await fs.readdir(path.resolve(repoPath, hooksPath.stdout.replace(/\r?\n$/u, "")));
      return !hooks.some((name) => /^(reference-transaction|pre-auto-gc)(\.exe)?$/iu.test(name));
    } catch (error) {
      // No hooks folder, or hooks turned off with a path such as /dev/null.
      return ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");
    }
  }

  /**
   * Writes refreshed stat data back to the index so later status reads stop
   * hashing unchanged files. Best effort: it never throws, and when another
   * process holds index.lock or changed the index meanwhile, Git skips the
   * write. Repositories whose index has no checksum are skipped. See
   * GIT_INDEX_REFRESH_ARGS. Returns whether the refresh ran.
   */
  async refreshIndexStat(repoPath: string): Promise<boolean> {
    try {
      // Resolved on every refresh, which is rare, so config edits apply at once.
      const [config, indexPath] = await Promise.all([
        this.runner.run("git", ["-C", repoPath, ...GIT_CONFIG_LIST_ARGS]),
        this.runner.run("git", ["-C", repoPath, "rev-parse", "--git-path", "index"])
      ]);
      if (indexSkipHashEnabled(config) !== false || indexPath.exitCode !== 0 || !indexPath.stdout.trim()) return false;
      if (await indexChecksumUnusable(path.resolve(repoPath, indexPath.stdout.trim()))) return false;
      // The output is not needed; streaming without a listener discards it.
      await this.runner.run("git", ["-C", repoPath, ...GIT_INDEX_REFRESH_ARGS], { bestEffort: true, streamStdout: true, timeoutMs: INDEX_REFRESH_TIMEOUT_MS });
      return true;
    } catch {
      return false;
    }
  }

  async getRepoMetadata(request: RepoSectionRequest): Promise<RepoMetadataSection> {
    const [upstream, remotesResult, branchesResult, remoteBranchesWithDateResult, root] = await runEffect(Effect.all([
      this.runGitEffect(request.repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]),
      this.runGitEffect(request.repoPath, ["remote", "-v"]),
      this.runGitEffect(request.repoPath, ["branch", "--format=%(refname:short)%09%(upstream:short)%09%(HEAD)%09%(worktreepath)%09%(committerdate:unix)"]),
      this.runGitEffect(request.repoPath, ["for-each-ref", `--format=${REMOTE_REF_FORMAT}%09%(committerdate:unix)`, "refs/remotes"]),
      this.runGitEffect(request.repoPath, ["rev-parse", "--show-toplevel"])
    ], { concurrency: "unbounded" }));
    const remoteBranchesResult = remoteBranchesWithDateResult.exitCode === 0
      ? remoteBranchesWithDateResult
      : await this.runGit(request.repoPath, ["for-each-ref", `--format=${REMOTE_REF_FORMAT}`, "refs/remotes"]);
    const remotes = parseRemotes(remotesResult.stdout);
    const remoteRefs = remoteBranchesResult.exitCode === 0 ? parseRemoteRefs(remoteBranchesResult.stdout) : [];
    const branchRefs = listRemoteBranchRefs(remoteRefs, remotes);
    const defaultBranch = findRemoteDefaultBranch(remoteRefs, remotes);
    // The ahead count names the full ref so a same-named local branch or tag
    // cannot shadow the remote-tracking ref.
    const [commitsAheadOfDefaultBranch, shortNames, actionsConfig] = await Promise.all([
      defaultBranch ? this.countCommitsAhead(request.repoPath, defaultBranch.refName) : null,
      this.readRemoteBranchShortNames(request.repoPath, remoteRefs, branchRefs),
      root.exitCode === 0 ? readActionsConfig(root.stdout.trim()) : { ...createEmptyActionsConfig(), error: root.stderr.trim() || "Unable to locate repository root." }
    ]);
    const remoteBranches = createRemoteBranches(branchRefs, shortNames);
    const defaultRemoteBranch = defaultBranch ? { name: defaultBranch.name, remote: defaultBranch.remote, branch: defaultBranch.branch } : null;
    return { repoPath: request.repoPath, generation: request.generation, upstream: upstream.exitCode === 0 ? upstream.stdout.trim() || null : null, branches: parseBranches(branchesResult.stdout, null), remotes, remoteBranches, defaultRemoteBranch, commitsAheadOfDefaultBranch, githubRepository: getSupportedGitHubOrigin(remotes), actionsConfig };
  }

  /**
   * Returns Git's abbreviation for each remote branch whose abbreviation is
   * not the plain `<remote>/<branch>` path, so names agree with `@{upstream}`
   * and `upstream:short`. Git's `%(refname:short)` checks for colliding refs
   * with several lookups per ref, which dominated the listing cost in
   * repositories with many remote branches. One narrow listing of the
   * namespaces that can collide supplies the same information, and
   * core.warnAmbiguousRefs is read only when a collision exists. If the
   * listing fails, names fall back to the plain path.
   */
  private async readRemoteBranchShortNames(
    repoPath: string,
    remoteRefs: readonly RemoteRefRecord[],
    branchRefs: readonly RemoteBranchRef[]
  ): Promise<Map<string, string>> {
    const shortNames = new Map<string, string>();
    if (branchRefs.length === 0) return shortNames;
    const patterns = remoteRefShortNameScopePatterns(branchRefs);
    const result = await this.runGit(repoPath, ["for-each-ref", "--format=%(refname)", ...(patterns ?? [])]);
    if (result.exitCode !== 0) return shortNames;

    const knownRefNames = new Set(remoteRefs.map((ref) => ref.refName));
    for (const line of splitLines(result.stdout)) {
      if (line) knownRefNames.add(line);
    }
    for (const ref of branchRefs) {
      const name = shortenRemoteRefName(ref.refName, knownRefNames, true);
      if (name !== ref.refName.slice(REMOTE_REF_PREFIX.length)) shortNames.set(ref.refName, name);
    }
    // Non-strict mode checks a subset of the strict rules, so only refs that
    // are ambiguous in strict mode can change.
    if (shortNames.size === 0 || await this.readWarnAmbiguousRefs(repoPath)) return shortNames;
    const nonStrictNames = new Map<string, string>();
    for (const refName of shortNames.keys()) {
      const name = shortenRemoteRefName(refName, knownRefNames, false);
      if (name !== refName.slice(REMOTE_REF_PREFIX.length)) nonStrictNames.set(refName, name);
    }
    return nonStrictNames;
  }

  /** core.warnAmbiguousRefs, which Git enables by default. */
  private async readWarnAmbiguousRefs(repoPath: string): Promise<boolean> {
    const result = await this.runGit(repoPath, ["config", "--type=bool", "--get", "core.warnAmbiguousRefs"]);
    return !(result.exitCode === 0 && result.stdout.trim() === "false");
  }

  private async countCommitsAhead(repoPath: string, baseRef: string): Promise<number | null> {
    const result = await this.runGit(repoPath, [
      "rev-list",
      "--count",
      `${baseRef}..HEAD`
    ]);
    if (result.exitCode !== 0) {
      return null;
    }

    const count = Number.parseInt(result.stdout.trim(), 10);
    return Number.isFinite(count) ? count : null;
  }

  /** Counts from local refs only, so the result reflects the last fetch. */
  async getPushCommitCount(request: GitPushCommitCountRequest): Promise<GitPushCommitCount | null> {
    const { repoPath, destinationBranch } = request;
    const context = await this.resolveReadContext(repoPath);
    if ("error" in context) return null;
    const remote = await this.validateRemoteName(repoPath, request.remoteName);
    if ("error" in remote) return null;

    if (destinationBranch === null) {
      const result = await this.runGit(repoPath, ["rev-list", "--count", "HEAD", "--not", `--remotes=${remote.remoteName}`]);
      const ahead = result.exitCode === 0 ? Number.parseInt(result.stdout.trim(), 10) : Number.NaN;
      return Number.isSafeInteger(ahead) ? { ahead, behind: 0 } : null;
    }

    const branch = await this.validateBranchName(repoPath, destinationBranch);
    if ("error" in branch) return null;
    const destinationRef = `${REMOTE_REF_PREFIX}${remote.remoteName}/${branch.branchName}`;
    const result = await this.runGit(repoPath, ["rev-list", "--left-right", "--count", `HEAD...${destinationRef}`, "--"]);
    return result.exitCode === 0 ? parseLeftRightCounts(result.stdout) : null;
  }

  async addSafeDirectory(request: GitSafeDirectoryRequest): Promise<GitOperationResult> {
    const safeDirectoryPath = normalizeSafeDirectoryPath(request.repoPath);
    if ("error" in safeDirectoryPath) {
      return this.createOperationFailure(request.repoPath, safeDirectoryPath.error);
    }

    const result = await this.runner.run("git", [
      "config",
      "--global",
      "--add",
      "safe.directory",
      safeDirectoryPath.path
    ]);

    return {
      repoPath: safeDirectoryPath.path,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr
    };
  }

  async getRepoSyncStatuses(repoPaths: string[]): Promise<RepoSyncStatus[]> {
    return mapRepoSyncStatuses(repoPaths, (repoPath) => this.getRepoSyncStatus(repoPath));
  }

  async getRepoSyncStatus(repoPath: string): Promise<RepoSyncStatus> {
    try {
      const context = await this.resolveReadContext(repoPath);
      if ("error" in context) {
        return createInvalidRepoSyncStatus(repoPath, context.error);
      }

      // Compare refs only. Unlike git status, this never scans the working tree,
      // which matters when every recent repository refreshes on window focus.
      const countsResult = await this.runGit(repoPath, ["rev-list", "--left-right", "--count", "HEAD...@{upstream}", "--"]);
      const counts = countsResult.exitCode === 0 ? parseLeftRightCounts(countsResult.stdout) : null;
      if (!counts) {
        // A detached or unborn HEAD, or a branch without an existing upstream,
        // has nothing to compare, as with status's missing branch.ab line.
        const upstreamResult = await this.runGit(repoPath, ["rev-parse", "--verify", "--quiet", "@{upstream}"]);
        if (upstreamResult.exitCode === 0) {
          return createInvalidRepoSyncStatus(repoPath, countsResult.stderr.trim() || countsResult.error || "Unable to read repository sync status.");
        }
        // `rev-parse --verify --quiet` exits 1 only for a missing upstream. Any
        // other failure may mean a reused validation is stale (the folder moved
        // or stopped being a repository), so the repository is checked again.
        if (upstreamResult.exitCode !== 1 || upstreamResult.error) {
          const validationError = await this.revalidateAfterReadFailure(repoPath, context, upstreamResult);
          if (validationError) return createInvalidRepoSyncStatus(repoPath, validationError);
        }
      }

      return {
        repoPath,
        kind: "git",
        isValid: true,
        ahead: counts?.ahead ?? 0,
        behind: counts?.behind ?? 0,
        error: ""
      };
    } catch (error) {
      return createInvalidRepoSyncStatus(repoPath, error instanceof Error ? error.message : "Unable to read repository sync status.");
    }
  }

  async getGitHubRepository(repoPath: string): Promise<GitHubRepository | null> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      throw new Error(validation.validationErrors.join(" "));
    }

    const originResult = await this.runGit(repoPath, [
      "remote",
      "get-url",
      "origin"
    ]);
    if (originResult.exitCode !== 0) {
      return null;
    }

    return parseGitHubRemoteUrl(originResult.stdout.trim());
  }

  async checkRepositoryAccess(request: GitRepositoryAccessCheckRequest): Promise<GitRepositoryAccessCheckResult> {
    const source = request.source.trim();
    if (!source) {
      return createRepositoryAccessCheckFailure(source, "Enter a repository URL or path.");
    }

    const result = await this.runner.run("git", [
      "ls-remote",
      "--symref",
      "--",
      source,
      "HEAD",
      "refs/heads/*"
    ], {
      timeoutMs: REPOSITORY_ACCESS_CHECK_TIMEOUT_MS
    });
    const stderr = redactRepositorySourceCredentials(
      result.error ? `${result.stderr}${result.error}` : result.stderr,
      source
    );
    const stdout = redactRepositorySourceCredentials(result.stdout, source);
    const refs = parseRepositoryAccessRefs(result.stdout);

    return {
      source,
      exitCode: result.exitCode,
      stdout,
      stderr,
      branches: result.exitCode === 0 ? refs.branches : [],
      defaultBranch: result.exitCode === 0 ? refs.defaultBranch : null
    };
  }

  async cloneRepository(request: GitCloneRequest): Promise<GitOperationResult> {
    const validation = await validateCloneRequest(request);
    if ("error" in validation) {
      return this.createOperationFailure(request.parentPath, validation.error);
    }

    const args = [
      "clone",
      "--progress",
      ...(validation.branchName
        ? [
            "--branch",
            validation.branchName
          ]
        : []),
      ...(validation.depth
        ? [
            "--depth",
            String(validation.depth)
          ]
        : []),
      ...(request.recurseSubmodules
        ? [
            "--recurse-submodules",
            ...(validation.depth ? ["--shallow-submodules"] : [])
          ]
        : []),
      "--",
      validation.source,
      validation.destinationPath
    ];
    const result = await this.runner.run("git", args, {
      cwd: validation.parentPath,
      ...(request.skipLfs ? { env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "1" } } : {}),
      timeoutMs: NETWORK_OPERATION_TIMEOUT_MS
    });

    return {
      repoPath: validation.destinationPath,
      exitCode: result.exitCode,
      stdout: redactRepositorySourceCredentials(result.stdout || (result.exitCode === 0 ? "Repository cloned." : ""), validation.source),
      stderr: redactRepositorySourceCredentials(result.error ? `${result.stderr}${result.error}` : result.stderr, validation.source)
    };
  }

  async writeCommitFileVersionToPath(
    repoPath: string,
    hash: string,
    filePath: string,
    outputPath: string
  ): Promise<{ exitCode: number; stderr: string; error?: string }> {
    const result = await this.runner.run("git", [
      "-C",
      repoPath,
      "cat-file",
      "blob",
      `${hash}:${filePath}`
    ], {
      stdoutFilePath: outputPath
    });

    return {
      exitCode: result.exitCode,
      stderr: result.stderr,
      ...(result.error === undefined ? {} : { error: result.error })
    };
  }

  async getFileDiff(request: GitFileDiffRequest): Promise<GitFileDiff> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      return {
        path: request.path,
        side: request.side,
        kind: "error",
        text: context.error
      };
    }

    if (!request.path) {
      return {
        path: request.path,
        side: request.side,
        kind: "error",
        text: "Select a file to view the diff."
      };
    }

    // Read File Status, and the fingerprint built from it, before the diff. A
    // change that lands while the diff runs then makes the next freshness
    // check report a changed fingerprint instead of hiding the change.
    const statusResult = await this.runGitStatus(request.repoPath, pathStatusArgs(request.path));
    const fingerprint = await this.readDiffFingerprint(request, statusResult);
    const pathStatus = statusResult.exitCode === 0
      ? { file: parsePorcelainStatus(statusResult.stdout).files.find((file) => file.path === request.path) }
      : null;
    const readPathStatus = async (): Promise<GitStatusFile | undefined> => pathStatus
      ? pathStatus.file
      : (await this.getStatusFiles(request.repoPath, [request.path]))[0];

    const diffResult = request.side === "staged"
      ? await this.runGitDiff(request.repoPath, [
        "diff",
        "--cached",
        "--submodule=short",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        request.path
      ])
      : await this.getUnstagedDiff(request.repoPath, request.path, pathStatus?.file, true);

    const normalized = normalizeDiffResult(request, diffResult);
    let diff: GitFileDiff = normalized;
    if (normalized.kind === "error") {
      diff = { ...normalized, text: await this.readFailureMessage(request.repoPath, context, diffResult, normalized.text) };
    } else if (normalized.kind === "empty") {
      const status = await readPathStatus();
      if (status?.submodule && (status.submodule.trackedChanges || status.submodule.untrackedChanges)) {
        diff = {
          path: request.path,
          side: request.side,
          kind: "text",
          text: "This submodule contains internal working-tree changes. Open the submodule repository to inspect, stage, or commit them."
        };
      }
    } else if ((normalized.kind === "binary" || (normalized.kind === "text" && isGitLfsPointerDiff(normalized.text))) && isPreviewableRasterImagePath(request.path) && this.runner.runBinary) {
      diff = await this.getWorkingImageDiff(request, await readPathStatus());
    }
    return fingerprint && canReuseDiffByFingerprint(diff) ? { ...diff, fingerprint } : diff;
  }

  /**
   * Reads the identity of a working-tree diff without reading the diff, so
   * repository change events can check a loaded diff cheaply.
   */
  async getFileDiffFingerprint(request: GitFileDiffRequest): Promise<GitFileDiffFingerprint> {
    if (!request.path) return { fingerprint: null };
    const statusResult = await this.runGitStatus(request.repoPath, pathStatusArgs(request.path));
    return { fingerprint: await this.readDiffFingerprint(request, statusResult) };
  }

  private async readDiffFingerprint(request: GitFileDiffRequest, statusResult: ProcessResult): Promise<string | null> {
    const pathResult = sanitizeSingleRepoPath(request.path);
    if (statusResult.exitCode !== 0 || "error" in pathResult || pathResult.path !== request.path) return null;
    try {
      return await createGitDiffFingerprint(request.repoPath, request.path, request.side, statusResult.stdout);
    } catch {
      return null;
    }
  }

  /**
   * Reads selected diffs for commit plans and Quick Commit without repeating
   * repository validation, File Status, or image preview work for every path.
   */
  async getCommitPlanDiffs(request: GitCommitPlanDiffRequest): Promise<GitFileDiff[]> {
    const side = request.side ?? "unstaged";
    request.signal?.throwIfAborted();
    const pathsResult = sanitizeRepoPaths(request.paths);
    if ("error" in pathsResult) {
      return uniqueRepoFilePaths(request.paths).map((filePath) => ({
        path: filePath,
        side,
        kind: "error" as const,
        text: pathsResult.error
      }));
    }

    const validation = await this.validateRepo(request.repoPath);
    request.signal?.throwIfAborted();
    if (!validation.isValid) {
      const text = validation.validationErrors.join(" ");
      return pathsResult.paths.map((filePath) => ({
        path: filePath,
        side,
        kind: "error" as const,
        text
      }));
    }

    const statuses = await this.resolveCommitPlanStatuses(
      request.repoPath,
      pathsResult.paths,
      side,
      request.statusFiles,
      request.signal
    );
    request.signal?.throwIfAborted();

    const statusByPath = new Map<string, GitStatusFile | undefined>();
    const trackedPaths: string[] = [];
    const untrackedPaths: string[] = [];
    pathsResult.paths.forEach((filePath, index) => {
      const status = statuses[index];
      statusByPath.set(filePath, status);
      if (status?.indexStatus === "?") {
        untrackedPaths.push(filePath);
      } else {
        trackedPaths.push(filePath);
      }
    });

    type CommitPlanDiffTask =
      | { kind: "tracked-batch"; paths: string[] }
      | { kind: "untracked"; path: string };

    const tasks: CommitPlanDiffTask[] = [
      ...chunkGitStatusPaths(trackedPaths, 64).map((paths): CommitPlanDiffTask => ({ kind: "tracked-batch", paths })),
      ...untrackedPaths.map((filePath): CommitPlanDiffTask => ({ kind: "untracked", path: filePath }))
    ];

    const diffsByPath = new Map<string, GitFileDiff>();
    await mapWithConcurrency(tasks, 4, async (task) => {
      request.signal?.throwIfAborted();
      if (task.kind === "untracked") {
        const result = await this.getUntrackedCommitPlanDiffResult(request.repoPath, task.path, request.signal);
        request.signal?.throwIfAborted();
        diffsByPath.set(
          task.path,
          normalizeCommitPlanDiff(request.repoPath, task.path, side, statusByPath.get(task.path), result)
        );
        return;
      }

      const batchDiffs = await this.getTrackedCommitPlanDiffBatch(
        request.repoPath,
        task.paths,
        side,
        statusByPath,
        request.signal,
        request.indexFile
      );
      request.signal?.throwIfAborted();
      for (const diff of batchDiffs) {
        diffsByPath.set(diff.path, diff);
      }
    });

    return pathsResult.paths.map((filePath) => diffsByPath.get(filePath) ?? {
      path: filePath,
      side,
      kind: "empty",
      text: "No diff is available for this file."
    });
  }

  async getStashes(request: GitStashListRequest): Promise<GitStashEntry[]> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) throw new Error(validation.validationErrors.join(" "));
    return this.readStashes(request.repoPath);
  }

  async getStashDetails(request: GitStashDetailsRequest): Promise<GitStashDetails> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) throw new Error(validation.validationErrors.join(" "));
    const stashRef = request.stashRef.trim();
    if (!isGitStashRef(stashRef)) throw new Error("Stash reference is invalid.");

    const [stashes, filesResult] = await Promise.all([
      this.readStashes(request.repoPath),
      this.runGit(request.repoPath, [
        "stash",
        "show",
        "--name-status",
        "-z",
        "--no-renames",
        "--include-untracked",
        stashRef
      ])
    ]);
    if (filesResult.exitCode !== 0) {
      throw new Error(filesResult.stderr.trim() || filesResult.error || "Unable to read stash files.");
    }
    const stash = stashes.find((entry) => entry.ref === stashRef);
    if (!stash) throw new Error("The selected stash no longer exists.");
    return { stash, files: parseGitStashFiles(filesResult.stdout) };
  }

  async getStashFileDiff(request: GitStashFileDiffRequest): Promise<GitFileDiff> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return { path: request.path, side: "staged", kind: "error", text: validation.validationErrors.join(" ") };
    const stashRef = request.stashRef.trim();
    if (!isGitStashRef(stashRef)) return { path: request.path, side: "staged", kind: "error", text: "Stash reference is invalid." };
    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) return { path: request.path, side: "staged", kind: "error", text: pathResult.error };

    const diffArgs = (rightRevision: string) => [
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      `${stashRef}^1`,
      rightRevision,
      "--",
      pathResult.path
    ];
    let result = await this.runGitDiff(request.repoPath, diffArgs(stashRef));
    if (result.exitCode === 0 && !result.stdout) {
      const untrackedParent = await this.runGit(request.repoPath, ["rev-parse", "--verify", `${stashRef}^3`]);
      if (untrackedParent.exitCode === 0) result = await this.runGitDiff(request.repoPath, diffArgs(`${stashRef}^3`));
    }
    return normalizeDiffResult({ repoPath: request.repoPath, path: pathResult.path, side: "staged" }, result);
  }

  async getFilePreviewVideo(request: GitFilePreviewRequest, signal?: AbortSignal): Promise<VideoFile> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const filePath = validateVideoPath(request.path);
    const open = (file: string) => openVideoFile(file, async (bytes) => {
      const pointer = parseGitLfsPointer(bytes);
      if (!pointer) return null;
      const mediaDir = await this.getLfsMediaDir(request.repoPath);
      if (typeof mediaDir !== "string") throw new Error(mediaDir.error);
      return openLocalLfsVideo(mediaDir, pointer, signal);
    });
    if (request.source.kind === "working") {
      const root = await this.runGit(request.repoPath, ["rev-parse", "--show-toplevel"]);
      if (root.exitCode !== 0) throw new Error("Unable to locate the repository root.");
      return open(await resolvePreviewFile(root.stdout.trim(), filePath));
    }
    const revision = request.source.kind === "commit" ? sanitizeCommitHash(request.source.hash) : { hash: "" };
    if ("error" in revision) throw new Error(revision.error);
    // An empty revision gives cat-file the index specifier :path.
    return exportVideoFile((output) => this.writeCommitFileVersionToPath(request.repoPath, revision.hash, filePath, output), open);
  }

  async getFilePreviewImage(request: GitFilePreviewRequest): Promise<GitImageVersion> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const filePath = validatePreviewPath(request.path);
    if (!isPreviewableImagePath(filePath)) throw new Error("This image format is not supported.");
    let result: ImageReadResult;
    if (request.source.kind === "working") {
      const root = await this.runGit(request.repoPath, ["rev-parse", "--show-toplevel"]);
      if (root.exitCode !== 0) throw new Error("Unable to locate the repository root.");
      const resolved = await resolvePreviewFile(root.stdout.trim(), filePath);
      result = await this.readWorkingImage(root.stdout.trim(), path.relative(root.stdout.trim(), resolved));
    } else if (request.source.kind === "commit") {
      const hash = sanitizeCommitHash(request.source.hash);
      if ("error" in hash) throw new Error(hash.error);
      // Only decoded images are retained; LFS and missing states can change.
      result = await this.immutableReads.read(
        { repoKey: context.repoKey, kind: "preview-image", hash: hash.hash, parts: [filePath] },
        await this.readFingerprint(context),
        async () => {
          const image = await this.readGitImage(request.repoPath, `${hash.hash}:${filePath}`, filePath, false);
          return { value: image, cacheable: image.kind === "image" };
        }
      );
    } else {
      result = await this.readGitImage(request.repoPath, `:${filePath}`, filePath, false);
    }
    if (result.kind !== "image") throw new Error(imageFallbackText([result]));
    return result.version;
  }

  async getFilePreview(request: GitFilePreviewRequest): Promise<GitFilePreview> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);

    const filePath = validateMarkdownPreviewPath(request.path);
    if (request.source.kind === "working") {
      const rootResult = await this.runGit(request.repoPath, ["rev-parse", "--show-toplevel"]);
      if (rootResult.exitCode !== 0) {
        throw new Error(rootResult.stderr.trim() || "Unable to locate the repository root.");
      }
      return { path: request.path, text: await readMarkdownPreviewFile(rootResult.stdout.trim(), filePath) };
    }

    const hashResult = request.source.kind === "commit" ? sanitizeCommitHash(request.source.hash) : null;
    if (hashResult && "error" in hashResult) throw new Error(hashResult.error);
    const readBlob = async (objectName: string): Promise<string> => {
      const result = await this.runGit(request.repoPath, ["cat-file", "blob", objectName]);
      if (result.exitCode !== 0) {
        throw new Error(await this.readFailureMessage(request.repoPath, context, result,
          result.stderr.trim() || "Markdown file is missing from the selected version."));
      }
      return validateMarkdownPreviewText(result.stdout);
    };
    const text = hashResult
      ? await this.immutableReads.read(
        { repoKey: context.repoKey, kind: "preview-text", hash: hashResult.hash, parts: [filePath] },
        await this.readFingerprint(context),
        async () => ({ value: await readBlob(`${hashResult.hash}:${filePath}`), cacheable: true })
      )
      : await readBlob(`:${filePath}`);
    return { path: request.path, text };
  }

  async getCommitHistory(request: GitCommitHistoryRequest): Promise<GitCommitGraphRow[]> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      throw new Error(validation.validationErrors.join(" "));
    }

    const scope = request.scope === "all" ? "all" : "current";
    const order = request.order === "date" ? "date" : "topology";
    const noLazyFetchEnv = scope === "all" ? { ...process.env, GIT_NO_LAZY_FETCH: "1" } : undefined;
    const headResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--verify",
      "HEAD"
    ], undefined, undefined, noLazyFetchEnv);
    if (headResult.exitCode !== 0 && scope === "current") {
      return [];
    }

    if (headResult.exitCode !== 0) {
      const refsResult = await this.runGit(request.repoPath, [
        "for-each-ref",
        "--count=1",
        "--format=%(objectname)",
        "refs/heads",
        "refs/remotes",
        "refs/tags"
      ], undefined, undefined, noLazyFetchEnv);
      if (refsResult.exitCode !== 0) {
        throw new Error(refsResult.stderr.trim() || refsResult.error || "Unable to read repository refs.");
      }
      if (!refsResult.stdout.trim()) {
        return [];
      }
    }

    const limit = sanitizeHistoryLimit(request.limit, 200, 0xFFFFFFFF);
    return this.readCommitHistoryRows(request.repoPath, scope, order, headResult.exitCode === 0, limit, 0, noLazyFetchEnv);
  }

  /**
   * Reads one page of the same listing `getCommitHistory` returns.
   * Every page is checked against the HEAD, ref, and shallow state the caller's
   * first page saw, so appended pages always continue that exact listing.
   */
  async getCommitHistoryPage(request: GitCommitHistoryPageRequest): Promise<GitCommitHistoryPage> {
    let contextResult = await this.resolveReadContext(request.repoPath);
    if ("error" in contextResult) {
      throw new Error(contextResult.error);
    }
    let context = contextResult;

    const scope = request.scope === "all" ? "all" : "current";
    const order = request.order === "date" ? "date" : "topology";
    const noLazyFetchEnv = scope === "all" ? { ...process.env, GIT_NO_LAZY_FETCH: "1" } : undefined;
    const limit = sanitizeHistoryLimit(request.limit, 200, 0xFFFFFFFF);
    const skip = sanitizeHistorySkip(request.skip);
    if ("error" in skip) throw new Error(skip.error);
    if (skip.skip > 0 && request.tipsToken === undefined) {
      throw new Error("Later commit history pages require the first page's tips token.");
    }

    const expected = request.tipsToken === undefined ? null : parseHistoryTipsToken(request.tipsToken);
    if (request.tipsToken !== undefined && !expected) {
      return { rows: [], tipsToken: null, tipsChanged: true };
    }
    const hasRows = (tips: Pick<HistoryTips, "hasHead" | "hasHistoryRefs">) => tips.hasHead || (scope === "all" && tips.hasHistoryRefs);

    let fingerprintUnsupported = this.historyPages.isFingerprintUnsupported(context.repoKey);
    let cachedTips = context.paths && !fingerprintUnsupported ? this.historyPages.getTips(context.repoKey) : undefined;
    let shallowPathHint = cachedTips?.shallowPath
      ?? (context.paths ? path.resolve(context.paths.commonDir, "shallow") : undefined);
    let [fpBeforeResult, repoFingerprint] = await Promise.all([
      context.paths && !fingerprintUnsupported
        ? readHistoryRefStoreFingerprintResult(request.repoPath, context.paths, shallowPathHint)
        : Promise.resolve({ kind: "transient" as const }),
      skip.skip === 0 ? this.readFingerprint(context) : Promise.resolve(null)
    ]);
    if (fpBeforeResult.kind === "repoChanged") {
      // The requested path disappeared or a symlink was retargeted to a different checkout:
      // drop cached context and history entries for this key and revalidate freshly.
      this.readContexts.forget([context.repoKey]);
      this.historyPages.invalidateRepo(context.repoKey);
      this.immutableReads.clearRepo(context.repoKey);
      contextResult = await this.resolveReadContext(request.repoPath);
      if ("error" in contextResult) {
        throw new Error(contextResult.error);
      }
      context = contextResult;
      fingerprintUnsupported = this.historyPages.isFingerprintUnsupported(context.repoKey);
      cachedTips = undefined;
      shallowPathHint = context.paths ? path.resolve(context.paths.commonDir, "shallow") : undefined;
      [fpBeforeResult, repoFingerprint] = await Promise.all([
        context.paths && !fingerprintUnsupported
          ? readHistoryRefStoreFingerprintResult(request.repoPath, context.paths, shallowPathHint)
          : Promise.resolve({ kind: "transient" as const }),
        skip.skip === 0 ? this.readFingerprint(context) : Promise.resolve(null)
      ]);
    }
    if (fpBeforeResult.kind === "unsupported") {
      this.historyPages.markFingerprintUnsupported(context.repoKey);
    }
    const fpBefore = fpBeforeResult.kind === "ok" ? fpBeforeResult.fingerprint : null;

    let before: HistoryTips;
    let beforeShallowPath: string | null = null;
    let beforeFromCache = false;
    let prefetchedRows: GitCommitGraphRow[] | null = null;

    if (cachedTips && fpBefore !== null && fpBefore === cachedTips.refStoreFingerprint) {
      before = cachedTips.tips;
      beforeShallowPath = cachedTips.shallowPath;
      beforeFromCache = true;
    } else if (expected && skip.skip > 0) {
      // Cold append (after a ref change or without a usable fingerprint):
      // overlap the tips check with the commit log read just like baseline.
      const [tips, read] = await Promise.allSettled([
        this.readHistoryTips(request.repoPath, context, noLazyFetchEnv),
        hasRows(expected)
          ? this.readCommitHistoryRows(request.repoPath, scope, order, expected.hasHead, limit, skip.skip, noLazyFetchEnv, context)
          : Promise.resolve([])
      ]);
      if (tips.status === "rejected") throw tips.reason;
      before = tips.value.tips;
      beforeShallowPath = tips.value.shallowPath;
      if (before.token !== request.tipsToken) {
        this.historyPages.invalidateScope(context.repoKey, scope);
        await this.maybeCacheHistoryTips(request.repoPath, context, before, beforeShallowPath, shallowPathHint, fpBefore);
        return { rows: [], tipsToken: before.token, tipsChanged: true };
      }
      if (read.status === "rejected") throw read.reason;
      prefetchedRows = read.value;
    } else {
      const resolved = await this.readHistoryTips(request.repoPath, context, noLazyFetchEnv);
      before = resolved.tips;
      beforeShallowPath = resolved.shallowPath;
    }

    if (expected && before.token !== request.tipsToken) {
      this.historyPages.invalidateScope(context.repoKey, scope);
      if (!beforeFromCache) {
        await this.maybeCacheHistoryTips(request.repoPath, context, before, beforeShallowPath, shallowPathHint, fpBefore);
      }
      return { rows: [], tipsToken: before.token, tipsChanged: true };
    }

    if (!hasRows(before)) {
      this.historyPages.invalidateScope(context.repoKey, scope);
      if (!beforeFromCache) {
        await this.maybeCacheHistoryTips(request.repoPath, context, before, beforeShallowPath, shallowPathHint, fpBefore);
      }
      return { rows: [], tipsToken: before.token, tipsChanged: false, hasVersionTags: before.hasVersionTags };
    }

    if (skip.skip === 0 && beforeFromCache && before.token !== null && repoFingerprint !== null) {
      const cachedFirstPage = this.historyPages.getFirstPage(context.repoKey, scope, before.token, repoFingerprint, limit, order);
      if (cachedFirstPage !== null) {
        // Cached first-page rows were already verified consistent for `before.token`,
        // and `fpBefore` just confirmed the ref store is still in that exact state.
        if (context.paths) this.historyCommitGraph?.noteHistory(request.repoPath, context.paths.commonDir, before.token);
        return { rows: cachedFirstPage, tipsToken: before.token, tipsChanged: false, hasVersionTags: before.hasVersionTags };
      }
    }

    const rows = prefetchedRows ?? await this.readCommitHistoryRows(
      request.repoPath,
      scope,
      order,
      before.hasHead,
      limit,
      skip.skip,
      noLazyFetchEnv,
      context
    );

    const canCompareFingerprint = context.paths !== null
      && fpBefore !== null
      && before.token !== null
      && sameCanonicalPath(beforeShallowPath, shallowPathHint);
    const fpAfterResult = canCompareFingerprint
      ? await readHistoryRefStoreFingerprintResult(request.repoPath, context.paths!, beforeShallowPath!)
      : { kind: "transient" as const };
    if (fpAfterResult.kind === "unsupported") {
      this.historyPages.markFingerprintUnsupported(context.repoKey);
    }
    const fpAfter = fpAfterResult.kind === "ok" ? fpAfterResult.fingerprint : null;

    let consistent = false;
    let afterToken: string | null = null;
    if (fpAfter !== null && fpAfter === fpBefore) {
      consistent = true;
      afterToken = before.token;
      if (!beforeFromCache) {
        this.historyPages.setTips(context.repoKey, {
          refStoreFingerprint: fpAfter,
          shallowPath: beforeShallowPath!,
          tips: { ...before, token: before.token! }
        });
      }
    } else {
      const afterShallowHint = beforeShallowPath ?? shallowPathHint;
      const afterFpBeforeResult = context.paths && !this.historyPages.isFingerprintUnsupported(context.repoKey)
        ? await readHistoryRefStoreFingerprintResult(request.repoPath, context.paths, afterShallowHint)
        : { kind: "transient" as const };
      if (afterFpBeforeResult.kind === "unsupported") {
        this.historyPages.markFingerprintUnsupported(context.repoKey);
      }
      const afterFpBefore = afterFpBeforeResult.kind === "ok" ? afterFpBeforeResult.fingerprint : null;
      const afterResolved = await this.readHistoryTips(request.repoPath, context, noLazyFetchEnv);
      afterToken = afterResolved.tips.token;
      consistent = afterToken !== null && afterToken === before.token;
      await this.maybeCacheHistoryTips(
        request.repoPath,
        context,
        afterResolved.tips,
        afterResolved.shallowPath,
        afterShallowHint,
        afterFpBefore
      );
    }

    if (consistent) {
      if (context.paths && before.token !== null) {
        this.historyCommitGraph?.noteHistory(request.repoPath, context.paths.commonDir, before.token);
      }
      if (skip.skip === 0 && before.token !== null && repoFingerprint !== null) {
        const repoFingerprintAfter = await this.readFingerprint(context);
        if (repoFingerprintAfter === repoFingerprint) {
          this.historyPages.setFirstPage(context.repoKey, scope, before.token, repoFingerprint, limit, rows, order);
        }
      }
      return { rows, tipsToken: before.token, tipsChanged: false, hasVersionTags: before.hasVersionTags };
    }

    // History moved while git log ran. A first page is still one consistent
    // listing, but it cannot anchor later pages.
    this.historyPages.invalidateScope(context.repoKey, scope);
    return expected
      ? { rows: [], tipsToken: afterToken, tipsChanged: true }
      : { rows, tipsToken: null, tipsChanged: false, hasVersionTags: before.hasVersionTags };
  }

  private async maybeCacheHistoryTips(
    repoPath: string,
    context: RepoReadContext,
    tips: HistoryTips,
    shallowPath: string | null,
    shallowPathHint: string | undefined,
    fpBefore: string | null
  ): Promise<void> {
    if (!context.paths || tips.token === null || shallowPath === null || fpBefore === null || !sameCanonicalPath(shallowPath, shallowPathHint)) {
      return;
    }
    const fpAfterResult = await readHistoryRefStoreFingerprintResult(repoPath, context.paths, shallowPath);
    if (fpAfterResult.kind === "unsupported") {
      this.historyPages.markFingerprintUnsupported(context.repoKey);
      return;
    }
    if (fpAfterResult.kind === "ok" && fpAfterResult.fingerprint === fpBefore) {
      this.historyPages.setTips(context.repoKey, {
        refStoreFingerprint: fpAfterResult.fingerprint,
        shallowPath,
        tips: { ...tips, token: tips.token }
      });
    }
  }

  private async readCommitHistoryRows(
    repoPath: string,
    scope: CommitHistoryScope,
    order: CommitHistoryOrder,
    hasHead: boolean,
    limit: number,
    skip: number,
    env: NodeJS.ProcessEnv | undefined,
    context?: RepoReadContext
  ): Promise<GitCommitGraphRow[]> {
    const revisions = scope === "all"
      ? [
        ...(hasHead ? ["HEAD"] : []),
        "--branches",
        "--remotes",
        "--tags"
      ]
      : [];
    const args = [
      "log",
      order === "date" ? "--date-order" : "--topo-order",
      "--parents",
      ...(skip > 0 ? [`--skip=${skip}`] : []),
      `--max-count=${limit}`,
      "--date=iso-strict",
      "--decorate=full",
      "--pretty=format:%x1f%H%x1f%h%x1f%D%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%ar%x1f%P%x1f%cI%x1e",
      ...revisions
    ];
    const failed = (output: ProcessResult) => output.exitCode !== 0 || output.exceededLimit === true
      || (output.terminationReason !== undefined && output.terminationReason !== "exited");
    const commonDir = context?.paths?.commonDir;
    const graph = commonDir && this.historyCommitGraph
      ? await this.historyCommitGraph.readEnv(commonDir, env)
      : { env, usesGraph: false };
    let result = await this.runGit(repoPath, args, undefined, undefined, graph.env);
    if (graph.usesGraph && commonDir && this.historyCommitGraph) {
      const exitedWithError = result.exitCode !== 0 && !result.exceededLimit
        && (result.terminationReason ?? "exited") === "exited";
      if (exitedWithError) {
        // The sidecar passed its checksum, but Git still failed while using
        // it. Retry once without it and drop it if that succeeds. Timeouts,
        // cancellation, and output limits say nothing about the graph.
        const retry = await this.runGit(repoPath, args, undefined, undefined, env);
        if (!failed(retry)) {
          await this.historyCommitGraph.discard(commonDir);
          result = retry;
        }
      } else if (!failed(result) && MALFORMED_COMMIT_GRAPH_WARNING.test(result.stderr)) {
        // Git reported a malformed graph and read without it; the rows are fine.
        await this.historyCommitGraph.discard(commonDir);
      }
    }

    if (failed(result)) {
      const fallback = result.stderr.trim() || result.error || "Unable to read commit history.";
      throw new Error(context ? await this.readFailureMessage(repoPath, context, result, fallback) : fallback);
    }

    return parseCommitHistory(result.stdout);
  }

  /**
   * Fingerprints everything that determines a history listing: HEAD (both its
   * commit and the branch it names), every ref (walk tips and decorations),
   * and the shallow boundary. The token is null when any part is unreadable.
   */
  private async readHistoryTips(
    repoPath: string,
    context: RepoReadContext,
    env: NodeJS.ProcessEnv | undefined
  ): Promise<{ tips: HistoryTips; shallowPath: string | null }> {
    const refsHash = createHash("sha256");
    let pendingLine = "";
    let hasHistoryRefs = false;
    let hasVersionTags = false;
    const inspectRefs = (text: string): void => {
      refsHash.update(text);
      if (hasHistoryRefs && hasVersionTags) return;
      const pendingText = pendingLine + text;
      // Skip the split for the many branch refs that can precede the tags.
      if (hasHistoryRefs && !pendingText.includes("refs/tags/")) {
        pendingLine = pendingText.slice(pendingText.lastIndexOf("\n") + 1);
        return;
      }
      const lines = pendingText.split("\n");
      pendingLine = lines.pop() ?? "";
      hasHistoryRefs ||= lines.some(isHistoryTipRefLine);
      hasVersionTags ||= lines.some(isVersionTagRefLine);
    };
    const [headResult, refsResult] = await runEffect(Effect.all([
      this.runGitEffect(repoPath, ["rev-parse", "--path-format=absolute", "--git-path", "shallow", "--verify", "-q", "HEAD"], undefined, undefined, env),
      // Ref names cannot contain spaces. Stream the listing so repositories
      // with very many refs cannot hit the captured-output limit.
      runProcessEffect(this.runner, "git", [
        "-C",
        repoPath,
        "for-each-ref",
        "--format=%(refname) %(objectname) %(HEAD)"
      ], {
        ...(env ? { env } : {}),
        streamStdout: true,
        onOutput: (output) => {
          if (output.stream === "stdout") inspectRefs(output.text);
        }
      })
    ], { concurrency: "unbounded" }));
    hasHistoryRefs ||= isHistoryTipRefLine(pendingLine);
    hasVersionTags ||= isVersionTagRefLine(pendingLine);

    const refsComplete = refsResult.exitCode === 0 && (refsResult.terminationReason ?? "exited") === "exited";
    if (!refsComplete && refsResult.exitCode !== 0) {
      const validationError = await this.revalidateAfterReadFailure(repoPath, context, refsResult);
      if (validationError) throw new Error(validationError);
    }

    const [rawShallowPath = "", headLine = ""] = headResult.stdout.split(/\r?\n/);
    const headExitedCleanly = (headResult.terminationReason ?? "exited") === "exited"
      && !headResult.error
      && !headResult.exceededLimit;
    const hasHead = headExitedCleanly && headResult.exitCode === 0 && /^[0-9a-f]{40,64}$/i.test(headLine.trim());
    // Legitimate unborn HEAD exits cleanly with code 1; interrupted/timed-out or
    // fatal rev-parse outcomes must not produce a cacheable tips token.
    const headComplete = headExitedCleanly && (hasHead || headResult.exitCode === 1);
    const resolvedShallowPath = rawShallowPath.trim() ? path.resolve(repoPath, rawShallowPath.trim()) : null;
    const shallow = headComplete && resolvedShallowPath ? await readOptionalFile(resolvedShallowPath) : null;
    const token = headComplete && refsComplete && shallow !== null
      ? formatHistoryTipsToken(hasHead, hasHistoryRefs, createHash("sha256")
        .update(`head ${hasHead ? headLine.trim() : "-"}\0`)
        .update(`shallow ${createHash("sha256").update(shallow).digest("hex")}\0`)
        .update(`refs ${refsHash.digest("hex")}`)
        .digest("hex"))
      : null;
    return {
      tips: { token, hasHead, hasHistoryRefs, hasVersionTags },
      shallowPath: resolvedShallowPath
    };
  }

  async getCommitDetails(request: GitCommitDetailsRequest): Promise<GitCommitDetails> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      throw new Error(context.error);
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      throw new Error(hashResult.error);
    }

    return this.readCommitDetails(request.repoPath, context, hashResult.hash);
  }

  private async readCommitDetails(repoPath: string, context: RepoReadContext, hash: string): Promise<GitCommitDetails> {
    return this.immutableReads.read({ repoKey: context.repoKey, kind: "commit-details", hash }, await this.readFingerprint(context), async () => {
      const [metadataResult, filesResult] = await Promise.all([
        this.runGit(repoPath, [
          "show",
          "-s",
          "--date=iso-strict",
          "--decorate=full",
          "--pretty=format:%H%x1f%h%x1f%D%x1f%s%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%P%x1e%b",
          hash
        ]),
        this.runGit(repoPath, [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--raw",
          "--numstat",
          "-r",
          "-z",
          "--find-renames",
          "--find-copies",
          hash
        ])
      ]);

      if (metadataResult.exitCode !== 0) {
        throw new Error(await this.readFailureMessage(repoPath, context, metadataResult,
          metadataResult.stderr.trim() || metadataResult.error || "Unable to read commit details."));
      }
      if (filesResult.exitCode !== 0) {
        throw new Error(await this.readFailureMessage(repoPath, context, filesResult,
          filesResult.stderr.trim() || filesResult.error || "Unable to read changed files."));
      }

      return {
        value: {
          ...parseCommitDetails(metadataResult.stdout),
          files: parseCommitFiles(filesResult.stdout)
        },
        cacheable: true
      };
    });
  }

  async getCommitFileDiff(request: GitCommitFileDiffRequest): Promise<GitFileDiff> {
    const failure = (text: string, filePath = request.path): GitFileDiff => ({ path: filePath, side: "unstaged", kind: "error", text });
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      return failure(context.error);
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      return failure(hashResult.error);
    }

    let filePath = request.path;
    let originalPath = request.originalPath;
    if (request.fallbackToFirstFile) {
      // Shares the in-flight or cached details read for the same commit.
      let details: GitCommitDetails;
      try {
        details = await this.readCommitDetails(request.repoPath, context, hashResult.hash);
      } catch (error) {
        return failure(error instanceof Error ? error.message : "Unable to read changed files.");
      }
      const file = preferredCommitFile(details.files, request.path);
      if (!file) return { path: "", side: "unstaged", kind: "empty", text: "This commit has no changed files." };
      filePath = file.path;
      originalPath = file.originalPath;
    }

    const pathResult = sanitizeSingleRepoPath(filePath);
    if ("error" in pathResult) {
      return failure(pathResult.error, filePath);
    }
    const originalPathResult = originalPath && originalPath !== pathResult.path ? sanitizeSingleRepoPath(originalPath) : null;
    if (originalPathResult && "error" in originalPathResult) {
      return failure(originalPathResult.error, pathResult.path);
    }
    const previousPath = originalPathResult?.path;

    return this.immutableReads.read({
      repoKey: context.repoKey,
      kind: "commit-file-diff",
      hash: hashResult.hash,
      parts: [pathResult.path, previousPath ?? "", this.runner.runBinary ? "images" : "text"]
    }, await this.readFingerprint(context), () => this.loadCommitFileDiff(request.repoPath, context, hashResult.hash, pathResult.path, previousPath));
  }

  private async loadCommitFileDiff(
    repoPath: string,
    context: RepoReadContext,
    hash: string,
    filePath: string,
    originalPath: string | undefined
  ): Promise<ImmutableLoadResult<GitFileDiff>> {
    // Rename and copy detection only pairs paths inside the pathspec, so the
    // original path must be included or a renamed file shows as an addition.
    const diffResult = await this.runGitDiff(repoPath, [
      "show",
      "--format=",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--find-copies",
      hash,
      "--",
      filePath,
      ...(originalPath ? [originalPath] : [])
    ]);
    const result = originalPath && diffResult.exitCode === 0
      ? { ...diffResult, stdout: selectPatchSectionsForPath(diffResult.stdout, filePath) }
      : diffResult;

    const normalized = normalizeDiffResult({ repoPath, path: filePath, side: "unstaged" }, result);
    if (normalized.kind === "error") {
      return {
        value: { ...normalized, text: await this.readFailureMessage(repoPath, context, result, normalized.text) },
        cacheable: false
      };
    }
    if ((normalized.kind === "binary" || (normalized.kind === "text" && isGitLfsPointerDiff(normalized.text))) && isPreviewableRasterImagePath(filePath) && this.runner.runBinary) {
      return this.getCommitImageDiff(repoPath, hash, filePath, originalPath, result.stdout);
    }
    return { value: normalized, cacheable: true };
  }

  async resetFilesToCommit(request: GitCommitFileResetRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      return this.createOperationFailure(request.repoPath, hashResult.error);
    }

    const pathsResult = sanitizeRepoPaths(request.paths);
    if ("error" in pathsResult) {
      return this.createOperationFailure(request.repoPath, pathsResult.error);
    }

    return this.runGitOperation(request.repoPath, [
      "--literal-pathspecs",
      "restore",
      "--worktree",
      `--source=${hashResult.hash}`,
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ], pathsResult.paths);
  }

  async stageFiles(request: GitPathRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const requestedPaths = uniqueRepoFilePaths(request.paths);
    if (requestedPaths.length === 0) {
      return this.createOperationFailure(request.repoPath, "Select at least one file to stage.");
    }

    return this.stagePaths(request.repoPath, requestedPaths);
  }

  /**
   * Stages `paths` into the index named by `env.GIT_INDEX_FILE`, or the real
   * index. The plan reads the real index, so a private index must start as a
   * copy of it. Staging runs every clean filter (Git LFS hashes and copies
   * each file), which can take minutes for large assets, so it has no
   * per-command timeout; the repository operation's signal still cancels it.
   */
  private async stagePaths(repoPath: string, paths: string[], env?: NodeJS.ProcessEnv): Promise<GitOperationResult> {
    const plan = await this.planStage(repoPath, paths);
    if (plan.paths.length === 0) {
      return this.createOperationFailure(repoPath, "Internal submodule changes must be staged from the submodule repository.");
    }
    const options = { timeoutMs: 0, ...(env ? { env } : {}) };
    if (plan.method === "update-index") {
      const result = await this.runGitOperation(repoPath, [
        "update-index",
        "--add",
        "--remove",
        "-z",
        "--stdin"
      ], plan.paths, undefined, options);
      // update-index dies before writing the index when it cannot process a
      // path (for example a file/directory replacement), so `git add` can
      // still produce the authoritative result and message. Paths that fail
      // Git's path verification are skipped with "Ignoring path" instead, and
      // the index is written. The planner routes those names to `git add`.
      // If one slips through, the other paths stay staged, and rerunning
      // `git add` reports its refusal as an error instead of a silent success.
      if ((result.exitCode === 0 && !/^Ignoring path /mu.test(result.stderr)) || isGitIndexLockError(result.stderr)) return result;
    }
    return this.runGitOperation(repoPath, [
      "--literal-pathspecs",
      "add",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ], plan.paths, undefined, options);
  }

  /**
   * Chooses how to stage `paths`. Submodules whose only changes are inside
   * the submodule are dropped, as before. Small selections always use `git
   * add`, which is cheapest when there are few pathspecs to match. Bulk
   * selections use `update-index` only when it is equivalent to
   * `git --literal-pathspecs add` for every path: merged tracked files
   * (including deletions) without skip-worktree or assume-unchanged flags or
   * untracked content beneath them, and untracked files that Git lists as
   * addable, outside a sparse checkout and with case-sensitive path
   * matching. Everything else goes through `git add`, including unmerged
   * paths, whose modes `git add` takes from the stage-2 entry.
   *
   * One accepted difference: for tracked files under an ignored directory,
   * `git add` stages the change but still exits 1 with "The following paths
   * are ignored", while update-index exits 0. The index is the same.
   *
   * The plan reflects the worktree when it was read. If a selected tracked
   * file becomes a non-empty directory before update-index runs, the
   * deletion is staged without the new contents, which stay untracked and
   * appear on the next refresh. Nothing is lost, and the selection itself
   * already came from an older status snapshot; the previous status-then-add
   * sequence had the same kind of window.
   */
  private async planStage(repoPath: string, paths: string[]): Promise<{ method: "update-index" | "add"; paths: string[] }> {
    const allPlain = paths.every((filePath) => isPlainStagePath(filePath));
    const plainPaths = allPlain ? paths : paths.filter((filePath) => isPlainStagePath(filePath));
    const bulk = allPlain && paths.length >= STAGE_UPDATE_INDEX_MIN_PATHS;
    const [entries, listing, config] = await Promise.all([
      this.readStageListing(repoPath, plainPaths.length <= STAGE_PATHSPEC_READ_LIMIT ? plainPaths : [], plainPaths, ["--stage", "-v"], createStageIndexParser),
      bulk
        ? this.readStageListing(repoPath, stageWalkPathspecs(plainPaths, STAGE_PATHSPEC_READ_LIMIT), plainPaths, ["-t", "--others", "--killed", "--exclude-standard"], createStageWorktreeParser)
        : null,
      bulk ? this.readStageConfig(repoPath) : null
    ]);
    if (!entries) {
      // Index flags are unavailable; keep the original repository-wide check.
      const statuses = await this.getStatusFiles(repoPath, paths);
      return { method: "add", paths: paths.filter((_path, index) => statuses[index]?.submodule?.canStage !== false) };
    }

    let stagePaths = paths;
    // Only plain paths can name an index entry: the index stores normalized
    // paths that pass verify_path, so other paths are never gitlinks, and the
    // old exact-path status lookup never filtered them either.
    const gitlinks = plainPaths.filter((filePath) => entries.get(filePath)?.gitlink);
    if (gitlinks.length > 0) {
      const statuses = await this.getStatusFiles(repoPath, gitlinks);
      const internalOnly = new Set(gitlinks.filter((_path, index) => statuses[index]?.submodule?.canStage === false));
      stagePaths = paths.filter((filePath) => !internalOnly.has(filePath));
    }
    const add = { method: "add" as const, paths: stagePaths };
    // `git add` refuses paths outside the sparse-checkout definition, tracked
    // or not, whatever their skip-worktree bit says. With core.ignoreStat,
    // `git add` marks every selected entry assume-unchanged, while
    // update-index marks only the entries it rewrites. Staging an attributes
    // file can change the filters for the other selected paths, and when the
    // file is deleted Git falls back to the index copy, so update-index's
    // in-order processing can apply rules `git add` would not.
    if (!listing || !config || config.sparseCheckout || config.ignoreStat || stagePaths.length === 0) return add;
    if (stagePaths.some(isGitAttributesPath)) return add;

    for (const filePath of stagePaths) {
      const entry = entries.get(filePath);
      if (listing.shadowed.has(filePath)) return add;
      if (entry ? entry.gitlink || !entry.plain : !listing.addable.has(filePath) || config.ignoreCase) {
        // Flagged or gitlink entries; ignored, missing, or nested-repository
        // untracked paths. With core.ignorecase, `git add` folds new paths to
        // the case of existing index entries, which update-index does not.
        return add;
      }
    }
    return { method: "update-index", paths: stagePaths };
  }

  /** Reads the config that limits update-index staging. Null when it cannot be read. */
  private async readStageConfig(repoPath: string): Promise<{ sparseCheckout: boolean; ignoreCase: boolean; ignoreStat: boolean } | null> {
    const result = await this.runGit(repoPath, ["config", "-z", "--bool", "--get-regexp", "^core\\.(sparsecheckout|ignorecase|ignorestat)$"]);
    // Exit 1 means no key is set; all default to false.
    if (result.exitCode === 1 && !result.stdout) return { sparseCheckout: false, ignoreCase: false, ignoreStat: false };
    if (result.exitCode !== 0 || result.error) return null;
    const values = new Map<string, string>();
    for (const record of result.stdout.split("\0")) {
      const newline = record.indexOf("\n");
      // The last value wins, as in Git.
      if (newline > 0) values.set(record.slice(0, newline).toLowerCase(), record.slice(newline + 1));
    }
    const flag = (key: string): boolean | null => {
      const value = values.get(key);
      return value === undefined || value === "false" ? false : value === "true" ? true : null;
    };
    const sparseCheckout = flag("core.sparsecheckout");
    const ignoreCase = flag("core.ignorecase");
    const ignoreStat = flag("core.ignorestat");
    return sparseCheckout === null || ignoreCase === null || ignoreStat === null ? null : { sparseCheckout, ignoreCase, ignoreStat };
  }

  /**
   * Streams an `ls-files` listing filtered to `requested`. `pathspecs` limits
   * what Git reads; an empty list reads the whole repository once, which is
   * cheaper than matching every entry against thousands of pathspecs.
   * Returns null on failure.
   */
  private async readStageListing<T>(
    repoPath: string,
    pathspecs: string[],
    requested: string[],
    args: string[],
    createParser: (requested: ReadonlySet<string>) => { push(text: string): void; finish(): T }
  ): Promise<T | null> {
    const parser = createParser(new Set(requested));
    if (requested.length === 0) return parser.finish();
    const batches = chunkGitStatusPaths(pathspecs);
    return this.streamGitListing(repoPath, [
      "--literal-pathspecs",
      "ls-files",
      "-z",
      ...args,
      ...(batches.length === 1 ? ["--", ...batches[0]!] : [])
    ], parser);
  }

  /** Streams a read-only Git listing of any size into `parser`. Returns null on failure. */
  private async streamGitListing<T>(
    repoPath: string,
    args: string[],
    parser: { push(text: string): void; finish(): T }
  ): Promise<T | null> {
    let streamed = false;
    const result = await this.runner.run("git", ["-C", repoPath, "--no-optional-locks", ...args], {
      streamStdout: true,
      onOutput: ({ stream, text }) => {
        if (stream !== "stdout") return;
        streamed = true;
        parser.push(text);
      }
    });
    if (result.error || result.exitCode !== 0 || (result.terminationReason ?? "exited") !== "exited") return null;
    if (!streamed && result.stdout) parser.push(result.stdout);
    return parser.finish();
  }

  async unstageFiles(request: GitPathRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const paths = uniqueRepoFilePaths(request.paths);
    if (paths.length === 0) {
      return this.createOperationFailure(request.repoPath, "Select at least one file to unstage.");
    }

    const headResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--verify",
      "HEAD"
    ]);
    const args = headResult.exitCode === 0
      ? [
        "restore",
        "--staged",
        "--pathspec-from-file=-",
        "--pathspec-file-nul"
      ]
      : [
        "rm",
        "--cached",
        "-r",
        "--pathspec-from-file=-",
        "--pathspec-file-nul"
      ];

    const bulk = paths.length >= UNSTAGE_UPDATE_INDEX_MIN_PATHS;
    const remaining = bulk && headResult.exitCode === 0
      ? await this.unstageAllButOne(request.repoPath, paths, headResult.stdout.trim())
      : paths;
    // Matching thousands of pathspecs can take minutes on a large index, so
    // bulk selections have no per-command timeout. The repository operation's
    // signal still cancels them.
    return this.runGitOperation(request.repoPath, ["--literal-pathspecs", ...args], remaining, undefined,
      bulk ? { timeoutMs: 0 } : undefined);
  }

  /**
   * Speeds up a bulk unstage and returns the paths `git restore --staged` must
   * still handle: one path when the others are done, or all of them when the
   * fast write does not apply or anything is in doubt. `git restore` matches
   * every index and tree entry against every pathspec, which grows with
   * repository size times selection size; `git update-index --index-info`
   * looks each path up directly.
   *
   * The closing `git restore` reports errors and runs the hooks, once, after
   * everything is unstaged, so hooks are off here. (Only Git 2.54 cannot turn
   * off a post-index-change hook set in config, so it runs that hook once
   * more.) update-index reads the
   * index again under its lock and touches only the selected paths, so a file
   * another program stages after the listing stays staged. If HEAD moved,
   * `git restore` repeats every path with the new HEAD.
   */
  private async unstageAllButOne(repoPath: string, paths: string[], head: string): Promise<string[]> {
    if (!paths.every((filePath) => isPlainStagePath(filePath))) return paths;
    const position = ["rev-parse", "--show-prefix", "HEAD"];
    const [start, config, entries, records] = await Promise.all([
      this.runGit(repoPath, position),
      this.readStageConfig(repoPath),
      this.readStageListing(repoPath, [], paths, ["--stage", "-v"], createStageIndexParser),
      this.streamGitListing(repoPath, ["diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames", head, "--"], createUnstageParser(new Set(paths)))
    ]);
    // The prefix is empty at the worktree root. Elsewhere pathspecs are
    // relative, but --index-info paths are not. With core.ignoreStat,
    // update-index would mark the entries it writes assume-unchanged.
    if (!/^\r?\n[0-9a-f]+\r?\n$/u.test(start.stdout) || start.stdout.trim() !== head) return paths;
    if (!config || config.sparseCheckout || config.ignoreStat || !entries || !records) return paths;
    // Skip-worktree and assume-unchanged entries need `git restore`.
    if ([...entries.values()].some((entry) => !entry.plain)) return paths;

    const last = paths.at(-1)!;
    records.delete(last);
    const result = await this.runGitOperation(repoPath, [
      "-c",
      `core.hooksPath=${devNull}`,
      "-c",
      "hook.post-index-change.enabled=false",
      "update-index",
      "-z",
      "--index-info"
    ], undefined, [...records.values()].join(""), { timeoutMs: 0 });
    // update-index writes nothing when it fails, and warns about a path it skips.
    if (result.exitCode !== 0 || result.stderr) return paths;
    const end = await this.runGit(repoPath, position);
    return end.stdout === start.stdout ? [last] : paths;
  }

  async stageHunk(request: GitHunkRequest): Promise<GitOperationResult> {
    const validation = await this.validateHunkRequest(request, "unstaged");
    if ("error" in validation) {
      return this.createOperationFailure(request.repoPath, validation.error);
    }

    return this.runGitOperation(request.repoPath, [
      "apply",
      "--cached",
      "--whitespace=nowarn",
      "-"
    ], undefined, validation.patch);
  }

  async discardHunk(request: GitHunkRequest): Promise<GitOperationResult> {
    if (request.side !== "unstaged") {
      return this.createOperationFailure(request.repoPath, "Only unstaged hunks can be reverted.");
    }
    const validation = await this.validateHunkRequest(request, "unstaged");
    if ("error" in validation) {
      return this.createOperationFailure(request.repoPath, validation.error);
    }

    return this.runGitOperation(request.repoPath, [
      "apply",
      "--reverse",
      "--whitespace=nowarn",
      "-"
    ], undefined, validation.patch);
  }

  async unstageHunk(request: GitHunkRequest): Promise<GitOperationResult> {
    const validation = await this.validateHunkRequest(request, "staged");
    if ("error" in validation) {
      return this.createOperationFailure(request.repoPath, validation.error);
    }

    return this.runGitOperation(request.repoPath, [
      "apply",
      "--cached",
      "--reverse",
      "--whitespace=nowarn",
      "-"
    ], undefined, validation.patch);
  }

  async commitChanges(request: GitCommitRequest): Promise<GitOperationResult> {
    const error = await this.validateCommitRequest(request);
    return error === null ? this.commitIndex(request) : this.createOperationFailure(request.repoPath, error);
  }

  /** Returns why the request cannot run, or null. */
  private async validateCommitRequest(request: GitCommitRequest): Promise<string | null> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return validation.validationErrors.join(" ");
    return request.message.trim() ? null : "Enter a commit message.";
  }

  /** Like `validateCommitRequest`, but also refuses a repeated commit early, before the network is asked. */
  private async validateRemoteCommitRequest(request: GitCommitRequest): Promise<string | null> {
    const error = await this.validateCommitRequest(request);
    if (error !== null || request.expectedTargetId === undefined) return error;
    return getCommitTargetId(await this.readCommitTarget(request.repoPath)) === request.expectedTargetId ? null : COMMIT_TARGET_CHANGED_MESSAGE;
  }

  /** Reads what a commit would use. Returns null when Git cannot read HEAD. */
  private async readCommitTarget(repoPath: string): Promise<CommitTarget | null> {
    const [branch, headOid, tree] = await Promise.all([
      this.runGit(repoPath, ["symbolic-ref", "--quiet", "HEAD"]),
      readHeadOid(this.runner, repoPath),
      this.runGit(repoPath, ["write-tree"])
    ]);
    // Exit code 1 means a detached HEAD.
    if ((branch.exitCode !== 0 && branch.exitCode !== 1) || headOid === undefined) return null;
    return { branchRef: branch.stdout.trim(), headOid, tree: tree.exitCode === 0 ? tree.stdout.trim() : null };
  }

  /**
   * Commits the real index, or a private one. Git can create the commit and still fail or be stopped, for example in
   * a slow post-commit hook, so HEAD decides whether a commit exists. See `GitOperationResult.interruptedCommit`.
   */
  private async commitIndex(
    request: GitCommitRequest,
    privateIndex?: { env: NodeJS.ProcessEnv; headOid: string | null; tree: string }
  ): Promise<GitOperationResult> {
    const target = privateIndex ?? await this.readCommitTarget(request.repoPath);
    if (!target) {
      return this.createOperationFailure(request.repoPath, isOperationInterrupted()
        ? "The operation was stopped before the commit. No commit was created."
        : "Unable to read the current commit. No commit was created.");
    }
    // Read before the commit, so that a retry repeats what was staged then and nothing that was staged later.
    const commitTargetId = "branchRef" in target ? getCommitTargetId(target) : null;
    if (request.expectedTargetId !== undefined && commitTargetId !== request.expectedTargetId) {
      return this.createOperationFailure(request.repoPath, COMMIT_TARGET_CHANGED_MESSAGE);
    }
    const commit = await this.runGit(request.repoPath, [
      "commit",
      "--file=-"
    ], undefined, `${request.message.trimEnd()}\n`, privateIndex?.env, LOCAL_OPERATION_TIMEOUT_MS);
    const result = this.createGitOperationResult(request.repoPath, commit);
    if (result.exitCode === 0) return result;

    const outcome = await readCommitOutcome(this.runner, request.repoPath, {
      previousHeadOid: target.headOid,
      tree: target.tree,
      message: request.message
    }, commit);
    if (outcome.state === "created") {
      const { errorKind: _errorKind, ...created } = result;
      return {
        ...created,
        exitCode: 0,
        stderr: joinMessages(result.stderr, "The commit was created, but Git did not finish normally. A hook that runs after the commit may be incomplete."),
        interruptedCommit: "created"
      };
    }
    if (outcome.state === "unknown") {
      return {
        ...result,
        stderr: joinMessages(result.stderr, "Githead could not tell whether the commit was created. Check History before you commit again."),
        interruptedCommit: "unknown"
      };
    }

    if (result.errorKind === "missing-author-identity" || isMissingAuthorIdentityError(result)) {
      return {
        ...result,
        errorKind: "missing-author-identity",
        ...(commitTargetId ? { commitTargetId } : {})
      };
    }

    return result;
  }

  /** Checks the upstream before the user commits. See {@link EarlyRemoteCheck}. */
  prepareRemoteCheck(repoPath: string, leaseDurationMs: number): Promise<void> {
    return this.earlyRemoteCheck.run(repoPath, remoteCheckLeaseKey(repoPath), leaseDurationMs);
  }

  private async checkRemoteBeforeCommit(
    repoPath: string,
    onOutput: GitOutputHandler | undefined,
    requireRemoteUpstream: boolean,
    leaseDurationMs: number
  ): Promise<CommitRemotePreflightResult> {
    const runId = randomUUID();
    const branchResult = await this.runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    const branchName = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "";
    const readyWithoutUpstream: CommitRemotePreflightReady = {
      ready: true, runId, branchName: branchName || null, ahead: null, behind: null, stdout: "", reusedLease: false
    };
    if (!branchName) {
      return requireRemoteUpstream
        ? createCommitRemotePreflightFailure("preflight-failed", "Check out a branch before committing and pushing.")
        : readyWithoutUpstream;
    }

    const [upstreamResult, fetchRemoteResult, mergeRefResult] = await Promise.all([
      this.runGit(repoPath, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]),
      this.runGit(repoPath, ["config", "--get", `branch.${branchName}.remote`]),
      this.runGit(repoPath, ["config", "--get", `branch.${branchName}.merge`])
    ]);
    const upstreamName = upstreamResult.exitCode === 0 ? upstreamResult.stdout.trim() : "";
    if (!upstreamName) {
      return requireRemoteUpstream
        ? createCommitRemotePreflightFailure(
          "preflight-failed",
          "Publish this branch before committing and pushing staged changes.",
          { branchName }
        )
        : readyWithoutUpstream;
    }

    const fetchRemote = fetchRemoteResult.exitCode === 0 ? fetchRemoteResult.stdout.trim() : "";
    const mergeRef = mergeRefResult.exitCode === 0 ? mergeRefResult.stdout.trim() : "";
    if (!fetchRemote || fetchRemote === "." || !mergeRef) {
      return requireRemoteUpstream
        ? createCommitRemotePreflightFailure(
          "preflight-failed",
          "The current branch does not track a remote branch. Set a remote upstream before committing and pushing.",
          { branchName }
        )
        : readyWithoutUpstream;
    }
    const [validatedFetchRemote, upstreamOidResult] = await Promise.all([
      this.validateRemoteName(repoPath, fetchRemote),
      this.runGit(repoPath, ["rev-parse", "--verify", "@{upstream}"])
    ]);
    if ("error" in validatedFetchRemote) {
      return createCommitRemotePreflightFailure("preflight-failed", validatedFetchRemote.error, { branchName });
    }

    let upstreamOid = upstreamOidResult.exitCode === 0 ? upstreamOidResult.stdout.trim() : "";
    if (!upstreamOid) {
      return createCommitRemotePreflightFailure(
        "preflight-failed",
        processFailureMessage(upstreamOidResult, "Unable to resolve the current upstream. No commit was created."),
        { branchName }
      );
    }

    const leaseKey = remoteCheckLeaseKey(repoPath);
    const lease = this.remoteCheckLeases.get(leaseKey);
    const now = Date.now();
    const canReuseLease = leaseDurationMs > 0
      && lease !== undefined
      && lease.checkedAt <= now
      && now - lease.checkedAt <= leaseDurationMs
      && lease.branchName === branchName
      && lease.upstreamName === upstreamName
      && lease.remoteName === validatedFetchRemote.remoteName
      && lease.upstreamOid === upstreamOid;
    let fetchStdout = "";
    let warning: string | undefined;
    const unreachableWarning = `Githead could not check ${validatedFetchRemote.remoteName} for new commits. It compared with the last fetched ${upstreamName} instead.`;

    if (canReuseLease) {
      onOutput?.(this.createOutputEvent(runId, "commit-remote-check", "system", "Using a recent remote check before creating a commit.\n"));
    } else if (!requireRemoteUpstream
      && this.earlyRemoteCheck.timedOutRecently(leaseKey, branchName, upstreamName, validatedFetchRemote.remoteName, leaseDurationMs)) {
      warning = unreachableWarning;
      onOutput?.(this.createOutputEvent(runId, "commit-remote-check", "system", `${warning}\n`));
    } else {
      onOutput?.(this.createOutputEvent(runId, "commit-remote-check", "system", "Checking the remote before creating a commit.\n"));
      const timeoutMs = requireRemoteUpstream ? NETWORK_OPERATION_TIMEOUT_MS : COMMIT_REMOTE_CHECK_TIMEOUT_MS;
      const runFetch = (args: string[]) =>
        this.runNamedActionCommand(repoPath, "commit-remote-check:fetch", runId, args, onOutput, timeoutMs);
      // Only the tracked branch matters here. Other branches, tags, and submodules wait for an ordinary fetch.
      const fetchResult = await runFetch([
        "fetch", "--no-tags", "--no-recurse-submodules", "--no-auto-gc", validatedFetchRemote.remoteName, mergeRef
      ]);
      if (fetchResult.exitCode !== 0) {
        this.remoteCheckLeases.delete(leaseKey);
        let aborted = fetchResult.terminationReason === "aborted";
        if (!aborted && isMissingRemoteRefError(fetchResult)) {
          // The branch was deleted on the remote. An ordinary fetch applies the user's prune policy to the stale ref.
          const pruneResult = await runFetch(await gitSyncArgs(this.runner, repoPath, "fetch", undefined, validatedFetchRemote.remoteName));
          aborted = pruneResult.terminationReason === "aborted";
          if (!aborted) {
            return requireRemoteUpstream
              ? createCommitRemotePreflightFailure(
                "preflight-failed",
                "The upstream branch no longer exists on the remote. Publish this branch before committing and pushing. No commit was created.",
                { branchName }
              )
              : readyWithoutUpstream;
          }
        }
        if (requireRemoteUpstream || aborted) {
          return createCommitRemotePreflightFailure(
            "fetch-failed",
            processFailureMessage(fetchResult, "Unable to fetch the upstream branch. No commit was created."),
            { branchName, stdout: fetchResult.stdout }
          );
        }
        warning = unreachableWarning;
        onOutput?.(this.createOutputEvent(runId, "commit-remote-check", "system", `${warning}\n`));
      }
      fetchStdout = fetchResult.stdout;
      const fetchedUpstreamOidResult = await this.runGit(repoPath, ["rev-parse", "--verify", "@{upstream}"]);
      upstreamOid = fetchedUpstreamOidResult.exitCode === 0 ? fetchedUpstreamOidResult.stdout.trim() : "";
      if (!upstreamOid) {
        this.remoteCheckLeases.delete(leaseKey);
        return createCommitRemotePreflightFailure(
          "preflight-failed",
          processFailureMessage(fetchedUpstreamOidResult, "Unable to resolve the fetched upstream. No commit was created."),
          { branchName, stdout: fetchStdout }
        );
      }
      if (!warning) {
        this.remoteCheckLeases.set(leaseKey, {
          branchName,
          upstreamName,
          remoteName: validatedFetchRemote.remoteName,
          upstreamOid,
          checkedAt: Date.now()
        });
      }
    }

    const countsResult = await this.runGit(repoPath, [
      "rev-list",
      "--left-right",
      "--count",
      "HEAD...@{upstream}"
    ]);
    const counts = countsResult.exitCode === 0 ? parseLeftRightCounts(countsResult.stdout) : null;
    if (!counts) {
      return createCommitRemotePreflightFailure(
        "preflight-failed",
        processFailureMessage(countsResult, "Unable to compare the current branch with its upstream. No commit was created."),
        { branchName, stdout: fetchStdout }
      );
    }
    if (counts.behind > 0) {
      const outcome = counts.ahead > 0 ? "diverged" : "remote-ahead";
      const detail = counts.ahead > 0
        ? `The local and remote branches have diverged: ${counts.ahead} local ${pluralizeCommit(counts.ahead)} and ${counts.behind} remote ${pluralizeCommit(counts.behind)}.`
        : `The remote branch has ${counts.behind} new ${pluralizeCommit(counts.behind)}.`;
      return createCommitRemotePreflightFailure(
        outcome,
        `${detail} Pull or rebase before committing. No commit was created.`,
        { branchName, ahead: counts.ahead, behind: counts.behind, stdout: fetchStdout }
      );
    }

    return {
      ready: true,
      runId,
      branchName,
      ahead: counts.ahead,
      behind: counts.behind,
      stdout: fetchStdout,
      reusedLease: canReuseLease,
      ...(warning ? { warning } : {})
    };
  }

  async commitWithRemoteCheck(
    request: GitCommitRequest,
    onOutput?: GitOutputHandler,
    leaseDurationMs = 0
  ): Promise<GitCommitWithRemoteCheckResult> {
    const error = await this.validateRemoteCommitRequest(request);
    if (error !== null) return createCommitWithRemoteCheckFailure(request.repoPath, "preflight-failed", error);

    const preflight = await this.checkRemoteBeforeCommit(request.repoPath, onOutput, false, leaseDurationMs);
    if (!preflight.ready) {
      return createCommitWithRemoteCheckFailure(request.repoPath, preflight.outcome, preflight.stderr, preflight);
    }

    onOutput?.(this.createOutputEvent(preflight.runId, "commit-remote-check", "system", "Remote safety check passed. Creating the commit.\n"));
    const commitResult = await this.commitChanges(request);
    if (commitResult.exitCode !== 0) {
      const unknown = commitResult.interruptedCommit === "unknown";
      return {
        ...createCommitWithRemoteCheckFailure(request.repoPath, unknown ? "commit-unknown" : "commit-failed", commitResult.stderr, preflight),
        stdout: `${preflight.stdout}${commitResult.stdout}`,
        ...(unknown ? { interruptedCommit: "unknown" } : {}),
        ...(commitResult.errorKind ? { errorKind: commitResult.errorKind } : {}),
        ...(commitResult.commitTargetId ? { commitTargetId: commitResult.commitTargetId } : {})
      };
    }
    return {
      ...commitResult,
      stdout: `${preflight.stdout}${commitResult.stdout}`,
      outcome: "committed",
      commitCreated: true,
      branchName: preflight.branchName,
      ahead: preflight.ahead,
      behind: preflight.behind,
      ...(preflight.warning ? { remoteCheckWarning: preflight.warning } : {})
    };
  }

  /** `createCommit` replaces the ordinary commit of the index, for example to commit only selected files. */
  async commitAndPush(
    request: GitCommitRequest,
    onOutput?: GitOutputHandler,
    pushOptions: GitPushExecutionOptions = { tagPushBehavior: DEFAULT_TAG_PUSH_BEHAVIOR },
    createCommit: () => Promise<GitOperationResult> = () => this.commitChanges(request)
  ): Promise<GitCommitAndPushResult> {
    const error = await this.validateRemoteCommitRequest(request);
    if (error !== null) return createCommitAndPushFailure(request.repoPath, "preflight-failed", error);

    // A recent check covers the upstream, so it can only stand in when the push goes there too.
    const requestedLeaseMs = pushOptions.remoteCheckLeaseDurationMs ?? 0;
    const pushesToUpstream = requestedLeaseMs > 0 && await this.pushesToUpstream(request.repoPath);
    const preflight = await this.checkRemoteBeforeCommit(request.repoPath, onOutput, true, pushesToUpstream ? requestedLeaseMs : 0);
    if (!preflight.ready) {
      return createCommitAndPushFailure(request.repoPath, preflight.outcome, preflight.stderr, preflight);
    }
    const { runId, branchName } = preflight;
    const counts = { ahead: preflight.ahead ?? 0, behind: preflight.behind ?? 0 };
    const fetchStdout = preflight.stdout;

    const pushRemote = await this.resolveOrdinaryPushRemote(request.repoPath);
    if ("error" in pushRemote) {
      return createCommitAndPushFailure(request.repoPath, "preflight-failed", `${pushRemote.error} No commit was created.`, {
        branchName,
        ahead: counts.ahead,
        behind: counts.behind,
        stdout: fetchStdout
      });
    }
    const dryRunResult = await this.runNamedActionCommand(
      request.repoPath,
      "commit-and-push:push-check",
      runId,
      ["push", "--dry-run", "--porcelain", "--no-verify", pushRemote.remoteName],
      onOutput
    );
    // The dry run asks the remote. If the push is refused, forced, or would create the branch, the recent
    // check is out of date. Nothing is committed yet, so start over with a real one.
    if (preflight.reusedLease && dryRunResult.terminationReason !== "aborted" && dryRunResult.terminationReason !== "timedOut"
      && (dryRunResult.exitCode !== 0 || /^[*+]\t[^\t]*:refs\/heads\//mu.test(dryRunResult.stdout))) {
      return this.commitAndPush(request, onOutput, { ...pushOptions, remoteCheckLeaseDurationMs: 0 }, createCommit);
    }
    if (dryRunResult.exitCode !== 0) {
      const remoteAhead = isNonFastForwardPushError(dryRunResult);
      const message = remoteAhead
        ? "The push destination has commits that are not in the current branch. Fetch and reconcile them before committing and pushing. No commit was created."
        : `${processFailureMessage(dryRunResult, "The push safety check failed.")} No commit was created.`;
      return createCommitAndPushFailure(request.repoPath, remoteAhead ? "remote-ahead" : "preflight-failed", message, {
        branchName,
        ahead: counts.ahead,
        behind: counts.behind,
        stdout: `${fetchStdout}${dryRunResult.stdout}`
      });
    }

    const previousHeadResult = await this.runGit(request.repoPath, ["rev-parse", "--verify", "HEAD"]);
    const previousHeadOid = previousHeadResult.exitCode === 0 ? previousHeadResult.stdout.trim() : "";
    if (!previousHeadOid) {
      return createCommitAndPushFailure(request.repoPath, "preflight-failed", "Unable to record the current commit before committing and pushing.", {
        branchName,
        ahead: counts.ahead,
        behind: counts.behind,
        stdout: `${fetchStdout}${dryRunResult.stdout}`
      });
    }

    onOutput?.(this.createOutputEvent(runId, "commit-and-push", "system", "Remote safety check passed. Creating the commit.\n"));
    const commitResult = await createCommit();
    if (commitResult.exitCode !== 0) {
      const unknown = commitResult.interruptedCommit === "unknown";
      return {
        ...createCommitAndPushFailure(request.repoPath, unknown ? "commit-unknown" : "commit-failed", commitResult.stderr, {
          branchName,
          ahead: counts.ahead,
          behind: counts.behind,
          previousHeadOid,
          stdout: `${fetchStdout}${dryRunResult.stdout}${commitResult.stdout}`
        }),
        ...(unknown ? { interruptedCommit: "unknown" } : {}),
        ...(commitResult.errorKind ? { errorKind: commitResult.errorKind } : {}),
        ...(commitResult.commitTargetId ? { commitTargetId: commitResult.commitTargetId } : {})
      };
    }

    const [createdHeadOid, currentBranch] = await runAfterInterruption(() => Promise.all([
      readHeadOid(this.runner, request.repoPath),
      this.runGit(request.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"])
    ]));
    // The push takes the branch that is checked out. A hook or another program can have switched it since the checks.
    const branchSwitched = currentBranch.exitCode !== 0 || currentBranch.stdout.trim() !== branchName;
    const headOid = branchSwitched ? "" : createdHeadOid ?? "";
    if (branchSwitched || commitResult.interruptedCommit || isOperationInterrupted() || pushOptions.signal?.aborted) {
      return {
        repoPath: request.repoPath,
        exitCode: -1,
        stdout: `${fetchStdout}${dryRunResult.stdout}${commitResult.stdout}`,
        stderr: commitResult.interruptedCommit
          ? joinMessages(commitResult.stderr, "The branch was not pushed.")
          : branchSwitched
            ? `The commit was created, but ${branchName} is no longer checked out, so nothing was pushed. Check History, then push the branch that has the commit.`
            : "The commit was created, but the operation was stopped before the push. The branch was not pushed.",
        outcome: "push-failed",
        commitCreated: true,
        branchName,
        ahead: counts.ahead,
        behind: counts.behind,
        previousHeadOid,
        headOid: headOid || null,
        canUndoCommit: false,
        push: this.createPushDetails(pushOptions.tagPushBehavior, pushRemote.remoteName, false, "not-started"),
        ...(commitResult.interruptedCommit ? { interruptedCommit: commitResult.interruptedCommit } : {})
      };
    }
    onOutput?.(this.createOutputEvent(runId, "commit-and-push", "system", "Commit created. Pushing the branch.\n"));
    const pushStartedAt = Date.now();
    const pushResult = await this.runPush(
      { repoPath: request.repoPath, action: "push" },
      runId,
      onOutput,
      pushOptions
    );
    const leaseKey = remoteCheckLeaseKey(request.repoPath);
    const lease = this.remoteCheckLeases.get(leaseKey);
    if (pushesToUpstream && lease && pushResult.push.branchSucceeded) {
      // The remote just accepted this commit. Should the upstream ref say otherwise, the lease does not match it.
      this.remoteCheckLeases.set(leaseKey, { ...lease, upstreamOid: headOid, checkedAt: pushStartedAt });
    }
    const stdout = `${fetchStdout}${dryRunResult.stdout}${commitResult.stdout}${pushResult.stdout}`;
    if (pushResult.exitCode === 0) {
      return {
        repoPath: request.repoPath,
        exitCode: 0,
        stdout,
        stderr: pushResult.stderr,
        outcome: "pushed",
        commitCreated: true,
        branchName,
        ahead: counts.ahead,
        behind: counts.behind,
        previousHeadOid,
        headOid: headOid || null,
        canUndoCommit: false,
        push: pushResult.push
      };
    }

    const canUndoCommit = Boolean(
      headOid
      && !pushResult.push.branchSucceeded
      && isNonFastForwardPushError(pushResult)
    );
    const pushMessage = processFailureMessage(pushResult, "The commit was created, but the push failed.");
    const recoveryMessage = canUndoCommit
      ? `${pushMessage} You can undo the new commit and keep its changes staged.`
      : pushMessage;
    return {
      repoPath: request.repoPath,
      exitCode: pushResult.exitCode,
      stdout,
      stderr: recoveryMessage,
      outcome: "push-failed",
      commitCreated: true,
      branchName,
      ahead: counts.ahead,
      behind: counts.behind,
      previousHeadOid,
      headOid: headOid || null,
      canUndoCommit,
      push: pushResult.push
    };
  }

  async undoCommitAndKeepStaged(request: GitUndoCommitRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const branch = await this.validateBranchName(request.repoPath, request.branchName);
    const expectedHead = sanitizeCommitHash(request.expectedHeadOid);
    const previousHead = sanitizeCommitHash(request.previousHeadOid);
    if ("error" in branch) return this.createOperationFailure(request.repoPath, branch.error);
    if ("error" in expectedHead) return this.createOperationFailure(request.repoPath, expectedHead.error);
    if ("error" in previousHead) return this.createOperationFailure(request.repoPath, previousHead.error);

    const [currentBranch, currentHead, parent] = await Promise.all([
      this.runGit(request.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      this.runGit(request.repoPath, ["rev-parse", "--verify", "HEAD"]),
      this.runGit(request.repoPath, ["rev-parse", "--verify", `${expectedHead.hash}^`])
    ]);
    if (currentBranch.exitCode !== 0 || currentBranch.stdout.trim() !== branch.branchName) {
      return this.createOperationFailure(request.repoPath, "The current branch changed. The commit was not undone.");
    }
    if (currentHead.exitCode !== 0 || currentHead.stdout.trim() !== expectedHead.hash) {
      return this.createOperationFailure(request.repoPath, "HEAD changed after the failed push. The commit was not undone.");
    }
    if (parent.exitCode !== 0 || parent.stdout.trim() !== previousHead.hash) {
      return this.createOperationFailure(request.repoPath, "The new commit no longer has the expected parent. The commit was not undone.");
    }

    const result = await this.runGitOperation(request.repoPath, ["reset", "--soft", previousHead.hash], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
    return result.exitCode === 0
      ? { ...result, stdout: "Commit undone. Its changes remain staged." }
      : result;
  }

  async getAmendPreview(request: GitAmendPreviewRequest): Promise<GitAmendPreviewResult> {
    const validation = await this.validateRepo(request.repoPath);
    return validation.isValid
      ? this.amend.preview(request)
      : { outcome: "failed", preview: null, message: validation.validationErrors.join(" ") };
  }

  async amendLastCommit(
    request: GitAmendExecuteRequest,
    onOutput?: GitOutputHandler
  ): Promise<GitAmendResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      const message = validation.validationErrors.join(" ");
      return {
        repoPath: request.repoPath,
        exitCode: -1,
        stdout: "",
        stderr: message,
        outcome: "failed",
        message,
        previousHeadOid: null,
        headOid: null,
        recoveryRef: null
      };
    }
    const runId = `amend-${randomUUID()}`;
    return this.amend.execute(request, (output) => {
      onOutput?.(this.createOutputEvent(runId, "amend", output.stream, output.text));
    });
  }

  async restoreAmendRecovery(
    request: GitAmendRestoreRequest,
    onOutput?: GitOutputHandler
  ): Promise<GitAmendRestoreResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      const message = validation.validationErrors.join(" ");
      return {
        repoPath: request.repoPath,
        exitCode: -1,
        stdout: "",
        stderr: message,
        outcome: "failed",
        message,
        previousHeadOid: null,
        headOid: null,
        recoveryRef: null
      };
    }
    const runId = `amend-restore-${randomUUID()}`;
    return this.amend.restore(request, (output) => {
      onOutput?.(this.createOutputEvent(runId, "amend restore", output.stream, output.text));
    });
  }

  async quickCommitFiles(
    request: GitQuickCommitRequest,
    onOutput?: GitOutputHandler,
    remoteCheckLeaseDurationMs?: number,
    index?: { side: GitDiffSide; tree: string | undefined }
  ): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const legacyPaths = uniqueRepoFilePaths(request.paths ?? []);
    const requestedChanges = request.changes ?? [];
    if (legacyPaths.length === 0 && requestedChanges.length === 0) {
      return this.createOperationFailure(request.repoPath, "Select at least one change to commit.");
    }
    if (legacyPaths.length > 0 && requestedChanges.length > 0) {
      return this.createOperationFailure(request.repoPath, "Quick Commit received two selection formats.");
    }
    if (!request.message.trim()) {
      return this.createOperationFailure(request.repoPath, "Enter a commit message.");
    }

    const initialIndexFailure = await this.checkQuickCommitIndex(request.repoPath, index?.tree);
    if (initialIndexFailure) return initialIndexFailure;

    let preflightStdout = "";
    let remoteCheckWarning: { remoteCheckWarning?: string } = {};
    if (remoteCheckLeaseDurationMs !== undefined) {
      const preflight = await this.checkRemoteBeforeCommit(
        request.repoPath,
        onOutput,
        false,
        remoteCheckLeaseDurationMs
      );
      if (!preflight.ready) {
        return {
          repoPath: request.repoPath,
          exitCode: -1,
          stdout: preflight.stdout,
          stderr: preflight.stderr
        };
      }
      preflightStdout = preflight.stdout;
      if (preflight.warning) remoteCheckWarning = { remoteCheckWarning: preflight.warning };

      const currentIndexFailure = await this.checkQuickCommitIndex(request.repoPath, index?.tree);
      if (currentIndexFailure) return currentIndexFailure;
    }

    const selection = requestedChanges.length > 0
      ? await this.resolveQuickCommitChanges(request.repoPath, requestedChanges, index?.side)
      : { filePaths: legacyPaths, hunkPaths: [], hunkPatch: "" };
    if ("error" in selection) {
      return this.createOperationFailure(request.repoPath, selection.error);
    }

    if (index?.side === "staged") {
      const result = await this.commitSelectedIndex(request, selection.filePaths, index.tree);
      return { ...result, ...remoteCheckWarning, stdout: preflightStdout + result.stdout };
    }

    if (selection.hunkPatch) {
      const patchCheck = await this.runGitOperation(request.repoPath, [
        "apply",
        "--cached",
        "--check",
        "--whitespace=nowarn",
        "-"
      ], undefined, selection.hunkPatch);
      if (patchCheck.exitCode !== 0) {
        return this.createOperationFailure(
          request.repoPath,
          "The selected hunks changed. Generate the commit plan again."
        );
      }
    }

    // Git can write the index and still be stopped before it reports success. No selected path was staged before, so
    // unstaging all of them restores the index.
    const undoStaging = async (failure: GitOperationResult): Promise<GitOperationResult> => {
      const indexChanged = await runAfterInterruption(() => this.checkQuickCommitIndex(request.repoPath, index?.tree)) !== null;
      return indexChanged ? this.rollBackQuickCommitStaging(failure, [...selection.filePaths, ...selection.hunkPaths]) : failure;
    };

    if (selection.filePaths.length > 0) {
      const stageResult = await this.stageFiles({ repoPath: request.repoPath, paths: selection.filePaths });
      if (stageResult.exitCode !== 0) return undoStaging(stageResult);
    }

    if (selection.hunkPatch) {
      const hunkStageResult = await this.runGitOperation(request.repoPath, [
        "apply",
        "--cached",
        "--whitespace=nowarn",
        "-"
      ], undefined, selection.hunkPatch);
      if (hunkStageResult.exitCode !== 0) return undoStaging(hunkStageResult);
    }

    const commitResult = index?.tree
      ? await this.commitSelectedIndex(request, selection.filePaths)
      : await this.commitChanges(request);
    const combinedCommitResult = { ...commitResult, ...remoteCheckWarning, stdout: `${preflightStdout}${commitResult.stdout}` };
    if (commitResult.exitCode === 0 || (!index && commitResult.errorKind === "missing-author-identity")) {
      return combinedCommitResult;
    }
    if (commitResult.interruptedCommit === "unknown") {
      // If the commit does exist, undoing the staging would stage its reversal.
      return { ...combinedCommitResult, stderr: joinMessages(commitResult.stderr, "The selected changes were left staged.") };
    }
    return this.rollBackQuickCommitStaging(combinedCommitResult, selection.filePaths, selection.hunkPatch);
  }

  /** Unstages what Quick Commit staged and returns `failure`. It also runs after the operation was cancelled. */
  private async rollBackQuickCommitStaging(
    failure: GitOperationResult,
    filePaths: string[],
    hunkPatch = ""
  ): Promise<GitOperationResult> {
    const { repoPath } = failure;
    const rollbackErrors = await runAfterInterruption(async () => {
      const errors: string[] = [];
      if (hunkPatch) {
        const hunkRollback = await this.runGitOperation(repoPath, [
          "apply",
          "--cached",
          "--reverse",
          "--whitespace=nowarn",
          "-"
        ], undefined, hunkPatch);
        if (hunkRollback.exitCode !== 0) errors.push(hunkRollback.stderr);
      }
      if (filePaths.length > 0) {
        const fileRollback = await this.unstageFiles({ repoPath, paths: filePaths });
        if (fileRollback.exitCode !== 0) errors.push(fileRollback.stderr);
      }
      return errors;
    });
    if (rollbackErrors.length === 0) return failure;
    return { ...failure, stderr: joinMessages(failure.stderr, "Githead could not restore the staged state.", ...rollbackErrors) };
  }

  private async resolveQuickCommitChanges(
    repoPath: string,
    requestedChanges: GitQuickCommitChange[],
    side: GitDiffSide = "unstaged"
  ): Promise<{ filePaths: string[]; hunkPaths: string[]; hunkPatch: string } | { error: string }> {
    const changes = dedupeQuickCommitChanges(requestedChanges);
    if (changes.length === 0 || changes.length !== requestedChanges.length) {
      return { error: "The selected changes are invalid. Refresh the selection and try again." };
    }

    const paths = [...new Set(changes.map((change) => change.path))];
    for (const filePath of paths) {
      const pathResult = sanitizeSingleRepoPath(filePath);
      if ("error" in pathResult) return pathResult;
    }

    const diffs = await this.getCommitPlanDiffs({ repoPath, paths, side });
    const diffByPath = new Map(diffs.map((diff) => [diff.path, diff]));
    const preparedByPath = new Map<string, Map<string, PreparedCommitPlanChange>>();
    const resolvedHunks: PreparedCommitPlanChange[] = [];
    const filePaths: string[] = [];

    for (const change of changes) {
      const diff = diffByPath.get(change.path);
      if (!diff) return { error: "The selected changes changed. Review them and try again." };
      if (diff.kind === "error" || diff.kind === "empty") {
        return { error: `Unable to validate ${change.path}. Refresh the selected changes.` };
      }
      const key = `${change.path}\0${change.kind}`;
      let candidates = preparedByPath.get(key);
      if (!candidates) {
        candidates = new Map(createCommitPlanChanges([diff], change.kind === "hunk" ? "hunk" : "file")
          .map((candidate) => [`${candidate.kind}\0${candidate.fingerprint}`, candidate]));
        preparedByPath.set(key, candidates);
      }
      const match = candidates.get(`${change.kind}\0${change.fingerprint}`);
      if (!match) return { error: "The selected changes changed. Review them and try again." };
      if (match.kind === "hunk") resolvedHunks.push(match);
      else filePaths.push(match.path);
    }

    return {
      filePaths: [...new Set(filePaths)],
      hunkPaths: [...new Set(resolvedHunks.map((hunk) => hunk.path))],
      hunkPatch: combineHunkPatches(resolvedHunks)
    };
  }

  /** Returns null while HEAD is detached. */
  async getCurrentBranch(repoPath: string): Promise<string | null> {
    const result = await this.runGit(repoPath, ["branch", "--show-current"]);
    if (result.exitCode !== 0) throw new Error(result.stderr || "Unable to read the current branch.");
    return result.stdout.trim() || null;
  }

  async getIndexTree(repoPath: string, env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await this.runGit(repoPath, ["write-tree"], undefined, undefined, env);
    if (result.exitCode !== 0) throw new Error(result.stderr || "Unable to read the staged files.");
    return result.stdout.trim();
  }

  /**
   * Stages working-tree `paths` into a private copy of the index and leaves
   * the real index untouched. Dispose the snapshot with
   * `disposeIndexSnapshot` once it is no longer needed.
   */
  async createIndexSnapshot(repoPath: string, paths: string[]): Promise<GitIndexSnapshot | GitOperationResult> {
    const realIndexFile = await this.getIndexFilePath(repoPath);
    // write-tree first: it stores the cache tree in the real index, and the
    // copied bytes must match the index Git sees until the commit.
    const baseTree = await this.getIndexTree(repoPath);
    const directory = await fs.mkdtemp(path.join(tmpdir(), "githead-index-snapshot-"));
    const indexFile = path.join(directory, "index");
    const snapshot = { repoPath, paths, baseTree, tree: baseTree, indexFile, directory, realIndexFile, originalIndexDigest: null as string | null };
    try {
      if (await copyIndexFileIfPresent(realIndexFile, indexFile)) snapshot.originalIndexDigest = await hashFile(indexFile);
      const env = snapshotEnv(snapshot);
      const staged = await this.stagePaths(repoPath, paths, env);
      if (staged.exitCode !== 0) {
        await this.disposeIndexSnapshot(snapshot);
        return staged;
      }
      return { ...snapshot, tree: await this.getIndexTree(repoPath, env) };
    } catch (error) {
      await this.disposeIndexSnapshot(snapshot);
      throw error;
    }
  }

  private async getIndexFilePath(repoPath: string): Promise<string> {
    const location = await this.runGit(repoPath, ["rev-parse", "--git-path", "index"]);
    if (location.exitCode !== 0 || !location.stdout.trim()) throw new Error(location.stderr.trim() || "Unable to locate the staging area.");
    return path.resolve(repoPath, location.stdout.trim());
  }

  async disposeIndexSnapshot(snapshot: GitIndexSnapshot): Promise<void> {
    await fs.rm(snapshot.directory, { recursive: true, force: true, maxRetries: 3 });
  }

  /**
   * Commits the snapshot's selected files with `message`. Fails without
   * committing when the real index or a selected file changed after the
   * snapshot. On success the real index adopts the snapshot, so the
   * committed files keep their stat data and are not filtered again.
   */
  async commitIndexSnapshot(
    snapshot: GitIndexSnapshot,
    message: string,
    onOutput?: GitOutputHandler,
    remoteCheckLeaseDurationMs?: number
  ): Promise<GitOperationResult> {
    const { repoPath } = snapshot;
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) return this.createOperationFailure(repoPath, validation.validationErrors.join(" "));
    if (!message.trim()) return this.createOperationFailure(repoPath, "Enter a commit message.");

    const initialIndexFailure = await this.checkQuickCommitIndex(repoPath, snapshot.baseTree);
    if (initialIndexFailure) return initialIndexFailure;
    let preflightStdout = "";
    let remoteCheckWarning: { remoteCheckWarning?: string } = {};
    if (remoteCheckLeaseDurationMs !== undefined) {
      const preflight = await this.checkRemoteBeforeCommit(repoPath, onOutput, false, remoteCheckLeaseDurationMs);
      if (!preflight.ready) return { repoPath, exitCode: -1, stdout: preflight.stdout, stderr: preflight.stderr };
      preflightStdout = preflight.stdout;
      if (preflight.warning) remoteCheckWarning = { remoteCheckWarning: preflight.warning };
      const currentIndexFailure = await this.checkQuickCommitIndex(repoPath, snapshot.baseTree);
      if (currentIndexFailure) return currentIndexFailure;
    }

    // Only files whose stat data changed are filtered again here. The diff
    // skips paths the snapshot deleted, so also look for files recreated there.
    const changedFailure = this.createOperationFailure(repoPath, "The selected changes changed. Review them and try again.");
    for (const batch of chunkGitStatusPaths(snapshot.paths)) {
      const changed = await this.runGit(repoPath, [
        "--literal-pathspecs", "diff", "--quiet", "--no-ext-diff", "--ignore-submodules=dirty", "--", ...batch
      ], undefined, undefined, snapshotEnv(snapshot), 0);
      if (changed.exitCode === 1) return changedFailure;
      const recreated = changed.exitCode === 0
        ? await this.runGit(repoPath, ["--literal-pathspecs", "ls-files", "--others", "-z", "--", ...batch], undefined, undefined, snapshotEnv(snapshot))
        : changed;
      if (recreated.exitCode !== 0) {
        return this.createOperationFailure(repoPath, `${recreated.stderr}${recreated.error ?? ""}`.trim() || "Unable to check the selected files.");
      }
      if (recreated.stdout) return changedFailure;
    }

    const result = await this.commitSelectedIndex({ repoPath, message }, snapshot.paths, snapshot.tree, snapshot);
    return { ...result, ...remoteCheckWarning, stdout: preflightStdout + result.stdout };
  }

  /**
   * Replaces the real index with the snapshot index, using Git's lock file
   * protocol, if the real index still has the bytes the snapshot copied.
   * Returns false, leaving the real index alone, otherwise.
   */
  private async adoptIndexSnapshot(snapshot: GitIndexSnapshot): Promise<boolean> {
    const lockFile = `${snapshot.realIndexFile}.lock`;
    try {
      await (await fs.open(lockFile, "wx")).close();
    } catch {
      return false;
    }
    try {
      const current = await hashFile(snapshot.realIndexFile).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (current !== snapshot.originalIndexDigest) {
        await fs.rm(lockFile, { force: true });
        return false;
      }
      await copyIndexFile(snapshot.indexFile, lockFile);
      await fs.rename(lockFile, snapshot.realIndexFile);
      return true;
    } catch {
      await fs.rm(lockFile, { force: true }).catch(() => undefined);
      return false;
    }
  }

  // Build the commit from HEAD and only the selected index entries. The real
  // index stays intact, including other staged files and partially staged edits.
  private async commitSelectedIndex(request: GitCommitRequest, paths: string[], tree?: string, snapshot?: GitIndexSnapshot): Promise<GitOperationResult> {
    const { repoPath } = request;
    let directory: string | undefined;
    try {
      const source = tree ?? await this.getIndexTree(repoPath);
      const previousHeadOid = await readHeadOid(this.runner, repoPath);
      if (previousHeadOid === undefined) return this.createOperationFailure(repoPath, "Unable to read HEAD. No commit was created.");
      directory = await fs.mkdtemp(path.join(tmpdir(), "githead-quick-commit-"));
      const targetEnv = { ...process.env, GIT_INDEX_FILE: path.join(directory, "target") };
      const base = await this.runGitOperation(repoPath, ["read-tree", previousHeadOid ?? "--empty"], undefined, undefined, { env: targetEnv });
      if (base.exitCode !== 0) return base;
      const restore = await this.runGitOperation(repoPath, [
        "--literal-pathspecs", "restore", "--staged", `--source=${source}`, "--pathspec-from-file=-", "--pathspec-file-nul"
      ], paths, undefined, { env: targetEnv });
      if (restore.exitCode !== 0) return restore;
      const target = await this.getIndexTree(repoPath, targetEnv);
      // `git commit` refreshes its index, and refreshing an entry without stat
      // data re-reads the file through its clean filter (Git LFS hashes and
      // copies it). Plain read-tree leaves every entry without stat data, so
      // start from a copy of an index that has it: one-tree `read-tree
      // --reset` keeps the stat data of the entries that already match the
      // target and, unlike `-m`, accepts staged entries that differ from
      // their files.
      const indexFile = path.join(directory, "index");
      await copyIndexFileIfPresent(snapshot?.indexFile ?? await this.getIndexFilePath(repoPath), indexFile);
      const env = { ...process.env, GIT_INDEX_FILE: indexFile };
      const merged = await this.runGitOperation(repoPath, ["read-tree", "--reset", target], undefined, undefined, { env });
      if (merged.exitCode !== 0) return merged;
      const result = await this.commitIndex(request, { env, headOid: previousHeadOid, tree: target });
      if (result.exitCode !== 0) return result;
      // A hook can re-stage formatted files in the temporary index. Once Git
      // commits, a sync failure must never trigger rollback or a second commit.
      // The sync must also run after a cancellation: with the old index, Git
      // would show the new commit's reversal as staged.
      try {
        await runAfterInterruption(async () => {
          // Without adoption the real index still holds the snapshot's base.
          const staged = snapshot ? (await this.adoptIndexSnapshot(snapshot) ? snapshot.tree : snapshot.baseTree) : source;
          await this.reconcileCommittedFiles(repoPath, paths, staged);
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : "";
        return { ...result, stderr: [result.stderr, "Commit created. Review the staging area before committing again.", detail].filter(Boolean).join("\n") };
      }
      return result;
    } catch (error) {
      return this.createOperationFailure(repoPath, error instanceof Error ? error.message : "Unable to prepare the selected files.");
    } finally {
      if (directory) await fs.rm(directory, { recursive: true, force: true, maxRetries: 3 });
    }
  }

  private async reconcileCommittedFiles(repoPath: string, paths: string[], source: string): Promise<void> {
    const changed: string[] = [];
    for (const batch of chunkGitStatusPaths(paths)) {
      const diff = ["--literal-pathspecs", "diff", "--cached", "--quiet", "--no-ext-diff"];
      const committed = await this.runGit(repoPath, [...diff, "HEAD", "--", ...batch]);
      if (committed.exitCode === 0) continue;
      if (committed.exitCode !== 1) throw new Error(committed.stderr);
      // Do not replace edits independently staged while hooks were running.
      const original = await this.runGit(repoPath, [...diff, source, "--", ...batch]);
      if (original.exitCode !== 0) throw new Error(original.stderr || "The staging area changed during the commit.");
      changed.push(...batch);
    }
    if (changed.length === 0) return;
    const reset = await this.runGitOperation(repoPath, [
      "--literal-pathspecs", "reset", "--quiet", "HEAD", "--pathspec-from-file=-", "--pathspec-file-nul"
    ], changed);
    if (reset.exitCode !== 0) throw new Error(reset.stderr);
  }

  private async checkQuickCommitIndex(repoPath: string, expectedTree?: string): Promise<GitOperationResult | null> {
    if (expectedTree !== undefined) {
      return await this.getIndexTree(repoPath) === expectedTree
        ? null
        : this.createOperationFailure(repoPath, "The staging area changed. Review the selection and try again.");
    }
    const indexCheck = await this.runGit(repoPath, [
      "diff",
      "--cached",
      "--quiet",
      "--no-ext-diff"
    ]);
    if (indexCheck.exitCode === 1) {
      return this.createOperationFailure(repoPath, "Unstage existing files before using Quick Commit.");
    }
    if (indexCheck.exitCode !== 0) {
      return this.createOperationFailure(
        repoPath,
        indexCheck.stderr.trim() || "Unable to check the staged files."
      );
    }
    return null;
  }

  async createStash(request: GitStashCreateRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const selection = this.validateStashSelection(request);
    if ("error" in selection) return this.createOperationFailure(request.repoPath, selection.error);

    const args = ["stash", "push"];
    if (request.scope === "staged") args.push("--staged");
    else if (request.includeUntracked) args.push("--include-untracked");
    if (request.scope !== "staged" && request.keepIndex) args.push("--keep-index");
    if (request.message.trim()) args.push("--message", request.message.trim());
    if (request.scope === "selected") args.push("--pathspec-from-file=-", "--pathspec-file-nul");

    return this.runGitOperation(
      request.repoPath,
      args,
      request.scope === "selected" ? selection.paths : undefined,
      undefined,
      { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS }
    );
  }

  async getStashDiff(repoPath: string, request: GitStashSelection): Promise<GitOperationResult> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) return this.createOperationFailure(repoPath, validation.validationErrors.join(" "));
    const selection = this.validateStashSelection(request);
    if ("error" in selection) return this.createOperationFailure(repoPath, selection.error);

    const commonArgs = ["--no-color", "--no-ext-diff", "--no-textconv"];
    const diffArgs = request.scope === "staged"
      ? ["diff", "--cached", ...commonArgs]
      : ["diff", ...commonArgs, "HEAD"];
    if (request.scope === "selected") diffArgs.push("--", ...selection.paths);
    let diff = await this.runGitOperation(repoPath, diffArgs, undefined, undefined, { maxOutputBytes: Number.MAX_SAFE_INTEGER });

    if (diff.exitCode !== 0 && request.scope !== "staged") {
      const pathArgs = request.scope === "selected" ? ["--", ...selection.paths] : [];
      const [staged, unstaged] = await Promise.all([
        this.runGitOperation(repoPath, ["diff", "--cached", ...commonArgs, ...pathArgs], undefined, undefined, { maxOutputBytes: Number.MAX_SAFE_INTEGER }),
        this.runGitOperation(repoPath, ["diff", ...commonArgs, ...pathArgs], undefined, undefined, { maxOutputBytes: Number.MAX_SAFE_INTEGER })
      ]);
      if (staged.exitCode !== 0) return staged;
      if (unstaged.exitCode !== 0) return unstaged;
      diff = { ...staged, stdout: [staged.stdout.trim(), unstaged.stdout.trim()].filter(Boolean).join("\n") };
    }

    if (!request.includeUntracked || request.scope === "staged") return diff;
    const untracked = await this.runGit(repoPath, [
      "ls-files",
      "--others",
      "--exclude-standard",
      "-z",
      ...(request.scope === "selected" ? ["--", ...selection.paths] : [])
    ]);
    if (untracked.exitCode !== 0) {
      return this.createOperationFailure(repoPath, untracked.stderr.trim() || untracked.error || "Unable to read untracked files.");
    }
    const names = untracked.stdout.split("\0").filter(Boolean);
    const untrackedSummary = names.length > 0 ? `Untracked files:\n${names.map((name) => `- ${name}`).join("\n")}` : "";
    return { ...diff, stdout: [diff.stdout.trim(), untrackedSummary].filter(Boolean).join("\n\n") };
  }

  async applyStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.runStashRefOperation(request, "apply");
  }

  async popStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.runStashRefOperation(request, "pop");
  }

  async dropStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.runStashRefOperation(request, "drop");
  }

  async createBranchFromStash(request: GitStashBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const stashRef = request.stashRef.trim();
    if (!isGitStashRef(stashRef)) return this.createOperationFailure(request.repoPath, "Stash reference is invalid.");
    const branch = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branch) return this.createOperationFailure(request.repoPath, branch.error);
    return this.runGitOperation(request.repoPath, ["stash", "branch", branch.branchName, stashRef], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
  }

  async resetBranchToCommit(request: GitResetCommitRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      return this.createOperationFailure(request.repoPath, hashResult.error);
    }

    if (!isResetMode(request.mode)) {
      return this.createOperationFailure(request.repoPath, "Reset mode is invalid.");
    }

    const result = await this.runGitOperation(request.repoPath, [
      "reset",
      `--${request.mode}`,
      hashResult.hash
    ], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
    // A record that cannot be checked now is checked again when it is next read.
    if (result.exitCode === 0) await this.settlePullRecovery(request.repoPath).catch(() => null);
    return result;
  }

  async revertCommit(request: GitCommitHashRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      return this.createOperationFailure(request.repoPath, hashResult.error);
    }

    const subjectResult = await this.runGitOperation(request.repoPath, [
      "show",
      "--no-patch",
      "--format=%s",
      hashResult.hash
    ]);
    if (subjectResult.exitCode !== 0) {
      return subjectResult;
    }

    const revertResult = await this.runGitOperation(request.repoPath, [
      "revert",
      "--no-commit",
      hashResult.hash
    ], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
    if (revertResult.exitCode !== 0) {
      return revertResult;
    }

    return this.runGitOperation(request.repoPath, [
      "commit",
      "--message",
      formatRevertCommitMessage(subjectResult.stdout)
    ], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
  }

  async getIntegrationPreview(request: GitIntegrationPreviewRequest): Promise<GitIntegrationPreviewResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return { outcome: "failed", preview: null, message: validation.validationErrors.join(" ") };
    const result = await this.integration.preview(request);
    if (request.kind !== "rebase" || !result.preview) return result;
    const pullRecovery = await this.readPullRecovery(request.repoPath);
    if (!pullRecovery) return result;
    const message = "Resolve the pending pull recovery before starting a user-initiated branch rebase.";
    return {
      outcome: "blocked",
      preview: { ...result.preview, blockingReasons: [...result.preview.blockingReasons, message] },
      message
    };
  }

  async runIntegration(
    request: GitIntegrationExecuteRequest,
    onOutput?: GitOutputHandler
  ): Promise<GitIntegrationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      const message = validation.validationErrors.join(" ");
      return {
        repoPath: request.repoPath,
        kind: request.kind,
        exitCode: -1,
        stdout: "",
        stderr: message,
        outcome: "failed",
        message,
        previousHeadOid: null,
        headOid: null,
        completedCommitOids: [],
        stoppedCommitOid: null,
        operationState: null,
        forceWithLease: null
      };
    }
    const runId = randomUUID();
    const action = request.kind;
    const startedAt = new Date().toISOString();
    if (request.kind === "rebase" && await this.settlePullRecovery(request.repoPath)) {
      const message = "Resolve the pending pull recovery before starting a user-initiated branch rebase.";
      return {
        repoPath: request.repoPath,
        kind: request.kind,
        exitCode: -1,
        stdout: "",
        stderr: message,
        outcome: "failed",
        message,
        previousHeadOid: null,
        headOid: null,
        completedCommitOids: [],
        stoppedCommitOid: null,
        operationState: null,
        forceWithLease: null
      };
    }
    onOutput?.(this.createOutputEvent(runId, action, "system", `${action} preflight passed; revalidated under the repository mutation lock.\n`));
    const result = await this.integration.execute(request, (output) => {
      onOutput?.(this.createOutputEvent(runId, action, output.stream, output.text));
    });
    onOutput?.(this.createOutputEvent(
      runId,
      action,
      "system",
      `\n${action} finished with ${result.outcome} (code ${result.exitCode}) after ${Date.now() - Date.parse(startedAt)}ms.\n`
    ));
    return result;
  }

  async pushWithForceLease(
    request: GitForceWithLeaseRequest,
    onOutput?: GitOutputHandler
  ): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const branch = await this.validateBranchName(request.repoPath, request.branchName);
    const remoteBranch = await this.validateBranchName(request.repoPath, request.remoteBranchName);
    const remote = await this.validateRemoteName(request.repoPath, request.remoteName);
    if ("error" in branch) return this.createOperationFailure(request.repoPath, branch.error);
    if ("error" in remoteBranch) return this.createOperationFailure(request.repoPath, remoteBranch.error);
    if ("error" in remote) return this.createOperationFailure(request.repoPath, remote.error);
    const expectedHead = sanitizeCommitHash(request.expectedHeadOid);
    const expectedRemote = sanitizeCommitHash(request.expectedRemoteOid);
    if ("error" in expectedHead) return this.createOperationFailure(request.repoPath, expectedHead.error);
    if ("error" in expectedRemote) return this.createOperationFailure(request.repoPath, expectedRemote.error);
    const [currentBranch, currentHead, trackedRemote] = await Promise.all([
      this.runGit(request.repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
      this.runGit(request.repoPath, ["rev-parse", "--verify", "HEAD"]),
      this.runGit(request.repoPath, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote.remoteName}/${remoteBranch.branchName}`])
    ]);
    if (currentBranch.exitCode !== 0 || currentBranch.stdout.trim() !== branch.branchName || currentHead.stdout.trim() !== expectedHead.hash) {
      return this.createOperationFailure(request.repoPath, "The current branch or HEAD changed after the rebase. Refresh before publishing rewritten history.");
    }
    if (trackedRemote.exitCode !== 0 || trackedRemote.stdout.trim() !== expectedRemote.hash) {
      return this.createOperationFailure(request.repoPath, "The fetched remote branch changed after the rebase. Fetch and review it before trying again.");
    }
    const runId = randomUUID();
    const result = await this.runNamedActionCommand(request.repoPath, "force-with-lease", runId, [
      "push",
      `--force-with-lease=refs/heads/${remoteBranch.branchName}:${expectedRemote.hash}`,
      remote.remoteName,
      `HEAD:refs/heads/${remoteBranch.branchName}`
    ], onOutput);
    onOutput?.(this.createOutputEvent(runId, "force-with-lease", "system", `\nforce-with-lease exited with code ${result.exitCode}.\n`));
    return {
      repoPath: request.repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr
    };
  }

  async createTag(request: GitCreateTagRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) {
      return this.createOperationFailure(request.repoPath, hashResult.error);
    }

    const tagResult = await this.validateTagName(request.repoPath, request.tagName);
    if ("error" in tagResult) {
      return this.createOperationFailure(request.repoPath, tagResult.error);
    }

    const tagArgs = [
      "tag",
      ...(request.force ? ["-f"] : []),
      ...(request.lightweight ? [] : ["-a", "-m", request.message.trim() || tagResult.tagName]),
      tagResult.tagName,
      hashResult.hash
    ];
    const tagOperation = await this.runGitOperation(request.repoPath, tagArgs);
    if (tagOperation.exitCode !== 0 || !request.pushRemote) {
      return tagOperation;
    }

    return this.pushTag(request.repoPath, request.pushRemote, tagResult.tagName, false);
  }

  async deleteTag(request: GitDeleteTagRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const tagResult = await this.validateTagName(request.repoPath, request.tagName);
    if ("error" in tagResult) {
      return this.createOperationFailure(request.repoPath, tagResult.error);
    }

    const deleteOperation = await this.runGitOperation(request.repoPath, [
      "tag",
      "-d",
      tagResult.tagName
    ]);
    if (deleteOperation.exitCode !== 0 || !request.pushRemote) {
      return deleteOperation;
    }

    return this.pushTag(request.repoPath, request.pushRemote, tagResult.tagName, true);
  }

  async getCheckoutTags(request: GitTagListRequest): Promise<GitCheckoutTag[]> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) throw new Error(validation.validationErrors.join(" "));
    if (request.remoteName !== undefined) {
      const remote = await this.validateRemoteName(request.repoPath, request.remoteName);
      if ("error" in remote) throw new Error(remote.error);
      const result = await this.runGit(request.repoPath, ["ls-remote", "--tags", "--", remote.remoteName], undefined, undefined, undefined, 30_000);
      if (result.exitCode !== 0) throw new Error(result.stderr || "Unable to load remote tags.");
      const tags = new Map<string, GitCheckoutTag>();
      const peeled = new Map<string, string>();
      for (const line of splitLines(result.stdout)) {
        const [objectId, ref] = line.split(/\s+/);
        if (!objectId || !ref?.startsWith("refs/tags/")) continue;
        const name = ref.slice(10);
        if (name.endsWith("^{}")) peeled.set(name.slice(0, -3), objectId);
        else tags.set(name, { name, objectId, commitId: null, description: "" });
      }
      return [...tags.values()].map((tag) => ({ ...tag, commitId: peeled.get(tag.name) ?? null }))
        .sort((a, b) => b.name.localeCompare(a.name, undefined, { numeric: true }));
    }
    const result = await this.runGit(request.repoPath, ["for-each-ref", "--sort=-version:refname", "--format=%(refname:strip=2)%00%(objectname)%00%(objecttype)%00%(*objectname)%00%(*objecttype)%00%(contents:subject)", "refs/tags"]);
    if (result.exitCode !== 0) throw new Error(result.stderr || "Unable to load tags.");
    return splitLines(result.stdout).flatMap((line) => {
      const [name, objectId, type, peeledId, peeledType, description] = line.split("\0");
      if (!name || !objectId) return [];
      return [{ name, objectId, commitId: type === "commit" ? objectId : peeledType === "commit" ? peeledId ?? null : null, description: description ?? "" }];
    });
  }

  async checkoutTag(request: GitTagCheckoutRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const fail = (message: string): GitOperationResult => this.createOperationFailure(request.repoPath, message);
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return fail(validation.validationErrors.join(" "));
    const tag = await this.validateTagName(request.repoPath, request.tagName);
    if ("error" in tag) return fail(tag.error);
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(request.expectedObjectId)) return fail("Refresh the tag list and select a tag.");
    if (await this.getRepositoryOperationState(request.repoPath) || await this.settlePullRecovery(request.repoPath)) {
      return fail("Resolve the current Git operation before checking out a tag.");
    }
    let branchName: string | undefined;
    if (request.branchName !== undefined) {
      const branch = await this.validateBranchName(request.repoPath, request.branchName);
      if ("error" in branch) return fail(branch.error);
      branchName = branch.branchName;
    }
    const ref = `refs/tags/${tag.tagName}`;
    if (request.remoteName !== undefined) {
      const remote = await this.validateRemoteName(request.repoPath, request.remoteName);
      if ("error" in remote) return fail(remote.error);
      const fetched = await this.runCheckoutFetch(request.repoPath, ["--no-tags", "--", remote.remoteName, `${ref}:${ref}`], onOutput);
      if (fetched.exitCode !== 0) return fetched;
    }
    const object = await this.runGit(request.repoPath, ["rev-parse", "--verify", ref]);
    if (object.exitCode !== 0 || object.stdout.trim() !== request.expectedObjectId) return fail("This tag changed or is no longer available. Refresh the tag list and try again.");
    const commit = await this.runGit(request.repoPath, ["rev-parse", "--verify", `${request.expectedObjectId}^{commit}`]);
    if (commit.exitCode !== 0) return fail("This tag does not point to a commit.");
    return this.runCheckout(request.repoPath, branchName
      ? ["--no-track", "-c", branchName, commit.stdout.trim()]
      : ["--detach", commit.stdout.trim()], onOutput);
  }

  async switchBranch(request: GitBranchRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) {
      return this.createOperationFailure(request.repoPath, branchResult.error);
    }

    return this.runCheckout(request.repoPath, ["--no-guess", branchResult.branchName], onOutput);
  }

  async createBranch(request: GitBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) {
      return this.createOperationFailure(request.repoPath, branchResult.error);
    }

    const existingResult = await this.runGit(request.repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchResult.branchName}`
    ]);
    if (existingResult.exitCode === 0) {
      return this.createOperationFailure(request.repoPath, "Branch already exists.");
    }

    return this.runGitOperation(request.repoPath, [
      "switch",
      "-c",
      branchResult.branchName
    ]);
  }

  async setBranchUpstream(request: GitUpstreamRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) {
      return this.createOperationFailure(request.repoPath, branchResult.error);
    }

    const existingResult = await this.runGit(request.repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchResult.branchName}`
    ]);
    if (existingResult.exitCode !== 0) {
      return this.createOperationFailure(request.repoPath, "Branch does not exist.");
    }

    if (request.upstream === null) {
      return this.runGitOperation(request.repoPath, [
        "branch",
        "--unset-upstream",
        branchResult.branchName
      ]);
    }

    const upstream = request.upstream.trim();
    if (!upstream) {
      return this.createOperationFailure(request.repoPath, "Select an upstream.");
    }

    const remoteBranches = await this.getRemoteBranches(request.repoPath);
    if (!remoteBranches.some((remoteBranch) => remoteBranch.name === upstream)) {
      return this.createOperationFailure(request.repoPath, "Upstream must be a fetched remote branch.");
    }

    return this.runGitOperation(request.repoPath, [
      "branch",
      `--set-upstream-to=${upstream}`,
      branchResult.branchName
    ]);
  }

  async checkoutRemoteBranch(request: GitRemoteBranchCheckoutRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) return this.createOperationFailure(request.repoPath, branchResult.error);
    const remoteBranches = await this.getRemoteBranches(request.repoPath);
    if (!remoteBranches.some((branch) => branch.name === request.remoteBranch)) {
      return this.createOperationFailure(request.repoPath, "Remote branch is not available locally. Fetch and try again.");
    }
    const existing = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchResult.branchName}`]);
    if (existing.exitCode === 0) {
      const upstream = await this.runGit(request.repoPath, ["rev-parse", "--abbrev-ref", `${branchResult.branchName}@{upstream}`]);
      if (upstream.exitCode === 0 && upstream.stdout.trim() === request.remoteBranch) {
        return this.runCheckout(request.repoPath, ["--no-guess", branchResult.branchName], onOutput);
      }
      return { ...this.createOperationFailure(request.repoPath, "A different local branch already uses this name."), errorKind: "branch-name-conflict" };
    }
    return this.runCheckout(request.repoPath, ["-c", branchResult.branchName, "--track", request.remoteBranch], onOutput);
  }

  async checkoutGitHubPullRequest(request: GitHubPullRequestCheckoutRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) return this.createOperationFailure(request.repoPath, branchResult.error);
    if (!Number.isSafeInteger(request.pullRequestNumber) || request.pullRequestNumber < 1) {
      return this.createOperationFailure(request.repoPath, "Pull request number is invalid.");
    }
    const repository = await this.getGitHubRepository(request.repoPath);
    if (!repository) return this.createOperationFailure(request.repoPath, "A supported GitHub Origin is required.");
    const existing = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branchResult.branchName}`]);
    if (existing.exitCode === 0) {
      return { ...this.createOperationFailure(request.repoPath, "A local branch already uses this name."), errorKind: "branch-name-conflict" };
    }
    const fetched = await this.runCheckoutFetch(request.repoPath, ["origin", `refs/pull/${request.pullRequestNumber}/head`], onOutput);
    if (fetched.exitCode !== 0) return fetched;
    const switched = await this.runCheckout(request.repoPath, ["-c", branchResult.branchName, "FETCH_HEAD"], onOutput);
    if (switched.exitCode !== 0) return switched;
    if (request.sourceRepositoryFullName.toLowerCase() !== repository.fullName.toLowerCase()) return switched;
    const upstream = `origin/${request.sourceBranch}`;
    const remoteBranches = await this.getRemoteBranches(request.repoPath);
    if (!remoteBranches.some((branch) => branch.name === upstream)) return switched;
    const tracked = await this.runGitOperation(request.repoPath, ["branch", "--set-upstream-to", upstream, branchResult.branchName]);
    return tracked.exitCode === 0 ? { ...tracked, stdout: `${fetched.stdout}${switched.stdout}${tracked.stdout}` } : tracked;
  }

  async updateSubmodules(request: GitSubmoduleRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }
    const pathArgs = request.path ? ["--", request.path] : [];
    const result = await this.runGit(request.repoPath, [
      "submodule", "update", "--init", "--recursive", ...pathArgs
    ], undefined, undefined, undefined, NETWORK_OPERATION_TIMEOUT_MS);
    return {
      repoPath: request.repoPath, exitCode: result.exitCode,
      stdout: result.stdout || (result.exitCode === 0 ? "Submodules updated." : ""),
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr
    };
  }

  async syncSubmodules(request: GitSubmoduleRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }
    const pathArgs = request.path ? ["--", request.path] : [];
    const result = await this.runGit(request.repoPath, ["submodule", "sync", "--recursive", ...pathArgs]);
    return {
      repoPath: request.repoPath, exitCode: result.exitCode,
      stdout: result.stdout || (result.exitCode === 0 ? "Submodule URLs synchronized." : ""),
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr
    };
  }

  /**
   * Lists configured and nested submodules. `submodule status --recursive`
   * runs Git in every submodule, so a status-only read reuses the checkout
   * state of the last full read while `.gitmodules` is unchanged. Recorded
   * commits and change flags are always read fresh.
   */
  private async getSubmodules(repoPath: string, files: GitStatusFile[], reuseCheckoutState = false): Promise<GitSubmodule[]> {
    const snapshotKey = getRepoPathKey(repoPath);
    let configText: string;
    try {
      configText = await fs.readFile(path.join(repoPath, ".gitmodules"), "utf8");
    } catch {
      this.submoduleCheckoutSnapshots.delete(snapshotKey);
      return [];
    }
    const configured = parseSubmoduleConfig(configText);
    const paths = new Set([...configured.values()].map((entry) => entry.path).filter(Boolean));
    const snapshot = reuseCheckoutState ? this.submoduleCheckoutSnapshots.get(snapshotKey) : undefined;
    const reusable = snapshot?.configText === configText ? snapshot.statuses : null;
    const [statuses, recordedCommits] = await Promise.all([
      reusable ?? this.readSubmoduleCheckoutState(repoPath, snapshotKey, configText),
      this.getRecordedSubmoduleCommits(repoPath, [...paths])
    ]);
    // Literal directory pathspecs already cover descendants. Query only paths
    // outside the configured trees when recursive status discovers more entries.
    const discoveredPaths = [...statuses.keys()].filter((submodulePath) => {
      for (let ancestor = submodulePath; ancestor; ancestor = ancestor.slice(0, Math.max(0, ancestor.lastIndexOf("/")))) {
        if (paths.has(ancestor)) return false;
      }
      return true;
    });
    for (const [submodulePath, commit] of await this.getRecordedSubmoduleCommits(repoPath, discoveredPaths)) {
      recordedCommits.set(submodulePath, commit);
    }
    const configuredPaths = new Set(paths);
    for (const submodulePath of statuses.keys()) paths.add(submodulePath);
    const submodules: GitSubmodule[] = [];
    for (const submodulePath of paths) {
      // Submodule status lists exactly the gitlinks in this index, which the
      // fresh ls-files read covers for configured paths. A reused snapshot
      // therefore cannot describe a configured path that has left the index.
      const inIndex = recordedCommits.has(submodulePath) || !configuredPaths.has(submodulePath);
      const status = inIndex ? statuses.get(submodulePath) : undefined;
      const file = files.find((candidate) => candidate.path === submodulePath);
      if (file?.submodule) file.submodule.initialized = status?.initialized ?? false;
      const config = [...configured.values()].find((entry) => entry.path === submodulePath);
      submodules.push({
        path: submodulePath,
        url: config?.url ?? "",
        recordedCommit: recordedCommits.get(submodulePath) ?? (configuredPaths.has(submodulePath) ? null : status?.recordedCommit ?? null),
        checkedOutCommit: status?.checkedOutCommit ?? null,
        initialized: status?.initialized ?? false,
        status: !status?.initialized ? "uninitialized" : file?.isConflicted ? "conflicted" : file?.submodule?.untrackedChanges ? "untracked" : file?.submodule?.trackedChanges || file?.submodule?.commitChanged ? "modified" : "clean"
      });
    }
    return submodules.sort((left, right) => left.path.localeCompare(right.path));
  }

  private async readSubmoduleCheckoutState(repoPath: string, snapshotKey: string, configText: string): Promise<SubmoduleCheckoutStatuses> {
    const result = await this.runGit(repoPath, ["submodule", "status", "--recursive"]);
    const statuses = parseSubmoduleStatuses(result.stdout);
    this.submoduleCheckoutSnapshots.delete(snapshotKey);
    if (result.exitCode === 0 && !result.exceededLimit) {
      this.submoduleCheckoutSnapshots.set(snapshotKey, { configText, statuses });
      const oldest = this.submoduleCheckoutSnapshots.size > SUBMODULE_CHECKOUT_SNAPSHOT_LIMIT ? this.submoduleCheckoutSnapshots.keys().next().value : undefined;
      if (oldest !== undefined) this.submoduleCheckoutSnapshots.delete(oldest);
    }
    return statuses;
  }

  private async getRecordedSubmoduleCommits(repoPath: string, paths: string[]): Promise<Map<string, string>> {
    const results = await mapWithConcurrency(chunkGitStatusPaths(paths), 4, (batch) => this.runGit(repoPath, [
      "--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...batch
    ]));
    const failed = results.find((result) => result.exitCode !== 0 || result.exceededLimit);
    if (failed) throw new Error(failed.stderr.trim() || failed.error || "Unable to read recorded submodule commits.");
    return new Map(results.flatMap((result) => [...parseGitlinkCommits(result.stdout)]));
  }

  async renameBranch(request: GitRenameBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const source = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in source) return this.createOperationFailure(request.repoPath, source.error);
    const destination = await this.validateBranchName(request.repoPath, request.newBranchName);
    if ("error" in destination) return this.createOperationFailure(request.repoPath, destination.error);
    if (source.branchName === destination.branchName) return this.createOperationFailure(request.repoPath, "Enter a different branch name.");

    const sourceExists = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${source.branchName}`]);
    if (sourceExists.exitCode !== 0) return this.createOperationFailure(request.repoPath, "Branch does not exist.");
    const destinationExists = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${destination.branchName}`]);
    if (destinationExists.exitCode === 0) return this.createOperationFailure(request.repoPath, "Branch already exists.");
    return this.runGitOperation(request.repoPath, ["branch", "-m", source.branchName, destination.branchName]);
  }

  async deleteRemoteBranches(request: GitDeleteRemoteBranchesRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const { repoPath, remoteName } = request;
    const fail = (message: string) => this.createOperationFailure(repoPath, message);
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) return fail(validation.validationErrors.join(" "));
    const remote = await this.validateRemoteName(repoPath, remoteName);
    if ("error" in remote) return fail(remote.error);
    if (remote.remoteName !== remoteName) return fail("Remote is invalid.");
    const names = [...new Set(request.branchNames)];
    if (!names.length) return fail("Select a remote branch.");

    // A push can fan out to several URLs or go to a different repository from the one we fetched.
    const [fetchUrl, pushUrls, refs] = await Promise.all([
      this.runGit(repoPath, ["remote", "get-url", remoteName]),
      this.runGit(repoPath, ["remote", "get-url", "--push", "--all", remoteName]),
      this.runGit(repoPath, ["for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)", "refs/remotes"])
    ]);
    if (fetchUrl.exitCode !== 0 || pushUrls.exitCode !== 0 || pushUrls.stdout.trim() !== fetchUrl.stdout.trim()) {
      return fail("Remote branch deletion requires one push URL that matches the fetch URL.");
    }
    if (refs.exitCode !== 0) return fail(refs.stderr || "Unable to list fetched branches.");
    const prefix = `refs/remotes/${remoteName}/`;
    const tips = new Map<string, string>();
    for (const line of splitLines(refs.stdout)) {
      const [ref, oid, symref] = line.split("\t");
      if (ref?.startsWith(prefix) && oid && !symref) tips.set(ref.slice(prefix.length), oid);
    }
    if (names.some((name) => name === "HEAD" || !tips.has(name))) return fail("Select only fetched branches on this remote.");

    // The server's default branch may have changed since the last fetch.
    const head = await this.runGit(repoPath, ["ls-remote", "--symref", "--", remoteName, "HEAD"], undefined, undefined, undefined, NETWORK_OPERATION_TIMEOUT_MS);
    if (head.exitCode !== 0) return fail(head.stderr || head.error || "Unable to check the remote default branch.");
    const { defaultBranch } = parseRepositoryAccessRefs(head.stdout);
    if (defaultBranch && names.includes(defaultBranch)) return fail(`Cannot delete the default branch ${defaultBranch} on ${remoteName}.`);

    // Pin every deletion to its fetched tip. A stale or protected branch must stop the entire batch.
    const result = await this.runGitOperation(repoPath, [
      "push", "--no-follow-tags", ...(names.length > 1 ? ["--atomic"] : []),
      ...names.map((name) => `--force-with-lease=refs/heads/${name}:${tips.get(name)}`),
      "--", remoteName, ...names.map((name) => `:refs/heads/${name}`)
    ], undefined, undefined, { timeoutMs: NETWORK_OPERATION_TIMEOUT_MS, onOutput });
    if (result.exitCode !== 0 && /stale info|remote ref does not exist/i.test(result.stderr)) {
      return fail("A remote branch changed or was deleted. Fetch and review the branches before trying again.");
    }
    return result;
  }

  async deleteBranch(request: GitDeleteBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const branchNames = [...new Set(request.branchNames.map((name) => name.trim()))];
    if (!branchNames.length || branchNames.some((name) => !name)) return this.createOperationFailure(request.repoPath, "Enter a branch name.");
    if (branchNames.some((name) => name.startsWith("-"))) return this.createOperationFailure(request.repoPath, "Branch name cannot start with a dash.");
    // One listing checks every requested name; an exact match is also a valid ref name, so no per-name check-ref-format spawn is needed.
    const heads = await this.runGit(request.repoPath, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads"]);
    if (heads.exitCode !== 0) return this.createOperationFailure(request.repoPath, heads.stderr.trim() || "Unable to list local branches.");
    const existing = new Set(heads.stdout.split(/\r?\n/).filter(Boolean));
    const missing = branchNames.filter((name) => !existing.has(name));
    if (missing.length) return this.createOperationFailure(request.repoPath, missing.length === 1 ? `Branch ${missing[0]} does not exist.` : `Branches do not exist: ${missing.join(", ")}.`);
    // git branch deletes each ref independently and reports every refusal, so one call covers the whole selection.
    return this.runGitOperation(request.repoPath, ["branch", request.force ? "-D" : "-d", ...branchNames]);
  }

  async fetchLfsVideo(repoPath: string, filePath: string, pointer: GitLfsPointer): Promise<GitOperationResult> {
    const remote = await this.resolveLfsRemote(repoPath);
    if (!remote) return this.createOperationFailure(repoPath, "No remote is available for this LFS preview. Configure the current branch remote or remote.lfsdefault, then retry.");
    if (!this.runner.runBinary) return this.createOperationFailure(repoPath, "Binary process output is unavailable.");

    // A staged or working pointer may not exist at HEAD. Smudge downloads
    // exactly that object into LFS storage. Discard its working-copy output.
    const result = await this.runner.runBinary("git", [
      "-C", repoPath, "-c", `remote.lfsdefault=${remote}`, "-c", "lfs.fetchinclude=", "-c", "lfs.fetchexclude=",
      "-c", "lfs.skipdownloaderrors=false", "lfs", "smudge", "--", filePath
    ], {
      stdin: formatGitLfsPointer(pointer),
      stdoutFilePath: devNull,
      maxBytes: Math.max(pointer.size, 1024),
      env: { ...process.env, GIT_LFS_SKIP_SMUDGE: "0", GIT_LFS_SKIP_DOWNLOAD_ERRORS: "0" },
      timeoutMs: NETWORK_OPERATION_TIMEOUT_MS
    });
    if (result.exitCode !== 0 || result.error || result.exceededLimit) {
      return this.createOperationFailure(repoPath, result.error || result.stderr.trim() || "Unable to download the Git LFS video.");
    }
    const mediaDir = await this.getLfsMediaDir(repoPath);
    if (typeof mediaDir !== "string") return this.createOperationFailure(repoPath, mediaDir.error);
    const stat = await fs.stat(localLfsObjectPath(mediaDir, pointer.oid)).catch(() => null);
    if (!stat?.isFile() || stat.size !== pointer.size) {
      return this.createOperationFailure(repoPath, "The Git LFS video is still missing after the download. Check the remote and LFS storage settings, then retry.");
    }
    // Opening the preview checks the SHA-256 digest before playback.
    return { repoPath, exitCode: 0, stdout: "Downloaded LFS video preview.", stderr: "" };
  }

  async fetchLfsImageVersions(request: GitLfsImageFetchRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) return this.createOperationFailure(request.repoPath, pathResult.error);
    const specs: Array<{ ref: string; path: string }> = [];
    if (request.context === "commit") {
      const hashResult = sanitizeCommitHash(request.hash);
      if ("error" in hashResult) return this.createOperationFailure(request.repoPath, hashResult.error);
      specs.push({ ref: hashResult.hash, path: pathResult.path });
      const parent = await this.runGit(request.repoPath, ["rev-parse", "--verify", `${hashResult.hash}^`]);
      const previousPath = sanitizeSingleRepoPath(request.originalPath ?? request.path);
      if (parent.exitCode === 0 && !("error" in previousPath)) specs.push({ ref: parent.stdout.trim(), path: previousPath.path });
    } else {
      specs.push({ ref: "HEAD", path: pathResult.path });
    }
    const missing: Array<{ ref: string; path: string; pointer: GitLfsPointer; refetch: boolean }> = [];
    const mediaDir = await this.getLfsMediaDir(request.repoPath);
    if (typeof mediaDir !== "string") return this.createOperationFailure(request.repoPath, mediaDir.error);
    let imageCount = 0;
    for (const spec of specs) {
      const pointer = await this.readGitPointer(request.repoPath, `${spec.ref}:${spec.path}`);
      if (!pointer) {
        const version = await this.readGitImage(request.repoPath, `${spec.ref}:${spec.path}`, spec.path, true);
        if (version.kind !== "image" && version.kind !== "missing") return this.createOperationFailure(request.repoPath, "No Git LFS image version is available for this path and revision. Refresh the preview and check the selected file.");
        continue;
      }
      const resolved = await resolveLocalLfsImage(mediaDir, pointer, spec.path, true);
      if (resolved.kind === "lfs-missing" || resolved.kind === "lfs-corrupt") missing.push({ ...spec, pointer, refetch: resolved.kind === "lfs-corrupt" });
      else if (resolved.kind === "image") imageCount += 1;
      else return this.createOperationFailure(request.repoPath, imageFallbackText([resolved]));
    }
    if (missing.length === 0 && imageCount === 0) return this.createOperationFailure(request.repoPath, "No Git LFS image version is available for this path and revision. Refresh the preview and check the selected file.");
    if (missing.length === 0) return { repoPath: request.repoPath, exitCode: 0, stdout: "LFS image preview is already available locally.", stderr: "" };
    const remote = await this.resolveLfsRemote(request.repoPath);
    if (!remote) return this.createOperationFailure(request.repoPath, "No remote is available for this LFS preview. Configure the current branch remote or remote.lfsdefault, then retry.");
    if (missing.some((item) => item.refetch)) {
      const help = await this.runGit(request.repoPath, ["lfs", "fetch", "--help"]);
      if (help.exitCode !== 0 || !/--refetch\b/.test(help.stdout)) return this.createOperationFailure(request.repoPath, "Repairing a corrupt preview requires Git LFS 3.7 or later with --refetch support. Update Git LFS, then retry.");
    }
    const unique = new Map(missing.map((item) => [`${item.ref}\0${item.path}`, item]));
    const runId = randomUUID();
    let stdout = "";
    const failVerification = (message: string): GitOperationResult => {
      onOutput?.(this.createOutputEvent(runId, "lfs-fetch", "stderr", `${message}\n`));
      return { repoPath: request.repoPath, exitCode: -1, stdout, stderr: message };
    };
    for (const item of unique.values()) {
      const include = escapeLfsIncludePath(item.path);
      if (!include) return this.createOperationFailure(request.repoPath, "The selected path cannot be fetched safely with Git LFS.");
      const result = await this.runNamedActionCommand(request.repoPath, "lfs-fetch", runId, [
        "-c", "lfs.fetchrecentalways=false", "-c", "lfs.forceprogress=true",
        "lfs", "fetch", ...(item.refetch ? ["--refetch"] : []), `--include=${include}`, "--exclude=", remote, item.ref
      ], onOutput);
      stdout += result.stdout;
      const error = result.error || (result.terminationReason === "timedOut" ? "LFS image download timed out."
        : result.terminationReason === "aborted" ? "LFS image download was cancelled." : undefined);
      if (error) onOutput?.(this.createOutputEvent(runId, "lfs-fetch", "stderr", `${error}\n`));
      if (result.exitCode !== 0 || error || result.exceededLimit) {
        const stderr = [result.stderr.trimEnd(), error].filter(Boolean).join("\n") || "Unable to download the LFS image preview.";
        return { repoPath: request.repoPath, exitCode: result.exitCode || -1, stdout, stderr };
      }
      const currentMediaDir = await this.getLfsMediaDir(request.repoPath);
      if (typeof currentMediaDir !== "string") return failVerification(currentMediaDir.error);
      const verified = await resolveLocalLfsImage(currentMediaDir, item.pointer, item.path, true);
      if (verified.kind !== "image") return failVerification(verified.kind === "lfs-missing"
        ? "The Git LFS image is still missing after the download. Check the remote and LFS storage settings, then retry."
        : imageFallbackText([verified]));
    }
    return { repoPath: request.repoPath, exitCode: 0, stdout: stdout || "Downloaded LFS image preview.", stderr: "" };
  }

  async getRemoteConfigs(repoPath: string): Promise<GitRemoteConfig[]> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      throw new Error(validation.validationErrors.join(" "));
    }

    return this.readRemoteConfigs(repoPath);
  }

  async addRemote(request: GitAddRemoteRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const name = request.name.trim();
    const url = request.url.trim();
    if (!name) {
      return this.createOperationFailure(request.repoPath, "Enter a remote name.");
    }
    if (!url) {
      return this.createOperationFailure(request.repoPath, "Enter a remote URL.");
    }

    const remotes = await this.readRemoteConfigs(request.repoPath);
    if (remotes.some((remote) => remote.name === name)) {
      return this.createOperationFailure(request.repoPath, "A remote with this name already exists.");
    }

    return this.runGitOperation(request.repoPath, ["remote", "add", name, url]);
  }

  async renameRemote(request: GitRenameRemoteRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const currentName = request.currentName.trim();
    const newName = request.newName.trim();
    if (!currentName || !newName) {
      return this.createOperationFailure(request.repoPath, "Enter a remote name.");
    }

    const remotes = await this.readRemoteConfigs(request.repoPath);
    if (!remotes.some((remote) => remote.name === currentName)) {
      return this.createOperationFailure(request.repoPath, "Remote no longer exists. Refresh and try again.");
    }
    if (currentName !== newName && remotes.some((remote) => remote.name === newName)) {
      return this.createOperationFailure(request.repoPath, "A remote with this name already exists.");
    }
    if (currentName === newName) {
      return this.createOperationFailure(request.repoPath, "Enter a different remote name.");
    }

    return this.runGitOperation(request.repoPath, ["remote", "rename", currentName, newName]);
  }

  async setRemoteUrl(request: GitSetRemoteUrlRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const name = request.name.trim();
    const url = request.url.trim();
    if (!name) {
      return this.createOperationFailure(request.repoPath, "Select a remote.");
    }
    if (!url) {
      return this.createOperationFailure(request.repoPath, "Enter a remote URL.");
    }

    const remote = (await this.readRemoteConfigs(request.repoPath)).find((candidate) => candidate.name === name);
    if (!remote) {
      return this.createOperationFailure(request.repoPath, "Remote no longer exists. Refresh and try again.");
    }
    if (remote.fetchUrls.length !== 1 || remote.pushUrls.length > 0) {
      return this.createOperationFailure(
        request.repoPath,
        "This remote has advanced URL configuration. Use the Git CLI to edit it without discarding URLs."
      );
    }

    return this.runGitOperation(request.repoPath, ["remote", "set-url", name, url]);
  }

  async removeRemote(request: GitRemoveRemoteRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const name = request.name.trim();
    if (!name) {
      return this.createOperationFailure(request.repoPath, "Select a remote.");
    }
    if (!(await this.readRemoteConfigs(request.repoPath)).some((remote) => remote.name === name)) {
      return this.createOperationFailure(request.repoPath, "Remote no longer exists. Refresh and try again.");
    }

    return this.runGitOperation(request.repoPath, ["remote", "remove", name]);
  }

  async publishBranch(
    request: GitPublishBranchRequest,
    onOutput?: GitOutputHandler,
    pushOptions: GitPushExecutionOptions = { tagPushBehavior: DEFAULT_TAG_PUSH_BEHAVIOR }
  ): Promise<GitRunResult> {
    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    const action = "publish";
    const pushSnapshot = { ...pushOptions };

    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createImmediateFailure({
        runId,
        action,
        repoPath: request.repoPath,
        startedAt,
        message: validation.validationErrors.join(" ")
      });
    }

    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) {
      return this.createImmediateFailure({
        runId,
        action,
        repoPath: request.repoPath,
        startedAt,
        message: branchResult.error
      });
    }

    const existingResult = await this.runGit(request.repoPath, [
      "show-ref",
      "--verify",
      "--quiet",
      `refs/heads/${branchResult.branchName}`
    ]);
    if (existingResult.exitCode !== 0) {
      return this.createImmediateFailure({
        runId,
        action,
        repoPath: request.repoPath,
        startedAt,
        message: "Branch does not exist."
      });
    }

    const remoteResult = await this.validateRemoteName(request.repoPath, request.remoteName);
    if ("error" in remoteResult) {
      return this.createImmediateFailure({
        runId,
        action,
        repoPath: request.repoPath,
        startedAt,
        message: remoteResult.error
      });
    }

    const currentBranchResult = await this.runGit(request.repoPath, [
      "branch",
      "--show-current"
    ]);
    if (currentBranchResult.exitCode !== 0 || currentBranchResult.stdout.trim() !== branchResult.branchName) {
      return this.createImmediateFailure({
        runId,
        action,
        repoPath: request.repoPath,
        startedAt,
        message: "Current branch changed before publishing. Refresh and try again."
      });
    }

    const pushResult = await this.executePushPlan(
      request.repoPath,
      action,
      runId,
      planGitPush({
        remoteName: remoteResult.remoteName,
        refspec: branchResult.branchName,
        setUpstream: true
      }, pushSnapshot.tagPushBehavior),
      onOutput,
      pushSnapshot.signal
    );

    return this.createRunResult({
      runId,
      action,
      repoPath: request.repoPath,
      startedAt,
      result: pushResult,
      push: pushResult.push,
      ...(onOutput ? { onOutput } : {})
    });
  }

  /** With `onText`, the diff is delivered only through it, in chunks, and is complete when the exit code is 0. */
  async getStagedDiff(repoPath: string, onText?: (text: string) => void): Promise<GitOperationResult> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(repoPath, validation.validationErrors.join(" "));
    }

    return this.runGitOperation(repoPath, [
      "diff",
      "--cached",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv"
    ], undefined, undefined, { maxOutputBytes: Number.MAX_SAFE_INTEGER, onStdoutText: onText });
  }

  /** With `onText`, the diff and log are delivered only through it, in chunks, and are complete when their exit code is 0. */
  async getBranchRangeContext(
    request: GitBranchRangeRequest,
    onText?: { diff: (text: string) => void; log: (text: string) => void }
  ): Promise<GitBranchRangeContext> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      const failure = this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
      return { diff: failure, log: failure };
    }

    for (const ref of [request.baseRef, request.headRef]) {
      const error = getRefValidationError(ref);
      if (error) {
        const failure = this.createOperationFailure(request.repoPath, error);
        return { diff: failure, log: failure };
      }

      const verifyResult = await this.runGit(request.repoPath, [
        "rev-parse",
        "--verify",
        "--quiet",
        `${ref.trim()}^{commit}`
      ]);
      if (verifyResult.exitCode !== 0) {
        const failure = this.createOperationFailure(request.repoPath, `Unknown git ref: ${ref.trim()}`);
        return { diff: failure, log: failure };
      }
    }

    const baseRef = request.baseRef.trim();
    const headRef = request.headRef.trim();
    const [diff, log] = await Promise.all([
      this.runGitOperation(request.repoPath, [
        "diff",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        `${baseRef}...${headRef}`
      ], undefined, undefined, { onStdoutText: onText?.diff }),
      this.runGitOperation(request.repoPath, [
        "log",
        "--no-color",
        "--format=- %s",
        `${baseRef}..${headRef}`
      ], undefined, undefined, { onStdoutText: onText?.log })
    ]);

    return { diff, log };
  }

  async getDiscardSnapshot(request: GitFileChangesRequest): Promise<string> {
    const pathsResult = sanitizeRepoPaths(request.paths);
    if ("error" in pathsResult) throw new Error(pathsResult.error);
    return this.createDiscardSnapshot(request, await this.readDiscardListing(request, pathsResult.paths));
  }

  private async createDiscardSnapshot(request: GitFileChangesRequest, listing: DiscardListing): Promise<string> {
    // Every part of the snapshot has a fixed size per file, so large binary files fit the git
    // output limit. The raw diff records modes, deletions, type changes, and HEAD and index
    // blobs; the working tree, which Git leaves unhashed in a raw diff, is hashed directly.
    const { paths } = listing;
    const hash = createHash("sha256").update(JSON.stringify([request.side, paths]));
    // The dialog and the confirmation may read the same files in different ways, so order and
    // batches do not matter.
    for (const records of [listing.index, listing.diff]) hash.update("\0").update(JSON.stringify([...new Set(records)].sort()));
    if (request.side === "unstaged") {
      const identities = await mapWithConcurrency(paths, DISCARD_SNAPSHOT_HASH_CONCURRENCY,
        (filePath) => readWorktreeIdentity(request.repoPath, filePath, { fullContent: true }));
      for (const identity of identities) hash.update("\0").update(identity);
    }
    return hash.digest("hex");
  }

  /** Reads the index entries and the raw diff of the selected files. */
  private async readDiscardListing({ repoPath, side }: GitFileChangesRequest, selectedPaths: string[]): Promise<DiscardListing> {
    const paths = [...selectedPaths].sort();
    const diffArgs = ["diff", ...(side === "staged" ? ["--cached"] : []), "--raw", "-z", "--relative", "--no-abbrev", "--no-renames", "--no-color", "--no-ext-diff"];
    const whole = await this.readWholeDiscardListing(repoPath, side, paths, diffArgs);
    if (whole) return whole;

    const index: string[] = [];
    const diff: string[] = [];
    // Literal pathspecs keep a name such as `a*.txt` from also matching `ab.txt`.
    for (const batch of chunkGitStatusPaths(paths)) {
      for (const [args, size, records] of [
        [["ls-files", "--stage", "-z"], 1, index],
        [[...diffArgs, "--ignore-submodules=none"], 2, diff]
      ] as const) {
        const result = await this.runGit(repoPath, ["--literal-pathspecs", ...args, "--", ...batch]);
        const parser = createRecordParser(size, (record) => records.push(record), () => true);
        parser.push(result.stdout);
        if (result.exitCode !== 0 || result.stdoutTruncated || result.exceededLimit || !parser.finish()) {
          throw new Error(result.stderr.trim() || DISCARD_CHECK_FAILED);
        }
      }
    }
    return { paths, index, diff };
  }

  /**
   * Reads each listing of a large selection once. Returns null when the listings must be limited to
   * the selected paths instead, which is also the answer to every doubt or failure.
   *
   * The listings only feed the snapshot, which is compared and never allows a discard by itself: the
   * status check and `git restore` still decide. The diff must fail when Git cannot read the original
   * of an edited file, so it is the same `git diff`. Git opens a file, or its original, only when the
   * file looks changed. Other changed files are excluded, so they are not opened.
   */
  private async readWholeDiscardListing(repoPath: string, side: GitDiffSide, paths: string[], diffArgs: string[]): Promise<DiscardListing | null> {
    if (paths.length < DISCARD_LISTING_MIN_PATHS || !canMatchListedPaths(paths)) return null;
    const selected = new Set(paths);
    const found = new Set<string>();
    const index: string[] = [];
    const diff: string[] = [];
    const others: string[] = [];
    const [indexRead, othersRead] = await Promise.all([
      this.streamGitRecords(repoPath, ["ls-files", "--stage", "-z"], createRecordParser(1, (record) => {
        const filePath = record.slice(record.indexOf("\t") + 1);
        // Submodules, which start with this mode, need the per-path commands.
        if (!selected.has(filePath) || record.startsWith("160000 ")) return;
        found.add(filePath);
        index.push(record);
      }, () => true)),
      side === "staged" || this.streamGitRecords(repoPath, ["--no-optional-locks", "diff-files", "--name-only", "-z", "--relative", "--ignore-submodules=all"],
        createRecordParser(1, (filePath) => { if (!selected.has(filePath)) others.push(filePath); }, () => true))
    ]);
    // Every selected path must be a file in the index. The others must fit one command line; there are
    // many, for example, after a tool touched the whole repository.
    if (!indexRead || !othersRead || found.size !== paths.length || chunkGitStatusPaths(others).length > 1) return null;
    // Excluding `a` excludes `a/b` too. The index can hold both while `a` is in conflict.
    if (others.some((other) => paths.some((filePath) => filePath.startsWith(`${other}/`)))) return null;
    const diffRead = await this.streamGitRecords(repoPath, [
      ...diffArgs, "--ignore-submodules=all", "--", ".", ...others.map((filePath) => `:(exclude,literal)${filePath}`)
    ], createRecordParser(2, (record, filePath) => {
      if (selected.has(filePath)) diff.push(record);
    }, () => true));
    return diffRead ? { paths, index, diff } : null;
  }

  /** Streams one listing. Null when Git fails or its output is incomplete. */
  private async streamGitRecords<T>(repoPath: string, args: string[], parser: GitRecordParser<T>): Promise<T | null> {
    let streamed = false;
    const result = await this.runner.run("git", ["-C", repoPath, ...args], {
      streamStdout: true,
      onOutput: ({ stream, text }) => {
        if (stream !== "stdout") return;
        streamed = true;
        parser.push(text);
      }
    });
    if (result.exitCode !== 0 || result.error || result.stdoutTruncated || result.exceededLimit) return null;
    if (!streamed && result.stdout) parser.push(result.stdout);
    return parser.finish();
  }

  async revertFileChanges(request: GitFileChangesRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const pathsResult = sanitizeRepoPaths(request.paths);
    if ("error" in pathsResult) {
      return this.createOperationFailure(request.repoPath, pathsResult.error);
    }

    if (request.expectedSnapshot !== undefined) {
      try {
        if (await this.getDiscardSnapshot(request) !== request.expectedSnapshot) {
          return this.createOperationFailure(request.repoPath, "The selected files changed. Review the files and try discarding again.");
        }
      } catch (error) {
        return this.createOperationFailure(request.repoPath, error instanceof Error ? error.message : DISCARD_CHECK_FAILED);
      }
    }

    if (request.side === "staged") {
      return this.unstageFiles({
        repoPath: request.repoPath,
        paths: pathsResult.paths
      });
    }

    const statusFiles = await this.getStatusFiles(request.repoPath, pathsResult.paths);
    if (statusFiles.some((statusFile) => statusFile?.indexStatus === "?")) {
      return this.createOperationFailure(
        request.repoPath,
        "Untracked files cannot be reverted. Use Delete to remove this file."
      );
    }

    return this.runGitOperation(request.repoPath, [
      "--literal-pathspecs",
      "restore",
      "--worktree",
      "--pathspec-from-file=-",
      "--pathspec-file-nul"
    ], pathsResult.paths);
  }

  async addPathToIgnore(request: GitIgnorePathRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) {
      return this.createOperationFailure(request.repoPath, pathResult.error);
    }

    const rootResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (rootResult.exitCode !== 0) {
      return this.createOperationFailure(
        request.repoPath,
        rootResult.stderr.trim() || "Unable to locate repository root."
      );
    }

    const repoRoot = rootResult.stdout.trim();
    const ignorePath = path.join(repoRoot, ".gitignore");

    try {
      const existing = await readTextIfExists(ignorePath);
      const pattern = escapeGitIgnorePattern(pathResult.path, shouldEscapeIgnoreSpaces(existing));
      const lines = existing.split(/\r?\n/);
      const hasPattern = lines.some((line) => {
        const trimmed = line.trim();
        return trimmed.length > 0 && !trimmed.startsWith("#") && trimmed === pattern;
      });

      if (hasPattern) {
        return {
          repoPath: request.repoPath,
          exitCode: 0,
          stdout: "Path is already ignored.",
          stderr: ""
        };
      }

      const prefix = existing.length === 0 || existing.endsWith("\n") ? existing : `${existing}\n`;
      await fs.writeFile(ignorePath, `${prefix}${pattern}\n`, "utf8");

      return {
        repoPath: request.repoPath,
        exitCode: 0,
        stdout: "Path added to .gitignore.",
        stderr: ""
      };
    } catch (error) {
      return this.createOperationFailure(
        request.repoPath,
        error instanceof Error ? error.message : "Unable to update .gitignore."
      );
    }
  }

  async runGitAction(
    request: GitRunRequest,
    onOutput?: GitOutputHandler,
    pushOptions: GitPushExecutionOptions = { tagPushBehavior: DEFAULT_TAG_PUSH_BEHAVIOR }
  ): Promise<GitRunResult> {
    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    const pushSnapshot = { ...pushOptions };

    if (!isGitAction(request.action)) {
      return this.createImmediateFailure({
        runId,
        action: String(request.action),
        repoPath: request.repoPath,
        startedAt,
        message: "Unsupported git action."
      });
    }

    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createImmediateFailure({
        runId,
        action: request.action,
        repoPath: request.repoPath,
        startedAt,
        message: validation.validationErrors.join(" ")
      });
    }

    const pullSnapshot = request.action === "pull"
      ? await this.preparePullRecovery(request.repoPath)
      : null;
    const result = request.action === "push"
      ? await this.runPush(request, runId, onOutput, pushSnapshot)
      : await this.runActionCommand(request, runId, await gitSyncArgs(this.runner, request.repoPath, request.action, pullSnapshot?.branchName), onOutput);
    const pullRecovery = pullSnapshot
      ? await runAfterInterruption(() => this.finishPullRecoveryAttempt(request.repoPath, pullSnapshot, result.exitCode))
      : null;

    const endedAt = new Date().toISOString();
    onOutput?.(
      this.createOutputEvent(
        runId,
        request.action,
        "system",
        `\n${request.action} exited with code ${result.exitCode}.\n`
      )
    );

    return {
      runId,
      action: request.action,
      repoPath: request.repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr,
      startedAt,
      endedAt,
      ...(request.action === "push" ? { push: (result as GitPushExecutionResult).push } : {}),
      ...(pullRecovery ? { pullRecovery } : {})
    };
  }

  async getPullRecovery(repoPath: string): Promise<GitPullRecovery | null> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) return null;
    return this.presentPullRecovery(repoPath, await this.readPullRecovery(repoPath));
  }

  async resolvePullRecovery(request: GitPullRecoveryRequest): Promise<GitPullRecoveryResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createPullRecoveryFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const branchResult = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branchResult) return this.createPullRecoveryFailure(request.repoPath, branchResult.error);
    const reviewed = request.reviewed
      ? pullRecoveryReviewState(request.reviewed)
      : this.reviewedPullRecoveries.get(pullRecoveryReviewKey(request.repoPath, branchResult.branchName));
    const recovery = this.presentPullRecovery(request.repoPath, await this.settlePullRecovery(request.repoPath, branchResult.branchName));
    if (!recovery) {
      return this.createPullRecoveryFailure(request.repoPath, `There is no pull recovery left to resolve for ${branchResult.branchName}. Nothing was changed. Pull again to check the remote branch.`);
    }

    if (request.action === "continue" || request.action === "abort") {
      if (recovery.phase !== "rebase-conflicts") {
        return this.createPullRecoveryFailure(request.repoPath, "No pull recovery rebase is in progress.", recovery);
      }
      const operation = await this.runGitOperation(
        request.repoPath,
        request.action === "continue"
          ? ["-c", "core.editor=true", "rebase", "--continue"]
          : ["rebase", "--abort"],
        undefined,
        undefined,
        { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS }
      );
      const nextRecovery = await this.readRecoveryAfterAction(request.repoPath, recovery.branchName);
      if (request.action === "abort") {
        return {
          ...operation,
          outcome: operation.exitCode === 0 ? "ready" : "failed",
          recovery: nextRecovery,
          recoveryRef: null
        };
      }
      if (operation.exitCode === 0) {
        return this.completePullRecovery(request.repoPath, recovery, operation);
      }
      return {
        ...operation,
        outcome: nextRecovery?.phase === "rebase-conflicts" ? "conflicts" : "failed",
        recovery: nextRecovery,
        recoveryRef: null
      };
    }

    if (recovery.phase !== "ready") {
      return this.createPullRecoveryFailure(request.repoPath, "Resolve or abort the current rebase before starting another recovery action.", recovery);
    }
    if (recovery.workingFiles !== "clean") {
      return this.createPullRecoveryFailure(
        request.repoPath,
        recovery.workingFiles === "changed"
          ? "Commit or stash working-file changes before resolving the remote history change."
          : "Git could not check the working files for changes. Nothing was changed. Fix the problem that \"git status\" reports, then try again.",
        recovery
      );
    }

    const currentBranch = await this.runGit(request.repoPath, ["branch", "--show-current"]);
    if (currentBranch.exitCode !== 0 || currentBranch.stdout.trim() !== recovery.branchName) {
      return this.createPullRecoveryFailure(request.repoPath, `Switch to ${recovery.branchName} before resolving its remote history change.`, recovery);
    }
    if (reviewed !== pullRecoveryReviewState(recovery)) {
      return this.createPullRecoveryFailure(
        request.repoPath,
        "The remote branch or your local branch changed since you reviewed this. Nothing was changed. Review the updated details, then try again.",
        recovery
      );
    }
    if (request.action === "reapply" && (!recovery.canReapply || recovery.localCommitCount === 0)) {
      return this.createPullRecoveryFailure(request.repoPath, "These commits cannot be reapplied automatically. Match the remote or review the branch manually.", recovery);
    }

    const replaced = await this.listFilesReplacedByRecovery(request.repoPath, recovery, request.action);
    if (replaced === null || replaced.length > 0) {
      return this.createPullRecoveryFailure(request.repoPath, replaced === null
        ? "Git could not compare your files with the remote branch. Nothing was changed. Try again."
        : `Git would replace files that it does not track here, and your copies would be lost: ${formatPathList(replaced)}. Nothing was changed. Move your copies out of the repository, then try again.`, recovery);
    }
    if (request.action === "match") return this.matchRemoteBranch(request.repoPath, recovery);

    const recoveryRef = pullRecoveryRef(recovery.branchName);
    // Git writes the recovery point only if HEAD still is the reviewed commit.
    const checkpoint = await this.runGitOperation(request.repoPath, ["update-ref", "--stdin"], undefined,
      `verify HEAD ${recovery.originalHeadOid}\nupdate ${recoveryRef} ${recovery.originalHeadOid}\n`);
    if (checkpoint.exitCode !== 0) {
      return this.createRefusedRecoveryFailure(request.repoPath, recovery, checkpoint.stderr || "Unable to create the recovery point.");
    }

    const operation = await this.runGitOperation(request.repoPath, [
      "rebase",
      "--onto",
      recovery.newUpstreamOid,
      recovery.oldUpstreamOid,
      recovery.branchName
    ], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
    if (operation.exitCode === 0) {
      return this.completePullRecovery(request.repoPath, recovery, operation);
    }

    const nextRecovery = await this.readRecoveryAfterAction(request.repoPath, recovery.branchName);
    return {
      ...operation,
      outcome: nextRecovery?.phase === "rebase-conflicts" ? "conflicts" : "failed",
      recovery: nextRecovery,
      recoveryRef
    };
  }

  /** Lists untracked and ignored files that a pull recovery would replace. Returns null when Git could not tell. */
  private async listFilesReplacedByRecovery(repoPath: string, recovery: GitPullRecovery, action: "match" | "reapply"): Promise<string[] | null> {
    const rootResult = await this.runGit(repoPath, ["rev-parse", "--show-toplevel"]);
    const root = rootResult.stdout.trim();
    if (rootResult.exitCode !== 0 || !root) return null;
    const { originalHeadOid, newUpstreamOid, oldUpstreamOid } = recovery;
    const readChanges = (args: string[]): Promise<RawChanges | null> =>
      this.streamGitRecords(root, [...args, "--raw", "-z", "--no-renames"], createRawChangesParser());
    // "T" includes a submodule that becomes a file, which removes everything in its folder.
    const target = await readChanges(["diff-tree", "-r", "--diff-filter=AT", originalHeadOid, newUpstreamOid]);
    if (!target) return null;
    const { written } = target;
    if (action === "reapply") {
      const replayed = await readChanges(["log", "--no-merges", "--no-show-signature", "--format=", `${oldUpstreamOid}..${originalHeadOid}`]);
      if (!replayed) return null;
      // A rebase writes the files of every commit on the way. Those that are not tracked as files now were also deleted
      // or a submodule in one of them.
      for (const [file, { onlySubmodule }] of replayed.written) {
        if (replayed.deleted.has(file) || replayed.submodules.has(file)) written.set(file, { onlySubmodule: onlySubmodule && written.get(file)?.onlySubmodule !== false });
      }
    }
    return findReplacedUntrackedFiles(root, written, async (paths) => {
      const tracked: string[] = [];
      for (const batch of chunkGitStatusPaths(paths.map((filePath) => `:(literal,icase)${filePath}`))) {
        const parser = createRecordParser(1, (listed) => { tracked.push(listed); }, () => true);
        if (!await this.streamGitRecords(root, ["ls-files", "-z", "--", ...batch], parser)) return null;
      }
      return tracked;
    });
  }

  /**
   * Makes the branch and its files match the reviewed upstream. `git reset --hard` would also discard a commit or an edit
   * that appears after the last check. Here Git itself refuses: it moves the branch only from the reviewed commit, and
   * `read-tree` without `--reset` never replaces a tracked file that was edited.
   */
  private async matchRemoteBranch(repoPath: string, recovery: GitPullRecovery): Promise<GitPullRecoveryResult> {
    const { originalHeadOid, newUpstreamOid, branchName } = recovery;
    const branchRef = `refs/heads/${branchName}`;
    const updateFiles = ["read-tree", "-m", "-u", originalHeadOid, newUpstreamOid];
    const options = { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS };
    // Always runs to its end, so that a cancellation cannot leave it unknown whether the branch moved.
    const moveBranch = (toOid: string, fromOid: string, updates = ""): Promise<GitOperationResult> => runAfterInterruption(() => this.runGitOperation(
      repoPath, ["update-ref", "-m", `reset: moving to ${toOid}`, "--stdin"], undefined, `${updates}update ${branchRef} ${toOid} ${fromOid}\n`
    ));

    // The refresh finds edits and deletions, and updates timestamps that would make `read-tree` refuse an unchanged file.
    for (const check of [["update-index", "--refresh"], [...updateFiles, "-n"]]) {
      const result = await this.runGitOperation(repoPath, check, undefined, undefined, options);
      if (result.exitCode !== 0) {
        return this.createRefusedRecoveryFailure(repoPath, recovery, isOperationInterrupted()
          ? "The operation was stopped. Nothing was changed."
          : joinMessages("Git could not update your files. Nothing was changed.", result.stderr));
      }
    }

    const moved = await moveBranch(newUpstreamOid, originalHeadOid, `update ${pullRecoveryRef(branchName)} ${originalHeadOid}\n`);
    if (moved.exitCode !== 0) return this.createRefusedRecoveryFailure(repoPath, recovery, moved.stderr || "Git could not match the remote branch.");

    const head = await runAfterInterruption(() => this.runGit(repoPath, ["symbolic-ref", "--quiet", "HEAD"]));
    const isCheckedOut = head.exitCode === 0 && head.stdout.trim() === branchRef;
    const files = isCheckedOut ? await this.runGitOperation(repoPath, updateFiles, undefined, undefined, options) : null;
    if (files?.exitCode === 0) return this.completePullRecovery(repoPath, recovery, files);

    const restored = await moveBranch(originalHeadOid, newUpstreamOid);
    const latest = await this.readRecoveryAfterAction(repoPath, branchName);
    const fail = (message: string): GitPullRecoveryResult => this.createPullRecoveryFailure(repoPath, message, latest);
    if (restored.exitCode !== 0) {
      return fail(`${branchName} changed while Githead matched the remote branch. Its earlier commit is saved as ${pullRecoveryRef(branchName)}. Review the branch before you try again.`);
    }
    if (!files) return fail(`Switch to ${branchName} before resolving its remote history change.`);
    // Git had accepted the update, so it was stopped or failed between two files.
    return fail(latest?.workingFiles === "clean"
      ? joinMessages(`${branchName} and your files were left as they were.`, files.stderr)
      : joinMessages(
        `Git stopped before it had updated all files. ${branchName} is on its earlier commit again, but some files can be missing or already match the remote branch. Review the files in Changes, keep your own edits and discard the rest, then try again.`,
        files.stderr
      ));
  }

  /** Reports an action that changed nothing, with what the user has to review now. */
  private async createRefusedRecoveryFailure(repoPath: string, recovery: GitPullRecovery, message: string): Promise<GitPullRecoveryResult> {
    const latest = await this.readRecoveryAfterAction(repoPath, recovery.branchName);
    if (!latest) return this.createPullRecoveryFailure(repoPath, `The branches changed, so this pull recovery no longer applies to ${recovery.branchName}. Githead changed nothing. Pull again to check the remote branch.`);
    if (latest.originalHeadOid !== recovery.originalHeadOid) {
      return this.createPullRecoveryFailure(repoPath, "Your local branch changed since you reviewed this. Nothing was changed. Review the updated details, then try again.", latest);
    }
    if (latest.workingFiles === "changed") {
      return this.createPullRecoveryFailure(repoPath, "Your working files changed since you reviewed this. Nothing was changed. Review them, then try again.", latest);
    }
    return this.createPullRecoveryFailure(repoPath, message, latest);
  }

  async runConfiguredAction(
    request: GitConfiguredActionRunRequest,
    onOutput?: GitOutputHandler
  ): Promise<GitRunResult> {
    const startedAt = new Date().toISOString();
    const runId = randomUUID();
    const requestedName = request.name.trim();

    if (!requestedName) {
      return this.createImmediateFailure({
        runId,
        action: "Actions",
        repoPath: request.repoPath,
        startedAt,
        message: "Configured action name is required."
      });
    }

    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createImmediateFailure({
        runId,
        action: requestedName,
        repoPath: request.repoPath,
        startedAt,
        message: validation.validationErrors.join(" ")
      });
    }

    const rootResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (rootResult.exitCode !== 0) {
      return this.createImmediateFailure({
        runId,
        action: requestedName,
        repoPath: request.repoPath,
        startedAt,
        message: rootResult.stderr.trim() || "Unable to locate repository root."
      });
    }

    const repoRoot = rootResult.stdout.trim();
    const actionsConfig = await readActionsConfig(repoRoot);
    if (actionsConfig.error) {
      return this.createImmediateFailure({
        runId,
        action: requestedName,
        repoPath: request.repoPath,
        startedAt,
        message: actionsConfig.error
      });
    }

    const configuredAction = actionsConfig.actions.find((action) => getActionKey(action.name) === getActionKey(requestedName));
    if (!configuredAction) {
      return this.createImmediateFailure({
        runId,
        action: requestedName,
        repoPath: request.repoPath,
        startedAt,
        message: "Configured action not found."
      });
    }
    if (!areConfiguredActionsEqual(configuredAction, request.expectedAction)) {
      return this.createImmediateFailure({
        runId,
        action: requestedName,
        repoPath: request.repoPath,
        startedAt,
        message: "Configured action changed after it was displayed. Refresh the repository and review the current command before running it."
      });
    }

    const shellCommand = getConfiguredActionCommand(configuredAction, request.inputValues);
    if ("error" in shellCommand) {
      return this.createImmediateFailure({
        runId,
        action: configuredAction.name,
        repoPath: request.repoPath,
        startedAt,
        message: shellCommand.error
      });
    }
    const displayCommand = formatInvocation([shellCommand.command, ...shellCommand.args]);
    onOutput?.(this.createOutputEvent(runId, configuredAction.name, "system", `> ${displayCommand}\n`));

    const result = await this.runner.run(shellCommand.command, shellCommand.args, {
      cwd: repoRoot,
      ...createTerminalColorRunOptions(),
      timeoutMs: CONFIGURED_ACTION_TIMEOUT_MS,
      // The activity log receives all output as it streams and caps what it keeps. The result needs only the end.
      outputMode: "tail",
      maxOutputBytes: CONFIGURED_ACTION_RESULT_TAIL_BYTES,
      truncatedMarker: "... older output trimmed ...\n",
      onOutput: (output) => {
        onOutput?.(this.createOutputEvent(runId, configuredAction.name, output.stream, output.text));
      }
    });

    const endedAt = new Date().toISOString();
    onOutput?.(
      this.createOutputEvent(
        runId,
        configuredAction.name,
        "system",
        `\n${configuredAction.name} exited with code ${result.exitCode}.\n`
      )
    );

    return {
      runId,
      action: configuredAction.name,
      repoPath: request.repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.error ? `${result.stderr}${result.error}` : result.stderr,
      startedAt,
      endedAt
    };
  }

  async inspectConfiguredActionScript(request: GitConfiguredActionScriptInspectRequest): Promise<GitScriptActionResolution> {
    const rootResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (rootResult.exitCode !== 0) {
      return createScriptInspectionFailure(rootResult.stderr.trim() || "Unable to locate repository root.");
    }

    return resolveScriptAction(rootResult.stdout.trim(), request);
  }

  async saveConfiguredActions(request: GitConfiguredActionSaveRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    }

    const rootResult = await this.runGit(request.repoPath, [
      "rev-parse",
      "--show-toplevel"
    ]);
    if (rootResult.exitCode !== 0) {
      return this.createOperationFailure(
        request.repoPath,
        rootResult.stderr.trim() || "Unable to locate repository root."
      );
    }

    return saveActionsConfigFile(rootResult.stdout.trim(), request);
  }

  private async preparePullRecovery(repoPath: string): Promise<PullRecoverySnapshot | null> {
    const branchResult = await this.runGit(repoPath, ["branch", "--show-current"]);
    const branchName = branchResult.stdout.trim();
    if (branchResult.exitCode !== 0 || !branchName) return null;

    const [headResult, upstreamResult] = await runEffect(Effect.all([
      this.runGitEffect(repoPath, ["rev-parse", "--verify", "HEAD"]),
      this.runGitEffect(repoPath, ["rev-parse", "--verify", "@{upstream}"])
    ], { concurrency: "unbounded" }));
    const originalHeadOid = headResult.stdout.trim();
    const oldUpstreamOid = upstreamResult.stdout.trim();
    if (headResult.exitCode !== 0 || upstreamResult.exitCode !== 0 || !originalHeadOid || !oldUpstreamOid) return null;

    const baseRef = pullBaseRef(branchName);
    // The all-zero old value makes Git refuse to replace an earlier record.
    const created = await this.runGit(repoPath, ["update-ref", baseRef, oldUpstreamOid, "0".repeat(oldUpstreamOid.length)]);
    if (created.exitCode !== 0 && !await this.settlePullRecovery(repoPath, branchName)) {
      // An unresolved record keeps its base: the upstream is already rewritten, so it cannot show the change again.
      const baseUpdate = await this.runGit(repoPath, ["update-ref", baseRef, oldUpstreamOid]);
      if (baseUpdate.exitCode !== 0) return null;
    }
    const headUpdate = await this.runGit(repoPath, ["update-ref", pullHeadRef(branchName), originalHeadOid]);
    if (headUpdate.exitCode !== 0) {
      if (created.exitCode === 0) await this.runGit(repoPath, ["update-ref", "-d", baseRef]);
      return null;
    }

    return { branchName };
  }

  private async finishPullRecoveryAttempt(
    repoPath: string,
    snapshot: PullRecoverySnapshot,
    exitCode: number
  ): Promise<GitPullRecovery | null> {
    if (exitCode !== 0) {
      return this.presentPullRecovery(repoPath, await this.settlePullRecovery(repoPath, snapshot.branchName));
    }
    await this.clearPendingPullRecovery(repoPath, snapshot.branchName);
    return null;
  }

  /** Reads the pending recovery of `branchName`, or of the branch that is checked out or being rebased. */
  private async readPullRecovery(repoPath: string, branchName?: string): Promise<GitPullRecovery | null> {
    const branch = branchName ?? await this.getPullRecoveryBranch(repoPath);
    const record = branch ? await this.inspectPullRecovery(repoPath, branch) : null;
    return record?.status === "pending" ? record.recovery : null;
  }

  /**
   * Like `readPullRecovery`, but also deletes a record that no longer applies. Only for callers that hold the
   * repository's operation lock: a running pull starts with a record that is not needed yet.
   */
  private async settlePullRecovery(repoPath: string, branchName?: string): Promise<GitPullRecovery | null> {
    const branch = branchName ?? await this.getPullRecoveryBranch(repoPath);
    if (!branch) return null;
    const record = await this.inspectPullRecovery(repoPath, branch);
    if (record.status === "obsolete") await this.clearPendingPullRecovery(repoPath, branch);
    return record.status === "pending" ? record.recovery : null;
  }

  private async getPullRecoveryBranch(repoPath: string): Promise<string | null> {
    const currentBranch = await this.runGit(repoPath, ["branch", "--show-current"]);
    if (currentBranch.exitCode !== 0) return null;
    if (currentBranch.stdout.trim()) return currentBranch.stdout.trim();
    // HEAD is detached during a rebase.
    const operation = await this.operationRecovery.detect(repoPath);
    return operation?.kind === "rebase" ? operation.originalBranch : null;
  }

  private async inspectPullRecovery(repoPath: string, branchName: string): Promise<PullRecoveryRecord> {
    const baseResult = await this.runGit(repoPath, ["show-ref", "--hash", "--verify", pullBaseRef(branchName)]);
    const oldUpstreamOid = baseResult.stdout.trim();
    if (baseResult.exitCode !== 0 || !oldUpstreamOid) return { status: "none" };

    const branchResult = await this.runGit(repoPath, [
      "for-each-ref",
      `refs/heads/${branchName}`,
      "--format=%(upstream:short)%00%(upstream)%00%(objectname)"
    ]);
    if (branchResult.exitCode !== 0) return { status: "none" };
    // During a rebase, the branch still points to its original commit.
    const [upstreamName = "", upstreamRef = "", headOid = ""] = branchResult.stdout.trim().split("\0");
    if (!upstreamName || !upstreamRef || !headOid) return { status: "obsolete" };

    const [upstreamResult, pulledHeadResult, operationState, statusResult, currentBranchResult] = await Promise.all([
      this.runGit(repoPath, ["rev-parse", "--verify", "--quiet", `${upstreamRef}^{commit}`]),
      this.runGit(repoPath, ["show-ref", "--hash", "--verify", pullHeadRef(branchName)]),
      this.operationRecovery.detect(repoPath),
      this.runGit(repoPath, ["status", "--porcelain", "--untracked-files=all"]),
      this.runGit(repoPath, ["branch", "--show-current"])
    ]);
    const newUpstreamOid = upstreamResult.stdout.trim();
    if (upstreamResult.exitCode !== 0 || !newUpstreamOid) return { status: "none" };

    const isRebasing = operationState?.kind === "rebase" && operationState.originalBranch === branchName;
    const [rewritten, headHasOld, headHasNew, localCountResult] = await Promise.all([
      this.isAncestor(repoPath, oldUpstreamOid, newUpstreamOid).then((contained) => contained === null ? null : !contained),
      this.isAncestor(repoPath, oldUpstreamOid, headOid),
      this.isAncestor(repoPath, newUpstreamOid, headOid),
      this.runGit(repoPath, ["rev-list", "--count", `${oldUpstreamOid}..${headOid}`])
    ]);
    if (rewritten === null || headHasOld === null || headHasNew === null || localCountResult.exitCode !== 0) return { status: "none" };
    const movedOffOldUpstream = !headHasOld && headOid !== pulledHeadResult.stdout.trim();
    if (!rewritten || (!isRebasing && (headHasNew || movedOffOldUpstream))) return { status: "obsolete" };

    return {
      status: "pending",
      recovery: {
        branchName,
        upstreamName,
        oldUpstreamOid,
        newUpstreamOid,
        originalHeadOid: headOid,
        localCommitCount: parseNonNegativeInteger(localCountResult.stdout),
        workingFiles: statusResult.exitCode !== 0 ? "unknown" : statusResult.stdout.length > 0 ? "changed" : "clean",
        canReapply: isRebasing || (headHasOld && currentBranchResult.stdout.trim() === branchName),
        phase: isRebasing ? "rebase-conflicts" : "ready"
      }
    };
  }

  /** Returns null when Git could not tell. */
  private async isAncestor(repoPath: string, ancestorOid: string, oid: string): Promise<boolean | null> {
    const result = await this.runGit(repoPath, ["merge-base", "--is-ancestor", ancestorOid, oid]);
    // A stopped command can report any exit code.
    if ((result.terminationReason ?? "exited") !== "exited") return null;
    return result.exitCode === 0 ? true : result.exitCode === 1 ? false : null;
  }

  /** Remembers what the user is about to review. Every recovery returned to the renderer must pass through here. */
  private presentPullRecovery(repoPath: string, recovery: GitPullRecovery | null): GitPullRecovery | null {
    if (recovery) {
      this.reviewedPullRecoveries.set(pullRecoveryReviewKey(repoPath, recovery.branchName), pullRecoveryReviewState(recovery));
    }
    return recovery;
  }

  private readRecoveryAfterAction(repoPath: string, branchName: string): Promise<GitPullRecovery | null> {
    return runAfterInterruption(async () =>
      this.presentPullRecovery(repoPath, await this.settlePullRecovery(repoPath, branchName)));
  }

  private async completePullRecovery(
    repoPath: string,
    recovery: GitPullRecovery,
    operation: GitOperationResult
  ): Promise<GitPullRecoveryResult> {
    // A rebase that was started elsewhere can end without the new upstream in the branch.
    const remaining = await this.readRecoveryAfterAction(repoPath, recovery.branchName);
    if (remaining) return { ...operation, outcome: "ready", recovery: remaining, recoveryRef: null };
    return {
      ...operation,
      stdout: `${operation.stdout}${operation.stdout.endsWith("\n") || !operation.stdout ? "" : "\n"}Recovery point: ${pullRecoveryRef(recovery.branchName)}\n`,
      outcome: "complete",
      recovery: null,
      recoveryRef: pullRecoveryRef(recovery.branchName)
    };
  }

  private async clearPendingPullRecovery(repoPath: string, branchName: string): Promise<void> {
    await this.runGit(repoPath, ["update-ref", "-d", pullBaseRef(branchName)]);
    await this.runGit(repoPath, ["update-ref", "-d", pullHeadRef(branchName)]);
  }

  private createPullRecoveryFailure(
    repoPath: string,
    message: string,
    recovery: GitPullRecovery | null = null
  ): GitPullRecoveryResult {
    return {
      ...this.createOperationFailure(repoPath, message),
      outcome: "failed",
      recovery,
      recoveryRef: null
    };
  }

  /**
   * Validates a repository for read paths. A successful check is reused by
   * later reads, so a warm read spawns only the command it needs; a failed
   * read revalidates (see readFailureMessage) so a repository that became
   * invalid still reports the same user-facing error as validateRepo.
   */
  private async resolveReadContext(repoPath: string): Promise<RepoReadContext | { error: string }> {
    const repoKey = immutableRepoKey(repoPath);
    if (!repoKey) {
      const validation = await this.validateRepo(repoPath);
      return validation.isValid
        ? { repoKey: repoPath.trim(), paths: null, reused: false }
        : { error: validation.validationErrors.join(" ") };
    }

    const { context, reused, ownLoad } = await this.readContexts.resolve(
      repoKey,
      isInBackgroundProcessLane(),
      async () => {
        const loaded = await this.loadReadContext(repoPath, repoKey);
        return { context: loaded.context, meta: loaded.result };
      }
    );
    if (context) return { ...context, reused };

    // A check this request started ran under its own signal, so a normal Git
    // failure already carries the precise error; reusing it avoids a second
    // spawn for every invalid repository. Host exits and cancellations still
    // fall through to validateRepo so a replacement host can retry.
    if (ownLoad?.meta) {
      const result = ownLoad.meta;
      if ((result.terminationReason === undefined || result.terminationReason === "exited") && !result.error) {
        return { error: repositoryValidationFromResult(repoPath, result).validationErrors.join(" ") };
      }
    }

    // The shared check may have run under another request's cancelled signal,
    // so this request validates on its own to report the precise error.
    const validation = await this.validateRepo(repoPath);
    return validation.isValid
      ? { repoKey, paths: null, reused: false }
      : { error: validation.validationErrors.join(" ") };
  }

  private async loadReadContext(
    repoPath: string,
    repoKey: string
  ): Promise<{ context: Omit<RepoReadContext, "reused"> | null; result: ProcessResult }> {
    const result = await this.runGit(repoPath, [
      "rev-parse",
      "--is-inside-work-tree",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-dir",
      "--git-common-dir"
    ]);
    const lines = result.stdout.replace(/\r?\n$/, "").split(/\r?\n/);
    if (result.exitCode !== 0 || lines[0]?.trim() !== "true") return { context: null, result };
    const [, topLevel = "", gitDir = "", commonDir = ""] = lines;
    const paths = lines.length === 4 && [topLevel, gitDir, commonDir].every((value) => path.isAbsolute(value))
      ? { topLevel, gitDir, commonDir }
      : null;
    return { context: { repoKey, paths }, result };
  }

  private async readFingerprint(context: RepoReadContext): Promise<string | null> {
    return context.paths
      ? readRepoFingerprint(repoFingerprintPaths(context.paths), this.fingerprintStat)
      : null;
  }

  /**
   * Returns the message for a failed read. When the read reused an earlier
   * validation, the repository is checked again so a folder that stopped
   * being a repository reports the same error as an upfront validation.
   */
  private async readFailureMessage(
    repoPath: string,
    context: RepoReadContext,
    result: Pick<ProcessResult, "terminationReason">,
    message: string
  ): Promise<string> {
    return await this.revalidateAfterReadFailure(repoPath, context, result) ?? message;
  }

  /**
   * Checks the repository again after a failed read that reused an earlier
   * validation. Returns the validation error, or null when the repository is
   * still valid or the read was not reused or was interrupted.
   */
  private async revalidateAfterReadFailure(
    repoPath: string,
    context: RepoReadContext,
    result: Pick<ProcessResult, "terminationReason">
  ): Promise<string | null> {
    const interrupted = result.terminationReason === "aborted" || result.terminationReason === "timedOut";
    if (!context.reused || interrupted) return null;
    this.readContexts.forget([context.repoKey]);
    this.historyPages.invalidateRepo(context.repoKey);
    const validation = await this.validateRepo(repoPath);
    return validation.isValid ? null : validation.validationErrors.join(" ");
  }

  private async validateRepo(repoPath: string): Promise<Pick<RepoSummary, "isValid" | "validationErrors" | "safeDirectory">> {
    if (!repoPath.trim()) {
      return {
        isValid: false,
        validationErrors: [
          "Select a repository folder."
        ],
        safeDirectory: null
      };
    }

    const result = await this.runGit(repoPath, [
      "rev-parse",
      "--is-inside-work-tree"
    ]);
    return repositoryValidationFromResult(repoPath, result);
  }

  private async validateWorktreeDestination(repoPath: string, destinationPath: string): Promise<{ path: string } | { error: string }> {
    const trimmed = destinationPath.trim();
    if (!trimmed || !path.isAbsolute(trimmed)) return { error: "Choose an absolute worktree destination." };
    const normalized = path.normalize(trimmed);
    try {
      await fs.stat(normalized);
      return { error: "Worktree destination already exists." };
    } catch (error) {
      if (!isNodeError(error) || error.code !== "ENOENT") return { error: "Unable to inspect the worktree destination." };
    }
    try {
      const parent = await fs.stat(path.dirname(normalized));
      if (!parent.isDirectory()) return { error: "Worktree destination parent is not a folder." };
    } catch {
      return { error: "Worktree destination parent does not exist." };
    }
    const list = await this.getWorktrees(repoPath);
    if (list.worktrees.some((worktree) => isPathInside(normalized, worktree.path))) {
      return { error: "Worktree destination cannot be inside an existing worktree." };
    }
    return { path: normalized };
  }

  private async validateBranchName(repoPath: string, branchName: string): Promise<
    { branchName: string } | { error: string }
  > {
    const trimmedBranchName = branchName.trim();

    if (!trimmedBranchName) {
      return {
        error: "Enter a branch name."
      };
    }

    if (trimmedBranchName.startsWith("-")) {
      return {
        error: "Branch name cannot start with a dash."
      };
    }

    const result = await this.runGit(repoPath, [
      "check-ref-format",
      "--branch",
      trimmedBranchName
    ]);

    if (result.exitCode !== 0) {
      return {
        error: result.stderr.trim() || "Branch name is invalid."
      };
    }

    return {
      branchName: result.stdout.trim() || trimmedBranchName
    };
  }

  private async validateTagName(repoPath: string, tagName: string): Promise<{ tagName: string } | { error: string }> {
    const trimmedTagName = tagName.trim();

    if (!trimmedTagName) {
      return {
        error: "Enter a tag name."
      };
    }

    if (trimmedTagName.startsWith("-")) {
      return {
        error: "Tag name cannot start with a dash."
      };
    }

    const result = await this.runGit(repoPath, [
      "check-ref-format",
      "--allow-onelevel",
      `refs/tags/${trimmedTagName}`
    ]);

    if (result.exitCode !== 0) {
      return {
        error: result.stderr.trim() || "Tag name is invalid."
      };
    }

    return {
      tagName: trimmedTagName
    };
  }

  private async pushTag(repoPath: string, remoteName: string, tagName: string, deleteRemote: boolean): Promise<GitOperationResult> {
    const remoteResult = await this.validateRemoteName(repoPath, remoteName);
    if ("error" in remoteResult) {
      return this.createOperationFailure(repoPath, remoteResult.error);
    }

    return this.runGitOperation(repoPath, [
      "push",
      remoteResult.remoteName,
      deleteRemote ? `:refs/tags/${tagName}` : `refs/tags/${tagName}`
    ]);
  }

  private async validateRemoteName(repoPath: string, remoteName: string): Promise<{ remoteName: string } | { error: string }> {
    const validatedRemote = validateGitPushRemoteName(remoteName);
    if ("error" in validatedRemote) return validatedRemote;
    const { remoteName: trimmedRemoteName } = validatedRemote;

    const result = await this.runGit(repoPath, [
      "remote"
    ]);

    if (result.exitCode !== 0) {
      return {
        error: result.stderr.trim() || "Unable to read remotes."
      };
    }

    const remotes = new Set(splitLines(result.stdout).map((line) => line.trim()).filter((line) => line.length > 0));
    if (!remotes.has(trimmedRemoteName)) {
      return {
        error: "Remote is invalid."
      };
    }

    return {
      remoteName: trimmedRemoteName
    };
  }

  private async readRemoteConfigs(repoPath: string): Promise<GitRemoteConfig[]> {
    const [remoteResult, branchResult] = await runEffect(Effect.all([
      this.runGitEffect(repoPath, ["remote"]),
      this.runGitEffect(repoPath, [
        "for-each-ref",
        "--format=%(refname:short)%09%(upstream:remotename)",
        "refs/heads"
      ])
    ], { concurrency: "unbounded" }));
    if (remoteResult.exitCode !== 0) {
      throw new Error(remoteResult.stderr.trim() || "Unable to read remotes.");
    }

    const remoteNames = splitLines(remoteResult.stdout)
      .map((line) => line.trim())
      .filter((name) => name.length > 0)
      .sort((left, right) => left.localeCompare(right));
    const trackedBranches = new Map<string, string[]>();
    if (branchResult.exitCode === 0) {
      for (const line of splitLines(branchResult.stdout)) {
        const [branch = "", remote = ""] = line.split("\t");
        if (branch.trim() && remote.trim() && remote.trim() !== ".") {
          const branches = trackedBranches.get(remote.trim()) ?? [];
          branches.push(branch.trim());
          trackedBranches.set(remote.trim(), branches);
        }
      }
    }

    return runEffect(Effect.forEach(remoteNames, (name) => Effect.all([
      this.runGitEffect(repoPath, ["config", "--get-all", `remote.${name}.url`]),
      this.runGitEffect(repoPath, ["config", "--get-all", `remote.${name}.pushurl`])
    ], { concurrency: "unbounded" }).pipe(Effect.map(([fetchResult, pushResult]) => ({
        name,
        fetchUrls: fetchResult.exitCode === 0 ? splitLines(fetchResult.stdout) : [],
        pushUrls: pushResult.exitCode === 0 ? splitLines(pushResult.stdout) : [],
        trackedBranches: (trackedBranches.get(name) ?? []).sort((left, right) => left.localeCompare(right))
      }))), { concurrency: "unbounded" }));
  }

  private runGit(
    repoPath: string,
    args: string[],
    onOutput?: (output: ProcessOutput) => void,
    stdin?: string | Buffer,
    env?: NodeJS.ProcessEnv,
    timeoutMs?: number,
    maxOutputBytes?: number
  ): Promise<ProcessResult> {
    const options = { ...createRunOptions(onOutput, stdin, env, timeoutMs), ...(maxOutputBytes === undefined ? {} : { maxOutputBytes }) };

    return this.runner.run("git", [
      "-C",
      repoPath,
      ...args
    ], options);
  }

  /**
   * Runs a diff command whose output is shown in a diff viewer. Diffs are
   * read-only, so `--no-optional-locks` keeps Git from taking index.lock to
   * write back a refreshed index, which would contend with other commands.
   * Callers pass file paths, so `--literal-pathspecs` keeps a name such as
   * `[id].ts` from also matching `i.ts`.
   */
  private runGitDiff(repoPath: string, args: string[]): Promise<ProcessResult> {
    return this.runner.run("git", [
      "-C",
      repoPath,
      "--no-optional-locks",
      "--literal-pathspecs",
      ...args
    ], diffViewRunOptions());
  }

  private runGitEffect(
    repoPath: string,
    args: string[],
    onOutput?: (output: ProcessOutput) => void,
    stdin?: string | Buffer,
    env?: NodeJS.ProcessEnv
  ): Effect.Effect<ProcessResult, unknown> {
    return runProcessEffect(this.runner, "git", [
      "-C",
      repoPath,
      ...args
    ], createRunOptions(onOutput, stdin, env));
  }

  async getWorktrees(repoPath: string): Promise<GitWorktreeList> {
    const context = await this.resolveReadContext(repoPath);
    if ("error" in context) {
      throw new Error(context.error);
    }

    // The validated read context already carries the absolute common
    // directory, so a warm read spawns only `worktree list`.
    const knownCommonDir = context.paths?.commonDir;
    const [commonDirResult, listResult] = await runEffect(Effect.all([
      knownCommonDir === undefined
        ? this.runGitEffect(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
        : Effect.succeed<ProcessResult | null>(null),
      this.runGitEffect(repoPath, ["worktree", "list", "--porcelain", "-z"])
    ], { concurrency: "unbounded" }));
    if (commonDirResult && commonDirResult.exitCode !== 0) {
      throw new Error(await this.readFailureMessage(repoPath, context, commonDirResult,
        commonDirResult.stderr.trim() || "Unable to locate shared Git metadata."));
    }
    if (listResult.exitCode !== 0) {
      throw new Error(await this.readFailureMessage(repoPath, context, listResult,
        listResult.stderr.trim() || "Unable to list worktrees."));
    }

    return {
      commonDir: path.resolve(repoPath, commonDirResult ? commonDirResult.stdout.trim() : knownCommonDir!),
      worktrees: await Promise.all(parseWorktrees(listResult.stdout).map(async (worktree) => (
        worktree.locked && !worktree.prunable && await isMissingPath(worktree.path) ? { ...worktree, folderMissing: true } : worktree
      )))
    };
  }

  async getWorktreeAdminPaths(repoPath: string): Promise<{ gitDir: string; commonDir: string }> {
    const [gitDir, commonDir] = await runEffect(Effect.all([
      this.runGitEffect(repoPath, ["rev-parse", "--path-format=absolute", "--git-dir"]),
      this.runGitEffect(repoPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    ], { concurrency: "unbounded" }));
    if (gitDir.exitCode !== 0 || commonDir.exitCode !== 0) throw new Error(gitDir.stderr.trim() || commonDir.stderr.trim() || "Unable to locate Git metadata.");
    return {
      gitDir: path.resolve(repoPath, gitDir.stdout.trim()),
      commonDir: path.resolve(repoPath, commonDir.stdout.trim())
    };
  }

  /**
   * Lists directories under `repoPath` that match an ignore rule, relative to
   * `repoPath` with forward slashes. `--ignored=matching` reports a directory
   * only when a rule matches the directory itself, so a directory that merely
   * contains ignored files (and could receive non-ignored ones) is never
   * listed, and Git does not report directories that contain tracked files.
   * Stdout is parsed incrementally so repositories with many ignored files
   * are not buffered. Porcelain paths are relative to the worktree root, so
   * they are rebased when `repoPath` is a subdirectory.
   */
  async getIgnoredDirectories(repoPath: string, options: { maxEntries?: number; timeoutMs?: number } = {}): Promise<string[]> {
    const maxEntries = options.maxEntries ?? 10_000;
    const rootRelativeDirectories: string[] = [];
    let pending = "";
    const takeToken = (token: string): void => {
      if (rootRelativeDirectories.length < maxEntries && token.startsWith("! ") && token.endsWith("/")) {
        rootRelativeDirectories.push(token.slice(2, -1));
      }
    };
    const [prefixResult, result] = await Promise.all([this.runGit(repoPath, ["rev-parse", "--show-prefix"]), this.runner.run("git", [
      "-C",
      repoPath,
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "-z",
      "--ignored=matching",
      "--untracked-files=normal",
      "--no-renames",
      "--ignore-submodules=all",
      "--",
      "."
    ], {
      streamStdout: true,
      timeoutMs: options.timeoutMs ?? 30_000,
      onOutput: ({ stream, text }) => {
        if (stream !== "stdout") return;
        const tokens = (pending + text).split("\0");
        pending = tokens.pop() ?? "";
        for (const token of tokens) takeToken(token);
      }
    })]);
    if (prefixResult.exitCode !== 0) throw new Error(prefixResult.stderr.trim() || "Unable to locate the worktree root.");
    if (result.exitCode !== 0) throw new Error(result.error || result.stderr.trim() || "Unable to list ignored directories.");
    if (pending) takeToken(pending);
    // The `.` pathspec limits output to `repoPath`; strip its root-relative prefix.
    const prefix = prefixResult.stdout.replace(/\r?\n$/, "");
    return rootRelativeDirectories
      .filter((directory) => directory.startsWith(prefix) && directory.length > prefix.length)
      .map((directory) => directory.slice(prefix.length));
  }

  /**
   * Filters candidate directories (relative to `repoPath`) to those matched by
   * ignore rules that contain no tracked files in the index. Uses
   * `git check-ignore -z --stdin` followed by `git ls-files -z` on matched
   * candidates only, matching `getIgnoredDirectories` (`--ignored=matching`)
   * without scanning the working tree.
   */
  async filterIgnoredDirectories(
    repoPath: string,
    directories: readonly string[],
    options: { timeoutMs?: number } = {}
  ): Promise<string[]> {
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const directory of directories) {
      if (directory.includes("\0")) continue;
      const normalized = directory.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (
        !normalized ||
        normalized.startsWith(":") ||
        normalized.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
      ) continue;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      candidates.push(normalized);
    }
    if (!candidates.length) return [];

    const timeoutMs = options.timeoutMs ?? 15_000;
    const checkResult = await this.runner.run("git", [
      "-C",
      repoPath,
      "--no-optional-locks",
      "check-ignore",
      "-z",
      "--stdin"
    ], {
      stdin: `${candidates.join("\0")}\0`,
      timeoutMs
    });
    if (checkResult.error || (checkResult.exitCode !== 0 && checkResult.exitCode !== 1)) {
      throw new Error(checkResult.error || checkResult.stderr.trim() || "Unable to check ignored directories.");
    }
    if (checkResult.exitCode === 1) return [];

    const matched: string[] = [];
    const matchedSeen = new Set<string>();
    for (const token of checkResult.stdout.split("\0")) {
      if (!token) continue;
      const normalized = token.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (!normalized || matchedSeen.has(normalized)) continue;
      matchedSeen.add(normalized);
      matched.push(normalized);
    }
    if (!matched.length) return [];

    const caseInsensitive = process.platform === "win32" || process.platform === "darwin";
    const toKey = (value: string): string => caseInsensitive ? value.toLocaleLowerCase() : value;
    const matchedKeys = new Set(matched.map(toKey));
    const trackedKeys = new Set<string>();
    const recordTracked = (token: string): void => {
      if (!token) return;
      const key = toKey(token.replaceAll("\\", "/").replace(/\/+$/, ""));
      if (matchedKeys.has(key)) trackedKeys.add(key);
      for (let index = key.indexOf("/"); index !== -1; index = key.indexOf("/", index + 1)) {
        const prefix = key.slice(0, index);
        if (matchedKeys.has(prefix)) trackedKeys.add(prefix);
      }
    };

    for (const batch of chunkGitStatusPaths(matched)) {
      let pending = "";
      let streamed = false;
      const lsResult = await this.runner.run("git", [
        "-C",
        repoPath,
        "--no-optional-locks",
        "--literal-pathspecs",
        "ls-files",
        "-z",
        "--",
        ...batch
      ], {
        streamStdout: true,
        timeoutMs,
        onOutput: ({ stream, text }) => {
          if (stream !== "stdout") return;
          streamed = true;
          const tokens = (pending + text).split("\0");
          pending = tokens.pop() ?? "";
          for (const token of tokens) recordTracked(token);
        }
      });
      if (lsResult.error || lsResult.exitCode !== 0) {
        throw new Error(lsResult.error || lsResult.stderr.trim() || "Unable to inspect tracked files in ignored directories.");
      }
      if (pending) recordTracked(pending);
      if (!streamed && lsResult.stdout) {
        for (const token of lsResult.stdout.split("\0")) recordTracked(token);
      }
    }

    return matched.filter((directory) => !trackedKeys.has(toKey(directory)));
  }

  async createWorktree(request: GitWorktreeCreateRequest, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));

    const destination = await this.validateWorktreeDestination(request.repoPath, request.destinationPath);
    if ("error" in destination) return this.createOperationFailure(request.repoPath, destination.error);
    const branch = await this.validateBranchName(request.repoPath, request.branchName);
    if ("error" in branch) return this.createOperationFailure(request.repoPath, branch.error);

    const worktreeList = await this.getWorktrees(request.repoPath);
    if (worktreeList.worktrees.some((worktree) => worktree.branch === branch.branchName)) {
      return this.createOperationFailure(request.repoPath, "Branch is already checked out in another worktree.");
    }

    if (request.mode === "existing-branch") {
      const exists = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch.branchName}`]);
      if (exists.exitCode !== 0) return this.createOperationFailure(request.repoPath, "Branch does not exist.");
      return this.runGitOperation(request.repoPath, ["worktree", "add", "--", destination.path, branch.branchName], undefined, undefined, { timeoutMs: 0, onOutput });
    }

    const exists = await this.runGit(request.repoPath, ["show-ref", "--verify", "--quiet", `refs/heads/${branch.branchName}`]);
    if (exists.exitCode === 0) return this.createOperationFailure(request.repoPath, "Branch already exists.");
    const startPoint = request.startPoint.trim() || "HEAD";
    if (startPoint.startsWith("-")) return this.createOperationFailure(request.repoPath, "Invalid starting point.");
    const startExists = await this.runGit(request.repoPath, ["rev-parse", "--verify", "--quiet", `${startPoint}^{commit}`]);
    if (startExists.exitCode !== 0) return this.createOperationFailure(request.repoPath, "Starting point does not exist.");
    return this.runGitOperation(request.repoPath, [
      "worktree", "add",
      ...(request.track ? ["--track"] : []),
      "-b", branch.branchName,
      "--", destination.path, startPoint
    ], undefined, undefined, { timeoutMs: 0, onOutput });
  }

  async checkWorktreeRemoval(request: GitWorktreeRequest): Promise<GitWorktreeRemovalCheck> {
    const result = (canRemove: boolean, isClean: boolean, reason: string, canForceRemove = false): GitWorktreeRemovalCheck => ({
      repoPath: request.repoPath,
      worktreePath: request.worktreePath,
      canRemove,
      canForceRemove,
      isClean,
      reason
    });
    try {
      const list = await this.getWorktrees(request.repoPath);
      const target = await findWorktree(list.worktrees, request.worktreePath);
      if (!target) return result(false, false, "This path is not a worktree in the active repository.");
      if (target.isMain || target.isBare) return result(false, false, "The main worktree cannot be removed.");
      if (isSameFileSystemPath(target.path, request.repoPath)) return result(false, false, "Switch to another worktree before removing this one.");
      if (target.locked) {
        return {
          ...result(false, false, target.lockReason ? `Worktree is locked: ${target.lockReason}` : "Worktree is locked."),
          ...(target.folderMissing ? { folderMissing: true } : {})
        };
      }
      if (target.prunable) {
        // Removal then only deletes Git's record. Git refuses when the folder is left without its .git file.
        return await isMissingPath(target.path)
          ? { ...result(true, true, ""), folderMissing: true }
          : result(false, false, "The folder still exists, but Git can no longer use it as a worktree. Move or delete the folder, then remove the worktree.");
      }
      const status = await this.runGitStatusWithRetry(target.path, ["--porcelain=v2", "-z", "--untracked-files=all"]);
      if (status.exitCode !== 0) return result(false, false, status.stderr.trim() || status.error || "Unable to check worktree status.");
      const isClean = status.stdout.length === 0;
      return result(isClean, isClean, isClean ? "" : "Worktree has uncommitted or untracked files.", !isClean);
    } catch (error) {
      return result(false, false, error instanceof Error ? error.message : "Unable to check worktree status.");
    }
  }

  async removeWorktree(request: GitWorktreeRemoveRequest): Promise<GitOperationResult> {
    const check = await this.checkWorktreeRemoval(request);
    if (request.recordOnly && !check.folderMissing && (check.canRemove || check.canForceRemove)) {
      return this.createOperationFailure(request.repoPath, "The worktree folder exists again, so it was not removed.");
    }
    if (!check.canRemove && !(request.force && check.canForceRemove)) return this.createOperationFailure(request.repoPath, check.reason);
    return this.runGitOperation(request.repoPath, ["worktree", "remove", ...(request.force ? ["--force"] : []), "--", path.normalize(request.worktreePath)]);
  }

  // File history is not cached: entries carry Git's relative dates ("3 days
  // ago"), which change with the clock even for a fixed starting commit.
  async getFileHistory(request: GitFileHistoryRequest): Promise<GitFileHistoryResult> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const hashResult = sanitizeCommitHash(request.startHash);
    if ("error" in hashResult) throw new Error(hashResult.error);
    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) throw new Error(pathResult.error);
    return this.withReadFailureValidation(request.repoPath, context, () =>
      readGitFileHistory(this.runner, request.repoPath, hashResult.hash, pathResult.path, sanitizeHistoryLimit(request.limit)));
  }

  async getFileBlame(request: GitFileBlameRequest): Promise<GitFileBlameResult> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const hashResult = sanitizeCommitHash(request.hash);
    if ("error" in hashResult) throw new Error(hashResult.error);
    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) throw new Error(pathResult.error);
    const blame = await this.immutableReads.read(
      { repoKey: context.repoKey, kind: "blame", hash: hashResult.hash, parts: [pathResult.path] },
      await this.readFingerprint(context),
      async () => {
        const result = await this.withReadFailureValidation(request.repoPath, context, () =>
          readGitFileBlame(this.runner, request.repoPath, hashResult.hash, pathResult.path));
        // A missing version or timeout may be transient (lazy fetch, load).
        return { value: result, cacheable: result.kind === "text" || (result.reason !== "missing" && result.reason !== "timed-out") };
      }
    );
    return blame.repoPath === request.repoPath ? blame : { ...blame, repoPath: request.repoPath };
  }

  /** Rethrows a failed read, replacing its message when the repository is no longer valid. */
  private async withReadFailureValidation<T>(repoPath: string, context: RepoReadContext, operation: () => Promise<T>): Promise<T> {
    const outcome = await observeInterruptions(operation);
    if (outcome.ok) return outcome.value;
    const { error } = outcome;
    if (outcome.interrupted || !(error instanceof Error)) throw error;
    const message = await this.readFailureMessage(repoPath, context, {}, error.message);
    throw message === error.message ? error : new Error(message);
  }

  private runGitStatus(repoPath: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    return this.runner.run("git", [
      "-C",
      repoPath,
      "--no-optional-locks",
      "status",
      ...args
    ], options);
  }

  private async runGitStatusWithRetry(repoPath: string, args: string[]): Promise<ProcessResult> {
    const retryDelaysMs = [25, 75];
    let result = await this.runGitStatus(repoPath, args);
    for (const delayMs of retryDelaysMs) {
      if (result.exitCode === 0) return result;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      result = await this.runGitStatus(repoPath, args);
    }
    return result;
  }

  private async getUnstagedDiff(
    repoPath: string,
    filePath: string,
    statusFile: GitStatusFile | undefined,
    submoduleShort = false
  ): Promise<ProcessResult> {
    if (statusFile?.indexStatus === "?") {
      const largeFileDiff = await readLargeUntrackedFileDiff(this.runner, repoPath, filePath, diffViewRunOptions({ cwd: repoPath }), DIFF_OUTPUT_LIMIT_BYTES);
      if (largeFileDiff) return largeFileDiff;
      const result = await this.runner.run("git", [
        "diff",
        "--no-index",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--",
        "/dev/null",
        filePath
      ], diffViewRunOptions({
        cwd: repoPath
      }));

      return {
        ...result,
        exitCode: result.exitCode === 1 ? 0 : result.exitCode
      };
    }

    return this.runGitDiff(repoPath, [
      "diff",
      ...(submoduleShort ? ["--submodule=short"] : []),
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      filePath
    ]);
  }

  private async resolveCommitPlanStatuses(
    repoPath: string,
    filePaths: string[],
    side: GitDiffSide,
    statusFiles: readonly GitStatusFile[] | undefined,
    signal?: AbortSignal
  ): Promise<Array<GitStatusFile | undefined>> {
    if (side === "staged") return [];
    if (statusFiles && statusFiles.length > 0) {
      const providedByPath = new Map(statusFiles.map((file) => [file.path, file] as const));
      if (filePaths.every((filePath) => providedByPath.has(filePath))) {
        return filePaths.map((filePath) => providedByPath.get(filePath));
      }
    }
    return this.getStatusFiles(repoPath, filePaths, signal);
  }

  private async getTrackedCommitPlanDiffBatch(
    repoPath: string,
    batchPaths: string[],
    side: GitDiffSide,
    statusByPath: ReadonlyMap<string, GitStatusFile | undefined>,
    signal?: AbortSignal,
    indexFile?: string
  ): Promise<GitFileDiff[]> {
    const result = await this.getTrackedCommitPlanDiffResult(repoPath, batchPaths, side, signal, indexFile);
    signal?.throwIfAborted();

    if (batchPaths.length === 1) {
      const filePath = batchPaths[0]!;
      return [normalizeCommitPlanDiff(repoPath, filePath, side, statusByPath.get(filePath), result)];
    }

    if (result.exitCode !== 0) {
      if (result.terminationReason === "aborted" || result.terminationReason === "spawnFailed") {
        return batchPaths.map((filePath) =>
          normalizeCommitPlanDiff(repoPath, filePath, side, statusByPath.get(filePath), result)
        );
      }
      return this.getTrackedCommitPlanDiffsIndividually(repoPath, batchPaths, side, statusByPath, signal, indexFile);
    }

    if (result.stdoutTruncated) {
      return this.getTrackedCommitPlanDiffsIndividually(repoPath, batchPaths, side, statusByPath, signal, indexFile);
    }

    const split = splitPatchSectionsByPath(result.stdout, batchPaths);
    if (split.unmatched) {
      return this.getTrackedCommitPlanDiffsIndividually(repoPath, batchPaths, side, statusByPath, signal, indexFile);
    }

    return batchPaths.map((filePath) => {
      const section = split.sectionsByPath.get(filePath) ?? "";
      return normalizeCommitPlanDiff(
        repoPath,
        filePath,
        side,
        statusByPath.get(filePath),
        { ...result, stdout: section }
      );
    });
  }

  private getTrackedCommitPlanDiffsIndividually(
    repoPath: string,
    filePaths: string[],
    side: GitDiffSide,
    statusByPath: ReadonlyMap<string, GitStatusFile | undefined>,
    signal?: AbortSignal,
    indexFile?: string
  ): Promise<GitFileDiff[]> {
    // Runs inside the outer 4-wide task map, so keep fallback sequential to avoid 4×4 process amplification.
    return mapWithConcurrency(filePaths, 1, async (filePath) => {
      signal?.throwIfAborted();
      const result = await this.getTrackedCommitPlanDiffResult(repoPath, [filePath], side, signal, indexFile);
      signal?.throwIfAborted();
      return normalizeCommitPlanDiff(repoPath, filePath, side, statusByPath.get(filePath), result);
    });
  }

  private getUntrackedCommitPlanDiffResult(
    repoPath: string,
    filePath: string,
    signal?: AbortSignal
  ): Promise<ProcessResult> {
    const options: ProcessRunOptions = {
      maxOutputBytes: Number.MAX_SAFE_INTEGER,
      cwd: repoPath,
      ...(signal ? { signal } : {})
    };
    return this.runner.run("git", [
      "diff",
      "--no-index",
      "--no-color",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      "/dev/null",
      filePath
    ], options).then((result) => ({
      ...result,
      exitCode: result.exitCode === 1 ? 0 : result.exitCode
    }));
  }

  private getTrackedCommitPlanDiffResult(
    repoPath: string,
    filePaths: string[],
    side: GitDiffSide,
    signal?: AbortSignal,
    indexFile?: string
  ): Promise<ProcessResult> {
    const options: ProcessRunOptions = {
      maxOutputBytes: Number.MAX_SAFE_INTEGER,
      ...(signal ? { signal } : {}),
      ...(indexFile ? { env: { ...process.env, GIT_INDEX_FILE: indexFile } } : {})
    };
    return this.runner.run("git", [
      "-C",
      repoPath,
      "--no-optional-locks",
      "--literal-pathspecs",
      "diff",
      ...(side === "staged" ? ["--cached"] : []),
      "--no-renames",
      "--submodule=short",
      "--no-color",
      "--full-index",
      "--no-ext-diff",
      "--no-textconv",
      "--",
      ...filePaths
    ], options);
  }

  private async getWorkingImageDiff(request: GitFileDiffRequest, status: GitStatusFile | undefined): Promise<GitFileDiff> {
    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) return { path: request.path, side: request.side, kind: "binary", text: "Image preview is unavailable." };
    const isAdded = status?.indexStatus === "A" || status?.indexStatus === "?";
    const isDeleted = request.side === "staged" ? status?.indexStatus === "D" : status?.worktreeStatus === "D";
    let before: ImageReadResult;
    let after: ImageReadResult;
    if (request.side === "staged") {
      before = isAdded ? { kind: "missing" } : await this.readGitImage(request.repoPath, `HEAD:${pathResult.path}`, pathResult.path, true);
      after = isDeleted ? { kind: "missing" } : await this.readGitImage(request.repoPath, `:${pathResult.path}`, pathResult.path, false);
      if ((after.kind === "lfs-missing" || after.kind === "lfs-corrupt") && await this.indexPointerMatchesHead(request.repoPath, pathResult.path)) after = { ...after, fetchable: true };
    } else {
      before = status?.indexStatus === "?" ? { kind: "missing" } : await this.readGitImage(request.repoPath, `:${pathResult.path}`, pathResult.path, false);
      if ((before.kind === "lfs-missing" || before.kind === "lfs-corrupt") && await this.indexPointerMatchesHead(request.repoPath, pathResult.path)) before = { ...before, fetchable: true };
      after = isDeleted ? { kind: "missing" } : await this.readWorkingImage(request.repoPath, pathResult.path);
    }
    return this.buildImageDiff(request.path, request.side, before, after);
  }

  private async getCommitImageDiff(
    repoPath: string,
    hash: string,
    filePath: string,
    originalPath: string | undefined,
    patch: string
  ): Promise<ImmutableLoadResult<GitFileDiff>> {
    const previousPath = originalPath ?? filePath;
    const [parentResult, after] = await Promise.all([
      this.runGit(repoPath, ["rev-parse", "--verify", `${hash}^`]),
      this.readGitImage(repoPath, `${hash}:${filePath}`, filePath, true)
    ]);
    const before: ImageReadResult = parentResult.exitCode === 0
      ? await this.readGitImage(repoPath, `${parentResult.stdout.trim()}:${previousPath}`, previousPath, true)
      : { kind: "missing" };
    const diff = this.buildImageDiff(filePath, "unstaged", before, after);
    // Git LFS sides depend on local storage, and an absent side is only
    // settled when the patch itself says the file was added or deleted.
    const settled = (side: GitImageSide | undefined, absentInPatch: boolean): boolean =>
      side?.status === "available" ||
      (side?.status === "absent" && absentInPatch) ||
      (side?.status === "unavailable" && side.reason === "oversized");
    const cacheable = diff.kind === "image" &&
      settled(diff.before, /^new file mode /m.test(patch)) &&
      settled(diff.after, /^deleted file mode /m.test(patch));
    return { value: diff, cacheable };
  }

  private async readGitImage(repoPath: string, object: string, displayPath: string, fetchable: boolean): Promise<ImageReadResult> {
    if (!this.runner.runBinary) return { kind: "error" };
    const result = await this.runner.runBinary("git", ["-C", repoPath, "show", object], { maxBytes: IMAGE_PREVIEW_LIMIT });
    if (result.exceededLimit) return { kind: "oversized" };
    if (result.exitCode !== 0) return { kind: "missing" };
    const direct = imageVersionFromBytes(displayPath, result.stdout);
    if (direct.kind === "image" || direct.kind === "oversized") return direct;
    let pointer: GitLfsPointer | null = null;
    try { pointer = parseGitLfsPointer(result.stdout); } catch { return { kind: "invalid" }; }
    if (!pointer) return direct;
    if (pointer.size > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
    const mediaDir = await this.getLfsMediaDir(repoPath);
    return typeof mediaDir === "string" ? await resolveLocalLfsImage(mediaDir, pointer, displayPath, fetchable) : { kind: "lfs-error", message: mediaDir.error };
  }

  private async readWorkingImage(repoPath: string, filePath: string): Promise<ImageReadResult> {
    const absolutePath = path.resolve(repoPath, filePath);
    try {
      const stat = await fs.stat(absolutePath);
      if (!stat.isFile()) return { kind: "missing" };
      if (stat.size > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
      const bytes = await fs.readFile(absolutePath);
      const direct = imageVersionFromBytes(filePath, bytes);
      if (direct.kind === "image") return direct;
      const pointer = parseGitLfsPointer(bytes);
      if (!pointer) return direct;
      if (pointer.size > IMAGE_PREVIEW_LIMIT) return { kind: "oversized" };
      const mediaDir = await this.getLfsMediaDir(repoPath);
      return typeof mediaDir === "string" ? await resolveLocalLfsImage(mediaDir, pointer, filePath, false) : { kind: "lfs-error", message: mediaDir.error };
    } catch (error) {
      return isNodeError(error) && error.code === "ENOENT" ? { kind: "missing" } : { kind: "error" };
    }
  }

  private async readGitPointer(repoPath: string, object: string): Promise<GitLfsPointer | null> {
    if (!this.runner.runBinary) return null;
    const result = await this.runner.runBinary("git", ["-C", repoPath, "show", object], { maxBytes: 1024 });
    if (result.exitCode !== 0 || result.exceededLimit) return null;
    try { return parseGitLfsPointer(result.stdout); } catch { return null; }
  }

  private async indexPointerMatchesHead(repoPath: string, filePath: string): Promise<boolean> {
    const [indexPointer, headPointer] = await Promise.all([
      this.readGitPointer(repoPath, `:${filePath}`),
      this.readGitPointer(repoPath, `HEAD:${filePath}`)
    ]);
    return Boolean(indexPointer && headPointer && indexPointer.oid === headPointer.oid);
  }

  private async resolveLfsRemote(repoPath: string): Promise<string | null> {
    const branch = await this.runGit(repoPath, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
    if (branch.exitCode === 0) {
      const configured = await this.runGit(repoPath, ["config", "--get", `branch.${branch.stdout.trim()}.remote`]);
      const name = configured.stdout.trim();
      if (configured.exitCode === 0 && name) return name;
    }
    const configured = await this.runGit(repoPath, ["config", "--get", "remote.lfsdefault"]);
    const name = configured.stdout.trim();
    if (configured.exitCode === 0 && name) return name;
    const remotes = await this.runGit(repoPath, ["remote"]);
    const names = remotes.stdout.split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
    if (names.includes("origin")) return "origin";
    return names.length === 1 ? names[0]! : null;
  }

  private async getLfsMediaDir(repoPath: string): Promise<string | { error: string }> {
    const result = await this.runGit(repoPath, ["lfs", "env"]);
    if (result.exitCode !== 0 || result.error || result.exceededLimit) {
      const detail = [result.stderr.trim(), result.error].filter(Boolean).join("\n");
      return { error: ["Git LFS setup could not be read. Check that Git LFS is installed and run git lfs env, then refresh the preview.", detail].filter(Boolean).join("\n") };
    }
    return parseLocalMediaDir(result.stdout) ?? { error: "Git LFS did not report a storage directory. Check lfs.storage and run git lfs env, then refresh the preview." };
  }

  private buildImageDiff(pathValue: string, side: GitDiffSide, before: ImageReadResult, after: ImageReadResult): GitFileDiff {
    const acceptable = (result: ImageReadResult): result is Exclude<ImageReadResult, { kind: "invalid" | "error" }> => result.kind !== "invalid" && result.kind !== "error";
    if (!acceptable(before) || !acceptable(after) || (before.kind === "missing" && after.kind === "missing")) {
      return { path: pathValue, side, kind: "binary", text: imageFallbackText([before, after]) };
    }
    const imageSide = (result: Exclude<ImageReadResult, { kind: "invalid" | "error" }>): GitImageSide => {
      if (result.kind === "image") return { status: "available", version: result.version };
      if (result.kind === "missing") return { status: "absent" };
      if (result.kind === "lfs-missing" || result.kind === "lfs-corrupt") return { status: result.kind, byteLength: result.byteLength, fetchable: result.fetchable };
      return { status: "unavailable", reason: result.kind === "oversized" ? "oversized" : "lfs-setup", message: imageFallbackText([result]) };
    };
    return {
      path: pathValue, side, kind: "image", text: "",
      before: imageSide(before),
      after: imageSide(after)
    };
  }

  private async getStatusFiles(repoPath: string, filePaths: string[], signal?: AbortSignal): Promise<Array<GitStatusFile | undefined>> {
    const pathBatches = chunkGitStatusPaths(filePaths);
    const statusResults = await mapWithConcurrency(pathBatches, 4, (paths) => this.runGitStatus(repoPath, [
      "--porcelain=v2",
      "-z",
      "--untracked-files=all",
      "--",
      ...paths
    ], signal ? { signal } : undefined));
    signal?.throwIfAborted();
    const failed = statusResults.find((result) => result.exitCode !== 0);
    if (failed) {
      throw new Error(failed.stderr.trim() || failed.error || "Unable to read repository file status.");
    }

    const filesByPath = new Map(statusResults.flatMap((result) =>
      parsePorcelainStatus(result.stdout).files.map((file) => [file.path, file] as const)
    ));
    return filePaths.map((filePath) => filesByPath.get(filePath));
  }

  private async getRemoteBranches(repoPath: string): Promise<GitRemoteBranch[]> {
    const [
      remotesResult,
      remoteBranchesResult
    ] = await runEffect(Effect.all([
      this.runGitEffect(repoPath, [
        "remote",
        "-v"
      ]),
      this.runGitEffect(repoPath, [
        "for-each-ref",
        `--format=${REMOTE_REF_FORMAT}`,
        "refs/remotes"
      ])
    ], { concurrency: "unbounded" }));

    if (remoteBranchesResult.exitCode !== 0) {
      return [];
    }

    const remoteRefs = parseRemoteRefs(remoteBranchesResult.stdout);
    const branchRefs = listRemoteBranchRefs(remoteRefs, remotesResult.exitCode === 0 ? parseRemotes(remotesResult.stdout) : []);
    return createRemoteBranches(branchRefs, await this.readRemoteBranchShortNames(repoPath, remoteRefs, branchRefs));
  }

  private async validateHunkRequest(
    request: GitHunkRequest,
    expectedSide: GitDiffSide
  ): Promise<{ patch: string } | { error: string }> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return {
        error: validation.validationErrors.join(" ")
      };
    }

    const pathResult = sanitizeSingleRepoPath(request.path);
    if ("error" in pathResult) {
      return pathResult;
    }

    if (request.side !== expectedSide) {
      return {
        error: expectedSide === "unstaged"
          ? "Only unstaged hunks can be staged."
          : "Only staged hunks can be unstaged."
      };
    }

    const patch = request.patch;
    if (!patch.trim()) {
      return {
        error: "Select a hunk to apply."
      };
    }

    return {
      patch: patch.endsWith("\n") ? patch : `${patch}\n`
    };
  }

  private async runActionCommand(
    request: GitRunRequest,
    runId: string,
    commandArgs: string[],
    onOutput?: GitOutputHandler
  ): Promise<ProcessResult> {
    return this.runNamedActionCommand(request.repoPath, request.action, runId, commandArgs, onOutput);
  }

  private async runNamedActionCommand(
    repoPath: string,
    action: string,
    runId: string,
    commandArgs: string[],
    onOutput?: GitOutputHandler,
    timeoutMs = NETWORK_OPERATION_TIMEOUT_MS
  ): Promise<ProcessResult> {
    const displayCommand = `git -C "${repoPath}" ${commandArgs.join(" ")}`;
    onOutput?.(this.createOutputEvent(runId, action, "system", `> ${displayCommand}\n`));

    return await this.runGit(repoPath, commandArgs, (output) => {
      onOutput?.(this.createOutputEvent(runId, action, output.stream, output.text));
    }, undefined, createTerminalColorEnv(), timeoutMs);
  }

  private async runPush(
    request: GitRunRequest,
    runId: string,
    onOutput: GitOutputHandler | undefined,
    options: GitPushExecutionOptions
  ): Promise<GitPushExecutionResult> {
    if (request.action !== "push") {
      return {
        exitCode: -1,
        stdout: "",
        stderr: "Targeted push is only available for push actions.",
        push: this.createPushDetails(options.tagPushBehavior, null, false, "not-started")
      };
    }

    const target = request.pushTarget;
    let validatedTarget: ValidatedGitPushTarget;
    if (target) {
      const expectedBranch = target.sourceBranch.trim();
      const currentBranchResult = await this.runGit(request.repoPath, [
        "branch",
        "--show-current"
      ]);
      if (
        !expectedBranch ||
        currentBranchResult.exitCode !== 0 ||
        currentBranchResult.stdout.trim() !== expectedBranch
      ) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: "Current branch changed before pushing. Refresh and try again.",
          push: this.createPushDetails(options.tagPushBehavior, null, false, "not-started")
        };
      }

      const remoteResult = await this.validateRemoteName(request.repoPath, target.remoteName);
      if ("error" in remoteResult) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: remoteResult.error,
          push: this.createPushDetails(options.tagPushBehavior, null, false, "not-started")
        };
      }

      const destinationResult = await this.validateBranchName(request.repoPath, target.destinationBranch);
      if ("error" in destinationResult) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: destinationResult.error,
          push: this.createPushDetails(options.tagPushBehavior, remoteResult.remoteName, false, "not-started")
        };
      }
      validatedTarget = {
        remoteName: remoteResult.remoteName,
        refspec: `HEAD:refs/heads/${destinationResult.branchName}`
      };
    } else {
      const remoteResult = await this.resolveOrdinaryPushRemote(request.repoPath);
      if ("error" in remoteResult) {
        return {
          exitCode: -1,
          stdout: "",
          stderr: remoteResult.error,
          push: this.createPushDetails(options.tagPushBehavior, null, false, "not-started")
        };
      }
      validatedTarget = { remoteName: remoteResult.remoteName };
    }

    return this.executePushPlan(
      request.repoPath,
      request.action,
      runId,
      planGitPush(validatedTarget, options.tagPushBehavior),
      onOutput,
      options.signal
    );
  }

  private async pushesToUpstream(repoPath: string): Promise<boolean> {
    const result = await this.runGit(repoPath, ["rev-parse", "--symbolic-full-name", "@{upstream}", "@{push}"]);
    const [upstream, push] = splitLines(result.stdout);
    return result.exitCode === 0 && Boolean(upstream) && upstream === push;
  }

  private async resolveOrdinaryPushRemote(
    repoPath: string
  ): Promise<{ remoteName: string } | { error: string }> {
    const branchResult = await this.runGit(repoPath, ["branch", "--show-current"]);
    const branchName = branchResult.stdout.trim();
    if (branchResult.exitCode !== 0 || !branchName) {
      return { error: "Git cannot determine a push remote while HEAD is detached." };
    }

    const [branchPushRemote, defaultPushRemote, branchRemote, remotesResult] = await Promise.all([
      this.runGit(repoPath, ["config", "--get", `branch.${branchName}.pushRemote`]),
      this.runGit(repoPath, ["config", "--get", "remote.pushDefault"]),
      this.runGit(repoPath, ["config", "--get", `branch.${branchName}.remote`]),
      this.runGit(repoPath, ["remote"])
    ]);
    if (remotesResult.exitCode !== 0) {
      return { error: remotesResult.stderr.trim() || remotesResult.error || "Unable to resolve the push remote." };
    }

    const remotes = splitLines(remotesResult.stdout);
    const configured = [branchPushRemote, defaultPushRemote, branchRemote]
      .find((result) => result.exitCode === 0 && result.stdout.trim())
      ?.stdout.trim();
    const remoteName = configured ?? (remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : undefined);
    if (!remoteName) {
      return { error: "Git cannot determine the push remote. Configure an upstream or a default push remote and try again." };
    }
    if (remoteName !== "." && !remotes.includes(remoteName)) {
      return { error: `The configured push remote '${remoteName}' no longer exists.` };
    }

    return validateGitPushRemoteName(remoteName);
  }

  private async executePushPlan(
    repoPath: string,
    action: string,
    runId: string,
    plan: GitPushCommandPlan,
    onOutput?: GitOutputHandler,
    signal?: AbortSignal
  ): Promise<GitPushExecutionResult> {
    const branchPhase = plan.phases[0];
    if (!branchPhase || branchPhase.kind !== "branch") {
      throw new Error("Push plan is missing its branch phase.");
    }

    const branchAction = `${action}:branch`;
    onOutput?.(this.createOutputEvent(runId, branchAction, "system", "\n[Branch push]\n"));
    const branchResult = await this.runNamedActionCommand(repoPath, branchAction, runId, branchPhase.args, onOutput);
    const tagOutcomeWithoutSecondPhase = plan.tagPushBehavior === "follow"
      ? "included-with-branch"
      : plan.tagPushBehavior === "none"
        ? "not-requested"
        : "not-started";
    if (branchResult.exitCode !== 0) {
      return {
        ...branchResult,
        push: this.createPushDetails(plan.tagPushBehavior, plan.remoteName, false, tagOutcomeWithoutSecondPhase)
      };
    }

    const tagPhase = plan.phases[1];
    if (!tagPhase) {
      return {
        ...branchResult,
        push: this.createPushDetails(plan.tagPushBehavior, plan.remoteName, true, tagOutcomeWithoutSecondPhase)
      };
    }

    const tagAction = `${action}:tags`;
    onOutput?.(this.createOutputEvent(runId, tagAction, "system", "\n[Tag push]\n"));
    if (signal?.aborted) {
      const tagOutcome = this.getAbortedTagOutcome(signal);
      const message = this.getPartialPushMessage(plan.remoteName, tagOutcome);
      onOutput?.(this.createOutputEvent(runId, tagAction, "system", `${message}\n`));
      return {
        exitCode: -1,
        stdout: branchResult.stdout,
        stderr: `${branchResult.stderr}${message}\n`,
        terminationReason: tagOutcome === "timed-out" ? "timedOut" : "aborted",
        push: this.createPushDetails(plan.tagPushBehavior, plan.remoteName, true, tagOutcome)
      };
    }

    const tagResult = await this.runNamedActionCommand(repoPath, tagAction, runId, tagPhase.args, onOutput);
    if (tagResult.exitCode === 0) {
      return {
        exitCode: 0,
        stdout: `${branchResult.stdout}${tagResult.stdout}`,
        stderr: `${branchResult.stderr}${tagResult.stderr}`,
        push: this.createPushDetails(plan.tagPushBehavior, plan.remoteName, true, "succeeded")
      };
    }

    const tagOutcome = tagResult.terminationReason === "aborted"
      ? "cancelled"
      : tagResult.terminationReason === "timedOut"
        ? "timed-out"
        : "failed";
    const message = this.getPartialPushMessage(plan.remoteName, tagOutcome);
    onOutput?.(this.createOutputEvent(runId, tagAction, "system", `\n${message}\n`));

    return {
      exitCode: tagResult.exitCode,
      stdout: `${branchResult.stdout}${tagResult.stdout}`,
      stderr: `${branchResult.stderr}${message}\n${tagResult.stderr}`,
      ...(tagResult.error ? { error: tagResult.error } : {}),
      ...(tagResult.terminationReason ? { terminationReason: tagResult.terminationReason } : {}),
      push: this.createPushDetails(plan.tagPushBehavior, plan.remoteName, true, tagOutcome)
    };
  }

  private createPushDetails(
    tagPushBehavior: TagPushBehavior,
    remoteName: string | null,
    branchSucceeded: boolean,
    tagOutcome: GitPushResultDetails["tagOutcome"]
  ): GitPushResultDetails {
    return {
      branchSucceeded,
      partialSuccess: branchSucceeded && ["failed", "cancelled", "timed-out"].includes(tagOutcome),
      remoteName,
      tagPushBehavior,
      tagOutcome
    };
  }

  private getAbortedTagOutcome(signal: AbortSignal): "cancelled" | "timed-out" {
    return signal.reason instanceof Error && signal.reason.name === "TimeoutError"
      ? "timed-out"
      : "cancelled";
  }

  private getPartialPushMessage(
    remoteName: string,
    outcome: "failed" | "cancelled" | "timed-out"
  ): string {
    const reason = outcome === "cancelled"
      ? "automatic tag pushing was cancelled"
      : outcome === "timed-out"
        ? "automatic tag pushing timed out"
        : "the automatic tag push failed";
    return `Branch push to '${remoteName}' succeeded, but ${reason}. The branch remains pushed and was not rolled back.`;
  }

  private async readStashes(repoPath: string): Promise<GitStashEntry[]> {
    const result = await this.runGit(repoPath, [
      "stash",
      "list",
      `--format=${GIT_STASH_LIST_FORMAT}`
    ]);
    if (result.exitCode !== 0) {
      throw new Error(result.stderr.trim() || result.error || "Unable to read stashes.");
    }
    return parseGitStashList(result.stdout);
  }

  private async runStashRefOperation(
    request: GitStashRefRequest,
    action: "apply" | "pop" | "drop"
  ): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.createOperationFailure(request.repoPath, validation.validationErrors.join(" "));
    const stashRef = request.stashRef.trim();
    if (!isGitStashRef(stashRef)) return this.createOperationFailure(request.repoPath, "Stash reference is invalid.");
    return this.runGitOperation(request.repoPath, ["stash", action, stashRef], undefined, undefined, { timeoutMs: LOCAL_OPERATION_TIMEOUT_MS });
  }

  private validateStashSelection(request: GitStashSelection): { paths: string[] } | { error: string } {
    if (request.scope !== "all" && request.scope !== "selected" && request.scope !== "staged") {
      return { error: "Stash scope is invalid." };
    }
    if (request.scope === "staged" && (request.includeUntracked || request.keepIndex)) {
      return { error: "Staged-only stashes cannot include untracked files or keep staged changes." };
    }
    return request.scope === "selected" ? sanitizeRepoPaths(request.paths) : { paths: [] };
  }

  /**
   * Runs `git switch` for a checkout that can rewrite many files. It has no
   * deadline, because stopping Git partway leaves a half-updated working tree;
   * the operation stays cancellable.
   */
  private async runCheckout(repoPath: string, switchArgs: string[], onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    return this.runWithProgress(repoPath, [
      ...await this.checkoutWorkerArgs(repoPath), "switch", "--progress", ...switchArgs
    ], 0, onOutput);
  }

  /** Fetches the ref that a checkout is about to switch to. */
  private runCheckoutFetch(repoPath: string, fetchArgs: string[], onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    return this.runWithProgress(repoPath, ["fetch", "--progress", ...fetchArgs], NETWORK_OPERATION_TIMEOUT_MS, onOutput);
  }

  private async runWithProgress(repoPath: string, args: string[], timeoutMs: number, onOutput?: GitOutputHandler): Promise<GitOperationResult> {
    const result = await this.runGitOperation(repoPath, args, undefined, undefined, {
      timeoutMs,
      onOutput,
      // Git waits two seconds before it reports checkout progress by default.
      env: { ...process.env, GIT_PROGRESS_DELAY: "1" }
    });
    return { ...result, stderr: stripGitProgress(result.stderr) };
  }

  /**
   * Git writes checkout files one at a time unless `checkout.workers` is set.
   * Use several workers, but leave a value the user configured alone. Git
   * itself stays sequential below `checkout.thresholdForParallelism` files.
   */
  private async checkoutWorkerArgs(repoPath: string): Promise<string[]> {
    const workers = Math.min(MAX_CHECKOUT_WORKERS, availableParallelism());
    if (workers < 2) return [];
    // Exit code 1 means the key is unset; anything else is a value or a broken config.
    const configured = await this.runGit(repoPath, ["config", "--get", "checkout.workers"]);
    return configured.exitCode === 1 ? ["-c", `checkout.workers=${workers}`] : [];
  }

  private async runGitOperation(
    repoPath: string,
    args: string[],
    paths?: string[],
    stdin?: string,
    options?: { timeoutMs?: number; onOutput?: GitOutputHandler | undefined; onStdoutText?: ((text: string) => void) | undefined; maxOutputBytes?: number; env?: NodeJS.ProcessEnv }
  ): Promise<GitOperationResult> {
    const input = paths ? createPathspecInput(paths) : stdin;
    const runId = randomUUID();
    const onStdoutText = options?.onStdoutText;
    const result = onStdoutText ? await this.streamGitStdout(repoPath, args, onStdoutText) : await this.runGit(repoPath, args, options?.onOutput
      ? (output) => options.onOutput?.(this.createOutputEvent(runId, args.slice(0, 2).join("-"), output.stream, output.text))
      : undefined, input, options?.env, options?.timeoutMs, options?.maxOutputBytes);
    return this.createGitOperationResult(repoPath, result);
  }

  private createGitOperationResult(repoPath: string, result: ProcessResult): GitOperationResult {
    const stderr = result.error ? `${result.stderr}${result.error}` : result.stderr;
    const errorKind = result.exitCode === 0 ? null : classifyGitOperationError(stderr);

    return {
      repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: appendIndexLockGuidance(stderr),
      ...(errorKind && errorKind !== "process-failure" ? { errorKind } : {})
    };
  }

  private async streamGitStdout(repoPath: string, args: string[], onText: (text: string) => void): Promise<ProcessResult> {
    const result = await this.runner.run("git", ["-C", repoPath, ...args], {
      streamStdout: true,
      onOutput: ({ stream, text }) => { if (stream === "stdout") onText(text); }
    });
    // A stopped command can report any exit code: 1 after taskkill on Windows,
    // or 0 when Git ended just before the signal. Its text can be incomplete.
    return (result.terminationReason ?? "exited") === "exited" ? result : { ...result, exitCode: -1 };
  }

  private createOperationFailure(repoPath: string, message: string): GitOperationResult {
    return {
      repoPath,
      exitCode: -1,
      stdout: "",
      stderr: message
    };
  }

  private createImmediateFailure(params: {
    runId: string;
    action: string;
    repoPath: string;
    startedAt: string;
    message: string;
  }): GitRunResult {
    return {
      runId: params.runId,
      action: params.action,
      repoPath: params.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: params.message,
      startedAt: params.startedAt,
      endedAt: new Date().toISOString()
    };
  }

  private createRunResult(params: {
    runId: string;
    action: string;
    repoPath: string;
    startedAt: string;
    result: ProcessResult;
    push?: GitPushResultDetails;
    onOutput?: GitOutputHandler;
  }): GitRunResult {
    const endedAt = new Date().toISOString();
    params.onOutput?.(
      this.createOutputEvent(
        params.runId,
        params.action,
        "system",
        `\n${params.action} exited with code ${params.result.exitCode}.\n`
      )
    );

    return {
      runId: params.runId,
      action: params.action,
      repoPath: params.repoPath,
      exitCode: params.result.exitCode,
      stdout: params.result.stdout,
      stderr: params.result.error ? `${params.result.stderr}${params.result.error}` : params.result.stderr,
      startedAt: params.startedAt,
      endedAt,
      ...(params.push ? { push: params.push } : {})
    };
  }

  private createOutputEvent(
    runId: string,
    action: string,
    stream: GitOutputEvent["stream"],
    text: string
  ): GitOutputEvent {
    return {
      runId,
      action,
      stream,
      text,
      timestamp: new Date().toISOString()
    };
  }
}

function getRefValidationError(ref: string): string | null {
  const trimmed = ref.trim();
  if (!trimmed) {
    return "Git ref must not be empty.";
  }

  if (trimmed.startsWith("-")) {
    return `Invalid git ref: ${trimmed}`;
  }

  return null;
}

function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}

/** Builds the validateRepo outcome from `rev-parse --is-inside-work-tree` output (first line). */
function repositoryValidationFromResult(
  repoPath: string,
  result: ProcessResult
): Pick<RepoSummary, "isValid" | "validationErrors" | "safeDirectory"> {
  if (result.exitCode !== 0 || result.stdout.split(/\r?\n/u, 1)[0]?.trim() !== "true") {
    const safeDirectory = parseSafeDirectoryFailure(result.stderr, repoPath);
    if (safeDirectory) {
      return {
        isValid: false,
        validationErrors: [
          safeDirectory.message
        ],
        safeDirectory
      };
    }

    return {
      isValid: false,
      validationErrors: [
        formatRepositoryValidationError(result.stderr)
      ],
      safeDirectory: null
    };
  }

  return {
    isValid: true,
    validationErrors: [],
    safeDirectory: null
  };
}

function parseSafeDirectoryFailure(stderr: string, repoPath: string): GitSafeDirectoryInfo | null {
  if (!/detected dubious ownership/i.test(stderr)) {
    return null;
  }

  const recommendedPath = stderr.match(/safe\.directory\s+(.+?)(?:\r?\n|$)/i)?.[1]?.trim();
  const repositoryPath = stderr.match(/repository at ['"](.+?)['"]/i)?.[1]?.trim();
  const fallbackPath = normalizeSafeDirectoryPath(repoPath);
  const safeDirectoryPath =
    recommendedPath ||
    repositoryPath ||
    ("path" in fallbackPath ? fallbackPath.path : repoPath.trim());

  return {
    required: true,
    path: safeDirectoryPath,
    message: "Git blocked this repository because its ownership differs from your current user."
  };
}

function normalizeSafeDirectoryPath(repoPath: string): { path: string } | { error: string } {
  const trimmedRepoPath = repoPath.trim();
  if (!trimmedRepoPath) {
    return {
      error: "Select a repository folder."
    };
  }

  if (!path.isAbsolute(trimmedRepoPath)) {
    return {
      error: "Repository folder must be an absolute path."
    };
  }

  return {
    path: path.normalize(path.resolve(trimmedRepoPath)).replace(/\\/g, "/")
  };
}

function areConfiguredActionsEqual(left: GitConfiguredAction, right: GitConfiguredAction | undefined): boolean {
  if (!right) return false;
  return serializeConfiguredActionForComparison(left) === serializeConfiguredActionForComparison(right);
}

function createScriptInspectionFailure(error: string): GitScriptActionResolution {
  return { runner: null, runnerInferred: true, invocation: [], inputs: [], detectedFrom: null, detectedCount: 0, error };
}

/**
 * Run options for every diff shown in a viewer. Output past the viewer limit is
 * dropped while the command still runs to its real exit status, so a huge diff
 * is shown truncated instead of failing at the default process output cap and
 * memory stays bounded. `normalizeDiffResult` applies the character limit.
 */
function diffViewRunOptions(options: ProcessRunOptions = {}): ProcessRunOptions {
  return { ...options, maxOutputBytes: DIFF_OUTPUT_LIMIT_BYTES, outputMode: "truncate" };
}

function snapshotEnv(snapshot: Pick<GitIndexSnapshot, "indexFile">): NodeJS.ProcessEnv {
  return { ...process.env, GIT_INDEX_FILE: snapshot.indexFile };
}

/**
 * Copies a Git index with its modification time. Git compares that time with
 * each entry's to find files that may have changed right after they were
 * staged. With a newer time on the copy, Git would trust the stat data and miss
 * an edit of the same size made within the same second.
 */
async function copyIndexFile(source: string, destination: string): Promise<void> {
  // Read the time first and round it down: an older time only makes Git compare more files.
  const { mtimeMs } = await fs.stat(source);
  await fs.copyFile(source, destination);
  const modified = new Date(Math.floor(mtimeMs));
  await fs.utimes(destination, modified, modified);
}

/** Returns false when `source` does not exist. */
async function copyIndexFileIfPresent(source: string, destination: string): Promise<boolean> {
  try {
    await copyIndexFile(source, destination);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

function createRunOptions(
  onOutput?: (output: ProcessOutput) => void,
  stdin?: string | Buffer,
  env?: NodeJS.ProcessEnv,
  timeoutMs?: number
): ProcessRunOptions | undefined {
  if (!onOutput && stdin === undefined && !env && timeoutMs === undefined) {
    return undefined;
  }

  return {
    ...(onOutput ? { onOutput } : {}),
    ...(stdin !== undefined ? { stdin } : {}),
    ...(env ? { env } : {}),
    ...(timeoutMs === undefined ? {} : { timeoutMs })
  };
}

export function createTerminalColorEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  if (baseEnv.NO_COLOR) {
    return undefined;
  }

  return {
    ...baseEnv,
    FORCE_COLOR: baseEnv.FORCE_COLOR || "1",
    TERM: baseEnv.TERM || "xterm-256color",
    COLORTERM: baseEnv.COLORTERM || "truecolor"
  };
}

function createTerminalColorRunOptions(): { env?: NodeJS.ProcessEnv } {
  const env = createTerminalColorEnv();
  return env ? { env } : {};
}

function createRepositoryAccessCheckFailure(source: string, message: string): GitRepositoryAccessCheckResult {
  return {
    source,
    exitCode: -1,
    stdout: "",
    stderr: message,
    branches: [],
    defaultBranch: null
  };
}

function redactRepositorySourceCredentials(text: string, source: string): string {
  const sourceWithCredentialsRedacted = redactUrlCredentials(source);
  return redactUrlCredentials(text.replaceAll(source, sourceWithCredentialsRedacted));
}

function redactUrlCredentials(text: string): string {
  return text.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^@\s/]+)@/g, "$1***@");
}

function parseRepositoryAccessRefs(stdout: string): { branches: string[]; defaultBranch: string | null } {
  const branches = new Set<string>();
  let defaultBranch: string | null = null;

  for (const line of stdout.split(/\r?\n/)) {
    const trimmedLine = line.trim();
    if (!trimmedLine) {
      continue;
    }

    const symrefMatch = /^ref:\s+refs\/heads\/(.+)\s+HEAD$/.exec(trimmedLine);
    if (symrefMatch?.[1]) {
      defaultBranch = symrefMatch[1];
      branches.add(symrefMatch[1]);
      continue;
    }

    const branchMatch = /^[0-9a-f]{40}\s+refs\/heads\/(.+)$/i.exec(trimmedLine);
    if (branchMatch?.[1]) {
      branches.add(branchMatch[1]);
    }
  }

  return {
    branches: [...branches].sort((left, right) => left.localeCompare(right)),
    defaultBranch
  };
}

function chunkGitStatusPaths(paths: string[], maxPaths = Number.POSITIVE_INFINITY): string[][] {
  const batches: string[][] = [];
  let batch: string[] = [];
  let estimatedCharacters = 0;

  for (const filePath of paths) {
    const pathCharacters = (filePath.length * 2) + 3;
    if (batch.length > 0 && (batch.length >= maxPaths || estimatedCharacters + pathCharacters > GIT_STATUS_PATHSPEC_CHARACTER_BUDGET)) {
      batches.push(batch);
      batch = [];
      estimatedCharacters = 0;
    }
    batch.push(filePath);
    estimatedCharacters += pathCharacters;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

function dedupeQuickCommitChanges(changes: GitQuickCommitChange[]): GitQuickCommitChange[] {
  const keys = new Set<string>();
  const result: GitQuickCommitChange[] = [];
  for (const change of changes) {
    const path = change.path;
    if (!path || (change.kind !== "file" && change.kind !== "hunk") || !/^[0-9a-f]{64}$/i.test(change.fingerprint)) {
      return [];
    }
    const key = `${path}\0${change.kind}\0${change.fingerprint}`;
    if (keys.has(key)) continue;
    keys.add(key);
    result.push({ ...change, path });
  }
  return result;
}

function sanitizeRepoPaths(paths: string[]): { paths: string[] } | { error: string } {
  const sanitizedPaths = uniqueRepoFilePaths(paths);
  if (sanitizedPaths.length === 0) {
    return {
      error: "Select at least one file."
    };
  }

  for (const filePath of sanitizedPaths) {
    const pathResult = sanitizeSingleRepoPath(filePath);
    if ("error" in pathResult) {
      return pathResult;
    }
  }

  return {
    paths: sanitizedPaths
  };
}

function joinMessages(...messages: string[]): string {
  return messages.map((message) => message.trimEnd()).filter(Boolean).join("\n");
}

/** What an ordinary commit uses. `branchRef` is empty when HEAD is detached. */
interface CommitTarget {
  branchRef: string;
  headOid: string | null;
  /** Null when Git cannot write the staged files as a tree, for example because of conflicts. */
  tree: string | null;
}

const COMMIT_TARGET_CHANGED_MESSAGE = "The branch or the staged files changed since you started this commit. No commit was created. Review the staged files, then commit again.";

function getCommitTargetId(target: CommitTarget | null): string | null {
  if (!target || target.tree === null) return null;
  return createHash("sha256").update([target.branchRef, target.headOid ?? "", target.tree].join("\0")).digest("hex");
}

function isMissingAuthorIdentityError(result: GitOperationResult): boolean {
  if (result.exitCode === 0) {
    return false;
  }

  const output = `${result.stderr}\n${result.stdout}`.toLowerCase();
  return output.includes("author identity unknown")
    || output.includes("unable to auto-detect email address");
}

function parseLeftRightCounts(text: string): { ahead: number; behind: number } | null {
  const [aheadText, behindText, ...extra] = text.trim().split(/\s+/);
  if (extra.length > 0 || aheadText === undefined || behindText === undefined) return null;
  const ahead = Number.parseInt(aheadText, 10);
  const behind = Number.parseInt(behindText, 10);
  return Number.isSafeInteger(ahead) && ahead >= 0 && Number.isSafeInteger(behind) && behind >= 0
    ? { ahead, behind }
    : null;
}

function remoteCheckLeaseKey(repoPath: string): string {
  return getRepoPathKey(normalizeRepoPath(repoPath) ?? path.resolve(repoPath));
}

function processFailureMessage(result: ProcessResult, fallback: string): string {
  return result.stderr.trim() || result.error?.trim() || result.stdout.trim() || fallback;
}

function isMissingRemoteRefError(result: ProcessResult): boolean {
  return result.stderr.toLowerCase().includes("couldn't find remote ref");
}

function isNonFastForwardPushError(result: ProcessResult): boolean {
  const output = `${result.stdout}\n${result.stderr}\n${result.error ?? ""}`.toLowerCase();
  return output.includes("non-fast-forward")
    || output.includes("fetch first")
    || output.includes("remote contains work that you do not have locally")
    || output.includes("incorrect old value provided");
}

function pluralizeCommit(count: number): string {
  return count === 1 ? "commit" : "commits";
}

function createCommitRemotePreflightFailure(
  outcome: CommitRemotePreflightBlocked["outcome"],
  stderr: string,
  details: Partial<Pick<CommitRemotePreflightBlocked, "branchName" | "ahead" | "behind" | "stdout">> = {}
): CommitRemotePreflightBlocked {
  return {
    ready: false,
    outcome,
    stderr,
    branchName: details.branchName ?? null,
    ahead: details.ahead ?? null,
    behind: details.behind ?? null,
    stdout: details.stdout ?? ""
  };
}

function createCommitWithRemoteCheckFailure(
  repoPath: string,
  outcome: Exclude<GitCommitWithRemoteCheckResult["outcome"], "committed">,
  stderr: string,
  details: Partial<Pick<GitCommitWithRemoteCheckResult, "branchName" | "ahead" | "behind" | "stdout">> = {}
): GitCommitWithRemoteCheckResult {
  return {
    repoPath,
    exitCode: -1,
    stdout: details.stdout ?? "",
    stderr,
    outcome,
    commitCreated: false,
    branchName: details.branchName ?? null,
    ahead: details.ahead ?? null,
    behind: details.behind ?? null
  };
}

function createCommitAndPushFailure(
  repoPath: string,
  outcome: Exclude<GitCommitAndPushResult["outcome"], "pushed" | "push-failed">,
  stderr: string,
  details: Partial<Pick<GitCommitAndPushResult, "branchName" | "ahead" | "behind" | "previousHeadOid" | "headOid" | "stdout">> = {}
): GitCommitAndPushResult {
  return {
    repoPath,
    exitCode: -1,
    stdout: details.stdout ?? "",
    stderr,
    outcome,
    commitCreated: false,
    branchName: details.branchName ?? null,
    ahead: details.ahead ?? null,
    behind: details.behind ?? null,
    previousHeadOid: details.previousHeadOid ?? null,
    headOid: details.headOid ?? null,
    canUndoCommit: false
  };
}

function isResetMode(mode: string): mode is GitResetCommitRequest["mode"] {
  return mode === "soft" || mode === "mixed" || mode === "hard";
}

function formatPathList(paths: string[], limit = 3): string {
  const shown = paths.slice(0, limit).join(", ");
  return paths.length > limit ? `${shown} and ${paths.length - limit} more` : shown;
}

function pullBaseRef(branchName: string): string {
  return `${PULL_BASE_REF_PREFIX}/${branchName}`;
}

function pullHeadRef(branchName: string): string {
  return `${PULL_HEAD_REF_PREFIX}/${branchName}`;
}

function pullRecoveryRef(branchName: string): string {
  return `${PULL_RECOVERY_REF_PREFIX}/${branchName}`;
}

function pullRecoveryReviewKey(repoPath: string, branchName: string): string {
  return `${getRepoPathKey(normalizeRepoPath(repoPath) ?? path.resolve(repoPath))}\0${branchName}`;
}

function pullRecoveryReviewState(reviewed: NonNullable<GitPullRecoveryRequest["reviewed"]>): string {
  return `${reviewed.newUpstreamOid} ${reviewed.originalHeadOid}`;
}

function parseNonNegativeInteger(value: string): number {
  const parsed = Number.parseInt(value.trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function createPathspecInput(paths: string[]): Buffer {
  return Buffer.from(`${paths.join("\0")}\0`, "utf8");
}

const INDEX_LOCK_GUIDANCE = [
  "Git could not acquire the repository index lock. Another Git process may still be using this repository.",
  "Wait for any Git operation to finish, then retry. If the error continues, use the recovery prompt to check and delete the lock.",
  "Githead will not remove the lock without your confirmation."
].join("\n");

function appendIndexLockGuidance(stderr: string): string {
  if (!isGitIndexLockError(stderr) || stderr.includes(INDEX_LOCK_GUIDANCE)) {
    return stderr;
  }

  return `${stderr.trimEnd()}\n\n${INDEX_LOCK_GUIDANCE}`;
}

/**
 * The program and argv for a configured action. Script input values are validated against the action's resolved
 * inputs and passed as separate argv entries; they are never joined into a shell command string.
 */
function getConfiguredActionCommand(
  action: GitConfiguredAction,
  inputValues: GitConfiguredActionRunRequest["inputValues"]
): { command: string; args: string[] } | { error: string } {
  if (action.script === undefined) return getShellCommand(action);

  const resolution = action.resolution;
  if (!resolution) return { error: "Script action has not been resolved." };
  if (resolution.error) return { error: resolution.error };
  const [command, ...fixedArgs] = resolution.invocation;
  if (!command) return { error: "Script action has no runner." };
  const inputs = buildScriptInputArguments(resolution.inputs, inputValues, resolution.runner);
  const errors = Object.values(inputs.errors);
  if (errors.length > 0) {
    return {
      error: `${errors.join(" ")}${action.bindToPull && !inputValues ? " Pull-bound actions run with input defaults." : ""}`
    };
  }

  return { command, args: [...fixedArgs, ...inputs.args] };
}

function getShellCommand(action: GitConfiguredAction): { command: string; args: string[] } {
  if (action.shell === "powershell") {
    return {
      command: "powershell.exe",
      args: [
        "-NoLogo",
        "-NoProfile",
        "-Command",
        action.command
      ]
    };
  }

  if (action.shell === "cmd") {
    return {
      command: "cmd.exe",
      args: [
        "/d",
        "/s",
        "/c",
        action.command
      ]
    };
  }

  return {
    command: "bash",
    args: [
      "-lc",
      action.command
    ]
  };
}

async function readTextIfExists(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return "";
    }

    throw error;
  }
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

async function isMissingPath(filePath: string): Promise<boolean> {
  if (!path.isAbsolute(filePath)) return false;
  try {
    await fs.stat(filePath);
    return false;
  } catch (error) {
    return isNodeError(error) && error.code === "ENOENT";
  }
}

function isSameFileSystemPath(left: string, right: string): boolean {
  const normalize = (value: string): string => {
    const normalized = path.resolve(value);
    return process.platform === "win32" ? normalized.toLocaleLowerCase() : normalized;
  };
  return normalize(left) === normalize(right);
}

function isPathInside(candidate: string, parent: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function findWorktree(worktrees: GitWorktree[], worktreePath: string): Promise<GitWorktree | undefined> {
  const lexicalMatch = worktrees.find((worktree) => isSameFileSystemPath(worktree.path, worktreePath));
  if (lexicalMatch) return lexicalMatch;

  const canonicalPath = await resolveExistingFileSystemPath(worktreePath);
  for (const worktree of worktrees) {
    const canonicalWorktreePath = await resolveExistingFileSystemPath(worktree.path);
    if (isSameFileSystemPath(canonicalWorktreePath, canonicalPath)) return worktree;
  }
  return undefined;
}

async function resolveExistingFileSystemPath(filePath: string): Promise<string> {
  try {
    return await fs.realpath(filePath);
  } catch {
    return path.resolve(filePath);
  }
}

function escapeGitIgnorePattern(filePath: string, escapeSpaces: boolean): string {
  const normalizedPath = filePath.replace(/\\/g, "/");
  const escapedPattern = normalizedPath
    .replace(/([*?[\]])/g, "\\$1")
    .replace(/^([#!])/, "\\$1");

  return escapeSpaces ? escapedPattern.split(" ").join("\\ ") : escapedPattern;
}

function shouldEscapeIgnoreSpaces(existing: string): boolean {
  return existing
    .split(/\r?\n/)
    .some((line) => {
      const trimmed = line.trim();
      return trimmed.length > 0 && !trimmed.startsWith("#") && /\\ /.test(trimmed);
    });
}

type HistoryTips = HistoryTipsSnapshot;

// The token leads with whether HEAD and history refs exist, so a later page
// knows which revisions to read without waiting for the fingerprint.
function formatHistoryTipsToken(hasHead: boolean, hasHistoryRefs: boolean, digest: string): string {
  return `${hasHead ? "h" : "-"}${hasHistoryRefs ? "r" : "-"}${digest}`;
}

function isVersionTagRefLine(line: string): boolean {
  const prefix = "refs/tags/";
  return line.startsWith(prefix) && isVersionTag(line.slice(prefix.length).split(" ", 1)[0]!);
}

function parseHistoryTipsToken(token: string): Pick<HistoryTips, "hasHead" | "hasHistoryRefs"> | null {
  const match = /^([h-])([r-])[0-9a-f]{64}$/.exec(token);
  return match ? { hasHead: match[1] === "h", hasHistoryRefs: match[2] === "r" } : null;
}

function isHistoryTipRefLine(line: string): boolean {
  return line.startsWith("refs/heads/") || line.startsWith("refs/remotes/") || line.startsWith("refs/tags/");
}

/** Missing files read as empty; other failures read as null. */
async function readOptionalFile(filePath: string): Promise<string | null> {
  try {
    return await fs.readFile(filePath, "utf8");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : null;
  }
}

const COMMIT_HISTORY_RECORD_SEPARATOR = String.fromCharCode(0x1e);
const COMMIT_HISTORY_FIELD_SEPARATOR = String.fromCharCode(0x1f);

function parseCommitHistoryLine(line: string): GitCommitGraphRow | null {
  const separatorIndex = line.indexOf(COMMIT_HISTORY_FIELD_SEPARATOR);
  if (separatorIndex === -1) {
    return null;
  }

  const lineFields = line.slice(separatorIndex + 1);
  const fields = (lineFields.endsWith(COMMIT_HISTORY_RECORD_SEPARATOR) ? lineFields.slice(0, -1) : lineFields).split(COMMIT_HISTORY_FIELD_SEPARATOR);
  const [
    hash = "",
    shortHash = "",
    rawRefs = "",
    subject = "",
    authorName = "",
    authorEmail = "",
    authorDate = "",
    relativeDate = "",
    rawParents = "",
    committerDate = authorDate
  ] = fields;

  if (!hash) {
    return null;
  }

  return {
    hash,
    shortHash,
    parents: splitCommitParents(rawParents),
    refs: parseCommitRefs(rawRefs),
    subject,
    authorName,
    authorEmail,
    authorDate,
    relativeDate,
    committerDate
  };
}

function parseCommitHistory(text: string): GitCommitGraphRow[] {
  const rows: GitCommitGraphRow[] = [];
  for (const line of text.split(/\r?\n/)) {
    const row = parseCommitHistoryLine(line);
    if (row) rows.push(row);
  }
  return rows;
}

function splitCommitParents(rawParents: string): string[] {
  return rawParents.split(/\s+/).filter((parent) => parent.length > 0);
}

function parseCommitDetails(text: string): Omit<GitCommitDetails, "files"> {
  const [metadata = "", body = ""] = splitAtFirst(text, "\x1e");
  const [
    hash = "",
    shortHash = "",
    rawRefs = "",
    subject = "",
    authorName = "",
    authorEmail = "",
    authorDate = "",
    committerName = "",
    committerEmail = "",
    committerDate = "",
    rawParents = ""
  ] = metadata.split("\x1f");

  return {
    hash,
    shortHash,
    refs: parseCommitRefs(rawRefs),
    subject,
    body: body.trim(),
    authorName,
    authorEmail,
    authorDate,
    committerName,
    committerEmail,
    committerDate,
    parents: rawParents.trim() ? rawParents.trim().split(/\s+/) : []
  };
}

function parseCommitRefs(text: string): CommitRef[] {
  return text
    .split(",")
    .map((ref) => ref.trim())
    .filter((ref) => ref.length > 0)
    .map((ref) => {
      if (ref === "HEAD") {
        return {
          name: ref,
          kind: "head"
        };
      }

      const name = ref
        .replace(/^HEAD -> /, "")
        .replace(/^refs\/heads\//, "")
        .replace(/^refs\/remotes\//, "")
        .replace(/^tag: refs\/tags\//, "")
        .replace(/^refs\/tags\//, "");

      if (ref.startsWith("tag: ") || ref.startsWith("refs/tags/")) {
        return {
          name,
          kind: "tag"
        };
      }
      if (ref.startsWith("refs/remotes/")) {
        return {
          name,
          kind: "remote"
        };
      }
      if (ref.startsWith("HEAD -> ") || ref.startsWith("refs/heads/")) {
        return {
          name,
          kind: "branch"
        };
      }

      return {
        name,
        kind: "other"
      };
    });
}

function parseCommitFiles(text: string): GitCommitChangedFile[] {
  const tokens = text.split("\0");
  const files: GitCommitChangedFile[] = [];
  let index = 0;

  // Git emits all raw records before numstat records. Consume path fields
  // positionally because paths can contain tabs, newlines, or a leading colon.
  while (tokens[index]?.startsWith(":")) {
    const status = tokens[index]?.split(" ").at(-1) ?? "";
    index += 1;

    if (/^[RC]\d+/.test(status)) {
      const originalPath = tokens[index] ?? "";
      const filePath = tokens[index + 1] ?? "";
      index += 2;
      files.push({
        path: filePath,
        originalPath,
        status: status[0] ?? status,
        additions: 0,
        deletions: 0
      });
      continue;
    }

    const filePath = tokens[index] ?? "";
    index += 1;
    files.push({
      path: filePath,
      status: status[0] ?? status,
      additions: 0,
      deletions: 0
    });
  }

  return mergeCommitFiles(files, parseCommitNumstat(tokens.slice(index).join("\0")));
}

function parseCommitNumstat(text: string): Map<string, Pick<GitCommitChangedFile, "additions" | "deletions">> {
  const tokens = text.split("\0");
  const stats = new Map<string, Pick<GitCommitChangedFile, "additions" | "deletions">>();

  for (let index = 0; index < tokens.length;) {
    const token = tokens[index];
    index += 1;
    if (!token) {
      continue;
    }

    const [rawAdditions = "-", rawDeletions = "-", ...pathParts] = token.split("\t");
    const inlinePath = pathParts.join("\t");
    let filePath = inlinePath;
    if (!filePath) {
      index += 1;
      filePath = tokens[index] ?? "";
      index += 1;
    }

    if (!filePath) {
      continue;
    }

    stats.set(filePath, {
      additions: parseStatNumber(rawAdditions),
      deletions: parseStatNumber(rawDeletions)
    });
  }

  return stats;
}

function mergeCommitFiles(
  files: GitCommitChangedFile[],
  statsByPath: Map<string, Pick<GitCommitChangedFile, "additions" | "deletions">>
): GitCommitChangedFile[] {
  return files.map((file) => {
    const stats = statsByPath.get(file.path);
    return {
      ...file,
      additions: stats?.additions ?? 0,
      deletions: stats?.deletions ?? 0
    };
  }).sort((left, right) => {
    const statusCompare = left.status.localeCompare(right.status);
    return statusCompare === 0 ? left.path.localeCompare(right.path) : statusCompare;
  });
}

function parseStatNumber(text: string): number {
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) ? value : 0;
}

function splitAtFirst(text: string, separator: string): [string, string] {
  const index = text.indexOf(separator);
  if (index === -1) {
    return [
      text,
      ""
    ];
  }

  return [
    text.slice(0, index),
    text.slice(index + separator.length)
  ];
}

/**
 * Parses `git status --porcelain=v2 -z` output. For truncated output, pass only
 * complete records (see `completeStatusRecords`) and `truncated`, so a rename
 * whose original path was cut off is dropped instead of misread.
 */
export function parsePorcelainStatus(text: string, options: { truncated?: boolean } = {}): { files: GitStatusFile[]; ahead: number | null; behind: number | null } {
  const records = text.split("\0").filter((record) => record.length > 0);
  const files: GitStatusFile[] = [];
  let ahead: number | null = null;
  let behind: number | null = null;

  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? "";

    if (record.startsWith("# ")) {
      const counts = parseAheadBehindLine(record);
      if (counts) {
        ahead = counts.ahead;
        behind = counts.behind;
      }
      continue;
    }

    if (record.startsWith("? ")) {
      const path = record.slice(2);
      files.push(createStatusFile(path, "?", "?", false));
      continue;
    }

    if (record.startsWith("1 ")) {
      const parsed = parseTrackedRecord(record, 8);
      if (parsed) {
        files.push(createStatusFile(parsed.path, parsed.indexStatus, parsed.worktreeStatus, false, undefined, parsed.submodule));
      }
      continue;
    }

    if (record.startsWith("2 ")) {
      if (options.truncated && index + 1 >= records.length) break;
      const parsed = parseTrackedRecord(record, 9);
      const originalPath = records[index + 1];
      if (parsed) {
        files.push(createStatusFile(parsed.path, parsed.indexStatus, parsed.worktreeStatus, false, originalPath, parsed.submodule));
      }
      index += 1;
      continue;
    }

    if (record.startsWith("u ")) {
      const parsed = parseTrackedRecord(record, 10) ?? parseTrackedRecord(record, 9);
      if (parsed) {
        files.push(createStatusFile(parsed.path, parsed.indexStatus, parsed.worktreeStatus, true, undefined, parsed.submodule));
      }
    }
  }

  return {
    files,
    ahead,
    behind
  };
}

function parseAheadBehindLine(line: string): { ahead: number; behind: number } | null {
  const match = /^# branch\.ab \+(?<ahead>\d+) -(?<behind>\d+)$/.exec(line);
  if (!match?.groups) {
    return null;
  }

  return {
    ahead: Number.parseInt(match.groups.ahead ?? "0", 10),
    behind: Number.parseInt(match.groups.behind ?? "0", 10)
  };
}

function createInvalidRepoSyncStatus(repoPath: string, error: string): RepoSyncStatus {
  return {
    repoPath,
    kind: "git",
    isValid: false,
    ahead: 0,
    behind: 0,
    error
  };
}

function formatRepositoryValidationError(stderr: string): string {
  const normalizedError = stderr.toLocaleLowerCase();
  if (
    normalizedError.includes("cannot change to")
    && (normalizedError.includes("no such file or directory") || normalizedError.includes("not a directory"))
  ) {
    return "Repository folder does not exist or is no longer available.";
  }

  return "Selected folder is not a git repository.";
}

function parseUnixTimestamp(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function parseBranches(text: string, currentBranch: string | null): GitBranch[] {
  const branchesByName = new Map<string, GitBranch>();

  for (const line of splitLines(text)) {
    const [name = "", upstream = "", head = "", worktreePath = "", committerDate = ""] = line.split("\t");
    const branchName = name.trim();

    if (!branchName) {
      continue;
    }

    const lastCommitAt = parseUnixTimestamp(committerDate);
    branchesByName.set(branchName, {
      name: branchName,
      current: head.trim() === "*" || branchName === currentBranch,
      upstream: upstream.trim() || null,
      ...(worktreePath.trim() ? { worktreePath: worktreePath.trim() } : {}),
      ...(lastCommitAt !== undefined ? { lastCommitAt } : {})
    });
  }

  if (currentBranch && !branchesByName.has(currentBranch)) {
    branchesByName.set(currentBranch, {
      name: currentBranch,
      current: true,
      upstream: null
    });
  }

  return [...branchesByName.values()].sort((left, right) => {
    if (left.current !== right.current) {
      return left.current ? -1 : 1;
    }

    return left.name.localeCompare(right.name);
  });
}

export function parseWorktrees(text: string): GitWorktree[] {
  const records = text.split("\0\0").filter(Boolean);
  return records.flatMap((record, index) => {
    const fields = record.split("\0").filter(Boolean);
    const first = fields[0];
    if (!first?.startsWith("worktree ")) return [];
    const values = new Map<string, string | null>();
    for (const field of fields.slice(1)) {
      const separator = field.indexOf(" ");
      values.set(separator === -1 ? field : field.slice(0, separator), separator === -1 ? null : field.slice(separator + 1));
    }
    const bare = values.has("bare");
    const branchRef = values.get("branch");
    const locked = values.has("locked");
    const prunable = values.has("prunable");
    return [{
      path: path.normalize(first.slice("worktree ".length)),
      head: values.get("HEAD") ?? null,
      branch: typeof branchRef === "string" ? branchRef.replace(/^refs\/heads\//, "") : null,
      isMain: index === 0 && !bare,
      isBare: bare,
      isDetached: values.has("detached"),
      locked,
      lockReason: locked ? values.get("locked") ?? null : null,
      prunable,
      prunableReason: prunable ? values.get("prunable") ?? null : null
    }];
  });
}

/** One `REMOTE_REF_FORMAT` line, optionally followed by a committer date. */
interface RemoteRefRecord {
  refName: string;
  symref: string;
  lastCommitAt?: number;
}

/** A listed remote branch: a non-symbolic `refs/remotes/<remote>/<branch>` ref. */
interface RemoteBranchRef {
  isDefault?: boolean;
  refName: string;
  remote: string;
  branch: string;
  lastCommitAt?: number;
}

const REMOTE_REF_PREFIX = "refs/remotes/";
/**
 * Character budget for the collision-scope patterns passed on the command
 * line. Windows limits a whole command line to 32,767 characters; above the
 * budget the scope query lists every ref instead.
 */
const REMOTE_REF_SCOPE_PATTERN_BUDGET = 8 * 1024;

function parseRemoteRefs(text: string): RemoteRefRecord[] {
  return splitLines(text).flatMap((line) => {
    const [refName = "", symref = "", committerDate = ""] = line.split("\t");
    if (!refName.startsWith(REMOTE_REF_PREFIX)) return [];
    const lastCommitAt = parseUnixTimestamp(committerDate);
    return [{ refName, symref: symref.trim(), ...(lastCommitAt !== undefined ? { lastCommitAt } : {}) }];
  });
}

/** Splits `refs/remotes/<remote>/<branch>`, preferring the longest configured remote name. */
function splitRemoteRefName(refName: string, remoteNames: readonly string[]): { remote: string; branch: string } | null {
  const refPath = refName.slice(REMOTE_REF_PREFIX.length);
  const remote = remoteNames.find((remoteName) => refPath.startsWith(`${remoteName}/`))
    ?? refPath.split("/")[0]
    ?? "";
  const branch = remote ? refPath.slice(remote.length + 1) : "";
  return remote && branch ? { remote, branch } : null;
}

function sortedRemoteNames(remotes: readonly GitRemote[]): string[] {
  return [...new Set(remotes.map((remote) => remote.name))].sort((left, right) => right.length - left.length);
}

function listRemoteBranchRefs(remoteRefs: readonly RemoteRefRecord[], remotes: readonly GitRemote[]): RemoteBranchRef[] {
  const remoteNames = sortedRemoteNames(remotes);
  const defaults = new Set(remoteRefs.filter((ref) => ref.refName.endsWith("/HEAD")).map((ref) => ref.symref));
  return remoteRefs.flatMap((ref) => {
    const parts = ref.symref ? null : splitRemoteRefName(ref.refName, remoteNames);
    return parts ? [{ refName: ref.refName, ...parts, ...(defaults.has(ref.refName) ? { isDefault: true } : {}), ...(ref.lastCommitAt !== undefined ? { lastCommitAt: ref.lastCommitAt } : {}) }] : [];
  });
}

// Git's ref_rev_parse_rules, in DWIM lookup order.
const REF_REV_PARSE_RULES = [
  { prefix: "", suffix: "" },
  { prefix: "refs/", suffix: "" },
  { prefix: "refs/tags/", suffix: "" },
  { prefix: "refs/heads/", suffix: "" },
  { prefix: "refs/remotes/", suffix: "" },
  { prefix: "refs/remotes/", suffix: "/HEAD" }
] as const;

/**
 * Follows Git's `refs_shorten_unambiguous_ref`, which backs
 * `%(refname:short)`, `upstream:short` and `rev-parse --abbrev-ref`, for a
 * ref under refs/remotes/. `strict` mirrors core.warnAmbiguousRefs: when it
 * is off, Git only checks rules that precede the matched one. `knownRefNames`
 * must contain the remote-tracking refs and the refs that
 * `remoteRefShortNameScopePatterns` selects.
 *
 * Known difference: Git's first rule also checks top-level names, such as a
 * `.git/origin/main` file, which for-each-ref does not list. Here they are
 * treated as absent, so when such a file exists Git abbreviates differently.
 */
function shortenRemoteRefName(refName: string, knownRefNames: ReadonlySet<string>, strict: boolean): string {
  for (let ruleIndex = REF_REV_PARSE_RULES.length - 1; ruleIndex > 0; ruleIndex -= 1) {
    const rule = REF_REV_PARSE_RULES[ruleIndex]!;
    if (!refName.startsWith(rule.prefix) || !refName.endsWith(rule.suffix) || refName.length <= rule.prefix.length + rule.suffix.length) {
      continue;
    }
    const shortName = refName.slice(rule.prefix.length, refName.length - rule.suffix.length);
    const ambiguous = REF_REV_PARSE_RULES.some((other, otherIndex) =>
      otherIndex !== 0
      && otherIndex !== ruleIndex
      && (strict || otherIndex < ruleIndex)
      && knownRefNames.has(`${other.prefix}${shortName}${other.suffix}`)
    );
    if (!ambiguous) return shortName;
  }
  return refName;
}

/**
 * for-each-ref patterns covering every ref outside refs/remotes/ that
 * `shortenRemoteRefName` can probe for the listed branches: refs/<name>,
 * refs/tags/<name> and refs/heads/<name> for `<remote>/...` and
 * `remotes/<remote>/...` names. Patterns match whole path components, and ref
 * names cannot contain glob characters, so each pattern is a plain prefix.
 * Returns null when the patterns exceed the command-line budget; the caller
 * then lists every ref.
 */
function remoteRefShortNameScopePatterns(branchRefs: readonly RemoteBranchRef[]): string[] | null {
  const firstSegments = new Set(branchRefs.map((ref) => ref.refName.slice(REMOTE_REF_PREFIX.length).split("/")[0] ?? "").filter(Boolean));
  const patterns = [...firstSegments].sort().flatMap((segment) => [
    `refs/${segment}`,
    `refs/tags/${segment}`,
    `refs/heads/${segment}`,
    `refs/tags/remotes/${segment}`,
    `refs/heads/remotes/${segment}`
  ]);
  const length = patterns.reduce((total, pattern) => total + pattern.length + 1, 0);
  return length <= REMOTE_REF_SCOPE_PATTERN_BUDGET ? patterns : null;
}

function findRemoteDefaultBranch(remoteRefs: readonly RemoteRefRecord[], remotes: readonly GitRemote[]): (GitRemoteBranch & { refName: string }) | null {
  const remoteNames = sortedRemoteNames(remotes);
  const defaultBranches = remoteRefs.flatMap((ref) => {
    if (!ref.refName.endsWith("/HEAD") || !ref.symref.startsWith(REMOTE_REF_PREFIX)) return [];
    const parts = splitRemoteRefName(ref.symref, remoteNames);
    // Commit decorations and the graph's main lane use the plain
    // `<remote>/<branch>` form, so the default branch keeps that name even
    // when a colliding ref makes Git abbreviate the ref differently.
    return parts ? [{ refName: ref.symref, name: `${parts.remote}/${parts.branch}`, ...parts }] : [];
  });
  return defaultBranches.find((candidate) => candidate.remote === "origin") ?? defaultBranches[0] ?? null;
}

/** `shortNames` holds the refs whose Git abbreviation is not the plain `<remote>/<branch>` path. */
function createRemoteBranches(branchRefs: readonly RemoteBranchRef[], shortNames: ReadonlyMap<string, string>): GitRemoteBranch[] {
  const branchesByName = new Map<string, GitRemoteBranch>();
  for (const ref of branchRefs) {
    const name = shortNames.get(ref.refName) ?? ref.refName.slice(REMOTE_REF_PREFIX.length);
    branchesByName.set(name, {
      name,
      remote: ref.remote,
      branch: ref.branch,
      ...(ref.isDefault ? { isDefault: true } : {}),
      ...(ref.lastCommitAt !== undefined ? { lastCommitAt: ref.lastCommitAt } : {})
    });
  }
  return [...branchesByName.values()].sort((left, right) => left.name.localeCompare(right.name));
}

function parseTrackedRecord(
  record: string,
  pathFieldIndex: number
): { indexStatus: string; worktreeStatus: string; path: string; submodule: string } | null {
  const fields = record.split(" ");
  const xy = fields[1];
  const path = fields.slice(pathFieldIndex).join(" ");

  if (!xy || xy.length < 2 || !path) {
    return null;
  }

  return {
    indexStatus: xy[0] ?? ".",
    worktreeStatus: xy[1] ?? ".",
    submodule: fields[2] ?? "N...",
    path
  };
}

function createStatusFile(
  path: string,
  indexStatus: string,
  worktreeStatus: string,
  isConflicted: boolean,
  originalPath?: string,
  submoduleCode = "N..."
): GitStatusFile {
  const isSubmodule = submoduleCode.startsWith("S");
  const commitChanged = isSubmodule && submoduleCode[1] === "C";
  const trackedChanges = isSubmodule && submoduleCode[2] === "M";
  const untrackedChanges = isSubmodule && submoduleCode[3] === "U";
  return {
    path,
    ...(originalPath ? { originalPath } : {}),
    indexStatus,
    worktreeStatus,
    isStaged: isConflicted || (indexStatus !== "." && indexStatus !== "?"),
    isUnstaged: isConflicted || worktreeStatus !== "." || indexStatus === "?",
    isConflicted,
    ...(isSubmodule ? { submodule: {
      commitChanged,
      trackedChanges,
      untrackedChanges,
      initialized: true,
      canStage: commitChanged || indexStatus !== ".",
      canUnstage: indexStatus !== "."
    } } : {})
  };
}

function parseSubmoduleConfig(text: string): Map<string, { path: string; url: string }> {
  const entries = new Map<string, { path: string; url: string }>();
  let currentName = "";
  for (const line of splitLines(text)) {
    const section = /^\s*\[submodule\s+"(.+)"\]\s*$/.exec(line);
    if (section) {
      currentName = section[1] ?? "";
      entries.set(currentName, entries.get(currentName) ?? { path: "", url: "" });
      continue;
    }
    const property = /^\s*(path|url)\s*=\s*(.*)$/.exec(line);
    if (!currentName || !property) continue;
    const entry = entries.get(currentName) ?? { path: "", url: "" };
    if (property[1] === "path") entry.path = property[2]?.trim() ?? "";
    else entry.url = property[2]?.trim() ?? "";
    entries.set(currentName, entry);
  }
  return entries;
}

type SubmoduleCheckoutStatuses = Map<string, { initialized: boolean; recordedCommit: string | null; checkedOutCommit: string | null }>;

function parseSubmoduleStatuses(text: string): SubmoduleCheckoutStatuses {
  const statuses: SubmoduleCheckoutStatuses = new Map();
  for (const line of splitLines(text)) {
    const match = /^([-+ U])([0-9a-f]{40,64})\s+(.+?)(?:\s+\(.+\))?$/.exec(line);
    if (!match) continue;
    const marker = match[1] ?? " ";
    const commit = match[2] ?? null;
    const submodulePath = match[3] ?? "";
    statuses.set(submodulePath, {
      initialized: marker !== "-",
      recordedCommit: marker === "+" ? null : commit,
      checkedOutCommit: marker === "-" ? null : commit
    });
  }
  return statuses;
}

function parseGitlinkCommits(text: string): Map<string, string> {
  const commits = new Map<string, string>();
  for (const record of text.split("\0")) {
    const match = /^160000\s+([0-9a-f]{40,64})\s+\d+\t(.+)$/.exec(record);
    if (match?.[1] && match[2]) commits.set(match[2], match[1]);
  }
  return commits;
}

function normalizeCommitPlanDiff(
  repoPath: string,
  filePath: string,
  side: GitDiffSide,
  status: GitStatusFile | undefined,
  result: ProcessResult
): GitFileDiff {
  const normalized = normalizeDiffResult({
    repoPath,
    path: filePath,
    side
  }, result, Number.MAX_SAFE_INTEGER);
  if (normalized.kind === "empty" && status?.submodule && (status.submodule.trackedChanges || status.submodule.untrackedChanges)) {
    return {
      path: filePath,
      side,
      kind: "text" as const,
      text: "This submodule contains internal working-tree changes. Open the submodule repository to inspect, stage, or commit them."
    };
  }
  if (normalized.kind === "binary" && result.stdout.trim()) {
    return { ...normalized, text: result.stdout };
  }
  return normalized;
}

function normalizeDiffResult(request: GitFileDiffRequest, result: ProcessResult, textLimit = DIFF_TEXT_LIMIT): GitFileDiff {
  const stderr = result.error ? `${result.stderr}${result.error}` : result.stderr;

  if (result.exitCode !== 0) {
    return {
      path: request.path,
      side: request.side,
      kind: "error",
      text: stderr || result.stdout || "Unable to read diff."
    };
  }

  if (!result.stdout.trim()) {
    return {
      path: request.path,
      side: request.side,
      kind: "empty",
      text: "No diff is available for this file."
    };
  }

  if (isBinaryDiff(result.stdout)) {
    return {
      path: request.path,
      side: request.side,
      kind: "binary",
      text: "Binary file diff is not available."
    };
  }

  const truncated = Boolean(result.stdoutTruncated) || result.stdout.length > textLimit;
  return {
    path: request.path,
    side: request.side,
    kind: "text",
    text: truncated ? truncateDiffText(result.stdout, textLimit) : result.stdout,
    ...(truncated ? { truncated } : {})
  };
}

/**
 * Cuts truncated diff text at the last complete line when one ends in the
 * second half of the limit, and never inside a surrogate pair. A single very
 * long line (minified code) keeps its visible prefix instead.
 */
function truncateDiffText(text: string, limit: number): string {
  const sliced = text.slice(0, limit);
  const lineEnd = sliced.lastIndexOf("\n");
  if (lineEnd >= sliced.length / 2) return sliced.slice(0, lineEnd + 1);
  const lastCode = sliced.charCodeAt(sliced.length - 1);
  return lastCode >= 0xD800 && lastCode <= 0xDBFF ? sliced.slice(0, -1) : sliced;
}

function pathStatusArgs(filePath: string): string[] {
  return ["--porcelain=v2", "-z", "--untracked-files=all", "--", filePath];
}

/**
 * Error diffs and unavailable image sides can change without any repository
 * change (for example a timeout or a Git LFS setup fix), so freshness checks
 * must compare them in full rather than trust a fingerprint.
 */
function canReuseDiffByFingerprint(diff: GitFileDiff): boolean {
  if (diff.kind === "error") return false;
  return diff.kind !== "image" || (diff.before.status !== "unavailable" && diff.after.status !== "unavailable");
}

function isBinaryDiff(text: string): boolean {
  return /^Binary files .+ differ$/m.test(text) || /^GIT binary patch$/m.test(text);
}

function parseRemotes(text: string): GitRemote[] {
  return splitLines(text).flatMap((line) => {
    const match = /^(?<name>\S+)\s+(?<url>\S+)\s+\((?<direction>fetch|push)\)$/.exec(line);

    if (!match?.groups) {
      return [];
    }

    const { name, url, direction } = match.groups;
    if (!name || !url || (direction !== "fetch" && direction !== "push")) {
      return [];
    }

    return [
      {
        name,
        url,
        direction
      }
    ];
  });
}

function sameCanonicalPath(left: string | null | undefined, right: string | null | undefined): boolean {
  return Boolean(left && right && getRepoPathKey(path.resolve(left)) === getRepoPathKey(path.resolve(right)));
}
