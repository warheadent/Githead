import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { Effect } from "effect";
import type {
  GitAction,
  GitBranch,
  GitBranchRequest,
  GitRemoteBranchCheckoutRequest,
  GitHubPullRequestCheckoutRequest,
  GitRenameBranchRequest,
  GitDeleteBranchRequest,
  GitAddRemoteRequest,
  GitCloneRequest,
  GitCommitDetails,
  GitCommitDetailsRequest,
  GitCommitFileDiffRequest,
  GitCommitFileResetRequest,
  GitCommitGraphRow,
  GitCommitHashRequest,
  GitCommitHistoryRequest,
  GitCommitHistoryPage,
  GitCommitHistoryPageRequest,
  GitCommitRequest,
  GitConfiguredActionRunRequest,
  GitConfiguredActionSaveRequest,
  GitConfiguredActionScriptInspectRequest,
  GitScriptActionResolution,
  GitConflictResolution,
  GitConflictResolutionRequest,
  GitConflictResolutionSaveRequest,
  GitConflictResolutionSaveResult,
  GitCreateTagRequest,
  GitDeleteTagRequest,
  GitFileChangesRequest,
  GitFileDiff,
  GitFileDiffFingerprint,
  GitFileDiffRequest,
  GitFileHistoryRequest,
  GitFileHistoryResult,
  GitFileBlameRequest,
  GitFileBlameResult,
  GitFilePreview,
  GitImageVersion,
  GitFilePreviewRequest,
  GitHubRepository,
  GitHunkRequest,
  GitLfsImageFetchRequest,
  GitIgnorePathRequest,
  GitOperationResult,
  GitRepositoryOperationActionRequest,
  GitRepositoryOperationActionResult,
  GitRepositoryOperationState,
  GitPathRequest,
  GitPublishBranchRequest,
  GitPullRecovery,
  GitPullRecoveryRequest,
  GitPullRecoveryResult,
  GitRemoveRemoteRequest,
  GitRemote,
  GitRemoteConfig,
  GitRenameRemoteRequest,
  GitRepositoryAccessCheckRequest,
  GitRepositoryAccessCheckResult,
  GitResetCommitRequest,
  GitRunRequest,
  GitRunResult,
  GitSafeDirectoryRequest,
  GitStashBranchRequest,
  GitStashCreateRequest,
  GitStashDetails,
  GitStashDetailsRequest,
  GitStashEntry,
  GitStashFileDiffRequest,
  GitStashListRequest,
  GitStashRefRequest,
  GitStashSelection,
  GitSetRemoteUrlRequest,
  GitUpstreamRequest,
  GitWorktreeCreateRequest,
  GitWorktreeList,
  GitWorktreeRemovalCheck,
  GitWorktreeRequest,
  GitWorktreeRemoveRequest,
  RepoSummary,
  RepoIdentitySection,
  RepoMetadataSection,
  RepoSectionRequest,
  RepoStatusSection,
  RepoSyncStatus
} from "../shared/types";
import { loreCapabilities } from "../shared/types";
import { NETWORK_OPERATION_TIMEOUT_MS } from "./operationTimeouts";
import { createEmptyActionsConfig, readActionsConfig } from "./actionsConfig";
import { validateCloneRequest } from "./cloneValidation";
import type { GitOutputHandler } from "./gitService";
import type { ProcessResult, ProcessRunOptions, ProcessRunner } from "./processRunner";
import { mapRepoSyncStatuses } from "./repoSyncStatus";
import { imageFallbackText, isPreviewableImagePath, isPreviewableRasterImagePath, readImageFile, type ImageReadResult } from "./imageDiff";
import { runEffect, tryPromise } from "../shared/effectRuntime";
import { runProcessEffect } from "./processEffect";
import {
  ImmutableReadCache,
  immutableRepoKey,
  readRepoFingerprint,
  trackProcessInterruptions,
  type ImmutableLoadResult,
  type StatLike
} from "./immutableReadCache";
import { isInBackgroundProcessLane } from "./laneProcessRunner";
import { exportVideoFile, openVideoFile, validateVideoPath, type VideoFile } from "./videoPreview";
import { resolvePreviewFile, validatePreviewPath, readMarkdownPreviewFile, validateMarkdownPreviewPath } from "./filePreview";
import type { VcsService } from "./vcsService";
import {
  type LoreRevision,
  normalizeLoreDiff,
  parseLoreBranchList,
  parseLoreHistory,
  parseLoreRevision,
  parseLoreStatus
} from "./loreParsers";
import { formatRevertCommitMessage } from "../shared/revertCommitMessage";

const NOT_IMPLEMENTED = "This operation is not yet available for Lore repositories.";
const DEFAULT_HISTORY_LIMIT = 200;
const MAX_HISTORY_LIMIT = 0xFFFFFFFF;
const HASH_PATTERN = /^[0-9a-f]{7,64}$/i;
const FULL_LORE_SIGNATURE_PATTERN = /^[0-9a-f]{64}$/i;
const ZERO_LORE_SIGNATURE = "0".repeat(64);
const REPOSITORY_ACCESS_CHECK_TIMEOUT_MS = 30_000;

export interface LoreServiceOptions {
  immutableReadCache?: ImmutableReadCache;
  /** Overrides the stat used for repository fingerprint checks. */
  fingerprintStat?: StatLike;
}

interface LoreReadContext {
  repoKey: string;
  rootPath: string;
  reused: boolean;
  revisionSignature: string | null;
}

interface LoreReadContextEntry {
  promise: Promise<{ repoKey: string; rootPath: string } | null>;
  settled: boolean;
  background: boolean;
}

interface ParentSignatureResult {
  parent: string | null;
  known: boolean;
}

/**
 * Maps Githead's three sync actions onto Lore commands. Lore is centralized and
 * has no true "fetch", so the renderer hides Fetch (capabilities.fetch=false)
 * and surfaces Sync instead; if invoked anyway, fetch performs a read-only
 * rescan. "pull" maps to `lore sync`, "push" to `lore push`.
 */
const LORE_ACTION_COMMANDS: Record<GitAction, string[]> = {
  fetch: [
    "status",
    "--scan"
  ],
  pull: [
    "sync"
  ],
  push: [
    "push"
  ]
};

/**
 * Lore (lore.org) backend, tested against `lore` CLI v0.8.x. Mirrors
 * {@link GitService}'s public surface via {@link VcsService} so `main.ts` routes
 * to it per repository.
 *
 * Read paths (status/history/diff) are implemented (Stage 2). Mutating ops are
 * Stage 3 and currently return structured failures; git-only features (hunk
 * staging, tags, upstream, safe.directory, ignore files) are unsupported and
 * hidden by the renderer via {@link RepoCapabilities}.
 *
 * All commands funnel through {@link runLore}, the analog of GitService's
 * `runGit`: `lore --repository <path> -P <args…>` (`-P` disables the pager).
 */
export class LoreService implements VcsService {
  private readonly runner: ProcessRunner;
  private readonly immutableReads: ImmutableReadCache;
  private readonly fingerprintStat: StatLike | undefined;
  /** Successful read validations keyed by normalized repository path. */
  private readonly readContexts = new Map<string, LoreReadContextEntry>();

  constructor(runner: ProcessRunner, options: LoreServiceOptions = {}) {
    this.runner = trackProcessInterruptions(runner);
    this.immutableReads = options.immutableReadCache ?? new ImmutableReadCache();
    this.fingerprintStat = options.fingerprintStat;
  }

