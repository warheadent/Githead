import { compileExcludedPaths } from "../shared/analyticsPathFilter";
import type {
  AnalyticsAssets,
  AnalyticsBinaryHotspot,
  AnalyticsBinUnit,
  AnalyticsBranches,
  AnalyticsContributor,
  AnalyticsCoupledFiles,
  AnalyticsFileType,
  AnalyticsFolderOwnership,
  AnalyticsHotspot,
  AnalyticsIdentity,
  AnalyticsLargeFile,
  AnalyticsPerson,
  AnalyticsRange,
  AnalyticsRangeKey,
  RepositoryAnalytics
} from "../shared/types";
import { addLocalDays, binIndex, binStarts, startOfLocalDay, startOfLocalMonth, startOfLocalWeek } from "./analyticsTime";
import {
  CHANGE_BINARY,
  CHANGE_DELETED,
  CHANGE_LFS,
  CHANGE_STRIDE,
  type AnalyticsHistory,
  type HistoryCommit
} from "./gitAnalyticsHistory";

/** People beyond this many share one "everyone else" slot so colors stay distinguishable. */
export const MAX_PERSON_SLOTS = 8;
const TOP_LIST_LIMIT = 10;
const OWNERSHIP_LIMIT = 8;
const COUPLING_LIMIT = 8;
const COUPLING_MAX_FILES = 12;
const COUPLING_MIN_TOGETHER = 3;
const FOLDER_MAX_DEPTH = 4;
const CONTRIBUTOR_LIMIT = 12;

const LOCKFILES = new Set([
  "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml", "bun.lockb", "bun.lock", "cargo.lock", "gemfile.lock",
  "poetry.lock", "composer.lock", "go.sum", "pipfile.lock", "packages.lock.json", "podfile.lock", "flake.lock", "uv.lock"
]);
const GENERIC_EMAILS = new Set(["", "noreply@github.com", "none@none", "unknown", "root@localhost", "(none)"]);
const GENERIC_NAMES = new Set(["", "unknown", "root", "admin", "administrator", "user", "github", "github-actions", "dependabot", "renovate"]);

export interface TreeSummary {
  files: number;
  lfsFiles: number;
  lfsBytes: number;
  gitBytes: number;
  types: AnalyticsFileType[];
  otherTypes: AnalyticsFileType | null;
  binaryTypesOutsideLfs: Array<AnalyticsFileType & { example: string }>;
  largeFilesOutsideLfs: AnalyticsLargeFile[];
  largeFilesOutsideLfsCount: number;
}

export interface BuildRepositoryAnalyticsInput {
  inputKey: string;
  repoPath: string;
  headHash: string | null;
  branch: string | null;
  /** Unix seconds. Every date window ends here. */
  now: number;
  history: AnalyticsHistory | null;
  excludePaths: boolean;
  excludedPathPatterns: string[];
  tree: TreeSummary;
  packedBytes: number | null;
  branches: AnalyticsBranches;
  tags: Array<{ name: string; time: number }>;
}

export function buildRepositoryAnalytics(input: BuildRepositoryAnalyticsInput): RepositoryAnalytics {
  const commits = input.history?.commits ?? [];
  const paths = input.history?.paths ?? [];
  const isExcluded = input.excludePaths ? compileExcludedPaths(input.excludedPathPatterns) : () => false;
  const excludedPath = memoizePathFlags(paths, isExcluded);
  const lockfile = memoizePathFlags(paths, (path) => LOCKFILES.has(basename(path).toLowerCase()));
  const { people, personOfIdentity } = mergeIdentities(input.history?.identities ?? [], commits);
  const personSlots = people.length <= MAX_PERSON_SLOTS ? people.length : MAX_PERSON_SLOTS - 1;
  const context: RangeContext = {
    commits, paths, excludedPath, lockfile, personOfIdentity, personSlots, now: input.now,
    stemOf: memoizePathValue(paths, stem),
    folderPrefixesOf: memoizePathValue(paths, folderPrefixes)
  };
  const oldest = commits.at(-1)?.time ?? null;
  const newest = commits[0]?.time ?? null;

  const ranges: Record<AnalyticsRangeKey, AnalyticsRange> = {
    d90: buildRange(context, rangeWindow("d90", input.now, oldest)),
    y1: buildRange(context, rangeWindow("y1", input.now, oldest)),
    all: buildRange(context, rangeWindow("all", input.now, oldest))
  };

  return {
    inputKey: input.inputKey,
    repoPath: input.repoPath,
    headHash: input.headHash,
    branch: input.branch,
    generatedAt: input.now,
    excludePaths: input.excludePaths,
    excludedPathPatterns: input.excludedPathPatterns,
    history: { commits: commits.length, firstCommitAt: oldest, lastCommitAt: newest, truncated: input.history?.truncated ?? false },
    people,
    personSlots,
    ranges,
    tags: input.tags,
    assets: buildAssets(input, commits, paths),
    branches: input.branches
  };
}

