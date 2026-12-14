// Anchor on real LF only (not `/m`, which in JS also matches after bare CR, U+2028, and U+2029 inside file content).
const DIFF_GIT_START_PATTERN = /(?<![^\n])diff --git /g;
const SECTION_START_PATTERN = /(?<![^\n])(?:diff --git |diff --cc |diff --combined |\* Unmerged path )/g;

export interface SplitPatchSectionsResult {
  sectionsByPath: Map<string, string>;
  unmatched: boolean;
}

/**
 * Selects the file sections of a multi-file Git patch that write `filePath`.
 *
 * A commit diff restricted to a renamed or copied file must include the
 * original path so rename detection can pair them. The patch can then also
 * contain the original path's own change (for copies whose source changed).
 * Returns the input unchanged when it has one section or no section matches.
 */
export function selectPatchSectionsForPath(patch: string, filePath: string): string {
  const starts = [...patch.matchAll(DIFF_GIT_START_PATTERN)].map((match) => match.index);
  if (starts.length <= 1) return patch;
  const sections = starts.map((start, index) => patch.slice(start, starts[index + 1] ?? patch.length));
  const matching = sections.filter((section) => patchSectionTargets(section, filePath));
  return matching.length ? `${patch.slice(0, starts[0])}${matching.join("")}` : patch;
}

/**
 * Splits a multi-file Git diff into per-path patch strings.
 *
 * Multiple sections targeting the same path (for example a file-to-symlink
 * typechange) are concatenated in order. `unmatched` is true when non-empty
 * output contains content or a section whose path cannot be determined or does
 * not belong to `requestedPaths` (when supplied).
 */
export function splitPatchSectionsByPath(
  patch: string,
  requestedPaths?: readonly string[]
): SplitPatchSectionsResult {
  const sectionsByPath = new Map<string, string>();
  if (!patch.trim()) return { sectionsByPath, unmatched: false };

  const starts = [...patch.matchAll(SECTION_START_PATTERN)].map((match) => match.index);
  if (starts.length === 0 || patch.slice(0, starts[0]).trim().length > 0) {
    return { sectionsByPath, unmatched: true };
  }

  const requestedSet = requestedPaths ? new Set(requestedPaths) : undefined;
  let unmatched = false;

  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]!;
    const section = patch.slice(start, starts[index + 1] ?? patch.length);
    const targetPath = resolvePatchSectionPath(section, requestedSet);
    if (targetPath === null || (requestedSet && !requestedSet.has(targetPath))) {
      unmatched = true;
      continue;
    }
    const existing = sectionsByPath.get(targetPath);
    sectionsByPath.set(targetPath, existing ? `${existing}${section}` : section);
  }

  return { sectionsByPath, unmatched };
}

function isPatchBodyLine(line: string): boolean {
  return line.startsWith("@@")
    || line.startsWith("Binary files ")
    || line === "GIT binary patch"
    || line.startsWith(" ")
    || (line.startsWith("+") && !line.startsWith("+++ "))
    || (line.startsWith("-") && !line.startsWith("--- "));
}

function patchSectionTargets(section: string, filePath: string): boolean {
  let deletedTarget = false;
  let sawFileHeader = false;
  let offset = section.indexOf("\n");
  while (offset !== -1) {
    const start = offset + 1;
    const next = section.indexOf("\n", start);
    const line = stripTrailingCarriageReturn(next === -1 ? section.slice(start) : section.slice(start, next));
    if (isPatchBodyLine(line)) break;
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      if (decodePatchPath(line.slice(line.indexOf(" to ") + 4)) === filePath) return true;
      sawFileHeader = true;
    } else if (line.startsWith("+++ ")) {
      sawFileHeader = true;
      const target = decodePatchPath(line.slice(4));
      if (target === "/dev/null") return deletedTarget;
      return withoutPrefix(target) === filePath || target === filePath;
    } else if (line.startsWith("--- ")) {
      sawFileHeader = true;
      const source = decodePatchPath(line.slice(4));
      deletedTarget = source !== "/dev/null" && (withoutPrefix(source) === filePath || source === filePath);
    }
    offset = next;
  }
  if (sawFileHeader) return false;
  const firstNewline = section.indexOf("\n");
  const firstLine = stripTrailingCarriageReturn(firstNewline === -1 ? section : section.slice(0, firstNewline));
  if (!firstLine.startsWith("diff --git ")) return false;
  return resolveDiffGitHeaderPath(firstLine.slice("diff --git ".length), new Set([filePath])) === filePath;
}