  async getRepoSummary(repoPath: string): Promise<RepoSummary> {
    const root = await resolveLoreRoot(repoPath);
    if ("error" in root) {
      return this.invalidSummary(repoPath, root.error);
    }
    const rootPath = root.rootPath;

    const [statusResult, branchResult, actionsConfig, remoteUrl] = await runEffect(Effect.all([
      this.runLoreEffect(rootPath, [
        "status",
        "--scan"
      ]),
      this.runLoreEffect(rootPath, [
        "branch",
        "list"
      ]),
      tryPromise(() => readActionsConfig(rootPath)).pipe(
        Effect.catch(() => Effect.succeed(createEmptyActionsConfig()))
      ),
      tryPromise(() => this.readRemoteUrl(rootPath))
    ], { concurrency: "unbounded" }));

    if (statusResult.exitCode !== 0) {
      this.forgetReadContext(repoPath, rootPath);
      return this.invalidSummary(repoPath, statusResult.stderr.trim() || "Unable to read Lore repository status.");
    }

    this.rememberValidatedContext(repoPath, rootPath);

    const status = parseLoreStatus(statusResult.stdout);
    const branches: GitBranch[] = parseLoreBranchList(branchResult.stdout).map((branch) => ({
      name: branch.name,
      current: branch.current,
      upstream: null
    }));
    const currentBranch = status.branch ?? branches.find((branch) => branch.current)?.name ?? null;
    const remotes: GitRemote[] = remoteUrl
      ? [
          {
            name: "origin",
            url: remoteUrl,
            direction: "fetch"
          }
        ]
      : [];

    return {
      repoPath: rootPath,
      kind: "lore",
      capabilities: loreCapabilities(),
      isValid: true,
      branch: currentBranch,
      upstream: null,
      branches,
      hasHead: (status.revisionNumber ?? 0) > 0,
      remotes,
      remoteBranches: [],
      defaultRemoteBranch: null,
      commitsAheadOfDefaultBranch: null,
      githubRepository: null,
      ahead: null,
      behind: null,
      files: status.files,
      operationState: null,
      safeDirectory: null,
      actionsConfig,
      validationErrors: []
    };
  }

  async getRepoIdentity(request: RepoSectionRequest): Promise<RepoIdentitySection> {
    const rootPath = request.repoPath?.trim() ? await findLoreRoot(request.repoPath) : null;
    if (!rootPath) return { repoPath: request.repoPath, generation: request.generation, kind: "lore", capabilities: loreCapabilities(), isValid: false, branch: null, hasHead: false, safeDirectory: null, validationErrors: [request.repoPath?.trim() ? "Selected folder is not a Lore repository." : "Repository path is empty."] };
    // Identity discovery is the pre-trust path. The .lore marker is enough to
    // locate the root; branch and revision data arrive from the trusted status
    // and metadata reads that follow.
    return { repoPath: rootPath, generation: request.generation, kind: "lore", capabilities: loreCapabilities(), isValid: true, branch: null, hasHead: false, safeDirectory: null, validationErrors: [] };
  }

  async getRepoStatus(request: RepoSectionRequest): Promise<RepoStatusSection> {
    const root = await resolveLoreRoot(request.repoPath);
    if ("error" in root) throw new Error(root.error);
    const statusResult = await this.runLore(root.rootPath, ["status", "--scan"]);
    if (statusResult.exitCode !== 0) {
      this.forgetReadContext(request.repoPath, root.rootPath);
      throw new Error(statusResult.stderr.trim() || "Unable to read Lore repository status.");
    }
    this.rememberValidatedContext(request.repoPath, root.rootPath);
    const status = parseLoreStatus(statusResult.stdout);
    return { repoPath: root.rootPath, generation: request.generation, ahead: null, behind: null, files: status.files, operationState: null };
  }

  async getRepositoryOperationState(_repoPath: string): Promise<GitRepositoryOperationState | null> {
    return null;
  }

  async getConflictResolution(request: GitConflictResolutionRequest): Promise<GitConflictResolution> {
    return {
      outcome: "unsupported",
      path: request.path,
      state: null,
      baseText: null,
      currentText: null,
      incomingText: null,
      workingText: null,
      workingHash: null,
      message: "Conflict resolution is only available for Git repositories."
    };
  }

  async saveConflictResolution(request: GitConflictResolutionSaveRequest): Promise<GitConflictResolutionSaveResult> {
    return {
      repoPath: request.repoPath,
      exitCode: -1,
      stdout: "",
      stderr: "Conflict resolution is only available for Git repositories.",
      outcome: "failed",
      state: null
    };
  }

  async resolveRepositoryOperation(request: GitRepositoryOperationActionRequest): Promise<GitRepositoryOperationActionResult> {
    return {
      ...this.failure(request.repoPath, "Interrupted Git operation recovery is not supported for Lore repositories."),
      outcome: "failed",
      state: null
    };
  }

