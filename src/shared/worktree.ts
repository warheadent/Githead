import type { GitWorktree } from "./types";

/** True when Git still lists the worktree but its folder is gone. Git reports locked ones differently. */
export function isWorktreeMissing(worktree: Pick<GitWorktree, "prunable" | "folderMissing">): boolean {
  return worktree.prunable || Boolean(worktree.folderMissing);
}
