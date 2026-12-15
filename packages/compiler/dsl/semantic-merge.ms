// SPDX-License-Identifier: AGPL-3.0-or-later
// Structural 3-Way Semantic CST Merge ported from packages/dsl/src/tools/semantic-merge.ts
import { alloc } from "../stage0/arena";
import { Buf, bufByte, bufBytes, bufLen, bufStr } from "../src/buf";
import { CstArena, CstNode, cstNodePtr } from "./linear-cst";

export struct MergeStats {
  tookBase: i32;
  tookOurs: i32;
  tookTheirs: i32;
  conflicts: i32;
}

function collectDeclUnits(
  arenaPtr: usize,
  nodeId: i32,
  outIds: ptr<i32>,
  countPtr: ptr<i32>,
  maxUnits: i32,
  depth: i32
): void {
  if (nodeId < 0 || depth > 1024 || countPtr[0] >= maxUnits) return;
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (
    n.kind == 100 ||
    (n.firstChild >= 0 && changetype<CstNode>(cstNodePtr(arenaPtr, n.firstChild)).kind == n.kind)
  ) {
    let ch: i32 = n.firstChild;
    while (ch >= 0) {
      collectDeclUnits(arenaPtr, ch, outIds, countPtr, maxUnits, depth + 1);
      ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
    }
    return;
  }
  if (n.kind == 0 || n.end <= n.start) return;
  let curIdx: i32 = countPtr[0];
  outIds[curIdx] = nodeId;
  countPtr[0] = curIdx + 1;
}

function spanTextEq(arenaA: usize, idA: i32, arenaB: usize, idB: i32): bool {
  let na: CstNode = changetype<CstNode>(cstNodePtr(arenaA, idA));
  let nb: CstNode = changetype<CstNode>(cstNodePtr(arenaB, idB));
  let lenA: i32 = na.end - na.start;
  let lenB: i32 = nb.end - nb.start;
  if (lenA != lenB) return false;
  let srcA: usize = changetype<CstArena>(arenaA).srcPtr;
  let srcB: usize = changetype<CstArena>(arenaB).srcPtr;
  for (let i: i32 = 0; i < lenA; i++) {
    if (load<u8>(srcA + ((na.start + i) as usize)) != load<u8>(srcB + ((nb.start + i) as usize))) {
      return false;
    }
  }
  return true;
}

function emitNodeSpan(arenaPtr: usize, nodeId: i32, outBuf: usize): void {
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  let src: usize = changetype<CstArena>(arenaPtr).srcPtr;
  let len: i32 = n.end - n.start;
  if (len > 0) bufBytes(outBuf, (src + (n.start as usize)) as ptr<u8>, len);
  bufByte(outBuf, 10);
}

export function cstMerge3Way(
  baseArena: usize,
  baseRoot: i32,
  oursArena: usize,
  oursRoot: i32,
  theirsArena: usize,
  theirsRoot: i32,
  outBuf: usize,
  statsPtr: usize
): i32 {
  let stats: MergeStats = changetype<MergeStats>(statsPtr);
  stats.tookBase = 0;
  stats.tookOurs = 0;
  stats.tookTheirs = 0;
  stats.conflicts = 0;

  let maxUnits: i32 = 512;
  let bIds: ptr<i32> = alloc(maxUnits * 4) as ptr<i32>;
  let oIds: ptr<i32> = alloc(maxUnits * 4) as ptr<i32>;
  let tIds: ptr<i32> = alloc(maxUnits * 4) as ptr<i32>;
  let bCnt: ptr<i32> = alloc(4) as ptr<i32>;
  let oCnt: ptr<i32> = alloc(4) as ptr<i32>;
  let tCnt: ptr<i32> = alloc(4) as ptr<i32>;

  let rb: CstNode = changetype<CstNode>(cstNodePtr(baseArena, baseRoot));
  let chB: i32 = rb.firstChild;
  while (chB >= 0) { collectDeclUnits(baseArena, chB, bIds, bCnt, maxUnits, 0); chB = changetype<CstNode>(cstNodePtr(baseArena, chB)).nextSibling; }
  let ro: CstNode = changetype<CstNode>(cstNodePtr(oursArena, oursRoot));
  let chO: i32 = ro.firstChild;
  while (chO >= 0) { collectDeclUnits(oursArena, chO, oIds, oCnt, maxUnits, 0); chO = changetype<CstNode>(cstNodePtr(oursArena, chO)).nextSibling; }
  let rt: CstNode = changetype<CstNode>(cstNodePtr(theirsArena, theirsRoot));
  let chT: i32 = rt.firstChild;
  while (chT >= 0) { collectDeclUnits(theirsArena, chT, tIds, tCnt, maxUnits, 0); chT = changetype<CstNode>(cstNodePtr(theirsArena, chT)).nextSibling; }

  let n: i32 = bCnt[0];
  if (oCnt[0] > n) n = oCnt[0];
  if (tCnt[0] > n) n = tCnt[0];

  for (let i: i32 = 0; i < n; i++) {
    let hasB: bool = i < bCnt[0];
    let hasO: bool = i < oCnt[0];
    let hasT: bool = i < tCnt[0];

    if (hasB && hasO && hasT) {
      let oEqB: bool = spanTextEq(oursArena, oIds[i], baseArena, bIds[i]);
      let tEqB: bool = spanTextEq(theirsArena, tIds[i], baseArena, bIds[i]);
      let oEqT: bool = spanTextEq(oursArena, oIds[i], theirsArena, tIds[i]);
      if (oEqB && tEqB) {
        emitNodeSpan(baseArena, bIds[i], outBuf);
        stats.tookBase += 1;
      } else if (!oEqB && tEqB) {
        emitNodeSpan(oursArena, oIds[i], outBuf);
        stats.tookOurs += 1;
      } else if (oEqB && !tEqB) {
        emitNodeSpan(theirsArena, tIds[i], outBuf);
        stats.tookTheirs += 1;
      } else if (oEqT) {
        emitNodeSpan(oursArena, oIds[i], outBuf);
        stats.tookOurs += 1;
      } else {
        bufStr(outBuf, "<<<<<<< ours\n");
        emitNodeSpan(oursArena, oIds[i], outBuf);
        bufStr(outBuf, "=======\n");
        emitNodeSpan(theirsArena, tIds[i], outBuf);
        bufStr(outBuf, ">>>>>>> theirs\n");
        stats.conflicts += 1;
      }
    } else if (hasO && !hasT) {
      emitNodeSpan(oursArena, oIds[i], outBuf);
      stats.tookOurs += 1;
    } else if (hasT && !hasO) {
      emitNodeSpan(theirsArena, tIds[i], outBuf);
      stats.tookTheirs += 1;
    } else if (hasO && hasT) {
      if (spanTextEq(oursArena, oIds[i], theirsArena, tIds[i])) {
        emitNodeSpan(oursArena, oIds[i], outBuf);
        stats.tookOurs += 1;
      } else {
        bufStr(outBuf, "<<<<<<< ours\n");
        emitNodeSpan(oursArena, oIds[i], outBuf);
        bufStr(outBuf, "=======\n");
        emitNodeSpan(theirsArena, tIds[i], outBuf);
        bufStr(outBuf, ">>>>>>> theirs\n");
        stats.conflicts += 1;
      }
    }
  }
  return bufLen(outBuf);
}
