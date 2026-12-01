export interface ParsedCommitSubject {
  type: string;
  label: string;
  scope: string | null;
  breaking: boolean;
  description: string;
}

const SUBJECT_PATTERN = /^(?<type>[A-Za-z][A-Za-z0-9-]*)(?:\((?<scope>[^()\r\n]+)\))?(?<breaking>!)?:[ \t]+(?<description>\S.*)$/;

const TYPE_LABELS: Record<string, string> = {
  build: "Build",
  chore: "Chore",
  ci: "CI",
  docs: "Docs",
  feat: "Feature",
  fix: "Fix",
  perf: "Perf",
  refactor: "Refactor",
  revert: "Revert",
  style: "Style",
  test: "Test"
};

export function parseCommitSubject(subject: string): ParsedCommitSubject | null {
  const match = SUBJECT_PATTERN.exec(subject);
  if (!match?.groups) {
    return null;
  }

  const type = match.groups.type?.toLowerCase() ?? "";
  const rawScope = match.groups.scope;
  const scope = rawScope === undefined ? null : rawScope.trim();
  const description = match.groups.description?.trim() ?? "";
  if (!type || scope === "" || !description) {
    return null;
  }

  const breaking = match.groups.breaking === "!";
  const baseLabel = TYPE_LABELS[type] ?? toTitleCase(type);

  return {
    type,
    label: `${baseLabel}${breaking ? "!" : ""}`,
    scope,
    breaking,
    description
  };
}

function toTitleCase(type: string): string {
  return type
    .split("-")
    .filter((part) => part.length > 0)
    .map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1).toLowerCase()}`)
    .join("-");
}

export interface ParsedMergeSubject {
  /** GitHub pull request number for "Merge pull request #N" subjects. */
  pullRequest: number | null;
  /** What was merged: a branch, tag, or commit name, without the GitHub owner prefix. */
  source: string;
  /** The branch merged into, when the subject names one. */
  target: string | null;
}

const PULL_REQUEST_MERGE_PATTERN = /^Merge pull request #(?<number>\d+) from (?<source>\S+)/;
// GitLab and Bitbucket quote the target branch; git does not.
const MERGE_PATTERN = /^Merge (?:remote-tracking branch|branch|tag|commit) '(?<source>[^'\r\n]+)'(?: of \S+)?(?: into '?(?<target>[^'\s]+)'?)?$/;
const PULL_REQUEST_SUFFIX_PATTERN = /^(?<text>.*\S)\s+\(#(?<number>\d+)\)$/;

/** Reads the default subjects of git and GitHub merge commits. */
export function parseMergeSubject(subject: string): ParsedMergeSubject | null {
  const pullRequest = PULL_REQUEST_MERGE_PATTERN.exec(subject)?.groups;
  const number = toPullRequestNumber(pullRequest?.number);
  if (number !== null && pullRequest?.source) {
    return { pullRequest: number, source: stripPullRequestOwner(pullRequest.source), target: null };
  }
  const merge = MERGE_PATTERN.exec(subject)?.groups;
  if (!merge?.source) return null;
  return { pullRequest: null, source: merge.source, target: merge.target ?? null };
}

/** Splits the " (#N)" suffix that GitHub squash merges append to a subject. */
export function splitPullRequestSuffix(text: string): { text: string; pullRequest: number | null } {
  const match = PULL_REQUEST_SUFFIX_PATTERN.exec(text)?.groups;
  const pullRequest = toPullRequestNumber(match?.number);
  return match?.text && pullRequest !== null ? { text: match.text, pullRequest } : { text, pullRequest: null };
}

function toPullRequestNumber(value: string | undefined): number | null {
  const number = value === undefined ? Number.NaN : Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

const DEFAULT_BRANCH_NAMES = new Set(["main", "master", "develop", "trunk"]);

// GitHub names the head as owner/branch. Dropping the owner keeps the branch
// readable, but a fork's default branch needs its owner to make sense.
function stripPullRequestOwner(head: string): string {
  const slash = head.indexOf("/");
  const branch = slash > 0 ? head.slice(slash + 1) : head;
  return DEFAULT_BRANCH_NAMES.has(branch) ? head : branch;
}
