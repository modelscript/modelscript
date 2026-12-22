// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic Monotone Worklist Dataflow Engine with Widening & Narrowing.
// Provides:
//   - DfCfg: lightweight arena-backed CFG with iterative DFS RPO & back-edge detection
//   - dfSolveBitVec: classic forward/backward bit-vector gen/kill solver
//   - dfSolveWorklist: generic monotone abstract-state worklist engine supporting
//       widening delay on back-edges + narrowing passes after stabilization
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";

export const DF_FWD: i32 = 0;
export const DF_BWD: i32 = 1;
export const DF_UNION: i32 = 0;
export const DF_INTERSECT: i32 = 1;

export class DfCfg {
  blockCount: i32;
  blockCap: i32;
  edgeCount: i32;
  edgeCap: i32;

  succHead: i32*;
  predHead: i32*;
  succTarget: i32*;
  succNext: i32*;
  predTarget: i32*;
  predNext: i32*;

  genLo: u32*;
  genHi: u32*;
  killLo: u32*;
  killHi: u32*;

  rpo: i32*;
  rpoPos: i32*;
  rpoCount: i32;

  constructor(maxBlocks: i32, maxEdges: i32) {
    let bc = maxBlocks if maxBlocks > 4 else 64;
    let ec = maxEdges if maxEdges > 4 else 128;
    this.blockCount = 0;
    this.blockCap = bc;
    this.edgeCount = 0;
    this.edgeCap = ec;
    this.rpoCount = 0;
    unsafe {
      this.succHead = alloc((bc as usize) * 4) as i32*;
      this.predHead = alloc((bc as usize) * 4) as i32*;
      this.succTarget = alloc((ec as usize) * 4) as i32*;
      this.succNext = alloc((ec as usize) * 4) as i32*;
      this.predTarget = alloc((ec as usize) * 4) as i32*;
      this.predNext = alloc((ec as usize) * 4) as i32*;
      this.genLo = alloc((bc as usize) * 4) as u32*;
      this.genHi = alloc((bc as usize) * 4) as u32*;
      this.killLo = alloc((bc as usize) * 4) as u32*;
      this.killHi = alloc((bc as usize) * 4) as u32*;
      this.rpo = alloc((bc as usize) * 4) as i32*;
      this.rpoPos = alloc((bc as usize) * 4) as i32*;
      for (let i = 0; i < bc; i += 1) {
        this.succHead[i] = 0;
        this.predHead[i] = 0;
        this.genLo[i] = 0 as u32;
        this.genHi[i] = 0 as u32;
        this.killLo[i] = 0 as u32;
        this.killHi[i] = 0 as u32;
        this.rpo[i] = -1;
        this.rpoPos[i] = -1;
      }
    }
  }

  addBlock(): i32 {
    if (this.blockCount >= this.blockCap) return -1;
    let id = this.blockCount;
    this.blockCount = id + 1;
    return id;
  }

  addEdge(fromBlk: i32, toBlk: i32): bool {
    if (fromBlk < 0 || fromBlk >= this.blockCount || toBlk < 0 || toBlk >= this.blockCount) return false;
    if (this.edgeCount >= this.edgeCap) return false;
    let eIdx = this.edgeCount + 1; // 1-based edge handle
    this.edgeCount = eIdx;
    let arrIdx = eIdx - 1;
    unsafe {
      this.succTarget[arrIdx] = toBlk;
      this.succNext[arrIdx] = this.succHead[fromBlk];
      this.succHead[fromBlk] = eIdx;

      this.predTarget[arrIdx] = fromBlk;
      this.predNext[arrIdx] = this.predHead[toBlk];
      this.predHead[toBlk] = eIdx;
    }
    return true;
  }

  setGenKill(blk: i32, gLo: u32, gHi: u32, kLo: u32, kHi: u32): void {
    if (blk < 0 || blk >= this.blockCount) return;
    unsafe {
      this.genLo[blk] = gLo;
      this.genHi[blk] = gHi;
      this.killLo[blk] = kLo;
      this.killHi[blk] = kHi;
    }
  }