  async getRepoMetadata(request: RepoSectionRequest): Promise<RepoMetadataSection> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const [branchesResult, actionsConfig, remoteUrl] = await runEffect(Effect.all([
      this.runLoreEffect(context.rootPath, ["branch", "list"]),
      tryPromise(() => readActionsConfig(context.rootPath)).pipe(
        Effect.catch(() => Effect.succeed(createEmptyActionsConfig()))
      ),
      tryPromise(() => this.readRemoteUrl(context.rootPath))
    ], { concurrency: "unbounded" }));
    if (branchesResult.exitCode !== 0) {
      const validationError = await this.revalidateAfterReadFailure(request.repoPath, context, branchesResult);
      if (validationError) throw new Error(validationError);
    }
    const branches = parseLoreBranchList(branchesResult.stdout).map((branch) => ({ name: branch.name, current: branch.current, upstream: null }));
    const remotes: GitRemote[] = remoteUrl ? [{ name: "origin", url: remoteUrl, direction: "fetch" }] : [];
    return { repoPath: context.rootPath, generation: request.generation, upstream: null, branches, remotes, remoteBranches: [], defaultRemoteBranch: null, commitsAheadOfDefaultBranch: null, githubRepository: null, actionsConfig };
  }

  async getRepoSyncStatus(repoPath: string): Promise<RepoSyncStatus> {
    const context = await this.resolveReadContext(repoPath);
    if ("error" in context) {
      return {
        repoPath,
        kind: "lore",
        isValid: false,
        ahead: 0,
        behind: 0,
        error: context.error
      };
    }

    // Lore is centralized; ahead/behind requires the server and is not derived
    // offline. Richer sync counts land in a later stage.
    return {
      repoPath: context.rootPath,
      kind: "lore",
      isValid: true,
      ahead: 0,
      behind: 0,
      error: ""
    };
  }

  async getRepoSyncStatuses(repoPaths: string[]): Promise<RepoSyncStatus[]> {
    return mapRepoSyncStatuses(repoPaths, (repoPath) => this.getRepoSyncStatus(repoPath));
  }

  async getWorktrees(repoPath: string): Promise<GitWorktreeList> {
    return { commonDir: path.resolve(repoPath), worktrees: [] };
  }

  async createWorktree(request: GitWorktreeCreateRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Worktrees are not supported for Lore repositories.");
  }

  async checkWorktreeRemoval(request: GitWorktreeRequest): Promise<GitWorktreeRemovalCheck> {
    return { repoPath: request.repoPath, worktreePath: request.worktreePath, canRemove: false, canForceRemove: false, isClean: false, reason: "Worktrees are not supported for Lore repositories." };
  }

  async removeWorktree(request: GitWorktreeRemoveRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Worktrees are not supported for Lore repositories.");
  }

  async getGitHubRepository(_repoPath: string): Promise<GitHubRepository | null> {
    return null;
  }

  async getCommitHistory(request: GitCommitHistoryRequest): Promise<GitCommitGraphRow[]> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      return [];
    }

    const limit = clampHistoryLimit(request.limit);
    const result = await this.runLore(context.rootPath, [
      "history",
      String(limit)
    ]);
    if (result.exitCode !== 0) {
      const validationError = await this.revalidateAfterReadFailure(request.repoPath, context, result);
      if (validationError) return [];
      throw new Error(result.stderr.trim() || result.error || "Unable to read commit history.");
    }

    const revisions = parseLoreHistory(result.stdout);
    // Lore prints history newest-first, so each revision's parent is the next
    // block. This renders linear history exactly; merge commits (a second
    // parent) are refined in a later stage.
    return revisions.map((revision, index) => this.toGraphRow(revision, revisions[index + 1] ?? null));
  }

  async getCommitHistoryPage(request: GitCommitHistoryPageRequest): Promise<GitCommitHistoryPage> {
    // Lore history has no stable offset to resume from. A null token keeps the
    // renderer on full reads; a later page is reported as moved for the same reason.
    if (request.skip || request.tipsToken !== undefined) return { rows: [], tipsToken: null, tipsChanged: true };
    return { rows: await this.getCommitHistory(request), tipsToken: null, tipsChanged: false };
  }

  async getCommitDetails(request: GitCommitDetailsRequest): Promise<GitCommitDetails> {
    const hash = sanitizeHash(request.hash);
    if (!hash) {
      throw new Error("Revision signature is invalid.");
    }

    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      throw new Error(context.error);
    }

    const fingerprint = isCacheableLoreSignature(hash) ? await this.readFingerprint(context) : null;
    return this.immutableReads.read(
      { repoKey: context.repoKey, kind: "commit-details", hash },
      fingerprint,
      async () => {
        const [infoResult, parentResult] = await runEffect(Effect.all([
          this.runLoreEffect(context.rootPath, [
            "revision",
            "info",
            hash,
            "--delta"
          ]),
          tryPromise(() => this.resolveParentSignature(context, hash, fingerprint))
        ], { concurrency: "unbounded" }));

        const revision = parseLoreRevision(infoResult.stdout);
        if (infoResult.exitCode !== 0 || !revision) {
          throw new Error(await this.readFailureMessage(
            request.repoPath,
            context,
            infoResult,
            infoResult.stderr.trim() || infoResult.error || "Revision not found."
          ));
        }

        return {
          value: {
            hash: revision.signature,
            shortHash: shortHash(revision.signature),
            refs: [],
            subject: revision.subject,
            body: revision.body,
            authorName: revision.authorName,
            authorEmail: revision.authorEmail,
            authorDate: revision.date,
            committerName: revision.committerName,
            committerEmail: revision.committerEmail,
            committerDate: revision.date,
            parents: parentResult.parent ? [
              parentResult.parent
            ] : [],
            files: revision.files
          },
          cacheable: parentResult.known
        };
      }
    );
  }

  /**
   * Lore diffs carry no fingerprint, so diff freshness checks keep comparing
   * full Lore diffs.
   */
  async getFileDiffFingerprint(): Promise<GitFileDiffFingerprint> {
    return { fingerprint: null };
  }

  async getFileDiff(request: GitFileDiffRequest): Promise<GitFileDiff> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      return this.diffError(request.path, request.side, context.error);
    }

    if (!request.path.trim()) {
      return {
        path: request.path,
        side: request.side,
        kind: "empty",
        text: ""
      };
    }

    // Lore records staging as intent without materializing an index, so the
    // working-tree diff against the synced revision serves both sides.
    const result = await this.runLore(context.rootPath, [
      "diff",
      request.path
    ]);
    if (result.exitCode !== 0) {
      return this.diffError(
        request.path,
        request.side,
        await this.readFailureMessage(request.repoPath, context, result, result.stderr.trim() || "Unable to read diff.")
      );
    }

    const text = normalizeLoreDiff(result.stdout);
    if (text && isPreviewableRasterImagePath(request.path)) {
      return await this.getWorkingImageDiff(context, request);
    }
    return {
      path: request.path,
      side: request.side,
      kind: text ? "text" : "empty",
      text
    };
  }

  async getCommitFileDiff(request: GitCommitFileDiffRequest): Promise<GitFileDiff> {
    // Lore does not resolve the revision's file list here; the empty path tells
    // the caller to request the file it selects from the revision details.
    if (request.fallbackToFirstFile) return { path: "", side: "unstaged", kind: "empty", text: "" };
    const hash = sanitizeHash(request.hash);
    if (!hash) {
      return this.diffError(request.path, "unstaged", "Revision signature is invalid.");
    }

    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) {
      return this.diffError(request.path, "unstaged", context.error);
    }

    const fingerprint = isCacheableLoreSignature(hash) ? await this.readFingerprint(context) : null;
    const previousPathPart = request.originalPath && request.originalPath !== request.path ? request.originalPath : "";
    return this.immutableReads.read(
      {
        repoKey: context.repoKey,
        kind: "commit-file-diff",
        hash,
        parts: [request.path, previousPathPart]
      },
      fingerprint,
      () => this.loadCommitFileDiff(request, context, hash, fingerprint)
    );
  }

  private async loadCommitFileDiff(
    request: GitCommitFileDiffRequest,
    context: LoreReadContext,
    hash: string,
    fingerprint: string | null
  ): Promise<ImmutableLoadResult<GitFileDiff>> {
    const parentResult = await this.resolveParentSignature(context, hash, fingerprint);
    if (!parentResult.parent) {
      if (isPreviewableRasterImagePath(request.path)) {
        const currentPath = safeRelativePath(request.path);
        if (currentPath) {
          const after = await this.readLoreRevisionImage(context, hash, currentPath, fingerprint);
          const diff = this.buildImageDiff(request.path, "unstaged", { kind: "missing" }, after);
          return {
            value: diff,
            cacheable: parentResult.known && diff.kind === "image"
          };
        }
      }
      // A root revision has no earlier state, and Lore cannot diff against the
      // empty revision (`--source <zeros>` errors), so there is nothing to show.
      return {
        value: {
          path: request.path,
          side: "unstaged",
          kind: "empty",
          text: "This is the initial revision; Lore cannot diff it against an earlier state."
        },
        cacheable: parentResult.known
      };
    }

    const parent = parentResult.parent;
    const result = await this.runLore(context.rootPath, [
      "diff",
      "--source",
      parent,
      "--target",
      hash,
      request.path
    ]);
    if (result.exitCode !== 0) {
      return {
        value: this.diffError(
          request.path,
          "unstaged",
          await this.readFailureMessage(request.repoPath, context, result, result.stderr.trim() || "Unable to read diff.")
        ),
        cacheable: false
      };
    }

    const text = normalizeLoreDiff(result.stdout);
    if (text && isPreviewableRasterImagePath(request.path)) {
      const diff = await this.getCommitImageDiff(context, request, hash, parent, fingerprint);
      return {
        value: diff,
        cacheable: diff.kind === "image"
      };
    }
    return {
      value: {
        path: request.path,
        side: "unstaged",
        kind: text ? "text" : "empty",
        text
      },
      cacheable: true
    };
  }

  async getFileHistory(request: GitFileHistoryRequest): Promise<GitFileHistoryResult> {
    throw new Error(`File History is not supported for Lore repositories: ${request.repoPath}`);
  }

  async getFileBlame(request: GitFileBlameRequest): Promise<GitFileBlameResult> {
    throw new Error(`Blame is not supported for Lore repositories: ${request.repoPath}`);
  }

  async getFilePreviewVideo(request: GitFilePreviewRequest): Promise<VideoFile> {
    const filePath = validateVideoPath(request.path);
    const { source, repoPath } = request;
    if (source.kind === "commit") {
      return exportVideoFile((output) => this.writeCommitFileVersionToPath(repoPath, source.hash, filePath, output));
    }
    const context = await this.resolveReadContext(repoPath);
    if ("error" in context) throw new Error(context.error);
    return openVideoFile(await resolvePreviewFile(context.rootPath, filePath));
  }

  async getFilePreviewImage(request: GitFilePreviewRequest): Promise<GitImageVersion> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);
    const filePath = validatePreviewPath(request.path);
    if (!isPreviewableImagePath(filePath)) throw new Error("This image format is not supported.");
    let result: ImageReadResult;
    if (request.source.kind === "commit") {
      const revision = sanitizeHash(request.source.hash);
      if (!revision) throw new Error("Revision signature is invalid.");
      result = await this.readLoreRevisionImage(context, revision, filePath);
    } else {
      result = await readImageFile(await resolvePreviewFile(context.rootPath, filePath), filePath);
    }
    if (result.kind !== "image") throw new Error(imageFallbackText([result]));
    return result.version;
  }

  async getFilePreview(request: GitFilePreviewRequest): Promise<GitFilePreview> {
    const context = await this.resolveReadContext(request.repoPath);
    if ("error" in context) throw new Error(context.error);

    const filePath = validateMarkdownPreviewPath(request.path);
    if (request.source.kind !== "commit") {
      return { path: request.path, text: await readMarkdownPreviewFile(context.rootPath, filePath) };
    }

    const revision = sanitizeHash(request.source.hash);
    if (!revision) throw new Error("Revision signature is invalid.");

    const fingerprint = isCacheableLoreSignature(revision) ? await this.readFingerprint(context) : null;
    const text = await this.immutableReads.read(
      { repoKey: context.repoKey, kind: "preview-text", hash: revision, parts: [filePath] },
      fingerprint,
      async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-markdown-"));
        const outputName = "preview.md";
        try {
          const result = await this.runLore(context.rootPath, [
            "file",
            "write",
            "--path",
            filePath,
            "--revision",
            revision,
            "--output",
            path.join(tempDir, outputName)
          ]);
          if (result.exitCode !== 0) {
            throw new Error(await this.readFailureMessage(
              request.repoPath,
              context,
              result,
              result.stderr.trim() || result.error || "Markdown file is missing from the selected revision."
            ));
          }
          return { value: await readMarkdownPreviewFile(tempDir, outputName), cacheable: true };
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    );
    return { path: request.path, text };
  }

  async getStashes(_request: GitStashListRequest): Promise<GitStashEntry[]> {
    return [];
  }

  async getStashDetails(_request: GitStashDetailsRequest): Promise<GitStashDetails> {
    throw new Error(NOT_IMPLEMENTED);
  }

  async getStashFileDiff(request: GitStashFileDiffRequest): Promise<GitFileDiff> {
    return { path: request.path, side: "staged", kind: "error", text: NOT_IMPLEMENTED };
  }

  async getStagedDiff(repoPath: string): Promise<GitOperationResult> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      return this.failure(repoPath, validation.error);
    }

    const stagedPaths = validation.status.files
      .filter((file) => file.isStaged)
      .map((file) => file.path);
    if (stagedPaths.length === 0) {
      return { repoPath, exitCode: 0, stdout: "", stderr: "" };
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-lore-targets-"));
    const targetsPath = path.join(tempDir, "staged-paths.txt");
    try {
      await fs.writeFile(targetsPath, `${stagedPaths.join("\n")}\n`, "utf8");
      const result = await this.runLore(validation.rootPath, [
        "diff",
        "--targets",
        targetsPath
      ], { maxOutputBytes: Number.MAX_SAFE_INTEGER });
      return {
        repoPath,
        exitCode: result.exitCode,
        stdout: normalizeLoreDiff(result.stdout),
        stderr: result.stderr
      };
    } finally {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  // --- Mutating operations (Stage 3) -------------------------------------

  async checkRepositoryAccess(request: GitRepositoryAccessCheckRequest): Promise<GitRepositoryAccessCheckResult> {
    const source = request.source.trim();
    if (!source) {
      return {
        source,
        exitCode: -1,
        stdout: "",
        stderr: "Enter a repository URL or path.",
        branches: [],
        defaultBranch: null
      };
    }

    const result = await this.runner.run("lore", [
      "-P",
      "repository",
      "info",
      source
    ], {
      timeoutMs: REPOSITORY_ACCESS_CHECK_TIMEOUT_MS
    });

    // Lore's branch listing for a remote requires server negotiation; the clone
    // form degrades to a free-text branch input when no branches are returned.
    return {
      source,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: combineStderr(result),
      branches: [],
      defaultBranch: null
    };
  }

  async cloneRepository(request: GitCloneRequest): Promise<GitOperationResult> {
    const validation = await validateCloneRequest(request);
    if ("error" in validation) {
      return this.failure(request.parentPath, validation.error);
    }

    const args = [
      "-P",
      "clone",
      validation.source,
      validation.directoryName,
      ...(validation.branchName ? [
        "--branch",
        validation.branchName
      ] : [])
    ];
    const result = await this.runner.run("lore", args, {
      cwd: validation.parentPath,
      timeoutMs: NETWORK_OPERATION_TIMEOUT_MS
    });

    return {
      repoPath: validation.destinationPath,
      exitCode: result.exitCode,
      stdout: result.stdout || (result.exitCode === 0 ? "Repository cloned." : ""),
      stderr: combineStderr(result)
    };
  }

  async writeCommitFileVersionToPath(
    repoPath: string,
    hash: string,
    filePath: string,
    outputPath: string
  ): Promise<{ exitCode: number; stderr: string; error?: string }> {
    const context = await this.resolveReadContext(repoPath);
    if ("error" in context) {
      return {
        exitCode: -1,
        stderr: context.error
      };
    }

    const revision = sanitizeHash(hash);
    if (!revision) {
      return {
        exitCode: -1,
        stderr: "Revision signature is invalid."
      };
    }

    const result = await this.runLore(context.rootPath, [
      "file",
      "write",
      "--path",
      filePath,
      "--revision",
      revision,
      "--output",
      outputPath
    ]);
    if (result.exitCode !== 0) {
      const validationError = await this.revalidateAfterReadFailure(repoPath, context, result);
      if (validationError) {
        return {
          exitCode: -1,
          stderr: validationError
        };
      }
    }
    return {
      exitCode: result.exitCode,
      stderr: combineStderr(result)
    };
  }

  async stageFiles(request: GitPathRequest): Promise<GitOperationResult> {
    return this.runPathCommand(request.repoPath, "stage", request.paths, "No files to stage.");
  }

  async unstageFiles(request: GitPathRequest): Promise<GitOperationResult> {
    return this.runPathCommand(request.repoPath, "unstage", request.paths, "No files to unstage.");
  }

  async commitChanges(request: GitCommitRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    if (!request.message.trim()) {
      return this.failure(request.repoPath, "Commit message is required.");
    }

    // The message is a positional argument (not `-m`); `shell: false` keeps a
    // multi-line message safe. Lore requires an identity in .lore/config.toml
    // and surfaces a clear error if it is missing, which we pass through.
    const result = await this.runLore(validation.rootPath, [
      "commit",
      request.message
    ]);
    return this.toOperationResult(request.repoPath, result);
  }

  async getStashDiff(repoPath: string, _request: GitStashSelection): Promise<GitOperationResult> {
    return this.failure(repoPath, NOT_IMPLEMENTED);
  }

  async createStash(request: GitStashCreateRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async applyStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async popStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async dropStash(request: GitStashRefRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async createBranchFromStash(request: GitStashBranchRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async resetFilesToCommit(request: GitCommitFileResetRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    const hash = sanitizeHash(request.hash);
    if (!hash) {
      return this.failure(request.repoPath, "Revision signature is invalid.");
    }

    const paths = cleanPaths(request.paths);
    if (paths.length === 0) {
      return this.failure(request.repoPath, "No files to reset.");
    }

    const result = await this.runLore(validation.rootPath, [
      "reset",
      "--revision",
      hash,
      ...paths
    ]);
    return this.toOperationResult(request.repoPath, result);
  }

  async revertFileChanges(request: GitFileChangesRequest): Promise<GitOperationResult> {
    return this.runPathCommand(request.repoPath, "reset", request.paths, "No files to revert.");
  }

  async resetBranchToCommit(request: GitResetCommitRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    const hash = sanitizeHash(request.hash);
    if (!hash) {
      return this.failure(request.repoPath, "Revision signature is invalid.");
    }

    // Lore has a single reset behavior; the soft/mixed/hard mode does not apply
    // (capabilities.resetModes is false, so the UI hides the selector).
    const result = await this.runLore(validation.rootPath, [
      "branch",
      "reset",
      hash
    ]);
    return this.toOperationResult(request.repoPath, result);
  }

  async revertCommit(request: GitCommitHashRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    const hash = sanitizeHash(request.hash);
    if (!hash) {
      return this.failure(request.repoPath, "Revision signature is invalid.");
    }

    const infoResult = await this.runLore(validation.rootPath, [
      "revision",
      "info",
      hash
    ]);
    const revision = parseLoreRevision(infoResult.stdout);
    if (infoResult.exitCode !== 0 || !revision) {
      return this.toOperationResult(request.repoPath, infoResult);
    }

    const result = await this.runLore(validation.rootPath, [
      "revision",
      "revert",
      hash,
      "--message",
      formatRevertCommitMessage(revision.subject)
    ]);
    return this.toOperationResult(request.repoPath, result);
  }

  async switchBranch(request: GitBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    const branch = request.branchName.trim();
    if (!branch) {
      return this.failure(request.repoPath, "Branch name is required.");
    }

    const result = await this.runLore(validation.rootPath, [
      "branch",
      "switch",
      branch
    ]);
    return this.toOperationResult(request.repoPath, result);
  }

  async createBranch(request: GitBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return this.failure(request.repoPath, validation.error);
    }

    const branch = request.branchName.trim();
    if (!branch) {
      return this.failure(request.repoPath, "Branch name is required.");
    }

    // Mirror `git checkout -b`: create the branch, then switch to it.
    const created = await this.runLore(validation.rootPath, [
      "branch",
      "create",
      branch
    ]);
    if (created.exitCode !== 0) {
      return this.toOperationResult(request.repoPath, created);
    }

    const switched = await this.runLore(validation.rootPath, [
      "branch",
      "switch",
      branch
    ]);
    return {
      repoPath: request.repoPath,
      exitCode: switched.exitCode,
      stdout: `${created.stdout}${switched.stdout}`,
      stderr: combineStderr(switched)
    };
  }

  async runGitAction(request: GitRunRequest, onOutput?: GitOutputHandler): Promise<GitRunResult> {
    const startedAt = new Date().toISOString();
    const runId = randomUUID();

    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) {
      return {
        runId,
        action: request.action,
        repoPath: request.repoPath,
        exitCode: -1,
        stdout: "",
        stderr: validation.error,
        startedAt,
        endedAt: startedAt
      };
    }

    if (request.action === "push" && request.pushTarget) {
      const endedAt = new Date().toISOString();
      return {
        runId,
        action: request.action,
        repoPath: request.repoPath,
        exitCode: -1,
        stdout: "",
        stderr: "Pushing to another branch is not supported for Lore repositories.",
        startedAt,
        endedAt
      };
    }

    const args = LORE_ACTION_COMMANDS[request.action] ?? [
      "sync"
    ];
    const options: ProcessRunOptions = {
      timeoutMs: NETWORK_OPERATION_TIMEOUT_MS
    };
    if (onOutput) {
      options.onOutput = (output) =>
        onOutput({
          runId,
          action: request.action,
          stream: output.stream,
          text: output.text,
          timestamp: new Date().toISOString()
        });
    }
    const result = await this.runLore(validation.rootPath, args, options);
    const endedAt = new Date().toISOString();
    onOutput?.({
      runId,
      action: request.action,
      stream: "system",
      text: `\n${request.action} exited with code ${result.exitCode}.\n`,
      timestamp: endedAt
    });

    return {
      runId,
      action: request.action,
      repoPath: request.repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: combineStderr(result),
      startedAt,
      endedAt
    };
  }

  async runConfiguredAction(request: GitConfiguredActionRunRequest): Promise<GitRunResult> {
    return this.runFailure(request.repoPath, request.name.trim() || "Actions", NOT_IMPLEMENTED);
  }

  async saveConfiguredActions(request: GitConfiguredActionSaveRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, NOT_IMPLEMENTED);
  }

  async inspectConfiguredActionScript(_request: GitConfiguredActionScriptInspectRequest): Promise<GitScriptActionResolution> {
    return { runner: null, runnerInferred: true, invocation: [], inputs: [], detectedFrom: null, detectedCount: 0, error: NOT_IMPLEMENTED };
  }

  // --- Unsupported on Lore (hidden by capabilities) ----------------------

  async stageHunk(request: GitHunkRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Hunk staging is not supported for Lore repositories.");
  }

  async unstageHunk(request: GitHunkRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Hunk staging is not supported for Lore repositories.");
  }

  async createTag(request: GitCreateTagRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Tags are not supported for Lore repositories.");
  }

  async deleteTag(request: GitDeleteTagRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Tags are not supported for Lore repositories.");
  }

  async setBranchUpstream(request: GitUpstreamRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Setting an upstream is not supported for Lore repositories.");
  }

  async publishBranch(request: GitPublishBranchRequest): Promise<GitRunResult> {
    return this.runFailure(request.repoPath, "publish", "Publishing branches is not supported for Lore repositories.");
  }

  async getPullRecovery(_repoPath: string): Promise<GitPullRecovery | null> {
    return null;
  }

  async resolvePullRecovery(request: GitPullRecoveryRequest): Promise<GitPullRecoveryResult> {
    return {
      ...this.failure(request.repoPath, "Pull recovery is not supported for Lore repositories."),
      outcome: "failed",
      recovery: null,
      recoveryRef: null
    };
  }

  async checkoutRemoteBranch(request: GitRemoteBranchCheckoutRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Remote branch checkout is not supported for Lore repositories.");
  }

  async checkoutGitHubPullRequest(request: GitHubPullRequestCheckoutRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "GitHub pull request checkout is not supported for Lore repositories.");
  }

  async renameBranch(request: GitRenameBranchRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Renaming branches is not supported for Lore repositories.");
  }

  async deleteBranch(request: GitDeleteBranchRequest): Promise<GitOperationResult> {
    const validation = await this.validateRepo(request.repoPath);
    if (!validation.isValid) return this.failure(request.repoPath, validation.error);
    const branchNames = [...new Set(request.branchNames.map((name) => name.trim()))];
    if (!branchNames.length || branchNames.some((name) => !name)) return this.failure(request.repoPath, "Branch name is required.");
    if (request.force) return this.failure(request.repoPath, "Force removal is not supported for Lore repositories.");
    const listed = await this.runLore(validation.rootPath, ["branch", "list"]);
    if (listed.exitCode !== 0) return this.toOperationResult(request.repoPath, listed);
    const branches = new Map(parseLoreBranchList(listed.stdout).map((branch) => [branch.name, branch]));
    const missing = branchNames.filter((name) => !branches.has(name));
    if (missing.length) return this.failure(request.repoPath, missing.length === 1 ? `Branch ${missing[0]} does not exist.` : `Branches do not exist: ${missing.join(", ")}.`);
    if (branchNames.some((name) => branches.get(name)?.current)) return this.failure(request.repoPath, "Switch to another branch before archiving this branch.");
    // `lore branch archive` takes one branch per call; keep going after a refusal so every branch gets an outcome.
    const stdout: string[] = [];
    const stderr: string[] = [];
    let exitCode = 0;
    for (const branchName of branchNames) {
      const result = this.toOperationResult(request.repoPath, await this.runLore(validation.rootPath, ["branch", "archive", branchName]));
      if (result.stdout.trim()) stdout.push(result.stdout.trim());
      if (result.exitCode !== 0) {
        exitCode = exitCode || result.exitCode;
        const message = result.stderr.trim() || "Archive failed.";
        stderr.push(branchNames.length > 1 ? `${branchName}: ${message}` : message);
      }
    }
    return { repoPath: request.repoPath, exitCode, stdout: stdout.join("\n"), stderr: stderr.join("\n") };
  }

  async fetchLfsImageVersions(request: GitLfsImageFetchRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Git LFS image downloads are not supported for Lore repositories.");
  }

  async getRemoteConfigs(repoPath: string): Promise<GitRemoteConfig[]> {
    const remoteUrl = await this.readRemoteUrl(repoPath);
    return remoteUrl
      ? [{ name: "origin", fetchUrls: [remoteUrl], pushUrls: [], trackedBranches: [] }]
      : [];
  }

  async addRemote(request: GitAddRemoteRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Managing remotes is not supported for Lore repositories.");
  }

  async renameRemote(request: GitRenameRemoteRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Managing remotes is not supported for Lore repositories.");
  }

  async setRemoteUrl(request: GitSetRemoteUrlRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Managing remotes is not supported for Lore repositories.");
  }

  async removeRemote(request: GitRemoveRemoteRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Managing remotes is not supported for Lore repositories.");
  }

  async addPathToIgnore(request: GitIgnorePathRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Ignore files are not supported for Lore repositories.");
  }

  async addSafeDirectory(request: GitSafeDirectoryRequest): Promise<GitOperationResult> {
    return this.failure(request.repoPath, "Safe-directory configuration is not applicable to Lore repositories.");
  }

  // --- Internals ---------------------------------------------------------

  private runLore(repoPath: string, args: string[], options?: ProcessRunOptions): Promise<ProcessResult> {
    // `lore` resolves relative path arguments (diff/stage/unstage/reset paths)
    // against the process CWD, not `--repository` — so the working directory
    // must be the repo, mirroring `git -C`. Without this, path-relative commands
    // break whenever Githead's CWD differs from the repo (e.g. the packaged app
    // runs from its install directory).
    return this.runner.run("lore", [
      "--repository",
      repoPath,
      "-P",
      ...args
    ], {
      ...options,
      cwd: repoPath
    });
  }

  private runLoreEffect(
    repoPath: string,
    args: string[],
    options?: ProcessRunOptions
  ): Effect.Effect<ProcessResult, unknown> {
    return runProcessEffect(this.runner, "lore", [
      "--repository",
      repoPath,
      "-P",
      ...args
    ], {
      ...options,
      cwd: repoPath
    });
  }

  private async getWorkingImageDiff(context: LoreReadContext, request: GitFileDiffRequest): Promise<GitFileDiff> {
    const relativePath = safeRelativePath(request.path);
    if (!relativePath) return this.diffError(request.path, request.side, "Image preview is unavailable.");
    let revision = context.reused ? null : context.revisionSignature;
    if (revision === null && context.reused) {
      const statusResult = await this.runLore(context.rootPath, ["status"]);
      revision = parseLoreStatus(statusResult.stdout).revisionSignature;
    }
    const before = revision ? await this.readLoreRevisionImage(context, revision, relativePath) : { kind: "missing" } as ImageReadResult;
    const after = await readImageFile(path.resolve(context.rootPath, relativePath), relativePath);
    return this.buildImageDiff(request.path, request.side, before, after);
  }

  private async getCommitImageDiff(
    context: LoreReadContext,
    request: GitCommitFileDiffRequest,
    hash: string,
    parent: string,
    fingerprint: string | null
  ): Promise<GitFileDiff> {
    const currentPath = safeRelativePath(request.path);
    const previousPath = safeRelativePath(request.originalPath ?? request.path);
    if (!currentPath || !previousPath) return this.diffError(request.path, "unstaged", "Image preview is unavailable.");
    const [before, after] = await Promise.all([
      this.readLoreRevisionImage(context, parent, previousPath, fingerprint),
      this.readLoreRevisionImage(context, hash, currentPath, fingerprint)
    ]);
    return this.buildImageDiff(request.path, "unstaged", before, after);
  }

  private async readLoreRevisionImage(
    context: LoreReadContext,
    revision: string,
    filePath: string,
    fingerprint?: string | null
  ): Promise<ImageReadResult> {
    const effectiveFingerprint = fingerprint !== undefined
      ? (isCacheableLoreSignature(revision) ? fingerprint : null)
      : (isCacheableLoreSignature(revision) ? await this.readFingerprint(context) : null);
    return this.immutableReads.read(
      { repoKey: context.repoKey, kind: "preview-image", hash: revision, parts: [filePath] },
      effectiveFingerprint,
      async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "githead-image-"));
        const outputPath = path.join(tempDir, "image");
        try {
          const result = await this.runLore(context.rootPath, ["file", "write", "--path", filePath, "--revision", revision, "--output", outputPath]);
          if (result.exitCode !== 0) return { value: { kind: "missing" }, cacheable: false };
          const image = await readImageFile(outputPath, filePath);
          return { value: image, cacheable: image.kind === "image" };
        } finally {
          await fs.rm(tempDir, { recursive: true, force: true }).catch(() => undefined);
        }
      }
    );
  }

  private buildImageDiff(pathValue: string, side: GitFileDiff["side"], before: ImageReadResult, after: ImageReadResult): GitFileDiff {
    const acceptable = (value: ImageReadResult) => value.kind === "image" || value.kind === "missing";
    if (!acceptable(before) || !acceptable(after) || (before.kind === "missing" && after.kind === "missing")) {
      return { path: pathValue, side, kind: "binary", text: imageFallbackText([before, after]) };
    }
    return { path: pathValue, side, kind: "image", text: "", before: before.kind === "image" ? { status: "available", version: before.version } : { status: "absent" }, after: after.kind === "image" ? { status: "available", version: after.version } : { status: "absent" } };
  }

  private async runPathCommand(
    repoPath: string,
    command: string,
    requestedPaths: string[],
    emptyMessage: string
  ): Promise<GitOperationResult> {
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      return this.failure(repoPath, validation.error);
    }

    const paths = cleanPaths(requestedPaths);
    if (paths.length === 0) {
      return this.failure(repoPath, emptyMessage);
    }

    const result = await this.runLore(validation.rootPath, [
      command,
      ...paths
    ]);
    return this.toOperationResult(repoPath, result);
  }

  private toOperationResult(repoPath: string, result: ProcessResult): GitOperationResult {
    return {
      repoPath,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: combineStderr(result)
    };
  }

  /**
   * Validates a Lore repository for read paths. A successful check is reused by
   * later reads, so a warm read spawns only the command it needs; a failed read
   * revalidates (see readFailureMessage) so a repository that became invalid
   * still reports the same user-facing error as validateRepo.
   */
  private async resolveReadContext(repoPath: string): Promise<LoreReadContext | { error: string }> {
    if (!repoPath?.trim()) {
      return { error: "Repository path is empty." };
    }

    const inputKey = immutableRepoKey(repoPath);
    if (!inputKey) {
      const validation = await this.validateRepo(repoPath);
      return validation.isValid
        ? {
            repoKey: immutableRepoKey(validation.rootPath) ?? validation.rootPath,
            rootPath: validation.rootPath,
            reused: false,
            revisionSignature: validation.status.revisionSignature
          }
        : { error: validation.error };
    }

    const isBackground = isInBackgroundProcessLane();
    const existing = this.readContexts.get(inputKey);
    const wasSettled = existing?.settled === true;
    // A foreground read never waits on an in-flight background validation, so
    // background host stalls cannot block interactive reads on first access.
    const canReuseExisting = existing !== undefined && (wasSettled || isBackground || !existing.background);
    let pending = canReuseExisting ? existing.promise : undefined;
    const reused = pending !== undefined;
    let ownLoad: Promise<{
      context: { repoKey: string; rootPath: string } | null;
      revisionSignature: string | null;
      error: string;
      result: ProcessResult | null;
    }> | null = null;

    if (!pending) {
      ownLoad = this.loadReadContext(repoPath, inputKey);
      const entry: LoreReadContextEntry = {
        promise: ownLoad.then(({ context }) => context),
        settled: false,
        background: isBackground
      };
      pending = entry.promise;
      if (!existing || (!existing.settled && !isBackground)) {
        this.readContexts.set(inputKey, entry);
      }
      const forget = () => {
        if (this.readContexts.get(inputKey) === entry) this.readContexts.delete(inputKey);
      };
      void entry.promise.then((context) => {
        if (!context) {
          forget();
          return;
        }
        entry.settled = true;
        if (!this.readContexts.get(inputKey)?.settled) {
          this.readContexts.set(inputKey, entry);
        }
        if (context.repoKey !== inputKey && !this.readContexts.get(context.repoKey)?.settled) {
          this.readContexts.set(context.repoKey, entry);
        }
      }, forget);
    }

    const context = await pending;
    if (context) {
      if (reused && wasSettled && !(await hasLoreDir(context.rootPath))) {
        this.forgetReadContext(repoPath, context.rootPath);
        this.immutableReads.clearRepo(context.repoKey);
      } else {
        const revisionSignature = ownLoad ? (await ownLoad).revisionSignature : null;
        return { ...context, reused, revisionSignature };
      }
    }

    // A check this request started ran under its own signal, so a missing .lore
    // marker or normal Lore failure already carries the precise error; reusing
    // it avoids a second spawn for every invalid repository.
    if (ownLoad) {
      const loaded = await ownLoad;
      if (!loaded.result || ((loaded.result.terminationReason === undefined || loaded.result.terminationReason === "exited") && !loaded.result.error)) {
        return { error: loaded.error };
      }
    }

    // The shared check may have run under another request's cancelled signal,
    // or the cached repository directory disappeared; validate freshly.
    const validation = await this.validateRepo(repoPath);
    return validation.isValid
      ? {
          repoKey: immutableRepoKey(validation.rootPath) ?? inputKey,
          rootPath: validation.rootPath,
          reused: false,
          revisionSignature: validation.status.revisionSignature
        }
      : { error: validation.error };
  }

  private async loadReadContext(
    repoPath: string,
    inputKey: string
  ): Promise<{
    context: { repoKey: string; rootPath: string } | null;
    revisionSignature: string | null;
    error: string;
    result: ProcessResult | null;
  }> {
    const root = await resolveLoreRoot(repoPath);
    if ("error" in root) {
      return { context: null, revisionSignature: null, error: root.error, result: null };
    }

    const result = await this.runLore(root.rootPath, ["status"]);
    if (result.exitCode !== 0) {
      return {
        context: null,
        revisionSignature: null,
        error: result.stderr.trim() || "Unable to read Lore repository status.",
        result
      };
    }

    const status = parseLoreStatus(result.stdout);
    const repoKey = immutableRepoKey(root.rootPath) ?? inputKey;
    return {
      context: { repoKey, rootPath: root.rootPath },
      revisionSignature: status.revisionSignature,
      error: "",
      result
    };
  }

  private rememberValidatedContext(repoPath: string, rootPath: string): void {
    const rootKey = immutableRepoKey(rootPath);
    const inputKey = immutableRepoKey(repoPath);
    const repoKey = rootKey ?? inputKey;
    if (!repoKey) return;
    const entry: LoreReadContextEntry = {
      promise: Promise.resolve({ repoKey, rootPath }),
      settled: true,
      background: false
    };
    if (inputKey) this.readContexts.set(inputKey, entry);
    if (rootKey && rootKey !== inputKey) this.readContexts.set(rootKey, entry);
  }

  private forgetReadContext(repoPath: string, rootPath?: string | null): void {
    const inputKey = immutableRepoKey(repoPath);
    const rootKey = rootPath ? immutableRepoKey(rootPath) : null;
    if (inputKey) this.readContexts.delete(inputKey);
    if (rootKey) this.readContexts.delete(rootKey);
  }

  private async readFingerprint(context: LoreReadContext): Promise<string | null> {
    const stat = this.fingerprintStat ?? fs.stat;
    const loreDir = path.join(context.rootPath, ".lore");
    let loreDirIno: number;
    try {
      loreDirIno = (await stat(loreDir)).ino;
    } catch {
      this.immutableReads.clearRepo(context.repoKey);
      return null;
    }
    const configFingerprint = await readRepoFingerprint(
      [path.join(loreDir, "config.toml")],
      stat
    );
    return `${loreDirIno}|${configFingerprint}`;
  }

  private async readFailureMessage(
    repoPath: string,
    context: LoreReadContext,
    result: Pick<ProcessResult, "terminationReason">,
    message: string
  ): Promise<string> {
    return await this.revalidateAfterReadFailure(repoPath, context, result) ?? message;
  }

  private async revalidateAfterReadFailure(
    repoPath: string,
    context: LoreReadContext,
    result: Pick<ProcessResult, "terminationReason">
  ): Promise<string | null> {
    const interrupted = result.terminationReason === "aborted" || result.terminationReason === "timedOut";
    if (!context.reused || interrupted) return null;
    this.forgetReadContext(repoPath, context.rootPath);
    const validation = await this.validateRepo(repoPath);
    if (!validation.isValid) {
      this.immutableReads.clearRepo(context.repoKey);
      return validation.error;
    }
    return null;
  }

  private async validateRepo(repoPath: string): Promise<
    | { isValid: true; error: ""; rootPath: string; status: ReturnType<typeof parseLoreStatus> }
    | { isValid: false; error: string; rootPath: null; status: null }
  > {
    const root = await resolveLoreRoot(repoPath);
    if ("error" in root) {
      this.forgetReadContext(repoPath);
      return {
        isValid: false,
        error: root.error,
        rootPath: null,
        status: null
      };
    }

    const status = await this.runLore(root.rootPath, [
      "status"
    ]);
    if (status.exitCode !== 0) {
      this.forgetReadContext(repoPath, root.rootPath);
      return {
        isValid: false,
        error: status.stderr.trim() || "Unable to read Lore repository status.",
        rootPath: null,
        status: null
      };
    }

    this.rememberValidatedContext(repoPath, root.rootPath);
    return {
      isValid: true,
      error: "",
      rootPath: root.rootPath,
      status: parseLoreStatus(status.stdout)
    };
  }

  private async readRemoteUrl(repoPath: string): Promise<string | null> {
    const configPath = path.join(repoPath, ".lore", "config.toml");
    const text = await fs.readFile(configPath, "utf8").catch(() => null);
    if (!text) {
      return null;
    }

    const match = /^\s*remote_url\s*=\s*"(?<url>[^"]*)"/m.exec(text);
    return match?.groups?.url?.trim() || null;
  }

  private async resolveParentSignature(
    context: LoreReadContext,
    hash: string,
    fingerprint: string | null
  ): Promise<ParentSignatureResult> {
    return this.immutableReads.read(
      { repoKey: context.repoKey, kind: "parent-signature", hash },
      isCacheableLoreSignature(hash) ? fingerprint : null,
      async () => {
        const result = await this.runLore(context.rootPath, [
          "history",
          "--revision",
          hash,
          "2"
        ]);
        if (result.exitCode !== 0) {
          return { value: { parent: null, known: false }, cacheable: false };
        }

        const revisions = parseLoreHistory(result.stdout);
        // Only cache when Lore returned the requested revision; empty output
        // could reflect a partial or malformed read.
        const known = revisions.length > 0;
        return {
          value: { parent: revisions[1]?.signature ?? null, known },
          cacheable: known
        };
      }
    );
  }

  private toGraphRow(revision: LoreRevision, parent: LoreRevision | null): GitCommitGraphRow {
    return {
      hash: revision.signature,
      shortHash: shortHash(revision.signature),
      parents: parent ? [
        parent.signature
      ] : [],
      refs: [],
      subject: revision.subject,
      authorName: revision.authorName,
      authorEmail: revision.authorEmail,
      authorDate: revision.date,
      relativeDate: relativeDate(revision.date)
    };
  }

  private invalidSummary(repoPath: string, error: string): RepoSummary {
    return {
      repoPath,
      kind: "lore",
      capabilities: loreCapabilities(),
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
      safeDirectory: null,
      actionsConfig: createEmptyActionsConfig(),
      validationErrors: [
        error
      ]
    };
  }

  private diffError(filePath: string, side: GitFileDiff["side"], text: string): GitFileDiff {
    return {
      path: filePath,
      side,
      kind: "error",
      text
    };
  }

  private failure(repoPath: string, stderr: string): GitOperationResult {
    return {
      repoPath,
      exitCode: -1,
      stdout: "",
      stderr
    };
  }

  private runFailure(repoPath: string, action: string, stderr: string): GitRunResult {
    const now = new Date().toISOString();
    return {
      runId: "lore-unsupported",
      action,
      repoPath,
      exitCode: -1,
      stdout: "",
      stderr,
      startedAt: now,
      endedAt: now
    };
  }
}

