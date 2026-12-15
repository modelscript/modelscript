// SPDX-License-Identifier: AGPL-3.0-or-later
// DAG Graph-Structured Stack (GSS) for GLR parser frontier sharing & ambiguity merging.
import { alloc } from "../stage0/arena";

export struct GssEdge {
  parent: usize;
  cstNodeId: i32;
  next: usize;
}

export struct GssNode {
  state: i32;
  firstEdge: usize;
  nextFrontier: usize;
}

export function gssNewNode(state: i32): usize {
  let p: usize = alloc(sizeof(GssNode));
  let n: GssNode = changetype<GssNode>(p);
  n.state = state;
  n.firstEdge = 0;
  n.nextFrontier = 0;
  return p;
}

// Add directed edge node -> parent carrying cstNodeId, deduplicating identical (parent, cstNodeId).
export function gssAddEdge(nodePtr: usize, parentPtr: usize, cstNodeId: i32): bool {
  if (nodePtr == 0) return false;
  let n: GssNode = changetype<GssNode>(nodePtr);
  let cur: usize = n.firstEdge;
  while (cur != 0) {
    let e: GssEdge = changetype<GssEdge>(cur);
    if (e.parent == parentPtr && e.cstNodeId == cstNodeId) return false;
    cur = e.next;
  }
  let ep: usize = alloc(sizeof(GssEdge));
  let ne: GssEdge = changetype<GssEdge>(ep);
  ne.parent = parentPtr;
  ne.cstNodeId = cstNodeId;
  ne.next = n.firstEdge;
  n.firstEdge = ep;
  return true;
}

// Lookup or allocate a GssNode for `state` in the frontier linked list anchored at `frontierHeadSlot` (ptr<usize>).
export function gssFindOrCreate(frontierHeadSlot: usize, state: i32): usize {
  let slot: ptr<usize> = frontierHeadSlot as ptr<usize>;
  let cur: usize = slot[0];
  while (cur != 0) {
    let n: GssNode = changetype<GssNode>(cur);
    if (n.state == state) return cur;
    cur = n.nextFrontier;
  }
  let nn: usize = gssNewNode(state);
  changetype<GssNode>(nn).nextFrontier = slot[0];
  slot[0] = nn;
  return nn;
}

function walkPathsRec(
  curPtr: usize,
  rem: i32,
  depth: i32,
  steps: i32,
  tmpIds: ptr<i32>,
  outParents: ptr<usize>,
  outNodes: ptr<i32>,
  maxPaths: i32,
  countPtr: ptr<i32>
): void {
  if (countPtr[0] >= maxPaths) return;
  if (rem == 0) {
    let idx: i32 = countPtr[0];
    outParents[idx] = curPtr;
    if (outNodes != (0 as ptr<i32>)) {
      for (let k: i32 = 0; k < steps; k++) {
        outNodes[idx * steps + k] = tmpIds[steps - 1 - k];
      }
    }
    countPtr[0] = idx + 1;
    return;
  }
  if (curPtr == 0) return;
  let n: GssNode = changetype<GssNode>(curPtr);
  let ep: usize = n.firstEdge;
  while (ep != 0) {
    let e: GssEdge = changetype<GssEdge>(ep);
    tmpIds[depth] = e.cstNodeId;
    walkPathsRec(e.parent, rem - 1, depth + 1, steps, tmpIds, outParents, outNodes, maxPaths, countPtr);
    if (countPtr[0] >= maxPaths) return;
    ep = e.next;
  }
}

// Enumerate all distinct `steps`-edge ancestor paths starting from `nodePtr`.
// Returns path count (capped at maxPaths), storing each landing node in outParents[p]
// and its bottom-up CST node sequence in outNodes[p * steps .. p * steps + steps - 1].
export function gssWalkPaths(
  nodePtr: usize,
  steps: i32,
  outParents: ptr<usize>,
  outNodes: ptr<i32>,
  maxPaths: i32
): i32 {
  if (nodePtr == 0 || maxPaths <= 0) return 0;
  if (steps <= 0) {
    outParents[0] = nodePtr;
    return 1;
  }
  let tmpBytes: i32 = steps * 4;
  if (tmpBytes < 16) tmpBytes = 16;
  let tmpIds: ptr<i32> = alloc(tmpBytes) as ptr<i32>;
  let countPtr: ptr<i32> = alloc(8) as ptr<i32>;
  countPtr[0] = 0;
  walkPathsRec(nodePtr, steps, 0, steps, tmpIds, outParents, outNodes, maxPaths, countPtr);
  return countPtr[0];
}
