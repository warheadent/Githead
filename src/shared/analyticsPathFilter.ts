/** Folders that commonly hold third-party or generated code. */
export const DEFAULT_ANALYTICS_EXCLUDED_PATHS: readonly string[] = [
  "node_modules/",
  "vendor/",
  "third_party/",
  "third-party/",
  "ThirdParty/",
  "Pods/"
];

export const MAX_ANALYTICS_EXCLUDED_PATHS = 200;
const MAX_PATTERN_LENGTH = 300;

/** Trims, drops blank lines and comments, removes duplicates, and enforces limits. */
export function normalizeExcludedPaths(patterns: readonly string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of patterns) {
    const pattern = raw.trim().replace(/\\/g, "/");
    if (!pattern || pattern.startsWith("#") || pattern === "!" || pattern.length > MAX_PATTERN_LENGTH || seen.has(pattern)) continue;
    seen.add(pattern);
    result.push(pattern);
    if (result.length === MAX_ANALYTICS_EXCLUDED_PATHS) break;
  }
  return result;
}

/**
 * Compiles a subset of gitignore syntax into a path predicate. Later patterns
 * win, `!` re-includes a path, a trailing `/` matches folders, a pattern with
 * an inner `/` is anchored to the repository root, `*` and `?` stay inside one
 * folder, and `**` crosses folders. Matching ignores case so patterns behave
 * the same on case-insensitive file systems.
 */
export function compileExcludedPaths(patterns: readonly string[]): (path: string) => boolean {
  const compiled = normalizeExcludedPaths(patterns).map(compileRule);
  let firstPositive = 0;
  while (firstPositive < compiled.length && compiled[firstPositive]!.negate) firstPositive += 1;
  if (firstPositive === compiled.length) return () => false;

  // Coalesce contiguous same-polarity rules into groups evaluated newest-first
  // so the first matching group decides the outcome immediately.
  const groups: Array<{ regexes: RegExp[]; excluded: boolean }> = [];
  for (let index = compiled.length - 1; index >= firstPositive;) {
    const negate = compiled[index]!.negate;
    const anchoredFolder: string[] = [];
    const anchoredAny: string[] = [];
    const unanchoredFolder: string[] = [];
    const unanchoredAny: string[] = [];
    const freeFolder: string[] = [];
    const freeAny: string[] = [];
    while (index >= firstPositive && compiled[index]!.negate === negate) {
      const rule = compiled[index]!;
      if (rule.anchored) {
        (rule.folderOnly ? anchoredFolder : anchoredAny).push(rule.source);
      } else if (rule.source.startsWith("[^/]*")) {
        // `(?:^|/)[^/]*R` matches the exact same strings as `R`.
        (rule.folderOnly ? freeFolder : freeAny).push(rule.source.slice(5));
      } else {
        (rule.folderOnly ? unanchoredFolder : unanchoredAny).push(rule.source);
      }
      index -= 1;
    }
    const regexes: RegExp[] = [];
    const anchoredRegex = buildGroupRegex("^", anchoredFolder, anchoredAny);
    if (anchoredRegex) regexes.push(anchoredRegex);
    const freeRegex = buildGroupRegex("", freeFolder, freeAny);
    if (freeRegex) regexes.push(freeRegex);
    const unanchoredRegex = buildGroupRegex("(?:^|/)", unanchoredFolder, unanchoredAny);
    if (unanchoredRegex) regexes.push(unanchoredRegex);
    groups.push({ regexes, excluded: !negate });
  }

  if (groups.length === 1 && groups[0]!.regexes.length === 1) {
    const regex = groups[0]!.regexes[0]!;
    return (path) => regex.test(path);
  }

  return (path) => {
    for (let i = 0; i < groups.length; i += 1) {
      const group = groups[i]!;
      const regexes = group.regexes;
      for (let j = 0; j < regexes.length; j += 1) {
        if (regexes[j]!.test(path)) return group.excluded;
      }
    }
    return false;
  };
}

interface CompiledRule {
  negate: boolean;
  anchored: boolean;
  folderOnly: boolean;
  source: string;
}

function buildGroupRegex(prefix: string, folderSources: readonly string[], anySources: readonly string[]): RegExp | null {
  const branches: string[] = [];
  if (folderSources.length === 1) {
    branches.push(`${folderSources[0]!}/`);
  } else if (folderSources.length > 1) {
    branches.push(`(?:${folderSources.join("|")})/`);
  }
  if (anySources.length === 1) {
    branches.push(`${anySources[0]!}(?:/|$)`);
  } else if (anySources.length > 1) {
    branches.push(`(?:${anySources.join("|")})(?:/|$)`);
  }
  if (branches.length === 0) return null;
  const body = branches.length === 1 ? branches[0]! : `(?:${branches.join("|")})`;
  return new RegExp(`${prefix}${body}`, "i");
}

function compileRule(pattern: string): CompiledRule {
  const negate = pattern.startsWith("!");
  let body = negate ? pattern.slice(1) : pattern;
  const folderOnly = body.endsWith("/");
  body = body.replace(/\/+$/, "");
  let anchored = body.startsWith("/") || body.includes("/");
  body = body.replace(/^\/+/, "");
  while (body.startsWith("**/")) {
    body = body.slice(3);
    anchored = false;
  }
  return { negate, anchored, folderOnly, source: globToRegex(body) };
}

function globToRegex(glob: string): string {
  let out = "";
  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index] ?? "";
    if (char === "*" && glob[index + 1] === "*") {
      if (glob[index + 2] === "/") {
        let next = index + 3;
        while (glob.startsWith("**/", next)) next += 3;
        if (glob[next] === "*" && glob[next + 1] === "*") {
          next += 2;
          while (glob[next] === "*") next += 1;
          out += ".*";
        } else {
          out += "(?:.*/)?";
        }
        index = next - 1;
      } else {
        let next = index + 2;
        while (glob[next] === "*") next += 1;
        if (glob.startsWith("/**/", next)) {
          next += 4;
          while (glob.startsWith("**/", next)) next += 3;
          if (glob[next] === "*" && glob[next + 1] === "*") {
            next += 2;
            while (glob[next] === "*") next += 1;
            out += ".*/.*";
          } else {
            out += ".*/";
          }
        } else {
          out += ".*";
        }
        index = next - 1;
      }
    } else if (char === "*") {
      out += "[^/]*";
    } else if (char === "?") {
      out += "[^/]";
    } else {
      out += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return out;
}
