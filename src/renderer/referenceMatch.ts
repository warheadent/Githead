/**
 * Scores how well a reference name such as `origin/feat/search` matches a lowercase search query, so long match
 * lists can be ranked before they are capped. Exact names and leaves score highest, then leaf and name prefixes,
 * then per-token leaf and name matches. The caller has already checked that every token matches somewhere.
 */
export function scoreReferenceMatch(name: string, tokens: readonly string[], fullQuery: string): number {
  const title = name.toLocaleLowerCase();
  const slashIndex = title.lastIndexOf("/");
  const leaf = slashIndex >= 0 ? title.slice(slashIndex + 1) : title;
  let score = 0;
  if (title === fullQuery || leaf === fullQuery) score += 100;
  else if (leaf.startsWith(fullQuery)) score += 60;
  else if (title.startsWith(fullQuery)) score += 45;
  for (const token of tokens) {
    if (leaf.startsWith(token)) score += 20;
    else if (leaf.includes(token)) score += 10;
    else if (title.includes(token)) score += 5;
  }
  return score;
}