interface RangeContext {
  commits: HistoryCommit[];
  paths: string[];
  excludedPath: (id: number) => boolean;
  lockfile: (id: number) => boolean;
  personOfIdentity: Int32Array;
  personSlots: number;
  now: number;
  stemOf: (id: number) => string;
  folderPrefixesOf: (id: number) => readonly string[];
}

interface RangeWindow {
  unit: AnalyticsBinUnit;
  bins: number[];
  from: number;
  to: number;
}

export function rangeWindow(key: AnalyticsRangeKey, now: number, oldestCommit: number | null): RangeWindow {
  const today = startOfLocalDay(now);
  let unit: AnalyticsBinUnit;
  let from: number;
  if (key === "d90") {
    unit = "day";
    from = addLocalDays(today, -89);
  } else if (key === "y1") {
    unit = "week";
    from = startOfLocalWeek(addLocalDays(today, -364));
  } else {
    unit = "month";
    from = startOfLocalMonth(Math.min(oldestCommit ?? now, now));
  }
  return { unit, bins: binStarts(from, now, unit), from, to: now };
}

function buildRange(context: RangeContext, window: RangeWindow): AnalyticsRange {
  const { commits, paths, excludedPath, lockfile, personOfIdentity, personSlots, stemOf } = context;
  const slotCount = personSlots + 1;
  const slotOf = (person: number) => (person < personSlots ? person : personSlots);
  const binCount = window.bins.length;
  const commitBins = Array.from({ length: binCount }, () => zeros(slotCount));
  const lines = Array.from({ length: binCount }, () => [0, 0] as [number, number]);
  const punchCard = zeros(168);
  const commitSizes = zeros(6);
  const activeDays = new Set<number>();
  const previousDays = new Set<number>();
  const previousFrom = window.from - (window.to - window.from);
  let previousCommits = 0;
  let rangeCommits = 0;
  let linesAdded = 0;
  let linesRemoved = 0;
  let assetRevisions = 0;
  const contributors = new Map<number, AnalyticsContributor & { days: Set<number> }>();
  // Per-path totals live in arrays indexed by path id. The order lists record
  // first use so ties sort exactly as insertion-ordered maps would.
  const fileCommits = new Int32Array(paths.length);
  const fileAdded = new Float64Array(paths.length);
  const fileRemoved = new Float64Array(paths.length);
  const fileOrder: number[] = [];
  const revisionCounts = new Int32Array(paths.length * slotCount);
  const revisionTotals = new Int32Array(paths.length);
  const revisionOrder: number[] = [];
  const pairs = new Map<number, number>();
  const pathCount = paths.length;

  for (const commit of commits) {
    const time = commit.time;
    if (time < window.from || time > window.to) {
      if (time >= previousFrom && time < window.from) {
        previousCommits += 1;
        previousDays.add(startOfLocalDay(time));
      }
      continue;
    }
    const bin = binIndex(window.bins, time);
    if (bin < 0) continue;
    const person = personOfIdentity[commit.identity] ?? 0;
    const slot = slotOf(person);
    rangeCommits += 1;
    commitBins[bin]![slot]! += 1;
    const day = startOfLocalDay(time);
    activeDays.add(day);
    const local = new Date((time + commit.tzOffsetMinutes * 60) * 1000);
    punchCard[((local.getUTCDay() + 6) % 7) * 24 + local.getUTCHours()]! += 1;

    let contributor = contributors.get(person);
    if (!contributor) {
      contributor = { person, commits: 0, activeDays: 0, linesAdded: 0, linesRemoved: 0, assetRevisions: 0, firstCommitAt: time, lastCommitAt: time, days: new Set() };
      contributors.set(person, contributor);
    }
    contributor.commits += 1;
    contributor.days.add(day);
    contributor.firstCommitAt = Math.min(contributor.firstCommitAt, time);
    contributor.lastCommitAt = Math.max(contributor.lastCommitAt, time);

    let commitAdded = 0;
    let commitRemoved = 0;
    const coupled: number[] = [];
    const changes = commit.changes;
    for (let offset = 0; offset < changes.length; offset += CHANGE_STRIDE) {
      const pathId = changes[offset]!;
      if (excludedPath(pathId)) continue;
      const flags = changes[offset + 3]!;
      if (revisionTotals[pathId] === 0) revisionOrder.push(pathId);
      revisionTotals[pathId]! += 1;
      revisionCounts[pathId * slotCount + slot]! += 1;
      if (flags & (CHANGE_BINARY | CHANGE_LFS)) {
        assetRevisions += 1;
        contributor.assetRevisions += 1;
        continue;
      }
      const added = changes[offset + 1]!;
      const removed = changes[offset + 2]!;
      commitAdded += added;
      commitRemoved += removed;
      if (lockfile(pathId)) continue;
      if (fileCommits[pathId] === 0) fileOrder.push(pathId);
      fileCommits[pathId]! += 1;
      fileAdded[pathId]! += added;
      fileRemoved[pathId]! += removed;
      if (!(flags & CHANGE_DELETED)) coupled.push(pathId);
    }
    lines[bin]![0] += commitAdded;
    lines[bin]![1] += commitRemoved;
    linesAdded += commitAdded;
    linesRemoved += commitRemoved;
    contributor.linesAdded += commitAdded;
    contributor.linesRemoved += commitRemoved;
    if (!commit.merge) commitSizes[sizeBucket(commitAdded + commitRemoved)]! += 1;
    // Bulk commits pair everything with everything and drown out real coupling.
    if (!commit.merge && coupled.length >= 2 && coupled.length <= COUPLING_MAX_FILES) {
      coupled.sort((a, b) => a - b);
      for (let i = 0; i < coupled.length; i += 1) {
        for (let j = i + 1; j < coupled.length; j += 1) {
          const a = coupled[i]!;
          const b = coupled[j]!;
          if (stemOf(a) === stemOf(b)) continue;
          const key = a * pathCount + b;
          pairs.set(key, (pairs.get(key) ?? 0) + 1);
        }
      }
    }
  }

  const hotspotIds = topInOrder(
    fileOrder,
    TOP_LIST_LIMIT,
    (a, b) => fileCommits[b]! - fileCommits[a]! || (fileAdded[b]! + fileRemoved[b]!) - (fileAdded[a]! + fileRemoved[a]!)
  );
  const authors = countAuthors(context, window, hotspotIds);
  const hotspots: AnalyticsHotspot[] = hotspotIds.map((pathId) => ({
    path: paths[pathId]!, commits: fileCommits[pathId]!, linesAdded: fileAdded[pathId]!, linesRemoved: fileRemoved[pathId]!, authors: authors.get(pathId)?.size ?? 0
  }));

  const coupling: AnalyticsCoupledFiles[] = [...pairs.entries()]
    .filter(([, together]) => together >= COUPLING_MIN_TOGETHER)
    .sort((a, b) => b[1] - a[1])
    .slice(0, COUPLING_LIMIT)
    .map(([key, together]) => {
      const a = Math.floor(key / pathCount);
      const b = key - a * pathCount;
      return { pathA: paths[a]!, pathB: paths[b]!, together, commitsA: fileCommits[a]!, commitsB: fileCommits[b]! };
    });

  return {
    unit: window.unit,
    from: window.from,
    to: window.to,
    bins: window.bins,
    commits: commitBins,
    lines,
    punchCard,
    commitSizes,
    kpis: {
      commits: rangeCommits,
      previousCommits: window.unit === "month" ? null : previousCommits,
      activeDays: activeDays.size,
      previousActiveDays: window.unit === "month" ? null : previousDays.size,
      linesAdded,
      linesRemoved,
      assetRevisions,
      contributors: contributors.size
    },
    contributors: [...contributors.values()]
      .sort((a, b) => b.commits - a.commits)
      .slice(0, CONTRIBUTOR_LIMIT)
      .map(({ days, ...contributor }) => ({ ...contributor, activeDays: days.size })),
    hotspots,
    ownership: groupFolderRevisions(revisionOrder, revisionCounts, slotCount, context.folderPrefixesOf),
    coupling
  };
}