  computeRpo(entryBlk: i32): i32 {
    if (entryBlk < 0 || entryBlk >= this.blockCount) return 0;
    let bc = this.blockCount;
    unsafe {
      let visited = alloc(bc as usize) as u8*;
      let stackBlk = alloc((bc as usize) * 4) as i32*;
      let stackEdge = alloc((bc as usize) * 4) as i32*;
      let post = alloc((bc as usize) * 4) as i32*;
      for (let i = 0; i < bc; i += 1) {
        visited[i] = 0 as u8;
        this.rpoPos[i] = -1;
      }

      let sp = 1;
      let postCount = 0;
      visited[entryBlk] = 1 as u8;
      stackBlk[0] = entryBlk;
      stackEdge[0] = this.succHead[entryBlk];

      while (sp > 0) {
        let top = sp - 1;
        let curBlk = stackBlk[top];
        let curEdge = stackEdge[top];
        if (curEdge > 0) {
          let eArr = curEdge - 1;
          stackEdge[top] = this.succNext[eArr];
          let succ = this.succTarget[eArr];
          if (visited[succ] == (0 as u8)) {
            visited[succ] = 1 as u8;
            stackBlk[sp] = succ;
            stackEdge[sp] = this.succHead[succ];
            sp += 1;
          }
        } else {
          post[postCount] = curBlk;
          postCount += 1;
          sp -= 1;
        }
      }

      for (let i = 0; i < postCount; i += 1) {
        let blk = post[postCount - 1 - i];
        this.rpo[i] = blk;
        this.rpoPos[blk] = i;
      }
      this.rpoCount = postCount;
      return postCount;
    }
  }

  isBackEdge(fromBlk: i32, toBlk: i32): bool {
    if (fromBlk < 0 || fromBlk >= this.blockCount || toBlk < 0 || toBlk >= this.blockCount) return false;
    unsafe {
      let pf = this.rpoPos[fromBlk];
      let pt = this.rpoPos[toBlk];
      return pf >= 0 && pt >= 0 && pt <= pf;
    }
  }
}

// ─── 1. Bit-Vector Gen/Kill Worklist Solver ──────────────────────────────────

export class DfBitVecResult {
  inLo: u32*;
  inHi: u32*;
  outLo: u32*;
  outHi: u32*;
  iterations: i32;

  constructor(blockCount: i32) {
    let sz = blockCount if blockCount > 0 else 1;
    this.iterations = 0;
    unsafe {
      this.inLo = alloc((sz as usize) * 4) as u32*;
      this.inHi = alloc((sz as usize) * 4) as u32*;
      this.outLo = alloc((sz as usize) * 4) as u32*;
      this.outHi = alloc((sz as usize) * 4) as u32*;
      for (let i = 0; i < sz; i += 1) {
        this.inLo[i] = 0 as u32;
        this.inHi[i] = 0 as u32;
        this.outLo[i] = 0 as u32;
        this.outHi[i] = 0 as u32;
      }
    }
  }
}