function safeRelativePath(filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || path.isAbsolute(trimmed)) return null;
  const normalized = path.normalize(trimmed);
  return normalized === ".." || normalized.startsWith(`..${path.sep}`) ? null : trimmed;
}

function sanitizeHash(hash: string): string | null {
  const trimmed = hash.trim();
  return HASH_PATTERN.test(trimmed) ? trimmed : null;
}

function isCacheableLoreSignature(hash: string): boolean {
  return FULL_LORE_SIGNATURE_PATTERN.test(hash) && hash !== ZERO_LORE_SIGNATURE;
}

function cleanPaths(paths: string[]): string[] {
  return paths.map((value) => value.trim()).filter((value) => value.length > 0);
}

function combineStderr(result: ProcessResult): string {
  return result.error ? `${result.stderr}${result.error}` : result.stderr;
}

async function resolveLoreRoot(repoPath: string): Promise<{ rootPath: string } | { error: string }> {
  if (!repoPath?.trim()) {
    return { error: "Repository path is empty." };
  }

  const rootPath = await findLoreRoot(repoPath);
  if (!rootPath) {
    return { error: "Selected folder is not a Lore repository." };
  }

  return { rootPath };
}

async function hasLoreDir(rootPath: string): Promise<boolean> {
  const stats = await fs.stat(path.join(rootPath, ".lore")).catch(() => null);
  return Boolean(stats?.isDirectory());
}