/** Distinct people who changed each of `pathIds` in the window, counted like the hotspot totals. */
function countAuthors(context: RangeContext, window: RangeWindow, pathIds: readonly number[]): Map<number, Set<number>> {
  const authors = new Map<number, Set<number>>(pathIds.map((pathId) => [pathId, new Set<number>()]));
  if (!authors.size) return authors;
  for (const commit of context.commits) {
    const time = commit.time;
    if (time < window.from || time > window.to || binIndex(window.bins, time) < 0) continue;
    const changes = commit.changes;
    for (let offset = 0; offset < changes.length; offset += CHANGE_STRIDE) {
      const people = authors.get(changes[offset]!);
      // Hotspots hold no excluded paths or lockfiles; skip asset changes as the totals do.
      if (people && !(changes[offset + 3]! & (CHANGE_BINARY | CHANGE_LFS))) people.add(context.personOfIdentity[commit.identity] ?? 0);
    }
  }
  return authors;
}

/**
 * Groups file revisions by folder. Starts with top-level folders and splits any
 * folder that holds more than 40% of all revisions into its subfolders, so a
 * repository with one dominant folder still shows meaningful areas.
 */
export function groupFolders(revisionsByPath: ReadonlyMap<number, number[]>, paths: readonly string[], slotCount: number): AnalyticsFolderOwnership[] {
  const order = [...revisionsByPath.keys()];
  const counts = new Int32Array(paths.length * slotCount);
  for (const [pathId, revisions] of revisionsByPath) counts.set(revisions.slice(0, slotCount), pathId * slotCount);
  return groupFolderRevisions(order, counts, slotCount, (id) => folderPrefixes(paths[id] ?? ""));
}

