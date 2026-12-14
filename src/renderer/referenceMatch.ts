/**
 * Scores how well a reference name such as `origin/feat/search` matches a lowercase search query, so long match
 * lists can be ranked. An exact full name scores highest, then an exact leaf, then leaf and name prefixes, then
 * per-token leaf and name matches. A name that does not contain the query scores 0.
 */
export function scoreReferenceMatch(name: string, tokens: readonly string[], fullQuery: string): number {
  const title = name.toLocaleLowerCase();
  const slashIndex = title.lastIndexOf("/");
  const leaf = slashIndex >= 0 ? title.slice(slashIndex + 1) : title;
  let score = 0;
  if (title === fullQuery) score += 110;
  else if (leaf === fullQuery) score += 100;
  else if (leaf.startsWith(fullQuery)) score += 60;
  else if (title.startsWith(fullQuery)) score += 45;
  for (const token of tokens) {
    if (leaf.startsWith(token)) score += 20;
    else if (leaf.includes(token)) score += 10;
    else if (title.includes(token)) score += 5;
  }
  return score;
}

/**
 * Keeps the items that `matches` accepts and orders them by descending `score`. Equal scores use `tieBreak`, then
 * keep their input order. Each score is computed once, and only matching items are sorted.
 */
export function rankMatches<T>(
  items: readonly T[],
  matches: (item: T) => boolean,
  score: (item: T) => number,
  tieBreak?: (left: T, right: T) => number
): T[] {
  const scored: Array<{ item: T; score: number }> = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index]!;
    if (matches(item)) scored.push({ item, score: score(item) });
  }
  if (scored.length <= 1) return scored.map((entry) => entry.item);
  // Array.prototype.sort is stable, so entries that compare equal keep their input order.
  scored.sort((left, right) => right.score - left.score || (tieBreak ? tieBreak(left.item, right.item) : 0));
  return scored.map((entry) => entry.item);
}
