import { runAfterInterruption } from "./cancellableProcessRunner";
import type { ProcessRunner } from "./processRunner";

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
  message: string;
  /** Set when the commit used a private index. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Compares HEAD with the commit it held before `git commit`. A hook can also move HEAD and then reject the commit, so
 * the commit counts as created only when HEAD is a direct child of `previousHeadOid` and holds the files of the index
 * and the requested message. The check also runs after the operation was cancelled or timed out.
 */
export function readCommitOutcome(runner: ProcessRunner, repoPath: string, requested: RequestedCommit): Promise<CommitOutcome> {
  return runAfterInterruption(async () => {
    const headOid = await readHeadOid(runner, repoPath);
    if (headOid === requested.previousHeadOid) return { state: "unchanged" };
    if (!headOid) return { state: "unknown" };
    // Hooks that format files stage them, so the index holds the committed files even when they differ from the request.
    const [commit, indexTree] = await Promise.all([
      runner.run("git", ["-C", repoPath, "show", "--no-patch", "--no-show-signature", "--encoding=UTF-8", "--format=%P%x00%T%x00%B", headOid]),
      runner.run("git", ["-C", repoPath, "write-tree"], requested.env ? { env: requested.env } : {})
    ]);
    if (commit.exitCode !== 0 || indexTree.exitCode !== 0) return { state: "unknown" };
    const [parents = "", tree = "", message = ""] = commit.stdout.split("\0");
    const [parentOid = ""] = parents.split(" ");
    const isRequested = parentOid === (requested.previousHeadOid ?? "")
      && tree === indexTree.stdout.trim()
      // Hooks can add a prefix or trailers to the message.
      && message.includes(getSubject(requested.message));
    return isRequested ? { state: "created", headOid } : { state: "unknown" };
  });
}

function getSubject(message: string): string {
  return message.trim().split("\n", 1)[0]!.trim();
}
