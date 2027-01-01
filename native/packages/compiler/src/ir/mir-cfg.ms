// SPDX-License-Identifier: AGPL-3.0-or-later
// Iterative CFG (RPO + deduplicated predecessors), Cooper-Harvey-Kennedy
// Dominator Tree, and natural loop detection for MirFunc.
// Ported and generalized from packages/compiler/src/ir/ssa-ir.ms to support
// TERM_JMP, TERM_BR, and TERM_SWITCH without duplicate predecessor edges.
import { alloc, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, mirNextCap } from "./mir";
import { TERM_BR, TERM_JMP, TERM_SWITCH } from "./mir-types";

let gCfgOwnerFn: MirFunc? = null;
let gCfgBlkCap: i32 = 0;
let gCfgPredCap: i32 = 0;
let gCfgRpo: i32* = 0 as i32*;
let gCfgRpoPos: i32* = 0 as i32*;
let gCfgPredStart: i32* = 0 as i32*;
let gCfgPredCount: i32* = 0 as i32*;
let gCfgIdom: i32* = 0 as i32*;
let gCfgDomTin: i32* = 0 as i32*;
let gCfgDomTout: i32* = 0 as i32*;
let gCfgLoopDepth: i32* = 0 as i32*;
let gCfgLoopHeader: i32* = 0 as i32*;
let gCfgPreds: i32* = 0 as i32*;

function bindSharedCfgBlk(fn: MirFunc, n: i32): void {
  let prev = gCfgOwnerFn;
  if (prev != null && prev != fn) {
    prev.cfgDirty = 1;
    prev.rpoCount = 0;
  }
  if (n > gCfgBlkCap) {
    let nc = mirNextCap(gCfgBlkCap, n, 64);
    unsafe { gCfgRpo = alloc((nc as usize) * 4) as i32*;
    gCfgRpoPos = alloc((nc as usize) * 4) as i32*;
    gCfgPredStart = alloc((nc as usize) * 4) as i32*;
    gCfgPredCount = alloc((nc as usize) * 4) as i32*;
    gCfgIdom = alloc((nc as usize) * 4) as i32*;
    gCfgDomTin = alloc((nc as usize) * 4) as i32*;
    gCfgDomTout = alloc((nc as usize) * 4) as i32*;
    gCfgLoopDepth = alloc((nc as usize) * 4) as i32*;
    gCfgLoopHeader = alloc((nc as usize) * 4) as i32*; }
    gCfgBlkCap = nc;
  }
  fn.rpo = gCfgRpo;
  fn.rpoPos = gCfgRpoPos;
  fn.rpoCap = gCfgBlkCap;
  fn.blkPredStart = gCfgPredStart;
  fn.blkPredCount = gCfgPredCount;
  fn.blkIdom = gCfgIdom;
  fn.blkLoopDepth = gCfgLoopDepth;
  fn.blkLoopHeader = gCfgLoopHeader;
  gCfgOwnerFn = fn;
}

function bindSharedCfgPreds(fn: MirFunc, totalPreds: i32): void {
  if (totalPreds > gCfgPredCap) {
    let nc = mirNextCap(gCfgPredCap, totalPreds, 128);
    unsafe { gCfgPreds = alloc((nc as usize) * 4) as i32*; }
    gCfgPredCap = nc;
  }
  fn.preds = gCfgPreds;
  fn.predCap = gCfgPredCap;
}

