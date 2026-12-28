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

/**
 * Compares HEAD with the commit it held before `git commit`. The commit counts as created only when HEAD moved to a
 * direct child of `previousHeadOid`. The check also runs after the operation was cancelled or timed out.
 */
export function readCommitOutcome(
  runner: ProcessRunner,
  repoPath: string,
  previousHeadOid: string | null
): Promise<CommitOutcome> {
  return runAfterInterruption(async () => {
    const headOid = await readHeadOid(runner, repoPath);
    if (headOid === previousHeadOid) return { state: "unchanged" };
    if (!headOid) return { state: "unknown" };
    const parents = await runner.run("git", ["-C", repoPath, "rev-list", "--parents", "--max-count=1", headOid]);
    if (parents.exitCode !== 0) return { state: "unknown" };
    const [, parentOid = null] = parents.stdout.trim().split(/\s+/);
    return parentOid === previousHeadOid ? { state: "created", headOid } : { state: "unknown" };
  });
}
