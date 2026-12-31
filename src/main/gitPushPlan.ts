import type { TagPushBehavior } from "../shared/types";

export interface ValidatedGitPushTarget {
  remoteName: string;
  refspec?: string;
  setUpstream?: boolean;
}

export interface GitPushCommandPhase {
  kind: "branch" | "tags";
  args: string[];
}

export interface GitPushCommandPlan {
  remoteName: string;
  tagPushBehavior: TagPushBehavior;
  phases: readonly GitPushCommandPhase[];
}

export type ValidatedGitPushRemoteName = { remoteName: string } | { error: string };

export function validateGitPushRemoteName(remoteName: string): ValidatedGitPushRemoteName {
  const trimmedRemoteName = remoteName.trim();
  if (!trimmedRemoteName) return { error: "Select a remote." };
  if (trimmedRemoteName.startsWith("-")) {
    return { error: "Push remote names cannot start with a dash." };
  }
  return { remoteName: trimmedRemoteName };
}

/**
 * Converts validated push policy into process commands. The renderer never
 * supplies this policy, and execution remains responsible for cancellation,
 * streaming, and failure classification.
 */
export function planGitPush(
  target: ValidatedGitPushTarget,
  tagPushBehavior: TagPushBehavior
): GitPushCommandPlan {
  const validatedRemote = validateGitPushRemoteName(target.remoteName);
  if ("error" in validatedRemote) throw new Error(validatedRemote.error);
  const { remoteName } = validatedRemote;
  const branchArgs = [
    "push",
    ...(tagPushBehavior === "follow" ? ["--follow-tags"] : []),
    ...(target.setUpstream ? ["--set-upstream"] : []),
    remoteName,
    ...(target.refspec ? [target.refspec] : [])
  ];
  const phases: GitPushCommandPhase[] = [{ kind: "branch", args: branchArgs }];

  if (tagPushBehavior === "all") {
    phases.push({
      kind: "tags",
      args: ["push", remoteName, "--tags"]
    });
  }

  return {
    remoteName,
    tagPushBehavior,
    phases
  };
}

/** Pin every deletion to its fetched tip. A stale or protected branch must stop the entire batch. */
export function planRemoteBranchDeletion(
  repoPath: string,
  remoteName: string,
  names: readonly string[],
  tips: ReadonlyMap<string, string>,
  platform: NodeJS.Platform = process.platform
): { args: string[] } | { error: string } {
  if (!names.length || names.some((name) => name === "HEAD" || !tips.has(name))) {
    return { error: "Select only fetched branches on this remote." };
  }
  const args = [
    "push", "--no-follow-tags", ...(names.length > 1 ? ["--atomic"] : []),
    ...names.map((name) => `--force-with-lease=refs/heads/${name}:${tips.get(name)}`),
    "--", remoteName, ...names.map((name) => `:refs/heads/${name}`)
  ];
  // Leave space for the executable and quoting under Windows' 32,767 character limit.
  if (platform === "win32" && repoPath.length + args.join(" ").length > 30_000) {
    return { error: "This selection is too large for one Git command on Windows. Select fewer branches and try again." };
  }
  return { args };
}