// Collect unique valid successors of block bId into outBuf (caller ensures cap >= 2 + switchCount).
export function mirBlockUniqueSuccs(fn: MirFunc, bId: i32, outBuf: i32*): i32 {
  let n = fn.blkCount;
  unsafe { let term = fn.blkTermOp[bId];
  let count = 0;
  if (term == TERM_JMP) {
    let s0 = fn.blkSucc0[bId];
    if (s0 >= 0 && s0 < n) {
      outBuf[0] = s0;
      count = 1;
    }
  } else if (term == TERM_BR) {
    let s0 = fn.blkSucc0[bId];
    if (s0 >= 0 && s0 < n) {
      outBuf[count] = s0;
      count += 1;
    }
    let s1 = fn.blkSucc1[bId];
    if (s1 >= 0 && s1 < n && s1 != s0) {
      outBuf[count] = s1;
      count += 1;
    }
  } else if (term == TERM_SWITCH) {
    let defBlk = fn.blkSucc0[bId];
    if (defBlk >= 0 && defBlk < n) {
      outBuf[count] = defBlk;
      count += 1;
    }
    let ss = fn.blkSwitchStart[bId];
    let sc = fn.blkSwitchCount[bId];
    for (let i = 0; i < sc; i += 1) {
      let tgt = fn.switchTargets[ss + i];
      if (tgt >= 0 && tgt < n) {
        let dup = false;
        for (let j = 0; j < count; j += 1) {
          if (outBuf[j] == tgt) {
            dup = true;
            break;
          }
        }
        if (!dup) {
          outBuf[count] = tgt;
          count += 1;
        }
      }
    }
  }
  return count; }
}

export function mirComputeRpoAndPreds(fn: MirFunc): void {
  let n = fn.blkCount;
  if (n <= 0) {
    fn.rpoCount = 0;
    return;
  }
  bindSharedCfgBlk(fn, n);

  let scMark = scratchMark();
  let maxSuccCap = 2 + fn.switchCount;
  unsafe { let succBuf = scratchAlloc((maxSuccCap as usize) * 4) as i32*;
  let visited = scratchAlloc((n as usize) * 4) as i32*;
  let postOrder = scratchAlloc((n as usize) * 4) as i32*;
  let stackCap = n * 2 + 4;
  let stackBlk = scratchAlloc((stackCap as usize) * 4) as i32*;
  let stackState = scratchAlloc((stackCap as usize) * 4) as i32*;

  for (let i = 0; i < n; i += 1) {
    visited[i] = 0;
    fn.rpoPos[i] = -1;
    fn.blkPredCount[i] = 0;
    fn.blkPredStart[i] = 0;
  }

  let sp = 0;
  let poCount = 0;
  stackBlk[0] = 0;
  stackState[0] = 0;
  sp = 1;

  while (sp > 0) {
    let top = sp - 1;
    let bId = stackBlk[top];
    let st = stackState[top];
    if (st == 0) {
      if (visited[bId] != 0) {
        sp -= 1;
        continue;
      }
      visited[bId] = 1;
      stackState[top] = 1;
      let sc = mirBlockUniqueSuccs(fn, bId, succBuf);
      // Push in reverse so succ0 is explored first.
      let si = sc - 1;
      while (si >= 0) {
        let tgt = succBuf[si];
        if (visited[tgt] == 0) {
          if (sp >= stackCap) {
            let ncap = stackCap * 2;
            let nb = scratchAlloc((ncap as usize) * 4) as i32*;
            let ns = scratchAlloc((ncap as usize) * 4) as i32*;
            for (let k = 0; k < sp; k += 1) {
              nb[k] = stackBlk[k];
              ns[k] = stackState[k];
            }
            stackBlk = nb;
            stackState = ns;
            stackCap = ncap;
          }
          stackBlk[sp] = tgt;
          stackState[sp] = 0;
          sp += 1;
        }
        si -= 1;
      }
    } else {
      sp -= 1;
      postOrder[poCount] = bId;
      poCount += 1;
    }
  }

  fn.rpoCount = poCount;
  for (let i = 0; i < poCount; i += 1) {
    let bId = postOrder[poCount - 1 - i];
    fn.rpo[i] = bId;
    fn.rpoPos[bId] = i;
  }

  let totalPreds = 0;
  for (let ri = 0; ri < poCount; ri += 1) {
    let bId = fn.rpo[ri];
    let sc = mirBlockUniqueSuccs(fn, bId, succBuf);
    for (let si = 0; si < sc; si += 1) {
      let tgt = succBuf[si];
      if (fn.rpoPos[tgt] >= 0) {
        fn.blkPredCount[tgt] += 1;
        totalPreds += 1;
      }
    }
  }

  bindSharedCfgPreds(fn, totalPreds);
  fn.predCount = totalPreds;

  let writeCursor = scratchAlloc((n as usize) * 4) as i32*;
  let curOff = 0;
  for (let i = 0; i < n; i += 1) {
    fn.blkPredStart[i] = curOff;
    writeCursor[i] = curOff;
    curOff += fn.blkPredCount[i];
  }

  for (let ri = 0; ri < poCount; ri += 1) {
    let bId = fn.rpo[ri];
    let sc = mirBlockUniqueSuccs(fn, bId, succBuf);
    for (let si = 0; si < sc; si += 1) {
      let tgt = succBuf[si];
      if (fn.rpoPos[tgt] >= 0) {
        let pos = writeCursor[tgt];
        fn.preds[pos] = bId;
        writeCursor[tgt] = pos + 1;
      }
    }
  } }
  scratchReset(scMark);
}

