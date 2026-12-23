import type { GitCommitGraphRow } from "../shared/types";

export const COMMIT_GRAPH_ROW_HEIGHT = 48;
export const COMMIT_GRAPH_LANE_WIDTH = 18;
export const COMMIT_GRAPH_PADDING_X = 14;
export const COMMIT_GRAPH_MIN_WIDTH = 28;
export const COMMIT_GRAPH_COLOR_COUNT = 8;

export interface CommitGraphNode {
  hash: string;
  row: number;
  lane: number;
  x: number;
  y: number;
  isMerge: boolean;
}

export interface CommitGraphEdge {
  id: string;
  fromHash: string;
  toHash: string;
  fromRow: number;
  toRow: number;
  fromLane: number;
  toLane: number;
  colorLane: number;
  continues: boolean;
  path: string;
}

export interface CommitGraphLayout {
  width: number;
  height: number;
  rowHeight: number;
  /** The width each row's own lanes need, so a deep stretch of history does not indent the other rows. */
  rowWidths: number[];
  nodes: CommitGraphNode[];
  edges: CommitGraphEdge[];
}

// Keeps a lane reserved for an edge after the chain it followed moved to another lane.
const HELD_LANE = "\0held";

interface PendingEdge {
  from: CommitGraphNode;
  parent: string;
  lane: number;
}

export const DEFAULT_MAIN_BRANCH_REFS: readonly string[] = ["main", "master", "origin/main", "origin/master"];

// Input lists children before their parents, as git log --topo-order and --date-order do.
// A null entry is a row without a commit, such as a day heading. Tracks run through it.
export function buildCommitGraphLayout(
  commits: readonly (GitCommitGraphRow | null)[],
  mainBranchRefs: readonly string[] = DEFAULT_MAIN_BRANCH_REFS,
  rowHeight: number = COMMIT_GRAPH_ROW_HEIGHT
): CommitGraphLayout {
  // Reserve the main branch before visiting newer feature tips. Its first-parent
  // history then owns lane zero both before and after a feature is merged.
  const mainTip = mainBranchRefs.map((name) => commits.find((commit) => commit?.refs.some((ref) => (
    (ref.kind === "branch" || ref.kind === "remote") && ref.name === name
  )))).find((commit) => commit != null);
  const activeLanes: Array<string | null> = mainTip ? [mainTip.hash] : [];
  // Last row an edge riding each lane still needs, so the lane is not reused before it.
  const laneHoldRows: number[] = [];
  // Lanes a merge edge opened. Only these may carry later merges from the same branch.
  const mergeLanes: boolean[] = [];
  const { rowByHash, chainByHash } = indexFirstParentChains(commits);
  const nodes: CommitGraphNode[] = [];
  const rowWidths: number[] = [];
  const pendingEdges: PendingEdge[] = [];
  const nodeByHash = new Map<string, CommitGraphNode>();
  let maxLane = 0;

  commits.forEach((commit, row) => {
    // Tracks that end on this row still cross its top half, so count them before they are released.
    const incomingLaneCount = activeLanes.length;
    if (!commit) {
      rowWidths.push(getGraphWidth(incomingLaneCount - 1));
      return;
    }
    for (let index = 0; index < activeLanes.length; index += 1) {
      if (activeLanes[index] === HELD_LANE && laneHoldRows[index]! <= row) activeLanes[index] = null;
    }
    const existingLane = activeLanes.indexOf(commit.hash);
    const lane = existingLane === -1 ? getFirstEmptyLane(activeLanes) : existingLane;
    if (existingLane === -1) mergeLanes[lane] = false;
    const parents = [...new Set(commit.parents)];
    const node: CommitGraphNode = {
      hash: commit.hash,
      row,
      lane,
      x: getLaneX(lane),
      y: row * rowHeight + rowHeight / 2,
      isMerge: parents.length > 1
    };
    nodes.push(node);
    nodeByHash.set(commit.hash, node);
    maxLane = Math.max(maxLane, lane);

    // Keep incoming tracks reserved until their common ancestor is reached.
    // Joining earlier hides the branch's color and makes crossings ambiguous.
    for (let index = 0; index < activeLanes.length; index += 1) {
      if (activeLanes[index] === commit.hash) {
        activeLanes[index] = (laneHoldRows[index] ?? -1) > row ? HELD_LANE : null;
      }
    }

    parents.forEach((parent, index) => {
      if (index === 0) {
        activeLanes[lane] = parent;
        pendingEdges.push({ from: node, parent, lane });
        return;
      }
      const existingParentLane = activeLanes.indexOf(parent);
      if (existingParentLane !== -1) {
        pendingEdges.push({ from: node, parent, lane: existingParentLane });
        return;
      }
      // Repeated merges from one branch name different commits on its
      // first-parent chain. Ride the lane an earlier merge opened down that
      // chain instead of opening a parallel lane for every merge. The edge
      // then passes the newer commits it shares that lane with. A branch's
      // own lane is never shared, so a merge of an older main commit cannot
      // look like a merge of main's tip. Reuse needs the parent among the
      // loaded rows, so loading more history can narrow lanes above it.
      const chainLane = findChainLane(activeLanes, parent, rowByHash, chainByHash);
      if (chainLane !== -1 && chainLane !== lane && mergeLanes[chainLane]) {
        laneHoldRows[chainLane] = Math.max(laneHoldRows[chainLane] ?? -1, rowByHash.get(parent)!);
        pendingEdges.push({ from: node, parent, lane: chainLane });
        return;
      }
      const parentLane = getFirstEmptyLane(activeLanes);
      activeLanes[parentLane] = parent;
      mergeLanes[parentLane] = true;
      maxLane = Math.max(maxLane, parentLane);
      pendingEdges.push({ from: node, parent, lane: parentLane });
    });

    while (activeLanes.length > 0 && activeLanes.at(-1) == null) activeLanes.pop();
    rowWidths.push(getGraphWidth(Math.max(incomingLaneCount - 1, lane, activeLanes.length - 1)));
  });

  const height = commits.length * rowHeight;
  const edges = pendingEdges.map(({ from, parent, lane }): CommitGraphEdge => {
    const target = nodeByHash.get(parent);
    // Missing parents continue to the boundary, including from the final row.
    const toRow = target?.row ?? commits.length;
    const toLane = target?.lane ?? lane;
    return {
      id: `${from.hash}:${parent}`,
      fromHash: from.hash,
      toHash: parent,
      fromRow: from.row,
      toRow,
      fromLane: from.lane,
      toLane,
      colorLane: lane,
      continues: !target,
      path: createEdgePath(from, lane, getLaneX(toLane), target?.y ?? height, rowHeight)
    };
  });

  return {
    width: getGraphWidth(maxLane),
    height,
    rowHeight,
    rowWidths,
    nodes,
    edges
  };
}

