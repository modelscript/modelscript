// SPDX-License-Identifier: AGPL-3.0-or-later
// Forward GPU Uniformity Dataflow Analysis on Canonical SoA MIR.
// Tracks UNIF_WORKGROUP (0) < UNIF_SUBGROUP (1) < UNIF_DIVERGENT (2) across
// values and post-dominance control-dependent blocks, enforcing barrier and
// subgroup-collective uniformity invariants on CC_KERNEL functions.
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import {
  BUILTIN_LOCAL_ID_X,
  BUILTIN_SUBGROUP_ID,
  BUILTIN_THREAD_ID,
  BUILTIN_THREAD_ID_X,
  BUILTIN_THREAD_ID_Y,
  BUILTIN_THREAD_ID_Z,
  BUILTIN_WORKGROUP_ID_X,
} from "../../ir/types";
import { MirFunc, MirModule } from "../../ir/mir";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import {
  CC_KERNEL,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_CONST_NULL,
  MIR_OP_STACK_STORE,
  MIR_OP_SUBGROUP_OP,
  SG_BALLOT,
  SG_REDUCE_ADD_F32,
  SG_REDUCE_MAX_F32,
  SG_REDUCE_MIN_F32,
  SG_SHUFFLE_F32,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_UNREACHABLE,
  UNIF_DIVERGENT,
  UNIF_SUBGROUP,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";

function writeUnifErr(errOut: ByteBuffer?, msg: u8*, blkId: i32, instId: i32): void {
  if (errOut == null) return;
  let eo = errOut;
  eo.writeString("[mir-verify:uniformity] bb" as u8*);
  eo.writeDecimalI32(blkId);
  if (instId >= 0) {
    eo.writeString(" inst#" as u8*);
    eo.writeDecimalI32(instId);
  }
  eo.writeString(": " as u8*);
  eo.writeString(msg);
  eo.writeByte(10);
}

function intersectPostDom(aIn: i32, bIn: i32, ipdom: i32*, revRpoPos: i32*, vexit: i32, limit: i32): i32 {
  let a = aIn;
  let b = bIn;
  let steps = 0;
  while (a != b && steps < limit) {
    if (a == vexit || b == vexit || a < 0 || b < 0) return vexit;
    unsafe { let pa = revRpoPos[a];
    let pb = revRpoPos[b];
    if (pa < 0 || pb < 0) return vexit;
    while (pa > pb && steps < limit) {
      a = ipdom[a];
      if (a == vexit || a < 0) return vexit;
      pa = revRpoPos[a];
      if (pa < 0) return vexit;
      steps += 1;
    }
    while (pb > pa && steps < limit) {
      b = ipdom[b];
      if (b == vexit || b < 0) return vexit;
      pb = revRpoPos[b];
      if (pb < 0) return vexit;
      steps += 1;
    } }
    steps += 1;
  }
  return a if a == b else vexit;
}

// Computes immediate post-dominator array ipdom[0..n-1] (-1 = virtual exit)
// using Cooper-Harvey-Kennedy over reverse-CFG RPO numbers.
export function mirComputePostDoms(fn: MirFunc): i32* {
  let n = fn.blkCount;
  if (n <= 0) {
    unsafe { let empty = alloc(4) as i32*;
    empty[0] = -1;
    return empty; }
  }
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let vexit = n;
  let sz = n + 1;
  unsafe { let ipdom = alloc((sz as usize) * 4) as i32*;
  let isExit = alloc(sz as usize) as u8*;
  let revRpoPos = alloc((sz as usize) * 4) as i32*;
  let revRpo = alloc((sz as usize) * 4) as i32*;
  let postOrder = alloc((sz as usize) * 4) as i32*;
  let visited = alloc(sz as usize) as u8*;
  for (let i = 0; i < sz; i += 1) {
    ipdom[i] = -2; // -2 = uninitialized
    isExit[i] = 0 as u8;
    revRpoPos[i] = -1;
    visited[i] = 0 as u8;
  }

  // Mark exit blocks (RET / UNREACHABLE) as directly post-dominated by virtual exit.
  let exitCount = 0;
  for (let i = 0; i < n; i += 1) {
    let t = fn.blkTermOp[i];
    if (t == TERM_RET || t == TERM_UNREACHABLE) {
      isExit[i] = 1 as u8;
      ipdom[i] = vexit;
      exitCount += 1;
    }
  }
  ipdom[vexit] = vexit;

  if (exitCount == 0) {
    for (let i = 0; i < n; i += 1) ipdom[i] = -1;
    return ipdom;
  }

  // Build reverse-CFG post-order DFS rooted at virtual exit (n).
  let stackCap = sz * 2 + 8;
  let stackNode = alloc((stackCap as usize) * 4) as i32*;
  let stackState = alloc((stackCap as usize) * 4) as i32*;
  let sp = 0;
  let poCount = 0;
  stackNode[0] = vexit;
  stackState[0] = 0;
  sp = 1;

  while (sp > 0) {
    let top = sp - 1;
    let node = stackNode[top];
    let st = stackState[top];
    if (st == 0) {
      if (visited[node] != (0 as u8)) {
        sp -= 1;
        continue;
      }
      visited[node] = 1 as u8;
      stackState[top] = 1;
      if (node == vexit) {
        for (let i = n - 1; i >= 0; i -= 1) {
          if (isExit[i] != (0 as u8) && visited[i] == (0 as u8)) {
            if (sp >= stackCap) {
              let ncap = stackCap * 2;
              let nn = alloc((ncap as usize) * 4) as i32*;
              let ns = alloc((ncap as usize) * 4) as i32*;
              for (let k = 0; k < sp; k += 1) { nn[k] = stackNode[k]; ns[k] = stackState[k]; }
              stackNode = nn; stackState = ns; stackCap = ncap;
            }
            stackNode[sp] = i;
            stackState[sp] = 0;
            sp += 1;
          }
        }
      } else {
        let ps = fn.blkPredStart[node];
        let pc = fn.blkPredCount[node];
        for (let pi = pc - 1; pi >= 0; pi -= 1) {
          let p = fn.preds[ps + pi];
          if (p >= 0 && p < n && visited[p] == (0 as u8)) {
            if (sp >= stackCap) {
              let ncap = stackCap * 2;
              let nn = alloc((ncap as usize) * 4) as i32*;
              let ns = alloc((ncap as usize) * 4) as i32*;
              for (let k = 0; k < sp; k += 1) { nn[k] = stackNode[k]; ns[k] = stackState[k]; }
              stackNode = nn; stackState = ns; stackCap = ncap;
            }
            stackNode[sp] = p;
            stackState[sp] = 0;
            sp += 1;
          }
        }
      }
    } else {
      sp -= 1;
      postOrder[poCount] = node;
      poCount += 1;
    }
  }

  for (let i = 0; i < poCount; i += 1) {
    let nd = postOrder[poCount - 1 - i];
    revRpo[i] = nd;
    revRpoPos[nd] = i;
  }

  // Cooper-Harvey-Kennedy iterative post-dominator computation in reverse-CFG RPO order.
  let limit = sz * 4 + 16;
  let changed = true;
  let iter = 0;
  while (changed && iter < limit) {
    changed = false;
    iter += 1;
    for (let ri = 1; ri < poCount; ri += 1) {
      let bi = revRpo[ri];
      if (bi == vexit || isExit[bi] != (0 as u8)) continue;
      let t = fn.blkTermOp[bi];
      let newIdom = -2;
      if (t == TERM_JMP) {
        let s0 = fn.blkSucc0[bi];
        if (s0 >= 0 && s0 < n && ipdom[s0] != -2) newIdom = s0;
      } else if (t == TERM_BR) {
        let s0 = fn.blkSucc0[bi];
        let s1 = fn.blkSucc1[bi];
        if (s0 >= 0 && s0 < n && ipdom[s0] != -2) newIdom = s0;
        if (s1 >= 0 && s1 < n && ipdom[s1] != -2) {
          newIdom = s1 if newIdom == -2 else intersectPostDom(newIdom, s1, ipdom, revRpoPos, vexit, limit);
        }
      } else if (t == TERM_SWITCH) {
        let defS = fn.blkSucc0[bi];
        if (defS >= 0 && defS < n && ipdom[defS] != -2) newIdom = defS;
        let swS = fn.blkSwitchStart[bi];
        let swC = fn.blkSwitchCount[bi];
        for (let k = 0; k < swC; k += 1) {
          let sk = fn.switchTargets[swS + k];
          if (sk >= 0 && sk < n && ipdom[sk] != -2) {
            newIdom = sk if newIdom == -2 else intersectPostDom(newIdom, sk, ipdom, revRpoPos, vexit, limit);
          }
        }
      }
      if (newIdom != -2 && newIdom != ipdom[bi]) {
        ipdom[bi] = newIdom;
        changed = true;
      }
    }
  }
  for (let i = 0; i < n; i += 1) {
    if (ipdom[i] == -2 || ipdom[i] == vexit) ipdom[i] = -1;
  }
  return ipdom; }
}

function collectLoopMembers(fn: MirFunc, h: i32, outMask: u8*, work: i32*): bool {
  let n = fn.blkCount;
  unsafe { for (let i = 0; i < n; i += 1) outMask[i] = 0 as u8; }
  let wp = 0;
  let hasBack = false;
  unsafe { let ps = fn.blkPredStart[h];
  let pc = fn.blkPredCount[h];
  for (let pi = 0; pi < pc; pi += 1) {
    let u = fn.preds[ps + pi];
    if (u >= 0 && u < n && mirDominates(fn, h, u)) {
      hasBack = true;
      if (outMask[u] == (0 as u8)) {
        outMask[u] = 1 as u8;
        work[wp] = u;
        wp += 1;
      }
    }
  } }
  if (!hasBack) return false;
  unsafe { outMask[h] = 1 as u8; }
  while (wp > 0) {
    wp -= 1;
    unsafe { let cur = work[wp];
    if (cur == h) continue;
    let cps = fn.blkPredStart[cur];
    let cpc = fn.blkPredCount[cur];
    for (let pi = 0; pi < cpc; pi += 1) {
      let p = fn.preds[cps + pi];
      if (p >= 0 && p < n && outMask[p] == (0 as u8) && fn.rpoPos[p] >= 0) {
        outMask[p] = 1 as u8;
        work[wp] = p;
        wp += 1;
      }
    } }
  }
  return true;
}

export function mirAnalyzeUniformity(mod: MirModule, fn: MirFunc, errOut: ByteBuffer?): i32 {
  if (fn.blkCount <= 0) return 0;
  if (mod.fnCount < 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let n = fn.blkCount;
  let vc = fn.valCount;
  let ipdom = mirComputePostDoms(fn);

  unsafe { let blkUnif = alloc(((n + 1) as usize) * 4) as i32*;
  let valUnif = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= n; i += 1) blkUnif[i] = UNIF_WORKGROUP;
  for (let i = 0; i <= vc; i += 1) valUnif[i] = UNIF_WORKGROUP;

  // Build natural loop table for divergent early-exit (break/return) propagation.
  let loopWork = alloc(((n + 1) as usize) * 4) as i32*;
  let loopTmp = alloc((n + 1) as usize) as u8*;
  let loopHdrs = alloc(((n + 1) as usize) * 4) as i32*;
  let loopMemStart = alloc(((n + 1) as usize) * 4) as i32*;
  let loopMemCount = alloc(((n + 1) as usize) * 4) as i32*;
  let loopMemCap = n * 2 + 16;
  let loopMembers = alloc((loopMemCap as usize) * 4) as i32*;
  let loopMemPos = 0;
  let loopCount = 0;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    let h = fn.rpo[ri];
    if (collectLoopMembers(fn, h, loopTmp, loopWork)) {
      loopHdrs[loopCount] = h;
      loopMemStart[loopCount] = loopMemPos;
      let cnt = 0;
      for (let bi = 0; bi < n; bi += 1) {
        if (loopTmp[bi] != (0 as u8)) {
          if (loopMemPos >= loopMemCap) {
            let ncap = loopMemCap * 2;
            let nm = alloc((ncap as usize) * 4) as i32*;
            for (let k = 0; k < loopMemPos; k += 1) nm[k] = loopMembers[k];
            loopMembers = nm;
            loopMemCap = ncap;
          }
          loopMembers[loopMemPos] = bi;
          loopMemPos += 1;
          cnt += 1;
        }
      }
      loopMemCount[loopCount] = cnt;
      loopCount += 1;
    }
  }

  // Seed intrinsic uniformity sources.
  for (let bi = 0; bi < n; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      let dst = fn.instDstVal[ii];
      if (dst >= 0 && dst < vc) {
        if (op == MIR_OP_BUILTIN) {
          let bid = fn.instExtra[ii];
          if (
            bid == BUILTIN_THREAD_ID_X || bid == BUILTIN_THREAD_ID_Y ||
            bid == BUILTIN_THREAD_ID_Z || bid == BUILTIN_LOCAL_ID_X ||
            bid == BUILTIN_THREAD_ID
          ) {
            valUnif[dst] = UNIF_DIVERGENT;
          } else if (bid == BUILTIN_SUBGROUP_ID) {
            valUnif[dst] = UNIF_SUBGROUP;
          } else if (bid == BUILTIN_WORKGROUP_ID_X) {
            valUnif[dst] = UNIF_WORKGROUP;
          }
        } else if (op == MIR_OP_ATOMIC_RMW || op == MIR_OP_ATOMIC_CAS) {
          valUnif[dst] = UNIF_DIVERGENT;
        }
      }
      ii = fn.instNext[ii];
    }
  }

  let queue = alloc(((n + 1) as usize) * 4) as i32*;
  let seen = alloc(((n + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= n; i += 1) seen[i] = 0;
  let stampBuf = alloc(4) as i32*;
  stampBuf[0] = 0;

  let raiseFromToStop = (startBlk: i32, stopBlk: i32, condU: i32): bool => {
    unsafe {
    if (condU <= UNIF_WORKGROUP || startBlk < 0 || startBlk >= n || startBlk == stopBlk) return false;
    let stp = stampBuf[0] + 1;
    stampBuf[0] = stp;
    let qh = 0;
    let qt = 0;
    seen[startBlk] = stp;
    queue[qt] = startBlk;
    qt += 1;
    let ch = false;
    while (qh < qt) {
      let cur = queue[qh];
      qh += 1;
      if (condU > blkUnif[cur]) {
        blkUnif[cur] = condU;
        ch = true;
      }
      let ct = fn.blkTermOp[cur];
      if (ct == TERM_JMP) {
        let s0 = fn.blkSucc0[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
      } else if (ct == TERM_BR) {
        let s0 = fn.blkSucc0[cur];
        let s1 = fn.blkSucc1[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
        if (s1 >= 0 && s1 < n && s1 != stopBlk && seen[s1] != stp) {
          seen[s1] = stp; queue[qt] = s1; qt += 1;
        }
      } else if (ct == TERM_SWITCH) {
        let s0 = fn.blkSucc0[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
        let swS = fn.blkSwitchStart[cur];
        let swC = fn.blkSwitchCount[cur];
        for (let k = 0; k < swC; k += 1) {
          let sk = fn.switchTargets[swS + k];
          if (sk >= 0 && sk < n && sk != stopBlk && seen[sk] != stp) {
            seen[sk] = stp; queue[qt] = sk; qt += 1;
          }
        }
      }
    }
    return ch;
    }
  };

  let raiseCtrl = (srcBlk: i32, condU: i32): bool => {
    unsafe {
    if (condU <= UNIF_WORKGROUP) return false;
    let stopBlk = ipdom[srcBlk];
    let stp = stampBuf[0] + 1;
    stampBuf[0] = stp;
    let qh = 0;
    let qt = 0;
    let t = fn.blkTermOp[srcBlk];
    if (t == TERM_BR) {
      let s0 = fn.blkSucc0[srcBlk];
      let s1 = fn.blkSucc1[srcBlk];
      if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
        seen[s0] = stp; queue[qt] = s0; qt += 1;
      }
      if (s1 >= 0 && s1 < n && s1 != stopBlk && seen[s1] != stp) {
        seen[s1] = stp; queue[qt] = s1; qt += 1;
      }
    } else if (t == TERM_SWITCH) {
      let s0 = fn.blkSucc0[srcBlk];
      if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
        seen[s0] = stp; queue[qt] = s0; qt += 1;
      }
      let swS = fn.blkSwitchStart[srcBlk];
      let swC = fn.blkSwitchCount[srcBlk];
      for (let k = 0; k < swC; k += 1) {
        let sk = fn.switchTargets[swS + k];
        if (sk >= 0 && sk < n && sk != stopBlk && seen[sk] != stp) {
          seen[sk] = stp; queue[qt] = sk; qt += 1;
        }
      }
    }
    let ch = false;
    while (qh < qt) {
      let cur = queue[qh];
      qh += 1;
      if (condU > blkUnif[cur]) {
        blkUnif[cur] = condU;
        ch = true;
      }
      let ct = fn.blkTermOp[cur];
      if (ct == TERM_JMP) {
        let s0 = fn.blkSucc0[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
      } else if (ct == TERM_BR) {
        let s0 = fn.blkSucc0[cur];
        let s1 = fn.blkSucc1[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
        if (s1 >= 0 && s1 < n && s1 != stopBlk && seen[s1] != stp) {
          seen[s1] = stp; queue[qt] = s1; qt += 1;
        }
      } else if (ct == TERM_SWITCH) {
        let s0 = fn.blkSucc0[cur];
        if (s0 >= 0 && s0 < n && s0 != stopBlk && seen[s0] != stp) {
          seen[s0] = stp; queue[qt] = s0; qt += 1;
        }
        let swS = fn.blkSwitchStart[cur];
        let swC = fn.blkSwitchCount[cur];
        for (let k = 0; k < swC; k += 1) {
          let sk = fn.switchTargets[swS + k];
          if (sk >= 0 && sk < n && sk != stopBlk && seen[sk] != stp) {
            seen[sk] = stp; queue[qt] = sk; qt += 1;
          }
        }
      }
    }
    if (stopBlk >= 0 && stopBlk < n) {
      let bps = fn.blkParamStart[stopBlk];
      let bpc = fn.blkParamCount[stopBlk];
      for (let pi = 0; pi < bpc; pi += 1) {
        let pv = fn.argPool[bps + pi];
        if (pv >= 0 && pv < vc && condU > valUnif[pv]) {
          valUnif[pv] = condU;
          ch = true;
        }
      }
    }
    return ch;
    }
  };

  let maxIter = n * 8 + 16;
  let iter = 0;
  let changed = true;
  while (changed && iter < maxIter) {
    changed = false;
    iter += 1;
    for (let bi = 0; bi < n; bi += 1) {
      let bu = blkUnif[bi];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let op = fn.instOp[ii] as i32;
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc) {
          let nu = bu;
          if (
            op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT ||
            op == MIR_OP_CONST_BOOL || op == MIR_OP_CONST_NULL
          ) {
            nu = bu;
          } else if (op == MIR_OP_SUBGROUP_OP) {
            let sub = fn.instExtra[ii];
            if (sub == SG_SHUFFLE_F32) {
              // Subgroup broadcast: when control flow and source lane index are
              // subgroup/workgroup uniform, every lane in the subgroup receives
              // the same value (UNIF_SUBGROUP).
              let ac = fn.instArgCount[ii] as i32;
              let as0 = fn.instArgStart[ii];
              if (ac >= 2 && bu <= UNIF_SUBGROUP) {
                let laneV = fn.argPool[as0 + 1];
                let laneU = valUnif[laneV] if (laneV >= 0 && laneV < vc) else UNIF_DIVERGENT;
                nu = UNIF_SUBGROUP if laneU <= UNIF_SUBGROUP else UNIF_DIVERGENT;
              } else {
                nu = UNIF_DIVERGENT;
              }
            } else if (
              sub == SG_REDUCE_ADD_F32 || sub == SG_REDUCE_MIN_F32 ||
              sub == SG_REDUCE_MAX_F32 || sub == SG_BALLOT
            ) {
              nu = UNIF_SUBGROUP if bu <= UNIF_SUBGROUP else UNIF_DIVERGENT;
            }
          } else {
            let ac = fn.instArgCount[ii] as i32;
            let as0 = fn.instArgStart[ii];
            for (let k = 0; k < ac; k += 1) {
              let av = fn.argPool[as0 + k];
              if (av >= 0 && av < vc && valUnif[av] > nu) nu = valUnif[av];
            }
          }
          if (nu > valUnif[dst]) {
            valUnif[dst] = nu;
            changed = true;
          }
        } else if (op == MIR_OP_STACK_STORE && (fn.instArgCount[ii] as i32) >= 2) {
          let as0 = fn.instArgStart[ii];
          let slotV = fn.argPool[as0];
          let valV = fn.argPool[as0 + 1];
          if (slotV >= 0 && slotV < vc) {
            let su = bu;
            if (valV >= 0 && valV < vc && valUnif[valV] > su) su = valUnif[valV];
            if (su > valUnif[slotV]) {
              valUnif[slotV] = su;
              changed = true;
            }
          }
        }
        ii = fn.instNext[ii];
      }

      let t = fn.blkTermOp[bi];
      if (t == TERM_BR || t == TERM_SWITCH) {
        let cv = fn.blkCondVal[bi];
        let cu = bu;
        if (cv >= 0 && cv < vc && valUnif[cv] > cu) cu = valUnif[cv];
        if (raiseCtrl(bi, cu)) changed = true;
      }

      // Propagate edge block-argument uniformity.
      let s0 = fn.blkSucc0[bi];
      if (s0 >= 0 && s0 < n && fn.blkArg0Count[bi] > 0) {
        let ac0 = fn.blkArg0Count[bi];
        let pc0 = fn.blkParamCount[s0];
        let cnt = ac0 if ac0 < pc0 else pc0;
        let as0 = fn.blkArg0Start[bi];
        let ps0 = fn.blkParamStart[s0];
        for (let k = 0; k < cnt; k += 1) {
          let av = fn.argPool[as0 + k];
          let pv = fn.argPool[ps0 + k];
          if (pv >= 0 && pv < vc) {
            let eu = bu;
            if (av >= 0 && av < vc && valUnif[av] > eu) eu = valUnif[av];
            if (eu > valUnif[pv]) {
              valUnif[pv] = eu;
              changed = true;
            }
          }
        }
      }
      if (t == TERM_BR) {
        let s1 = fn.blkSucc1[bi];
        if (s1 >= 0 && s1 < n && fn.blkArg1Count[bi] > 0) {
          let ac1 = fn.blkArg1Count[bi];
          let pc1 = fn.blkParamCount[s1];
          let cnt = ac1 if ac1 < pc1 else pc1;
          let as1 = fn.blkArg1Start[bi];
          let ps1 = fn.blkParamStart[s1];
          for (let k = 0; k < cnt; k += 1) {
            let av = fn.argPool[as1 + k];
            let pv = fn.argPool[ps1 + k];
            if (pv >= 0 && pv < vc) {
              let eu = bu;
              if (av >= 0 && av < vc && valUnif[av] > eu) eu = valUnif[av];
              if (eu > valUnif[pv]) {
                valUnif[pv] = eu;
                changed = true;
              }
            }
          }
        }
      }
    }

    // Propagate divergent early loop exits (break/return inside loops).
    for (let li = 0; li < loopCount; li += 1) {
      let lh = loopHdrs[li];
      let ls = loopMemStart[li];
      let lc = loopMemCount[li];
      for (let i = 0; i < n; i += 1) loopTmp[i] = 0 as u8;
      for (let k = 0; k < lc; k += 1) loopTmp[loopMembers[ls + k]] = 1 as u8;

      let exitU = UNIF_WORKGROUP;
      let exitTargets = 0;
      let firstExit = -1;
      let hasRetExit = false;
      for (let k = 0; k < lc; k += 1) {
        let mb = loopMembers[ls + k];
        let mt = fn.blkTermOp[mb];
        if (mt == TERM_RET || mt == TERM_UNREACHABLE) {
          hasRetExit = true;
          if (blkUnif[mb] > exitU) exitU = blkUnif[mb];
          continue;
        }
        if (mt != TERM_BR && mt != TERM_SWITCH) continue;
        let cv = fn.blkCondVal[mb];
        let cu = blkUnif[mb];
        if (cv >= 0 && cv < vc && valUnif[cv] > cu) cu = valUnif[cv];
        let exitsThisBr = false;
        let s0 = fn.blkSucc0[mb];
        if (s0 >= 0 && s0 < n && loopTmp[s0] == (0 as u8)) {
          exitsThisBr = true;
          if (s0 != firstExit) {
            firstExit = s0 if firstExit < 0 else firstExit;
            exitTargets += 1;
          }
          if (fn.blkTermOp[s0] == TERM_RET || fn.blkTermOp[s0] == TERM_UNREACHABLE) hasRetExit = true;
        }
        if (mt == TERM_BR) {
          let s1 = fn.blkSucc1[mb];
          if (s1 >= 0 && s1 < n && loopTmp[s1] == (0 as u8)) {
            exitsThisBr = true;
            if (s1 != firstExit) {
              firstExit = s1 if firstExit < 0 else firstExit;
              exitTargets += 1;
            }
            if (fn.blkTermOp[s1] == TERM_RET || fn.blkTermOp[s1] == TERM_UNREACHABLE) hasRetExit = true;
          }
        } else {
          let swS = fn.blkSwitchStart[mb];
          let swC = fn.blkSwitchCount[mb];
          for (let j = 0; j < swC; j += 1) {
            let sk = fn.switchTargets[swS + j];
            if (sk >= 0 && sk < n && loopTmp[sk] == (0 as u8)) {
              exitsThisBr = true;
              if (sk != firstExit) {
                firstExit = sk if firstExit < 0 else firstExit;
                exitTargets += 1;
              }
              if (fn.blkTermOp[sk] == TERM_RET || fn.blkTermOp[sk] == TERM_UNREACHABLE) hasRetExit = true;
            }
          }
        }
        if (exitsThisBr && cu > exitU) {
          exitU = cu;
        }
      }
      if (exitU > UNIF_WORKGROUP) {
        // Divergent exit shrinks active mask across subsequent loop iterations.
        for (let k = 0; k < lc; k += 1) {
          let mb = loopMembers[ls + k];
          if (exitU > blkUnif[mb]) {
            blkUnif[mb] = exitU;
            changed = true;
          }
        }
        // If the loop has multiple distinct exits or an early return exit,
        // propagate divergence to post-exit control-dependent blocks up to ipdom[lh].
        if (hasRetExit || exitTargets > 1) {
          let stopPd = ipdom[lh];
          for (let k = 0; k < lc; k += 1) {
            let mb = loopMembers[ls + k];
            let mt = fn.blkTermOp[mb];
            if (mt == TERM_JMP || mt == TERM_BR || mt == TERM_SWITCH) {
              let s0 = fn.blkSucc0[mb];
              if (s0 >= 0 && s0 < n && loopTmp[s0] == (0 as u8)) {
                if (raiseFromToStop(s0, stopPd, exitU)) changed = true;
              }
            }
            if (mt == TERM_BR) {
              let s1 = fn.blkSucc1[mb];
              if (s1 >= 0 && s1 < n && loopTmp[s1] == (0 as u8)) {
                if (raiseFromToStop(s1, stopPd, exitU)) changed = true;
              }
            }
            if (mt == TERM_SWITCH) {
              let swS = fn.blkSwitchStart[mb];
              let swC = fn.blkSwitchCount[mb];
              for (let j = 0; j < swC; j += 1) {
                let sk = fn.switchTargets[swS + j];
                if (sk >= 0 && sk < n && loopTmp[sk] == (0 as u8)) {
                  if (raiseFromToStop(sk, stopPd, exitU)) changed = true;
                }
              }
            }
          }
        }
      }
    }
  }

  for (let v = 0; v < vc; v += 1) {
    fn.setValUniformity(v, valUnif[v] as u8);
  }

  // Enforce barrier & subgroup collective uniformity safety.
  let errs = 0;
  for (let bi = 0; bi < n; bi += 1) {
    let bu = blkUnif[bi];
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = fn.instOp[ii] as i32;
      if (op == MIR_OP_BARRIER && bu != UNIF_WORKGROUP) {
        writeUnifErr(errOut, "barrier reached under non-workgroup-uniform control flow" as u8*, bi, ii);
        errs += 1;
      } else if (op == MIR_OP_SUBGROUP_OP && bu == UNIF_DIVERGENT) {
        writeUnifErr(errOut, "subgroup op reached under divergent control flow" as u8*, bi, ii);
        errs += 1;
      }
      ii = fn.instNext[ii];
    }
  }
  return errs; }
}

// Re-verifies GPU uniformity invariants on a CC_KERNEL function after inlining
// or CFG transformations (helper calls with workgroup_barrier/subgroup ops).
export function mirVerifyUniformityPostInline(mod: MirModule, fn: MirFunc, errOut: ByteBuffer?): i32 {
  if (fn.cc != CC_KERNEL || fn.blkCount <= 0) return 0;
  fn.cfgDirty = 1;
  return mirAnalyzeUniformity(mod, fn, errOut);
}
