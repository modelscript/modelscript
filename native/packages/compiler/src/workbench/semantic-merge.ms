// SPDX-License-Identifier: AGPL-3.0-or-later
// Structural 3-Way Semantic CST Merge over native linear-memory CstArenas.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena, CstNode } from "../parse/cst";

export class MergeStats {
  tookBase: i32;
  tookOurs: i32;
  tookTheirs: i32;
  conflicts: i32;
}

function smergeCollectUnits(
  arena: CstArena,
  absStarts: i32*,
  nodeId: i32,
  outIds: i32*,
  countPtr: i32*,
  maxUnits: i32,
  depth: i32
): void {
  unsafe {
    if (nodeId < 0 || nodeId >= arena.nodeCount || depth > 256 || countPtr[0] >= maxUnits) return;
    let n = arena.nodePtr(nodeId) as CstNode;
    let kind: i32 = n.kind as i32;
    let fc: i32 = n.firstChild;
    if (
      kind == 100 ||
      (fc >= 0 && ((arena.nodePtr(fc) as CstNode).kind as i32) == kind)
    ) {
      let ch: i32 = fc;
      while (ch >= 0 && ch < arena.nodeCount) {
        smergeCollectUnits(arena, absStarts, ch, outIds, countPtr, maxUnits, depth + 1);
        ch = (arena.nodePtr(ch) as CstNode).nextSibling;
      }
      return;
    }
    if (kind == 0 || n.byteLen <= 0 || absStarts[nodeId] < 0) return;
    let idx: i32 = countPtr[0];
    outIds[idx] = nodeId;
    countPtr[0] = idx + 1;
  }
}

function smergeSpanEq(
  arenaA: CstArena,
  absA: i32*,
  idA: i32,
  arenaB: CstArena,
  absB: i32*,
  idB: i32
): bool {
  unsafe {
    let na = arenaA.nodePtr(idA) as CstNode;
    let nb = arenaB.nodePtr(idB) as CstNode;
    let lenA: i32 = na.byteLen;
    let lenB: i32 = nb.byteLen;
    if (lenA != lenB) return false;
    if (lenA <= 0) return true;
    let sA: i32 = absA[idA];
    let sB: i32 = absB[idB];
    if (sA < 0 || sB < 0) return false;
    return bytesSliceEqual(
      arenaA.srcPtr + (sA as usize),
      lenA as usize,
      arenaB.srcPtr + (sB as usize),
      lenB as usize
    );
  }
}

function smergeEmitUnit(
  arena: CstArena,
  absStarts: i32*,
  nodeId: i32,
  outBuf: ByteBuffer
): void {
  unsafe {
    let n = arena.nodePtr(nodeId) as CstNode;
    let len: i32 = n.byteLen;
    let s: i32 = absStarts[nodeId];
    if (s >= 0 && len > 0 && s + len <= arena.srcLen) {
      outBuf.writeBytes((arena.srcPtr + (s as usize)) as u8*, len as isize);
    }
    outBuf.writeByte(10);
  }
}

