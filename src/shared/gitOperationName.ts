import type { GitRepositoryOperationKind } from "./types";

/** Names an unfinished Git operation in the middle of a sentence. */
export function gitOperationName(kind: GitRepositoryOperationKind): string {
  return kind === "am" ? "patch series (git am)" : kind;
}
