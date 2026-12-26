import type { GitHubReference, GitHubRepository } from "./types";

export const GITHUB_REFERENCE_INPUT_LIMIT = 32 * 1024;
export const GITHUB_REFERENCE_MATCH_LIMIT = 20;

const OWNER = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?";
const REPOSITORY = "[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9_-])?";
const REFERENCE_PATTERN = new RegExp(
  `https?:\\/\\/github\\.com\\/(${OWNER})\\/(${REPOSITORY})\\/(issues|pull)\\/(\\d+)|(${OWNER})\\/(${REPOSITORY})#(\\d+)|GH-(\\d+)|#(\\d+)`,
  "gi"
);

export interface GitHubReferenceMatch {
  reference: GitHubReference;
  start: number;
  end: number;
}

export function parseGitHubReferences(text: string, currentRepository: GitHubRepository | null): GitHubReference[] {
  const results: GitHubReference[] = [];
  const seen = new Set<string>();
  for (const { reference } of matchGitHubReferences(text, currentRepository)) {
    if (results.length >= GITHUB_REFERENCE_MATCH_LIMIT) break;
    const key = `${getGitHubReferenceKey(reference)}:${reference.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(reference);
  }
  return results;
}

/** Identifies the issue or pull request, however the text refers to it. GitHub shares one number sequence between them. */
export function getGitHubReferenceKey(reference: GitHubReference): string {
  return `${reference.owner}/${reference.repository}#${reference.number}`.toLowerCase();
}

/** Yields every reference with its position in the text, including repeated ones. */
export function* matchGitHubReferences(text: string, currentRepository: GitHubRepository | null): Generator<GitHubReferenceMatch> {
  const input = text.slice(0, GITHUB_REFERENCE_INPUT_LIMIT);
  for (const match of input.matchAll(REFERENCE_PATTERN)) {
    const raw = match[0];
    const start = match.index ?? 0;
    if (!hasTokenBoundaries(input, start, raw.length, raw.startsWith("http"), raw.includes("/"))) continue;

    const owner = match[1] ?? match[5] ?? currentRepository?.owner ?? null;
    const repository = match[2] ?? match[6] ?? currentRepository?.name ?? null;
    const numberText = match[4] ?? match[7] ?? match[8] ?? match[9] ?? "";
    const number = Number(numberText);
    if (!owner || !repository || !isValidSegment(owner, true) || !isValidSegment(repository, false)
      || !Number.isSafeInteger(number) || number <= 0) continue;

    const explicitKind = match[3]?.toLowerCase();
    const kind = explicitKind === "pull" ? "pull-request" : explicitKind === "issues" ? "issue" : "issue-or-pull-request";
    const explicitRepository = Boolean(match[1] || match[5]);
    const displayText = explicitRepository && `${owner}/${repository}`.toLowerCase() !== currentRepository?.fullName.toLowerCase()
      ? `${owner}/${repository}#${number}`
      : `#${number}`;
    const reference = createGitHubReferenceTarget({
      kind, owner, repository, number, displayText, targetUrl: null,
      resolution: "exact"
    }, currentRepository);
    yield { reference, start, end: start + raw.length };
  }
}

export function createGitHubReferenceTarget(reference: GitHubReference, _currentRepository: GitHubRepository | null): GitHubReference {
  if (!reference.owner || !reference.repository || !isValidSegment(reference.owner, true)
    || !isValidSegment(reference.repository, false) || !Number.isSafeInteger(reference.number) || reference.number <= 0) {
    return { ...reference, targetUrl: null, resolution: "unsupported" };
  }
  const path = reference.kind === "pull-request" ? "pull" : "issues";
  return {
    ...reference,
    targetUrl: `https://github.com/${reference.owner}/${reference.repository}/${path}/${reference.number}`,
    resolution: "exact"
  };
}

function hasTokenBoundaries(input: string, start: number, length: number, isUrl: boolean, hasRepository: boolean): boolean {
  const before = start > 0 ? input[start - 1] : "";
  const after = input[start + length] ?? "";
  if (before && (/[A-Za-z0-9_@]/.test(before) || (!isUrl && before === "/"))) return false;
  if (after && /[A-Za-z0-9_]/.test(after)) return false;
  if (!hasRepository && before === ".") return false;
  return true;
}

function isValidSegment(value: string, owner: boolean): boolean {
  if (owner) return new RegExp(`^${OWNER}$`).test(value) && !value.includes("--");
  return new RegExp(`^${REPOSITORY}$`).test(value) && value !== "." && value !== "..";
}
