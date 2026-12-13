import type { GitDiffSide, GitStatusFile } from "./types";

export function canStageStatusFile(file: GitStatusFile): boolean {
  return file.submodule?.canStage !== false;
}

export function canQuickCommitFile(file: GitStatusFile, side: GitDiffSide): boolean {
  if (file.isConflicted) return false;
  return side === "staged" ? file.isStaged : file.isUnstaged && !file.isStaged && canStageStatusFile(file);
}