function intersectDom(fn: MirFunc, b1: i32, b2: i32): i32 {
  let f1 = b1;
  let f2 = b2;
  let steps = 0;
  let limit = fn.blkCount * 4 + 16;
  while (f1 != f2 && steps < limit) {
    steps += 1;
    unsafe { while (fn.rpoPos[f1] > fn.rpoPos[f2]) {
      f1 = fn.blkIdom[f1];
      if (f1 < 0) return 0;
    }
    while (fn.rpoPos[f2] > fn.rpoPos[f1]) {
      f2 = fn.blkIdom[f2];
      if (f2 < 0) return 0;
    } }
  }
  return f1;
}

export function mirComputeDomTree(fn: MirFunc): void {
  let n = fn.blkCount;
  if (n <= 0 || fn.rpoCount <= 0) return;

  for (let i = 0; i < n; i += 1) {
    unsafe { fn.blkIdom[i] = -1; }
  }
  unsafe { fn.blkIdom[0] = 0; }

  let changed = true;
  let iters = 0;
  while (changed && iters < 64) {
    changed = false;
    iters += 1;
    for (let ri = 1; ri < fn.rpoCount; ri += 1) {
      unsafe { let bId = fn.rpo[ri];
      let newIdom = -1;
      let ps = fn.blkPredStart[bId];
      let pc = fn.blkPredCount[bId];
      for (let pi = 0; pi < pc; pi += 1) {
        let p = fn.preds[ps + pi];
        if (fn.blkIdom[p] >= 0) {
          if (newIdom < 0) newIdom = p;
          else newIdom = intersectDom(fn, p, newIdom);
        }
      }
      if (newIdom >= 0 && fn.blkIdom[bId] != newIdom) {
        fn.blkIdom[bId] = newIdom;
        changed = true;
      } }
    }
  }

  if (fn == gCfgOwnerFn) {
    let scMark = scratchMark();
    unsafe {
      let domHead = scratchAlloc((n as usize) * 4) as i32*;
      let domNext = scratchAlloc((n as usize) * 4) as i32*;
      let stkNode = scratchAlloc((n as usize) * 4) as i32*;
      let stkChild = scratchAlloc((n as usize) * 4) as i32*;
      for (let i = 0; i < n; i += 1) {
        gCfgDomTin[i] = 0;
        gCfgDomTout[i] = 0;
        domHead[i] = -1;
        domNext[i] = -1;
      }
      for (let ri = fn.rpoCount - 1; ri >= 1; ri -= 1) {
        let bId = fn.rpo[ri];
        let p = fn.blkIdom[bId];
        if (p >= 0 && p != bId) {
          domNext[bId] = domHead[p];
          domHead[p] = bId;
        }
      }
      let timer = 1;
      gCfgDomTin[0] = 1;
      stkNode[0] = 0;
      stkChild[0] = domHead[0];
      let sp = 1;
      while (sp > 0) {
        let top = sp - 1;
        let ch = stkChild[top];
        if (ch >= 0) {
          stkChild[top] = domNext[ch];
          timer += 1;
          gCfgDomTin[ch] = timer;
          stkNode[sp] = ch;
          stkChild[sp] = domHead[ch];
          sp += 1;
        } else {
          let u = stkNode[top];
          gCfgDomTout[u] = timer;
          sp -= 1;
        }
      }
    }
    scratchReset(scMark);
  }
}

