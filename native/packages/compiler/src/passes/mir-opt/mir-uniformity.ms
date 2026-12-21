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
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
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

// Computes immediate post-dominator array ipdom[0..n-1] (-1 = virtual exit).
function computePostDoms(fn: MirFunc): i32* {
  let n = fn.blkCount;
  let ipdom = alloc(((n + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= n; i += 1) ipdom[i] = -2; // -2 = uninitialized, -1 = virtual exit

  // Mark exit blocks (RET / UNREACHABLE) as directly post-dominated by virtual exit (-1).
  let isExit = alloc((n + 1) as usize) as u8*;
  for (let i = 0; i < n; i += 1) {
    let t = fn.blkTermOp[i];
    if (t == TERM_RET || t == TERM_UNREACHABLE) {
      isExit[i] = 1 as u8;
      ipdom[i] = -1;
    } else {
      isExit[i] = 0 as u8;
    }
  }

  let intersectPd = (aIn: i32, bIn: i32): i32 => {
    let a = aIn;
    let b = bIn;
    let steps = 0;
    while (a != b && steps < n + 4) {
      if (a == -1 || b == -1) return -1;
      if (a < b) a = ipdom[a];
      else b = ipdom[b];
      if (a == -2 || b == -2) return -1;
      steps += 1;
    }
    return a if a == b else -1;
  };

  let changed = true;
  let iter = 0;
  while (changed && iter < n * 4 + 16) {
    changed = false;
    iter += 1;
    for (let bi = n - 1; bi >= 0; bi -= 1) {
      if (isExit[bi] != (0 as u8)) continue;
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
          newIdom = s1 if newIdom == -2 else intersectPd(newIdom, s1);
        }
      } else if (t == TERM_SWITCH) {
        let defS = fn.blkSucc0[bi];
        if (defS >= 0 && defS < n && ipdom[defS] != -2) newIdom = defS;
        let swS = fn.blkSwitchStart[bi];
        let swC = fn.blkSwitchCount[bi];
        for (let k = 0; k < swC; k += 1) {
          let sk = fn.switchTargets[swS + k];
          if (sk >= 0 && sk < n && ipdom[sk] != -2) {
            newIdom = sk if newIdom == -2 else intersectPd(newIdom, sk);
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
    if (ipdom[i] == -2) ipdom[i] = -1;
  }
  return ipdom;
}

export function mirAnalyzeUniformity(mod: MirModule, fn: MirFunc, errOut: ByteBuffer?): i32 {
  if (fn.blkCount <= 0) return 0;
  if (mod.fnCount < 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let n = fn.blkCount;
  let vc = fn.valCount;
  let ipdom = computePostDoms(fn);

  let blkUnif = alloc(((n + 1) as usize) * 4) as i32*;
  let valUnif = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= n; i += 1) blkUnif[i] = UNIF_WORKGROUP;
  for (let i = 0; i <= vc; i += 1) valUnif[i] = UNIF_WORKGROUP;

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
        } else if (op == MIR_OP_SUBGROUP_OP && fn.instExtra[ii] == SG_SHUFFLE_F32) {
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

  let raiseCtrl = (srcBlk: i32, condU: i32): bool => {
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
              nu = UNIF_DIVERGENT;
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
  return errs;
}
