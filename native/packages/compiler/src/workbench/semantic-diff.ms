// SPDX-License-Identifier: AGPL-3.0-or-later
// Structural CST diff over two native linear-memory CstArenas.
// Zero generics, Stage-0 safe, strictly `unsafe`-audited.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena, CstNode } from "../parse/cst";

export class DiffStats {
  added: i32;
  removed: i32;
  modified: i32;
}

function sdiffWalk(
  arenaA: CstArena,
  absA: i32*,
  idA: i32,
  arenaB: CstArena,
  absB: i32*,
  idB: i32,
  stats: DiffStats,
  depth: i32
): void {
  if (depth > 64) return;
  if (idA < 0 && idB < 0) return;
  if (idA < 0) {
    stats.added += 1;
    return;
  }
  if (idB < 0) {
    stats.removed += 1;
    return;
  }

  unsafe {
    let na = arenaA.nodePtr(idA) as CstNode;
    let nb = arenaB.nodePtr(idB) as CstNode;
    if ((na.kind as i32) != (nb.kind as i32)) {
      stats.modified += 1;
      return;
    }

    let ca: i32 = na.firstChild;
    let cb: i32 = nb.firstChild;
    if (ca < 0 && cb < 0) {
      let lenA: i32 = na.byteLen;
      let lenB: i32 = nb.byteLen;
      if (lenA < 0) lenA = 0;
      if (lenB < 0) lenB = 0;
      if (lenA != lenB) {
        stats.modified += 1;
        return;
      }
      if (lenA > 0) {
        let sA: i32 = absA[idA];
        let sB: i32 = absB[idB];
        if (sA < 0 || sB < 0) {
          stats.modified += 1;
          return;
        }
        if (
          !bytesSliceEqual(
            arenaA.srcPtr + (sA as usize),
            lenA as usize,
            arenaB.srcPtr + (sB as usize),
            lenB as usize
          )
        ) {
          stats.modified += 1;
        }
      }
      return;
    }

    while (ca >= 0 && cb >= 0) {
      sdiffWalk(arenaA, absA, ca, arenaB, absB, cb, stats, depth + 1);
      ca = (arenaA.nodePtr(ca) as CstNode).nextSibling;
      cb = (arenaB.nodePtr(cb) as CstNode).nextSibling;
    }
    while (cb >= 0) {
      stats.added += 1;
      cb = (arenaB.nodePtr(cb) as CstNode).nextSibling;
    }
    while (ca >= 0) {
      stats.removed += 1;
      ca = (arenaA.nodePtr(ca) as CstNode).nextSibling;
    }
  }
}

export function cstDiff(
  arenaA: CstArena,
  idA: i32,
  arenaB: CstArena,
  idB: i32,
  stats: DiffStats
): void {
  stats.added = 0;
  stats.removed = 0;
  stats.modified = 0;
  if (idA < 0 && idB < 0) return;
  unsafe {
    let capA: i32 = arenaA.nodeCount if arenaA.nodeCount > 0 else 1;
    let capB: i32 = arenaB.nodeCount if arenaB.nodeCount > 0 else 1;
    let absA = alloc((capA as usize) * 4usize) as i32*;
    let absB = alloc((capB as usize) * 4usize) as i32*;
    if (idA >= 0) arenaA.fillAbsStarts(idA, absA);
    if (idB >= 0) arenaB.fillAbsStarts(idB, absB);
    sdiffWalk(arenaA, absA, idA, arenaB, absB, idB, stats, 0);
  }
}

export function cstDiffEmitJson(stats: DiffStats, outBuf: ByteBuffer): i32 {
  let startLen: isize = outBuf.len;
  let isEq: bool = stats.added == 0 && stats.removed == 0 && stats.modified == 0;
  unsafe {
    outBuf.writeString("{\"equal\":" as u8*);
    outBuf.writeString(("true" if isEq else "false") as u8*);
    outBuf.writeString(",\"added\":" as u8*);
    outBuf.writeDecimalI32(stats.added);
    outBuf.writeString(",\"removed\":" as u8*);
    outBuf.writeDecimalI32(stats.removed);
    outBuf.writeString(",\"modified\":" as u8*);
    outBuf.writeDecimalI32(stats.modified);
    outBuf.writeByte(125);
  }
  return (outBuf.len - startLen) as i32;
}
