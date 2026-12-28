import { runAfterInterruption } from "./cancellableProcessRunner";
import type { ProcessResult, ProcessRunner } from "./processRunner";

/** What `git commit` did to HEAD, which its exit code does not say when it was stopped or failed late. */
export type CommitOutcome =
  | { state: "unchanged" }
  | { state: "created"; headOid: string }
  | { state: "unknown" };

/** Returns null on a branch without commits, and undefined when HEAD could not be read. */
export async function readHeadOid(runner: ProcessRunner, repoPath: string): Promise<string | null | undefined> {
  const result = await runner.run("git", ["-C", repoPath, "rev-parse", "--verify", "--quiet", "HEAD"]);
  // A stopped command can report any exit code, including the 1 that means "no commits yet".
  if ((result.terminationReason ?? "exited") !== "exited") return undefined;
  if (result.exitCode === 0) return result.stdout.trim() || undefined;
  return result.exitCode === 1 ? null : undefined;
}

/** What `git commit` was asked to do, to recognize its commit afterwards. */
export interface RequestedCommit {
  previousHeadOid: string | null;
  /** The staged files when the commit started. Null when Git could not write them as a tree. */
  tree: string | null;
  message: string;
}

/**
 * Tells whether a `git commit` that did not succeed created its commit. A hook can also move HEAD, so only a direct
 * child of `previousHeadOid` with exactly the requested files counts, and callers can update the index from it without
 * losing staged work. The check also runs after the operation was cancelled or timed out.
 */
export function readCommitOutcome(
  runner: ProcessRunner,
  repoPath: string,
  requested: RequestedCommit,
  result: Pick<ProcessResult, "exitCode" | "terminationReason">
): Promise<CommitOutcome> {
  return runAfterInterruption(async () => {
    const headOid = await readHeadOid(runner, repoPath);
    if (headOid === requested.previousHeadOid) return { state: "unchanged" };
    // Git itself ends with 1 only before it creates the commit, for example when a hook rejects it.
    const rejected = result.exitCode === 1 && (result.terminationReason ?? "exited") === "exited";
    if (!headOid || rejected || requested.tree === null) return { state: "unknown" };
    const commit = await runner.run("git", [
      "-C", repoPath, "show", "--no-patch", "--no-show-signature", "--encoding=UTF-8", "--format=%P%x00%T%x00%B", headOid
    ]);
    if (commit.exitCode !== 0) return { state: "unknown" };
    const [parents = "", tree = "", message = ""] = commit.stdout.split("\0");
    const [parentOid = ""] = parents.split(" ");
    const isRequested = parentOid === (requested.previousHeadOid ?? "")
      && tree === requested.tree
      // Hooks can add a prefix or trailers to the message.
      && message.includes(getSubject(requested.message));
    return isRequested ? { state: "created", headOid } : { state: "unknown" };
  });
}

function getSubject(message: string): string {
  return message.trim().split("\n", 1)[0]!.trim();
}
