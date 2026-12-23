/** Matches "v1.2.0", "1.2", and pre-releases such as "v1.2.0-rc.1". Other tags do not mark a release. */
const VERSION_TAG_PATTERN = /^[vV]?(?<numbers>\d+(?:\.\d+)+)(?<suffix>[-+.][0-9A-Za-z.+-]+)?$/;

export function isVersionTag(name: string): boolean {
  return VERSION_TAG_PATTERN.test(name);
}

const SUFFIX_COLLATOR = new Intl.Collator("en", { numeric: true });

/** Orders version tags from the oldest version to the newest. A final version follows its pre-releases. */
export function compareVersionTags(left: string, right: string): number {
  const leftGroups = VERSION_TAG_PATTERN.exec(left)?.groups;
  const rightGroups = VERSION_TAG_PATTERN.exec(right)?.groups;
  if (!leftGroups || !rightGroups) return Number(Boolean(leftGroups)) - Number(Boolean(rightGroups));
  const leftNumbers = leftGroups.numbers!.split(".").map(Number);
  const rightNumbers = rightGroups.numbers!.split(".").map(Number);
  for (let index = 0; index < Math.max(leftNumbers.length, rightNumbers.length); index += 1) {
    const difference = (leftNumbers[index] ?? 0) - (rightNumbers[index] ?? 0);
    if (difference !== 0) return difference;
  }
  const leftSuffix = leftGroups.suffix ?? "";
  const rightSuffix = rightGroups.suffix ?? "";
  const leftPreRelease = leftSuffix.startsWith("-");
  const rightPreRelease = rightSuffix.startsWith("-");
  if (leftPreRelease !== rightPreRelease) return leftPreRelease ? -1 : 1;
  return SUFFIX_COLLATOR.compare(leftSuffix, rightSuffix);
}