/** `groupFolders` over per-path counts stored at `pathId * slotCount`, visiting paths in `order`. */
function groupFolderRevisions(
  order: readonly number[],
  counts: Int32Array,
  slotCount: number,
  folderPrefixesOf: (id: number) => readonly string[]
): AnalyticsFolderOwnership[] {
  const prefixes = new Map<string, { revisions: number[]; children: Set<string>; direct: number[] }>();
  const entry = (prefix: string) => {
    let value = prefixes.get(prefix);
    if (!value) {
      value = { revisions: zeros(slotCount), children: new Set(), direct: zeros(slotCount) };
      prefixes.set(prefix, value);
    }
    return value;
  };
  let total = 0;
  const rootEntry = entry("");
  for (const pathId of order) {
    const base = pathId * slotCount;
    const prefixes = folderPrefixesOf(pathId);
    // The last item is the file's own folder depth when it is within FOLDER_MAX_DEPTH.
    const depth = prefixes.length - 1;
    const direct = prefixes[depth] === DIRECT_FOLDER;
    addCounts(rootEntry.revisions, counts, base);
    if (depth === 0 && direct) addCounts(rootEntry.direct, counts, base);
    let parent = rootEntry;
    for (let index = 0; index < depth; index += 1) {
      const prefix = prefixes[index]!;
      parent.children.add(prefix);
      const folder = entry(prefix);
      addCounts(folder.revisions, counts, base);
      if (index === depth - 1 && direct) addCounts(folder.direct, counts, base);
      parent = folder;
    }
    for (let slot = 0; slot < slotCount; slot += 1) total += counts[base + slot]!;
  }
  if (total === 0) return [];

  const groups = new Map<string, number[]>();
  const root = prefixes.get("")!;
  for (const child of root.children) groups.set(child, prefixes.get(child)!.revisions);
  if (sum(root.direct) > 0) groups.set("", root.direct);
  for (let step = 0; step < 8; step += 1) {
    let largest: string | null = null;
    for (const [folder, revisions] of groups) {
      const node = prefixes.get(folder);
      if (!folder || !node || node.children.size === 0 || folder.split("/").length >= FOLDER_MAX_DEPTH) continue;
      if (sum(revisions) / total > 0.4 && (largest === null || sum(revisions) > sum(groups.get(largest)!))) largest = folder;
    }
    if (largest === null) break;
    const node = prefixes.get(largest)!;
    groups.delete(largest);
    for (const child of node.children) groups.set(child, prefixes.get(child)!.revisions);
    if (sum(node.direct) > 0) groups.set(`${largest}/*`, node.direct);
  }
  return [...groups.entries()]
    .sort((a, b) => sum(b[1]) - sum(a[1]))
    .slice(0, OWNERSHIP_LIMIT)
    .map(([folder, revisions]) => ({ folder, revisions: [...revisions] }));
}

