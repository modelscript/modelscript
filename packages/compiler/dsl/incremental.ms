// SPDX-License-Identifier: AGPL-3.0-or-later
// Incremental CST Subtree Offset Shifting & Reuse Classification
import { CstNode, cstNodePtr } from "./linear-cst";

export struct IncrEdit {
  start: i32;
  oldEnd: i32;
  newEnd: i32;
}

export struct IncrStats {
  totalTop: i32;
  reusedTop: i32;
  reparsedTop: i32;
  shiftedNodes: i32;
}

export function cstShiftOffsets(arenaPtr: usize, nodeId: i32, delta: i32, depth: i32): i32 {
  if (arenaPtr == 0 || nodeId < 0 || depth > 1024) return 0;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (n.start >= 0) n.start += delta;
  if (n.end >= 0) n.end += delta;
  let count: i32 = 1;
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    count += cstShiftOffsets(arenaPtr, ch, delta, depth + 1);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return count;
}

function classifyTopSubtree(
  arenaPtr: usize,
  nodeId: i32,
  editStart: i32,
  oldEnd: i32,
  delta: i32,
  stats: IncrStats,
  depth: i32
): void {
  if (nodeId < 0 || depth > 1024) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  // Unwrap top-level container/repeat wrappers (`program`, `repeat(top_decl)`)
  if (n.kind == 100 || (n.firstChild >= 0 && changetype<CstNode>(cstNodePtr(arenaPtr, n.firstChild)).kind == n.kind)) {
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      classifyTopSubtree(arenaPtr, ch, editStart, oldEnd, delta, stats, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
    return;
  }
  if (n.kind == 0 || n.end <= n.start) return; // skip EOF/empty wrappers

  stats.totalTop += 1;
  if (n.end <= editStart) {
    stats.reusedTop += 1;
  } else if (n.start >= oldEnd) {
    stats.reusedTop += 1;
    if (delta != 0) {
      stats.shiftedNodes += cstShiftOffsets(arenaPtr, nodeId, delta, 0);
    }
  } else {
    stats.reparsedTop += 1;
  }
}

export function cstIncrementalReuse(
  arenaPtr: usize,
  rootId: i32,
  editStart: i32,
  oldEnd: i32,
  newEnd: i32,
  statsPtr: usize
): i32 {
  let stats: IncrStats = changetype<IncrStats>(statsPtr);
  stats.totalTop = 0;
  stats.reusedTop = 0;
  stats.reparsedTop = 0;
  stats.shiftedNodes = 0;
  if (arenaPtr == 0 || rootId < 0) return 0;

  let delta: i32 = newEnd - oldEnd;
  let root: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, rootId));
  let ch: i32 = root.firstChild;
  if (ch < 0) return 0;

  while (ch >= 0) {
    classifyTopSubtree(arenaPtr, ch, editStart, oldEnd, delta, stats, 0);
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return stats.reusedTop;
}