function resolvePatchSectionPath(section: string, requestedSet?: ReadonlySet<string>): string | null {
  const firstNewline = section.indexOf("\n");
  const firstLine = stripTrailingCarriageReturn(firstNewline === -1 ? section : section.slice(0, firstNewline));

  if (firstLine.startsWith("* Unmerged path ")) {
    return resolveUnprefixedPath(firstLine.slice("* Unmerged path ".length), requestedSet);
  }
  if (firstLine.startsWith("diff --cc ")) {
    return resolveUnprefixedPath(firstLine.slice("diff --cc ".length), requestedSet);
  }
  if (firstLine.startsWith("diff --combined ")) {
    return resolveUnprefixedPath(firstLine.slice("diff --combined ".length), requestedSet);
  }
  if (!firstLine.startsWith("diff --git ")) return null;

  let sourcePath: string | null = null;
  let targetPath: string | null = null;
  let offset = firstNewline;
  while (offset !== -1) {
    const start = offset + 1;
    const next = section.indexOf("\n", start);
    const line = stripTrailingCarriageReturn(next === -1 ? section.slice(start) : section.slice(start, next));
    if (isPatchBodyLine(line)) break;
    if (line.startsWith("rename to ") || line.startsWith("copy to ")) {
      const destination = decodePatchPath(line.slice(line.indexOf(" to ") + 4));
      if (!requestedSet || requestedSet.has(destination)) return destination;
    } else if (line.startsWith("--- ")) {
      sourcePath = decodePatchPath(line.slice(4));
    } else if (line.startsWith("+++ ")) {
      targetPath = decodePatchPath(line.slice(4));
      break;
    }
    offset = next;
  }

  // Prefer the `diff --git` header first when unambiguous because it preserves
  // whether prefixes are enabled (`a/src/a.ts b/src/a.ts` vs `src/a.ts src/a.ts`).
  const fromHeader = resolveDiffGitHeaderPath(firstLine.slice("diff --git ".length), requestedSet);
  if (fromHeader !== null) return fromHeader;

  const candidate = targetPath && targetPath !== "/dev/null"
    ? targetPath
    : sourcePath && sourcePath !== "/dev/null"
      ? sourcePath
      : null;
  if (!candidate) return null;

  const stripped = withoutPrefix(candidate);
  if (!requestedSet) return stripped;
  if (requestedSet.has(stripped)) return stripped;
  if (requestedSet.has(candidate)) return candidate;
  return null;
}

function resolveUnprefixedPath(raw: string, requestedSet?: ReadonlySet<string>): string | null {
  if (requestedSet?.has(raw)) return raw;
  const decoded = decodePatchPath(raw);
  if (!requestedSet || requestedSet.has(decoded)) return decoded;
  return null;
}

function resolveDiffGitHeaderPath(rest: string, requestedSet?: ReadonlySet<string>): string | null {
  const pair = parseDiffGitHeaderTokens(rest);
  if (!pair) return null;
  const [left, right] = pair;

  if (left === right) {
    if (!requestedSet || requestedSet.has(left)) return left;
    const stripped = withoutPrefix(left);
    return requestedSet.has(stripped) ? stripped : null;
  }

  const strippedLeft = withoutPrefix(left);
  const strippedRight = withoutPrefix(right);
  if (strippedLeft === strippedRight) {
    return !requestedSet || requestedSet.has(strippedRight) ? strippedRight : null;
  }

  if (!requestedSet) return strippedRight;
  if (requestedSet.has(strippedRight)) return strippedRight;
  if (requestedSet.has(right)) return right;
  return null;
}

function parseDiffGitHeaderTokens(rest: string): [string, string] | null {
  if (!rest) return null;
  if (rest.startsWith("\"")) {
    const closeQuote = findClosingQuote(rest, 0);
    if (closeQuote === -1 || rest[closeQuote + 1] !== " ") return null;
    const left = decodePatchPath(rest.slice(0, closeQuote + 1));
    const rightToken = rest.slice(closeQuote + 2);
    if (!rightToken) return null;
    const right = rightToken.startsWith("\"") ? decodePatchPath(rightToken) : rightToken;
    return [left, right];
  }

  if (rest.endsWith("\"")) {
    const quoteStart = rest.indexOf(" \"");
    if (quoteStart === -1) return null;
    const left = rest.slice(0, quoteStart);
    const right = decodePatchPath(rest.slice(quoteStart + 1));
    return [left, right];
  }

  // Unquoted equal-length paths (all non-rename diffs with standard, mnemonic,
  // or empty prefixes) split unambiguously at the exact midpoint.
  if (rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === " ") {
      const left = rest.slice(0, mid);
      const right = rest.slice(mid + 1);
      if (left === right || withoutPrefix(left) === withoutPrefix(right)) {
        return [left, right];
      }
    }
  }

  const singleSpace = rest.indexOf(" ");
  if (singleSpace !== -1 && rest.indexOf(" ", singleSpace + 1) === -1) {
    return [rest.slice(0, singleSpace), rest.slice(singleSpace + 1)];
  }

  return null;
}

function findClosingQuote(value: string, startIndex: number): number {
  for (let index = startIndex + 1; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (character === "\"") return index;
  }
  return -1;
}

function stripTrailingCarriageReturn(value: string): string {
  return value.endsWith("\r") ? value.slice(0, -1) : value;
}

function withoutPrefix(value: string): string {
  const slash = value.indexOf("/");
  return slash === -1 ? value : value.slice(slash + 1);
}

const C_ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 };

/** Decodes Git's C-style quoted path form; unquoted names drop the tab Git appends to names with spaces. */
export function decodePatchPath(value: string): string {
  if (!value.startsWith("\"")) return value.replace(/\t$/, "");
  const bytes: number[] = [];
  for (let index = 1; index < value.length; index += 1) {
    const character = value[index]!;
    if (character === "\"") break;
    if (character !== "\\") {
      bytes.push(...Buffer.from(character, "utf8"));
      continue;
    }
    const next = value[index + 1] ?? "";
    if (/[0-7]/.test(next)) {
      bytes.push(Number.parseInt(value.slice(index + 1, index + 4), 8));
      index += 3;
    } else {
      bytes.push(C_ESCAPES[next] ?? next.charCodeAt(0));
      index += 1;
    }
  }
  return Buffer.from(bytes).toString("utf8");
}