export function dfSolveBitVec(
  cfg: DfCfg,
  entryBlk: i32,
  dir: i32,
  meet: i32,
  boundLo: u32,
  boundHi: u32,
  maxIters: i32
): DfBitVecResult {
  let bc = cfg.blockCount;
  let res = new DfBitVecResult(bc);
  if (bc <= 0) return res;
  let nRpo = cfg.computeRpo(entryBlk);
  if (nRpo <= 0) return res;
  let limit = maxIters if maxIters > 0 else 1024;
  let topVal: u32 = (0xffffffff as u32) if meet == DF_INTERSECT else (0 as u32);

  unsafe {
    for (let i = 0; i < bc; i += 1) {
      if (dir == DF_FWD) {
        if (i == entryBlk) {
          res.inLo[i] = boundLo;
          res.inHi[i] = boundHi;
        } else {
          res.inLo[i] = topVal;
          res.inHi[i] = topVal;
        }
        res.outLo[i] = cfg.genLo[i] | (res.inLo[i] & (~cfg.killLo[i]));
        res.outHi[i] = cfg.genHi[i] | (res.inHi[i] & (~cfg.killHi[i]));
      } else {
        if (cfg.succHead[i] == 0) {
          res.outLo[i] = boundLo;
          res.outHi[i] = boundHi;
        } else {
          res.outLo[i] = topVal;
          res.outHi[i] = topVal;
        }
        res.inLo[i] = cfg.genLo[i] | (res.outLo[i] & (~cfg.killLo[i]));
        res.inHi[i] = cfg.genHi[i] | (res.outHi[i] & (~cfg.killHi[i]));
      }
    }

    let iters = 0;
    while (iters < limit) {
      let changed = false;
      iters += 1;
      for (let k = 0; k < nRpo; k += 1) {
        let idx = k if dir == DF_FWD else (nRpo - 1 - k);
        let blk = cfg.rpo[idx];
        if (dir == DF_FWD) {
          let nInLo = boundLo if blk == entryBlk else topVal;
          let nInHi = boundHi if blk == entryBlk else topVal;
          let hasAny = blk == entryBlk;
          let pe = cfg.predHead[blk];
          while (pe > 0) {
            let pBlk = cfg.predTarget[pe - 1];
            if (!hasAny) {
              nInLo = res.outLo[pBlk];
              nInHi = res.outHi[pBlk];
              hasAny = true;
            } else if (meet == DF_INTERSECT) {
              nInLo = nInLo & res.outLo[pBlk];
              nInHi = nInHi & res.outHi[pBlk];
            } else {
              nInLo = nInLo | res.outLo[pBlk];
              nInHi = nInHi | res.outHi[pBlk];
            }
            pe = cfg.predNext[pe - 1];
          }
          let nOutLo = cfg.genLo[blk] | (nInLo & (~cfg.killLo[blk]));
          let nOutHi = cfg.genHi[blk] | (nInHi & (~cfg.killHi[blk]));
          if (nInLo != res.inLo[blk] || nInHi != res.inHi[blk] || nOutLo != res.outLo[blk] || nOutHi != res.outHi[blk]) {
            res.inLo[blk] = nInLo;
            res.inHi[blk] = nInHi;
            res.outLo[blk] = nOutLo;
            res.outHi[blk] = nOutHi;
            changed = true;
          }
        } else {
          let isExit = cfg.succHead[blk] == 0;
          let nOutLo = boundLo if isExit else topVal;
          let nOutHi = boundHi if isExit else topVal;
          let hasAny = isExit;
          let se = cfg.succHead[blk];
          while (se > 0) {
            let sBlk = cfg.succTarget[se - 1];
            if (!hasAny) {
              nOutLo = res.inLo[sBlk];
              nOutHi = res.inHi[sBlk];
              hasAny = true;
            } else if (meet == DF_INTERSECT) {
              nOutLo = nOutLo & res.inLo[sBlk];
              nOutHi = nOutHi & res.inHi[sBlk];
            } else {
              nOutLo = nOutLo | res.inLo[sBlk];
              nOutHi = nOutHi | res.inHi[sBlk];
            }
            se = cfg.succNext[se - 1];
          }
          let nInLo = cfg.genLo[blk] | (nOutLo & (~cfg.killLo[blk]));
          let nInHi = cfg.genHi[blk] | (nOutHi & (~cfg.killHi[blk]));
          if (nInLo != res.inLo[blk] || nInHi != res.inHi[blk] || nOutLo != res.outLo[blk] || nOutHi != res.outHi[blk]) {
            res.inLo[blk] = nInLo;
            res.inHi[blk] = nInHi;
            res.outLo[blk] = nOutLo;
            res.outHi[blk] = nOutHi;
            changed = true;
          }
        }
      }
      if (!changed) break;
    }
    res.iterations = iters;
  }
  return res;
}

// ─── 2. Generic Monotone Worklist Engine with Widening & Narrowing ───────────

export class DfWorklistResult {
  blockCount: i32;
  inStates: usize*;
  outStates: usize*;
  reachable: u8*;
  iterations: i32;
  widenCount: i32;
  narrowCount: i32;
  converged: bool;

