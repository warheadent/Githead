import type { GitDiffSide, GitStatusFile } from "./types";

export function canStageStatusFile(file: GitStatusFile): boolean {
  return file.submodule?.canStage !== false;
}

export function resolveQuickCommitFiles(
  files: GitStatusFile[],
  side: GitDiffSide,
  paths: string[]
): { files: GitStatusFile[] } | { error: string } {
  const selected = new Set(paths);
  const matches: GitStatusFile[] = [];
  for (const file of files) {
    if (!selected.has(file.path)) continue;
    // A staged deletion and an untracked replacement can share a path.
    if (side === "staged" && !file.isStaged) continue;
    if (file.isConflicted) return { error: "Resolve conflicts in the selected files before using Quick Commit." };
    if (side === "unstaged") {
      if (file.isStaged) return { error: "Commit or unstage the staged edits in this file first." };
      if (!file.isUnstaged || !canStageStatusFile(file)) return { error: "Select files that can be staged." };
    }
    matches.push(file);
  }
  return matches.length === selected.size
    ? { files: matches }
    : { error: "The selected files changed. Review the selection and try Quick Commit again." };
}