async function findLoreRoot(repoPath: string): Promise<string | null> {
  let current = path.resolve(repoPath);

  while (true) {
    const stats = await fs.stat(path.join(current, ".lore")).catch(() => null);
    if (stats?.isDirectory()) {
      return current;
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function shortHash(signature: string): string {
  return signature.slice(0, 8);
}

function clampHistoryLimit(limit: number | undefined): number {
  if (!limit || !Number.isFinite(limit) || limit <= 0) {
    return DEFAULT_HISTORY_LIMIT;
  }

  return Math.min(Math.floor(limit), MAX_HISTORY_LIMIT);
}

function relativeDate(iso: string): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) {
    return iso;
  }

  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 60) {
    return "just now";
  }

  const units: Array<{ label: string; seconds: number }> = [
    { label: "year", seconds: 31536000 },
    { label: "month", seconds: 2592000 },
    { label: "week", seconds: 604800 },
    { label: "day", seconds: 86400 },
    { label: "hour", seconds: 3600 },
    { label: "minute", seconds: 60 }
  ];

  for (const unit of units) {
    const value = Math.floor(seconds / unit.seconds);
    if (value >= 1) {
      return `${value} ${unit.label}${value === 1 ? "" : "s"} ago`;
    }
  }

  return "just now";
}
