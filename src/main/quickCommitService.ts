import type { GenerateAndCommitRequest, GenerateAndCommitResult, GitFileDiff, GitOperationResult } from "../shared/types";
import { resolveQuickCommitFiles } from "../shared/statusFiles";
import { createCommitPlanChanges, type PreparedCommitPlanChange } from "./commitPlanChanges";
import type { CommitMessageService } from "./commitMessageService";
import type { GitPushExecutionOptions, GitService, GitOutputHandler } from "./gitService";

type QuickCommitGit = Pick<
  GitService,
  | "getRepoStatus"
  | "getIndexTree"
  | "getCurrentBranch"
  | "getCommitPlanDiffs"
  | "quickCommitFiles"
  | "getRepositoryOperationState"
  | "createIndexSnapshot"
  | "disposeIndexSnapshot"
  | "commitIndexSnapshot"
  | "commitAndPush"
>;

export type QuickCommitPhase = "generating" | "committing" | "pushing";

/** The IPC caller holds the repository operation lock throughout generation, commit, and push. */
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
    onPhase?: (phase: QuickCommitPhase) => void,
    onWarning?: (warning: string) => void,
    pushOptions?: GitPushExecutionOptions
  ): Promise<GenerateAndCommitResult> {
    const failure = (stderr: string): GenerateAndCommitResult => ({ repoPath: request.repoPath, exitCode: -1, stdout: "", stderr });
    signal.throwIfAborted();
    const paths = [...new Set(request.paths)];
    if (paths.length === 0) return failure("Select files before using Quick Commit.");
    const status = await this.git.getRepoStatus({ repoPath: request.repoPath, generation: 0 });
    signal.throwIfAborted();
    if (status.operationState) return failure("Finish the current repository operation before using Quick Commit.");
    const selection = resolveQuickCommitFiles(status.files, request.side, paths);
    if ("error" in selection) return failure(selection.error);

    const expectedBranch = pushOptions ? await this.git.getCurrentBranch(request.repoPath) : undefined;

    const generateAndCommit = async (
      selectedPaths: ReadonlySet<string>,
      diffs: GitFileDiff[],
      commit: (message: string, changes: PreparedCommitPlanChange[]) => Promise<GitOperationResult>
    ): Promise<GenerateAndCommitResult> => {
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
        if (pushOptions) {
          // Git can warn about the staging area although the commit succeeded.
          let commitWarning = "";
          const commitAndPush = await this.git.commitAndPush(
            { repoPath: request.repoPath, message: generatedMessage },
            onOutput,
            pushOptions,
            async () => {
              // The user can switch branches elsewhere during generation or the remote checks.
              if (await this.git.getCurrentBranch(request.repoPath) !== expectedBranch) {
                return failure("The current branch changed. No commit was created.");
              }
              const result = await commit(generatedMessage, changes);
              // After an interrupted commit nothing is pushed, and the result repeats the commit's message.
              if (result.exitCode === 0 && !result.interruptedCommit) {
                commitWarning = result.stderr;
                if (!signal.aborted) onPhase?.("pushing");
              }
              return result;
            }
          );
          return {
            repoPath: request.repoPath,
            exitCode: commitAndPush.exitCode,
            stdout: commitAndPush.stdout,
            stderr: [generated.stderr, commitWarning, commitAndPush.stderr].filter(Boolean).join("\n"),
            ...(commitAndPush.errorKind ? { errorKind: commitAndPush.errorKind } : {}),
            generatedMessage,
            commitAndPush: { ...commitAndPush, stderr: [commitWarning, commitAndPush.stderr].filter(Boolean).join("\n") }
          };
        }
        const result = await commit(generatedMessage, changes);
        return { ...result, generatedMessage, stderr: [generated.stderr, result.stderr].filter(Boolean).join("\n") };
      } catch (error) {
        return { ...failure(error instanceof Error ? error.message : "Quick Commit did not complete. Refresh Changes before retrying."), generatedMessage };
      }
    };

    // Commit and push runs its own remote check.
    const commitLeaseDurationMs = pushOptions ? undefined : remoteCheckLeaseDurationMs;
    if (request.side === "unstaged") {
      // Stage once into a private index. Clean filters such as Git LFS hash
      // and copy every file they stage, so the prompt diff and the commit
      // both read the staged blobs instead of filtering each file again.
      const snapshot = await this.git.createIndexSnapshot(request.repoPath, paths);
      signal.throwIfAborted();
      if (!("indexFile" in snapshot)) return snapshot;
      try {
        const diffs = await this.git.getCommitPlanDiffs({ repoPath: request.repoPath, paths, side: "staged", signal, indexFile: snapshot.indexFile });
        return await generateAndCommit(new Set(paths), diffs, (message) =>
          this.git.commitIndexSnapshot(snapshot, message, onOutput, commitLeaseDurationMs));
      } finally {
        await this.git.disposeIndexSnapshot(snapshot);
      }
    }

    // Git reports a rename as one row. Both the deletion and addition belong to it.
    const selectedPaths = new Set(paths);
    for (const file of selection.files) {
      if (file.indexStatus === "R" && file.originalPath) selectedPaths.add(file.originalPath);
    }
    const tree = await this.git.getIndexTree(request.repoPath);
    const diffs = await this.git.getCommitPlanDiffs({ repoPath: request.repoPath, paths: [...selectedPaths], side: "staged", signal });
    return generateAndCommit(selectedPaths, diffs, (message, changes) =>
      this.git.quickCommitFiles({ repoPath: request.repoPath, changes, message }, onOutput, commitLeaseDurationMs, { side: "staged", tree }));
  }
}