function buildAssets(input: BuildRepositoryAnalyticsInput, commits: HistoryCommit[], paths: string[]): AnalyticsAssets {
  const months = rangeWindow("all", input.now, commits.at(-1)?.time ?? null).bins;
  const growth = zeros(months.length);
  const binary = new Map<number, { revisions: number; lfsBytes: number; lfs: boolean }>();
  let lfsHistoryBytes = 0;
  for (const commit of commits) {
    const changes = commit.changes;
    for (let offset = 0, index = 0; offset < changes.length; offset += CHANGE_STRIDE, index += 1) {
      const flags = changes[offset + 3]!;
      if (!(flags & (CHANGE_BINARY | CHANGE_LFS)) || flags & CHANGE_DELETED) continue;
      const pathId = changes[offset]!;
      const size = flags & CHANGE_LFS ? commit.lfsSizes?.[index] ?? 0 : 0;
      const file = binary.get(pathId) ?? { revisions: 0, lfsBytes: 0, lfs: false };
      file.revisions += 1;
      file.lfsBytes += size;
      file.lfs ||= Boolean(flags & CHANGE_LFS);
      binary.set(pathId, file);
      if (size > 0) {
        lfsHistoryBytes += size;
        const bin = binIndex(months, commit.time);
        if (bin >= 0) growth[bin]! += size;
      }
    }
  }
  const binaryHotspots: AnalyticsBinaryHotspot[] = [...binary.entries()]
    .sort((a, b) => b[1].revisions - a[1].revisions || b[1].lfsBytes - a[1].lfsBytes)
    .slice(0, TOP_LIST_LIMIT)
    .map(([pathId, file]) => ({ path: paths[pathId]!, revisions: file.revisions, lfsBytes: file.lfs ? file.lfsBytes : null }));
  const { tree } = input;
  return {
    treeFiles: tree.files,
    lfsFiles: tree.lfsFiles,
    lfsBytes: tree.lfsBytes,
    gitBytes: tree.gitBytes,
    packedBytes: input.packedBytes,
    types: tree.types,
    otherTypes: tree.otherTypes,
    lfsGrowth: months.map((month, index) => ({ month, bytes: growth[index]! })),
    lfsHistoryBytes,
    binaryHotspots,
    binaryTypesOutsideLfs: tree.binaryTypesOutsideLfs,
    largeFilesOutsideLfs: tree.largeFilesOutsideLfs,
    largeFilesOutsideLfsCount: tree.largeFilesOutsideLfsCount
  };
}

/**
 * Groups author identities that share an email address or a distinctive name,
 * the way a `.mailmap` would. Generic values such as GitHub's shared noreply
 * address never merge different people.
 */
export function mergeIdentities(
  identities: ReadonlyArray<{ name: string; email: string }>,
  commits: readonly HistoryCommit[]
): { people: AnalyticsPerson[]; personOfIdentity: Int32Array } {
  const counts = zeros(identities.length);
  for (const commit of commits) counts[commit.identity] = (counts[commit.identity] ?? 0) + 1;
  const parent = identities.map((_, index) => index);
  const find = (index: number): number => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]!]!;
      index = parent[index]!;
    }
    return index;
  };
  const byKey = new Map<string, number>();
  identities.forEach((identity, index) => {
    const email = identity.email.trim().toLowerCase();
    const name = identity.name.trim().toLowerCase();
    const keys: string[] = [];
    if (!GENERIC_EMAILS.has(email)) keys.push(`e:${email}`);
    if (!GENERIC_NAMES.has(name) && !name.endsWith("[bot]") && /\p{L}/u.test(name)) keys.push(`n:${name}`);
    for (const key of keys) {
      const other = byKey.get(key);
      if (other === undefined) byKey.set(key, index);
      else parent[find(index)] = find(other);
    }
  });
  const groups = new Map<number, number[]>();
  identities.forEach((_, index) => {
    if (!counts[index]) return;
    const root = find(index);
    const members = groups.get(root);
    if (members) members.push(index);
    else groups.set(root, [index]);
  });
  const people = [...groups.values()].map((members) => {
    const sorted = [...members].sort((a, b) => counts[b]! - counts[a]!);
    const names = new Map<string, number>();
    for (const member of sorted) {
      const name = identities[member]!.name.trim();
      if (name) names.set(name, (names.get(name) ?? 0) + counts[member]!);
    }
    const readable = [...names.entries()].filter(([name]) => !name.includes("@") && !name.includes("\\"));
    const display = (readable.length ? readable : [...names.entries()]).sort((a, b) => b[1] - a[1])[0]?.[0]
      ?? identities[sorted[0]!]!.email;
    return {
      members: sorted,
      person: {
        name: display,
        commits: sorted.reduce((total, member) => total + counts[member]!, 0),
        identities: distinctIdentities(sorted.map((member) => ({ name: identities[member]!.name, email: identities[member]!.email, commits: counts[member]! })))
      }
    };
  }).sort((a, b) => b.person.commits - a.person.commits || a.person.name.localeCompare(b.person.name));
  const personOfIdentity = new Int32Array(identities.length);
  people.forEach(({ members }, index) => {
    for (const member of members) personOfIdentity[member] = index;
  });
  return { people: people.map(({ person }) => person), personOfIdentity };
}