  constructor(blockCount: i32, botState: usize) {
    let sz = blockCount if blockCount > 0 else 1;
    this.blockCount = blockCount;
    this.iterations = 0;
    this.widenCount = 0;
    this.narrowCount = 0;
    this.converged = false;
    unsafe {
      this.inStates = alloc((sz as usize) * 8) as usize*;
      this.outStates = alloc((sz as usize) * 8) as usize*;
      this.reachable = alloc(sz as usize) as u8*;
      for (let i = 0; i < sz; i += 1) {
        this.inStates[i] = botState;
        this.outStates[i] = botState;
        this.reachable[i] = 0 as u8;
      }
    }
  }

  getIn(blk: i32): usize {
    if (blk < 0 || blk >= this.blockCount) return 0 as usize;
    unsafe { return this.inStates[blk]; }
  }

  getOut(blk: i32): usize {
    if (blk < 0 || blk >= this.blockCount) return 0 as usize;
    unsafe { return this.outStates[blk]; }
  }

  isReachable(blk: i32): bool {
    if (blk < 0 || blk >= this.blockCount) return false;
    unsafe { return this.reachable[blk] != (0 as u8); }
  }
}

// Generic forward/backward abstract interpretation worklist solver.
// Phase 0: monotone ascending iteration with widening applied at back-edge targets
//          once visit count >= widenDelay.
// Phase 1: optional descending narrowing passes (up to narrowIters) to tighten bounds.
export function dfSolveWorklist(
  cfg: DfCfg,
  entryBlk: i32,
  dir: i32,
  botState: usize,
  initEntryState: usize,
  ctx: usize,
  widenDelay: i32,
  narrowIters: i32,
  maxIters: i32,
  transferFn: (i32, usize, usize) => usize,
  joinFn: (usize, usize, usize) => usize,
  widenFn: (usize, usize, usize) => usize,
  narrowFn: (usize, usize, usize) => usize,
  equalsFn: (usize, usize, usize) => bool
): DfWorklistResult {
  let bc = cfg.blockCount;
  let res = new DfWorklistResult(bc, botState);
  if (bc <= 0) {
    res.converged = true;
    return res;
  }
  cfg.computeRpo(entryBlk);
  let delay = widenDelay if widenDelay >= 1 else 2;
  let limit = maxIters if maxIters > 0 else (bc * 16 + 32);

  unsafe {
    let visits = alloc((bc as usize) * 4) as i32*;
    let qCap = bc * 4 + 16;
    let queue = alloc((qCap as usize) * 4) as i32*;
    let inQueue = alloc(bc as usize) as u8*;
    for (let i = 0; i < bc; i += 1) {
      visits[i] = 0;
      inQueue[i] = 0 as u8;
    }

    let head = 0;
    let tail = 0;

    let seedBlk = entryBlk;
    res.reachable[seedBlk] = 1 as u8;
    if (dir == DF_FWD) res.inStates[seedBlk] = initEntryState;
    else res.outStates[seedBlk] = initEntryState;
    queue[tail] = seedBlk;
    tail = (tail + 1) % qCap;
    inQueue[seedBlk] = 1 as u8;

    // Phase 0: Ascending worklist with widening on back-edges
    let steps = 0;
    while (head != tail && steps < limit) {
      let blk = queue[head];
      head = (head + 1) % qCap;
      inQueue[blk] = 0 as u8;
      visits[blk] = visits[blk] + 1;
      steps += 1;

      if (dir == DF_FWD) {
        let outS = transferFn(blk, res.inStates[blk], ctx);
        res.outStates[blk] = outS;

        let se = cfg.succHead[blk];
        while (se > 0) {
          let succ = cfg.succTarget[se - 1];
          let first = res.reachable[succ] == (0 as u8);
          let nextIn = outS;
          let changed = false;
          if (first) {
            res.reachable[succ] = 1 as u8;
            res.inStates[succ] = nextIn;
            changed = true;
          } else {
            let oldIn = res.inStates[succ];
            let isBack = cfg.isBackEdge(blk, succ);
            let merged = joinFn(oldIn, nextIn, ctx);
            if (isBack && visits[succ] >= delay) {
              merged = widenFn(oldIn, merged, ctx);
              res.widenCount += 1;
            }
            if (!equalsFn(oldIn, merged, ctx)) {
              res.inStates[succ] = merged;
              changed = true;
            }
          }
          if (changed && inQueue[succ] == (0 as u8)) {
            queue[tail] = succ;
            tail = (tail + 1) % qCap;
            inQueue[succ] = 1 as u8;
          }
          se = cfg.succNext[se - 1];
        }
      } else {
        let inS = transferFn(blk, res.outStates[blk], ctx);
        res.inStates[blk] = inS;

        let pe = cfg.predHead[blk];
        while (pe > 0) {
          let pred = cfg.predTarget[pe - 1];
          let first = res.reachable[pred] == (0 as u8);
          let changed = false;
          if (first) {
            res.reachable[pred] = 1 as u8;
            res.outStates[pred] = inS;
            changed = true;
          } else {
            let oldOut = res.outStates[pred];
            let isBack = cfg.isBackEdge(pred, blk);
            let merged = joinFn(oldOut, inS, ctx);
            if (isBack && visits[pred] >= delay) {
              merged = widenFn(oldOut, merged, ctx);
              res.widenCount += 1;
            }
            if (!equalsFn(oldOut, merged, ctx)) {
              res.outStates[pred] = merged;
              changed = true;
            }
          }
          if (changed && inQueue[pred] == (0 as u8)) {
            queue[tail] = pred;
            tail = (tail + 1) % qCap;
            inQueue[pred] = 1 as u8;
          }
          pe = cfg.predNext[pe - 1];
        }
      }
    }

    res.iterations = steps;
    res.converged = head == tail;

    // Phase 1: Descending narrowing passes in RPO order
    let nPass = 0;
    while (nPass < narrowIters && res.converged) {
      let nChanged = false;
      nPass += 1;
      res.narrowCount += 1;
      for (let k = 0; k < cfg.rpoCount; k += 1) {
        let idx = k if dir == DF_FWD else (cfg.rpoCount - 1 - k);
        let blk = cfg.rpo[idx];
        if (res.reachable[blk] == (0 as u8)) continue;
        if (dir == DF_FWD) {
          let acc = initEntryState if blk == entryBlk else botState;
          let hasAny = blk == entryBlk;
          let pe = cfg.predHead[blk];
          while (pe > 0) {
            let pBlk = cfg.predTarget[pe - 1];
            if (res.reachable[pBlk] != (0 as u8)) {
              if (!hasAny) {
                acc = res.outStates[pBlk];
                hasAny = true;
              } else {
                acc = joinFn(acc, res.outStates[pBlk], ctx);
              }
            }
            pe = cfg.predNext[pe - 1];
          }
          let oldIn = res.inStates[blk];
          let narrowed = narrowFn(oldIn, acc, ctx);
          if (!equalsFn(oldIn, narrowed, ctx)) {
            res.inStates[blk] = narrowed;
            nChanged = true;
          }
          res.outStates[blk] = transferFn(blk, res.inStates[blk], ctx);
        } else {
          let acc = initEntryState if blk == entryBlk else botState;
          let hasAny = blk == entryBlk;
          let se = cfg.succHead[blk];
          while (se > 0) {
            let sBlk = cfg.succTarget[se - 1];
            if (res.reachable[sBlk] != (0 as u8)) {
              if (!hasAny) {
                acc = res.inStates[sBlk];
                hasAny = true;
              } else {
                acc = joinFn(acc, res.inStates[sBlk], ctx);
              }
            }
            se = cfg.succNext[se - 1];
          }
          let oldOut = res.outStates[blk];
          let narrowed = narrowFn(oldOut, acc, ctx);
          if (!equalsFn(oldOut, narrowed, ctx)) {
            res.outStates[blk] = narrowed;
            nChanged = true;
          }
          res.inStates[blk] = transferFn(blk, res.outStates[blk], ctx);
        }
      }
      if (!nChanged) break;
    }
  }

  return res;
}