export function cstMerge3Way(
  baseArena: CstArena,
  baseRoot: i32,
  oursArena: CstArena,
  oursRoot: i32,
  theirsArena: CstArena,
  theirsRoot: i32,
  outBuf: ByteBuffer,
  stats: MergeStats
): i32 {
  let startLen: isize = outBuf.len;
  stats.tookBase = 0;
  stats.tookOurs = 0;
  stats.tookTheirs = 0;
  stats.conflicts = 0;

  let maxUnits: i32 = 512;
  unsafe {
    let bAbs = alloc(((baseArena.nodeCount if baseArena.nodeCount > 0 else 1) as usize) * 4usize) as i32*;
    let oAbs = alloc(((oursArena.nodeCount if oursArena.nodeCount > 0 else 1) as usize) * 4usize) as i32*;
    let tAbs = alloc(((theirsArena.nodeCount if theirsArena.nodeCount > 0 else 1) as usize) * 4usize) as i32*;
    if (baseRoot >= 0) baseArena.fillAbsStarts(baseRoot, bAbs);
    if (oursRoot >= 0) oursArena.fillAbsStarts(oursRoot, oAbs);
    if (theirsRoot >= 0) theirsArena.fillAbsStarts(theirsRoot, tAbs);

    let bIds = alloc((maxUnits as usize) * 4usize) as i32*;
    let oIds = alloc((maxUnits as usize) * 4usize) as i32*;
    let tIds = alloc((maxUnits as usize) * 4usize) as i32*;
    let counts = alloc(12usize) as i32*;
    let bCnt: i32* = counts;
    let oCnt: i32* = ((counts as usize) + 4usize) as i32*;
    let tCnt: i32* = ((counts as usize) + 8usize) as i32*;
    bCnt[0] = 0;
    oCnt[0] = 0;
    tCnt[0] = 0;

    if (baseRoot >= 0 && baseRoot < baseArena.nodeCount) {
      let chB: i32 = (baseArena.nodePtr(baseRoot) as CstNode).firstChild;
      while (chB >= 0 && chB < baseArena.nodeCount) {
        smergeCollectUnits(baseArena, bAbs, chB, bIds, bCnt, maxUnits, 0);
        chB = (baseArena.nodePtr(chB) as CstNode).nextSibling;
      }
    }
    if (oursRoot >= 0 && oursRoot < oursArena.nodeCount) {
      let chO: i32 = (oursArena.nodePtr(oursRoot) as CstNode).firstChild;
      while (chO >= 0 && chO < oursArena.nodeCount) {
        smergeCollectUnits(oursArena, oAbs, chO, oIds, oCnt, maxUnits, 0);
        chO = (oursArena.nodePtr(chO) as CstNode).nextSibling;
      }
    }
    if (theirsRoot >= 0 && theirsRoot < theirsArena.nodeCount) {
      let chT: i32 = (theirsArena.nodePtr(theirsRoot) as CstNode).firstChild;
      while (chT >= 0 && chT < theirsArena.nodeCount) {
        smergeCollectUnits(theirsArena, tAbs, chT, tIds, tCnt, maxUnits, 0);
        chT = (theirsArena.nodePtr(chT) as CstNode).nextSibling;
      }
    }

    let n: i32 = bCnt[0];
    if (oCnt[0] > n) n = oCnt[0];
    if (tCnt[0] > n) n = tCnt[0];

    for (let i: i32 = 0; i < n; i += 1) {
      let hasB: bool = i < bCnt[0];
      let hasO: bool = i < oCnt[0];
      let hasT: bool = i < tCnt[0];

      if (hasB && hasO && hasT) {
        let oEqB: bool = smergeSpanEq(oursArena, oAbs, oIds[i], baseArena, bAbs, bIds[i]);
        let tEqB: bool = smergeSpanEq(theirsArena, tAbs, tIds[i], baseArena, bAbs, bIds[i]);
        let oEqT: bool = smergeSpanEq(oursArena, oAbs, oIds[i], theirsArena, tAbs, tIds[i]);
        if (oEqB && tEqB) {
          smergeEmitUnit(baseArena, bAbs, bIds[i], outBuf);
          stats.tookBase += 1;
        } else if (!oEqB && tEqB) {
          smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
          stats.tookOurs += 1;
        } else if (oEqB && !tEqB) {
          smergeEmitUnit(theirsArena, tAbs, tIds[i], outBuf);
          stats.tookTheirs += 1;
        } else if (oEqT) {
          smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
          stats.tookOurs += 1;
        } else {
          outBuf.writeString("<<<<<<< ours\n" as u8*);
          smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
          outBuf.writeString("=======\n" as u8*);
          smergeEmitUnit(theirsArena, tAbs, tIds[i], outBuf);
          outBuf.writeString(">>>>>>> theirs\n" as u8*);
          stats.conflicts += 1;
        }
      } else if (hasO && !hasT) {
        smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
        stats.tookOurs += 1;
      } else if (hasT && !hasO) {
        smergeEmitUnit(theirsArena, tAbs, tIds[i], outBuf);
        stats.tookTheirs += 1;
      } else if (hasO && hasT) {
        if (smergeSpanEq(oursArena, oAbs, oIds[i], theirsArena, tAbs, tIds[i])) {
          smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
          stats.tookOurs += 1;
        } else {
          outBuf.writeString("<<<<<<< ours\n" as u8*);
          smergeEmitUnit(oursArena, oAbs, oIds[i], outBuf);
          outBuf.writeString("=======\n" as u8*);
          smergeEmitUnit(theirsArena, tAbs, tIds[i], outBuf);
          outBuf.writeString(">>>>>>> theirs\n" as u8*);
          stats.conflicts += 1;
        }
      }
    }
  }
  return (outBuf.len - startLen) as i32;
}