function createEdgePath(from: CommitGraphNode, lane: number, endX: number, endY: number, rowHeight: number): string {
  const trackX = getLaneX(lane);
  const bendHeight = rowHeight / 2;
  const controlOffset = bendHeight / 2;
  let path = `M ${from.x} ${from.y}`;

  // Change tracks between row centers so wide merges never run through a node
  // that is not on the track's own first-parent chain.
  if (from.x !== trackX) {
    path += ` C ${from.x} ${from.y + controlOffset}, ${trackX} ${from.y + controlOffset}, ${trackX} ${from.y + bendHeight}`;
  }
  if (trackX !== endX) {
    path += ` L ${trackX} ${endY - bendHeight}`;
    path += ` C ${trackX} ${endY - controlOffset}, ${endX} ${endY - controlOffset}, ${endX} ${endY}`;
  } else {
    path += ` L ${endX} ${endY}`;
  }
  return path;
}

// Splits the loaded rows into first-parent chains. Children precede parents, so the first child to reach a commit claims it. Two commits
// share a chain only when the older one is a first-parent ancestor of the newer.
function indexFirstParentChains(commits: readonly (GitCommitGraphRow | null)[]): {
  rowByHash: Map<string, number>;
  chainByHash: Map<string, number>;
} {
  const rowByHash = new Map<string, number>();
  commits.forEach((commit, row) => { if (commit) rowByHash.set(commit.hash, row); });
  const chainByHash = new Map<string, number>();
  let nextChain = 0;
  for (const commit of commits) {
    if (!commit) continue;
    let chain = chainByHash.get(commit.hash);
    if (chain === undefined) {
      chain = nextChain;
      nextChain += 1;
      chainByHash.set(commit.hash, chain);
    }
    const firstParent = commit.parents[0];
    if (firstParent !== undefined && rowByHash.has(firstParent) && !chainByHash.has(firstParent)) {
      chainByHash.set(firstParent, chain);
    }
  }
  return { rowByHash, chainByHash };
}

// Finds a lane whose next commit reaches the parent by first parents alone.
function findChainLane(
  activeLanes: Array<string | null>,
  parent: string,
  rowByHash: Map<string, number>,
  chainByHash: Map<string, number>
): number {
  const chain = chainByHash.get(parent);
  const parentRow = rowByHash.get(parent);
  if (chain === undefined || parentRow === undefined) return -1;
  return activeLanes.findIndex((hash) => (
    hash != null && chainByHash.get(hash) === chain && rowByHash.get(hash)! < parentRow
  ));
}

function getFirstEmptyLane(activeLanes: Array<string | null>): number {
  const lane = activeLanes.findIndex((value) => value == null);
  return lane === -1 ? activeLanes.length : lane;
}

function getGraphWidth(maxLane: number): number {
  return Math.max(COMMIT_GRAPH_MIN_WIDTH, COMMIT_GRAPH_PADDING_X * 2 + maxLane * COMMIT_GRAPH_LANE_WIDTH);
}

function getLaneX(lane: number): number {
  return COMMIT_GRAPH_PADDING_X + lane * COMMIT_GRAPH_LANE_WIDTH;
}