export function mirDominates(fn: MirFunc, a: i32, b: i32): bool {
  if (a < 0 || b < 0 || a >= fn.blkCount || b >= fn.blkCount) return false;
  if (a == b) return true;
  if (fn == gCfgOwnerFn) {
    unsafe {
      let ta = gCfgDomTin[a];
      let tb = gCfgDomTin[b];
      if (ta <= 0 || tb <= 0) return false;
      return ta <= tb && gCfgDomTout[b] <= gCfgDomTout[a];
    }
  }
  let cur = b;
  let steps = 0;
  while (cur > 0 && steps < fn.blkCount + 2) {
    if (cur == a) return true;
    unsafe { let p = fn.blkIdom[cur];
    if (p == cur || p < 0) break;
    cur = p; }
    steps += 1;
  }
  return cur == a;
}

export function mirComputeLoops(fn: MirFunc): void {
  let n = fn.blkCount;
  if (n <= 0) return;

  for (let i = 0; i < n; i += 1) {
    unsafe { fn.blkLoopDepth[i] = 0;
    fn.blkLoopHeader[i] = -1; }
  }

  let scMark = scratchMark();
  unsafe { let work = scratchAlloc((n as usize) * 4) as i32*;
  let inLoop = scratchAlloc((n as usize) * 4) as i32*;
  let loopNodes = scratchAlloc((n as usize) * 4) as i32*;
  for (let i = 0; i < n; i += 1) inLoop[i] = 0;

  for (let hi = 0; hi < fn.rpoCount; hi += 1) {
    let h = fn.rpo[hi];
    let hasBackedge = false;
    let wp = 0;
    let loopCnt = 0;
    let ps = fn.blkPredStart[h];
    let pc = fn.blkPredCount[h];
    for (let pi = 0; pi < pc; pi += 1) {
      let u = fn.preds[ps + pi];
      if (mirDominates(fn, h, u)) {
        if (!hasBackedge) {
          hasBackedge = true;
          inLoop[h] = 1;
          loopNodes[0] = h;
          loopCnt = 1;
        }
        if (inLoop[u] == 0) {
          inLoop[u] = 1;
          loopNodes[loopCnt] = u;
          loopCnt += 1;
          work[wp] = u;
          wp += 1;
        }
      }
    }
    if (!hasBackedge) continue;
    while (wp > 0) {
      wp -= 1;
      let cur = work[wp];
      if (cur == h) continue;
      let cps = fn.blkPredStart[cur];
      let cpc = fn.blkPredCount[cur];
      for (let pi = 0; pi < cpc; pi += 1) {
        let p = fn.preds[cps + pi];
        if (inLoop[p] == 0 && fn.rpoPos[p] >= 0) {
          inLoop[p] = 1;
          loopNodes[loopCnt] = p;
          loopCnt += 1;
          work[wp] = p;
          wp += 1;
        }
      }
    }
    for (let li = 0; li < loopCnt; li += 1) {
      let lb = loopNodes[li];
      fn.blkLoopDepth[lb] += 1;
      if (fn.blkLoopHeader[lb] < 0 || mirDominates(fn, fn.blkLoopHeader[lb], h)) fn.blkLoopHeader[lb] = h;
      inLoop[lb] = 0;
    }
  } }
  scratchReset(scMark);
}

export function mirAnalyzeFunc(fn: MirFunc): void {
  if (fn.blkCount <= 0) {
    fn.rpoCount = 0;
    fn.predCount = 0;
    fn.cfgDirty = 0;
    return;
  }
  mirComputeRpoAndPreds(fn);
  mirComputeDomTree(fn);
  mirComputeLoops(fn);
  fn.cfgDirty = 0;
}