/**
 * Combines identities that `.mailmap` already maps to the same name and email,
 * so only identities the mailmap does not cover remain distinct.
 */
function distinctIdentities(identities: readonly AnalyticsIdentity[]): AnalyticsIdentity[] {
  const byKey = new Map<string, AnalyticsIdentity>();
  for (const identity of identities) {
    const key = `${identity.name}\0${identity.email}`;
    const existing = byKey.get(key);
    if (existing) existing.commits += identity.commits;
    else byKey.set(key, { ...identity });
  }
  return [...byKey.values()].sort((a, b) => b.commits - a.commits);
}

function memoizePathFlags(paths: readonly string[], test: (path: string) => boolean): (id: number) => boolean {
  const cache = new Int8Array(paths.length);
  return (id) => {
    const cached = cache[id];
    if (cached) return cached === 1;
    const value = test(paths[id] ?? "");
    cache[id] = value ? 1 : 2;
    return value;
  };
}

function sizeBucket(lines: number): number {
  if (lines === 0) return 0;
  if (lines <= 10) return 1;
  if (lines <= 50) return 2;
  if (lines <= 200) return 3;
  if (lines <= 1000) return 4;
  return 5;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

/** File name up to the first dot, so `Foo.h`, `Foo.cpp`, and `Foo.generated.h` share a stem. */
function stem(path: string): string {
  const name = basename(path);
  const dot = name.indexOf(".", 1);
  return (dot === -1 ? name : name.slice(0, dot)).toLowerCase();
}

/**
 * The first `limit` items of a stable sort of `items` by `compare`, without
 * sorting them all.
 */
export function topInOrder<T>(items: readonly T[], limit: number, compare: (a: T, b: T) => number): T[] {
  const top: T[] = [];
  if (limit <= 0) return top;
  for (const item of items) {
    if (top.length === limit && compare(item, top[limit - 1]!) >= 0) continue;
    // Equal items keep their original order, as in a stable sort.
    let index = top.length;
    while (index > 0 && compare(item, top[index - 1]!) < 0) index -= 1;
    top.splice(index, 0, item);
    if (top.length > limit) top.pop();
  }
  return top;
}

function zeros(length: number): number[] {
  return Array.from<number>({ length }).fill(0);
}

const DIRECT_FOLDER = "\0direct";
const DEEP_FOLDER = "\0deep";

/**
 * The folder prefixes of a path, outermost first, up to FOLDER_MAX_DEPTH,
 * followed by a marker that says whether the file sits directly in the last one.
 */
function folderPrefixes(path: string): string[] {
  const segments = path.split("/");
  segments.pop();
  const depth = Math.min(segments.length, FOLDER_MAX_DEPTH);
  const prefixes: string[] = [];
  let prefix = "";
  for (let index = 0; index < depth; index += 1) {
    prefix = index ? `${prefix}/${segments[index]}` : segments[index]!;
    prefixes.push(prefix);
  }
  prefixes.push(depth === segments.length ? DIRECT_FOLDER : DEEP_FOLDER);
  return prefixes;
}

function memoizePathValue<T>(paths: readonly string[], compute: (path: string) => T): (id: number) => T {
  const cache = Array.from<T | undefined>({ length: paths.length });
  return (id) => {
    let value = cache[id];
    if (value === undefined) {
      value = compute(paths[id] ?? "");
      cache[id] = value;
    }
    return value;
  };
}

function addCounts(target: number[], counts: Int32Array, base: number): void {
  for (let index = 0; index < target.length; index += 1) target[index]! += counts[base + index]!;
}

function sum(values: readonly number[]): number {
  let total = 0;
  for (const value of values) total += value;
  return total;
}
