import type { GenerateAndCommitRequest, GenerateAndCommitResult } from "../shared/types";
import { canQuickCommitFile } from "../shared/statusFiles";
import { createCommitPlanChanges } from "./commitPlanChanges";
import type { CommitMessageService } from "./commitMessageService";
import type { GitService, GitOutputHandler } from "./gitService";

type QuickCommitGit = Pick<GitService, "getRepoStatus" | "getIndexTree" | "getCommitPlanDiffs" | "quickCommitFiles" | "getRepositoryOperationState">;

/** The IPC caller holds the repository operation lock throughout generation and commit. */
export class QuickCommitService {
  constructor(
    private readonly git: QuickCommitGit,
    private readonly messages: Pick<CommitMessageService, "generateCommitMessageFromDiff">
  ) {}

  async generateAndCommit(
    request: GenerateAndCommitRequest,
    signal: AbortSignal,
    onOutput?: GitOutputHandler,
    remoteCheckLeaseDurationMs?: number,
    onPhase?: (phase: "generating" | "committing") => void,
    onWarning?: (warning: string) => void
  ): Promise<GenerateAndCommitResult> {
    const failure = (stderr: string): GenerateAndCommitResult => ({ repoPath: request.repoPath, exitCode: -1, stdout: "", stderr });
    signal.throwIfAborted();
    const paths = [...new Set(request.paths)];
    if (paths.length === 0) return failure("Select files before using Quick Commit.");
    const status = await this.git.getRepoStatus({ repoPath: request.repoPath, generation: 0 });
    signal.throwIfAborted();
    if (status.operationState) return failure("Finish the current repository operation before using Quick Commit.");
    const eligible = new Map(status.files.filter((file) => canQuickCommitFile(file, request.side)).map((file) => [file.path, file]));
    if (paths.some((filePath) => !eligible.has(filePath))) return failure("The selected files changed. Review the selection and try Quick Commit again.");

    // Git reports a rename as one row. Both the deletion and addition belong to it.
    const selectedPaths = new Set(paths);
    if (request.side === "staged") {
      for (const filePath of paths) {
        const file = eligible.get(filePath);
        if (file?.indexStatus === "R" && file.originalPath) selectedPaths.add(file.originalPath);
      }
    }
    const tree = status.files.some((file) => file.isStaged) ? await this.git.getIndexTree(request.repoPath) : undefined;
    const diffs = await this.git.getCommitPlanDiffs({ repoPath: request.repoPath, paths: [...selectedPaths], side: request.side, signal });
    signal.throwIfAborted();
    if (diffs.length !== selectedPaths.size || diffs.some((diff) => !selectedPaths.has(diff.path) || diff.kind === "error" || diff.kind === "empty")) {
      return failure("Unable to read every selected change. Refresh Changes and try Quick Commit again.");
    }
    const changes = createCommitPlanChanges(diffs, "file");
    const diff = changes.map((change) => `File: ${change.path}\n${change.promptText}`).join("\n\n");
    onPhase?.("generating");
    const generated = await this.messages.generateCommitMessageFromDiff({ repoPath: request.repoPath }, diff, signal, onWarning);
    signal.throwIfAborted();
    if (generated.exitCode !== 0) return generated;
    const generatedMessage = generated.stdout.trim();
    if (!generatedMessage) return failure("The AI provider returned an empty commit message.");
    try {
      if (await this.git.getRepositoryOperationState(request.repoPath)) {
        return { ...failure("The repository operation changed. Review Changes before committing."), generatedMessage };
      }
      signal.throwIfAborted();
      onPhase?.("committing");
      const result = await this.git.quickCommitFiles({ repoPath: request.repoPath, changes, message: generatedMessage }, onOutput, remoteCheckLeaseDurationMs, { side: request.side, tree });
      return { ...result, generatedMessage, stderr: [generated.stderr, result.stderr].filter(Boolean).join("\n") };
    } catch (error) {
      return { ...failure(error instanceof Error ? error.message : "Quick Commit did not complete. Refresh Changes before retrying."), generatedMessage };
    }
  }
}
