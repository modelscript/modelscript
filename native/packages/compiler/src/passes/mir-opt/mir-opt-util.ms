// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared zero-generic rewrite, use-count, unlink, hoist, and taint helpers
// for all Canonical SoA MIR optimization passes.
import { scratchAlloc } from "@modelscript/std/mem/arena";
import { MirFunc } from "../../ir/mir";
import {
  instIsVolatile,
  instOvfMode,
  MIR_OP_ADD,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_CONST_INT,
  MIR_OP_DIALECT_OP,
  MIR_OP_FENCE,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NOP,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SDIV,
  MIR_OP_SREM,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  mirOpIsIntDivRem,
  OVF_TRAP,
  SEC_SECRET,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TERM_YIELD,
} from "../../ir/mir-types";

export function mirInitValMap(valCount: i32): i32* {
  unsafe { let m = scratchAlloc(((valCount + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= valCount; i += 1) m[i] = i;
  return m; }
}

export function mirResolveVal(valMap: i32*, v: i32, limit: i32): i32 {
  if (v < 0 || v >= limit) return v;
  let cur = v;
  let steps = 0;
  while (steps < 32) {
    unsafe { let nxt = valMap[cur];
    if (nxt == cur || nxt < 0 || nxt >= limit) break;
    cur = nxt; }
    steps += 1;
  }
  return cur;
}

export function mirReplaceAllUses(fn: MirFunc, valMap: i32*): i32 {
  let lim = fn.valCount;
  if (lim <= 0) return 0;
  let anyChanged = false;
  unsafe {
    for (let v = 0; v < lim; v += 1) {
      let mv = valMap[v];
      if (mv != v) {
        anyChanged = true;
        if (mv >= 0 && mv < lim && valMap[mv] != mv) {
          valMap[v] = mirResolveVal(valMap, mv, lim);
        }
      }
    }
  }
  if (!anyChanged) return 0;
  let replaced = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        let oldV = fn.argPool[as0 + ai];
        if (oldV >= 0 && oldV < lim) {
          let newV = valMap[oldV];
          if (newV != oldV) {
            fn.argPool[as0 + ai] = newV;
            replaced += 1;
          }
        }
      }
      ii = fn.instNext[ii];
    }
    let term = fn.blkTermOp[bi];
    if (term == TERM_BR || term == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < lim) {
        let ncv = valMap[cv];
        if (ncv != cv) {
          fn.blkCondVal[bi] = ncv;
          replaced += 1;
        }
      }
    }
    if (term == TERM_RET || term == TERM_YIELD) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < lim) {
        let nrv = valMap[rv];
        if (nrv != rv) {
          fn.blkRetVal[bi] = nrv;
          replaced += 1;
        }
      }
    }
    if (term == TERM_JMP || term == TERM_BR) {
      let a0c = fn.blkArg0Count[bi];
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < a0c; i += 1) {
        let ov = fn.argPool[a0s + i];
        if (ov >= 0 && ov < lim) {
          let nv = valMap[ov];
          if (nv != ov) {
            fn.argPool[a0s + i] = nv;
            replaced += 1;
          }
        }
      }
    }
    if (term == TERM_BR) {
      let a1c = fn.blkArg1Count[bi];
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < a1c; i += 1) {
        let ov = fn.argPool[a1s + i];
        if (ov >= 0 && ov < lim) {
          let nv = valMap[ov];
          if (nv != ov) {
            fn.argPool[a1s + i] = nv;
            replaced += 1;
          }
        }
      }
    } }
  }
  return replaced;
}

export function mirComputeUseCounts(fn: MirFunc): i32* {
  let vc = fn.valCount;
  unsafe { let uses = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) uses[i] = 0;
  for (let ri = 0; ri < fn.rpoCount; ri += 1) {
    let bi = fn.rpo[ri];
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        let v = fn.argPool[as0 + ai];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
      ii = fn.instNext[ii];
    }
    let term = fn.blkTermOp[bi];
    if (term == TERM_BR || term == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) uses[cv] += 1;
    }
    if (term == TERM_RET || term == TERM_YIELD) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) uses[rv] += 1;
    }
    if (term == TERM_JMP || term == TERM_BR) {
      let a0c = fn.blkArg0Count[bi];
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < a0c; i += 1) {
        let v = fn.argPool[a0s + i];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
    }
    if (term == TERM_BR) {
      let a1c = fn.blkArg1Count[bi];
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < a1c; i += 1) {
        let v = fn.argPool[a1s + i];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
    }
  }
  return uses; }
}

// Compute use counts across ALL blocks (safe even when checking pointer escape).
export function mirComputeAllBlockUseCounts(fn: MirFunc): i32* {
  let vc = fn.valCount;
  unsafe { let uses = scratchAlloc(((vc + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= vc; i += 1) uses[i] = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let ai = 0; ai < ac; ai += 1) {
        let v = fn.argPool[as0 + ai];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
      ii = fn.instNext[ii];
    }
    let term = fn.blkTermOp[bi];
    if (term == TERM_BR || term == TERM_SWITCH) {
      let cv = fn.blkCondVal[bi];
      if (cv >= 0 && cv < vc) uses[cv] += 1;
    }
    if (term == TERM_RET || term == TERM_YIELD) {
      let rv = fn.blkRetVal[bi];
      if (rv >= 0 && rv < vc) uses[rv] += 1;
    }
    if (term == TERM_JMP || term == TERM_BR) {
      let a0c = fn.blkArg0Count[bi];
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < a0c; i += 1) {
        let v = fn.argPool[a0s + i];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
    }
    if (term == TERM_BR) {
      let a1c = fn.blkArg1Count[bi];
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < a1c; i += 1) {
        let v = fn.argPool[a1s + i];
        if (v >= 0 && v < vc) uses[v] += 1;
      }
    }
  }
  return uses; }
}

export function mirUnlinkInst(fn: MirFunc, ii: i32): void {
  unsafe { let bid = fn.instBlockId[ii];
  if (bid < 0 || bid >= fn.blkCount) return;
  let prev = fn.instPrev[ii];
  let nxt = fn.instNext[ii];
  if (prev >= 0) fn.instNext[prev] = nxt;
  else fn.blkFirstInst[bid] = nxt;
  if (nxt >= 0) fn.instPrev[nxt] = prev;
  else fn.blkLastInst[bid] = prev;
  if (fn.blkInstCount[bid] > 0) fn.blkInstCount[bid] -= 1;
  fn.instPrev[ii] = -1;
  fn.instNext[ii] = -1;
  fn.instOp[ii] = MIR_OP_NOP as u16;
  fn.instBlockId[ii] = -1; }
}

export function mirInsertInstBeforeEnd(fn: MirFunc, bid: i32, ii: i32): void {
  if (bid < 0 || bid >= fn.blkCount) return;
  // Unlink from old block without clearing opcode.
  unsafe { let oldBid = fn.instBlockId[ii];
  if (oldBid >= 0 && oldBid < fn.blkCount) {
    let prev = fn.instPrev[ii];
    let nxt = fn.instNext[ii];
    if (prev >= 0) fn.instNext[prev] = nxt;
    else fn.blkFirstInst[oldBid] = nxt;
    if (nxt >= 0) fn.instPrev[nxt] = prev;
    else fn.blkLastInst[oldBid] = prev;
    if (fn.blkInstCount[oldBid] > 0) fn.blkInstCount[oldBid] -= 1;
  }
  let tail = fn.blkLastInst[bid];
  fn.instBlockId[ii] = bid;
  fn.instPrev[ii] = tail;
  fn.instNext[ii] = -1;
  if (tail >= 0) fn.instNext[tail] = ii;
  else fn.blkFirstInst[bid] = ii;
  fn.blkLastInst[bid] = ii;
  fn.blkInstCount[bid] += 1;
  let dst = fn.instDstVal[ii];
  if (dst >= 0 && dst < fn.valCount) {
    fn.valDefBlock[dst] = bid;
  } }
}

export function mirIsPureHoistable(fn: MirFunc, ii: i32): bool {
  unsafe { let op = fn.instOp[ii] as i32;
  let flags = fn.instFlags[ii] as i32;
  if (instIsVolatile(flags)) return false;
  if (
    op == MIR_OP_NOP ||
    op == MIR_OP_STACK_SLOT ||
    op == MIR_OP_STACK_LOAD ||
    op == MIR_OP_STACK_STORE ||
    op == MIR_OP_LOAD ||
    op == MIR_OP_STORE ||
    op == MIR_OP_GLOBAL_LOAD ||
    op == MIR_OP_GLOBAL_STORE ||
    op == MIR_OP_MEM_COPY ||
    op == MIR_OP_MEM_FILL ||
    op == MIR_OP_MEM_GROW ||
    op == MIR_OP_MEM_ZEROIZE ||
    op == MIR_OP_ND_LOAD ||
    op == MIR_OP_ND_STORE ||
    op == MIR_OP_CALL ||
    op == MIR_OP_CALL_INDIRECT ||
    op == MIR_OP_BUILTIN ||
    op == MIR_OP_ATOMIC_LOAD ||
    op == MIR_OP_ATOMIC_STORE ||
    op == MIR_OP_ATOMIC_RMW ||
    op == MIR_OP_ATOMIC_CAS ||
    op == MIR_OP_FENCE ||
    op == MIR_OP_BARRIER ||
    op == MIR_OP_SUBGROUP_OP ||
    op == MIR_OP_LINEAR_MAKE ||
    op == MIR_OP_LINEAR_CONSUME ||
    op == MIR_OP_PROVED_GUARD ||
    op == MIR_OP_GHOST_ASSERT ||
    op == MIR_OP_GC_NEW ||
    op == MIR_OP_GC_GET ||
    op == MIR_OP_GC_SET ||
    op == MIR_OP_DIALECT_OP
  ) {
    return false;
  }
  if (mirOpIsIntDivRem(op)) {
    if ((fn.instArgCount[ii] as i32) != 2) return false;
    let d = fn.argPool[fn.instArgStart[ii] + 1];
    if (d < 0 || d >= fn.valCount) return false;
    let ddi = fn.valDefInst[d];
    if (ddi < 0 || (fn.instOp[ddi] as i32) != MIR_OP_CONST_INT) return false;
    let imm = fn.instImm64[ddi];
    if (imm == (0 as i64)) return false;
    if ((op == MIR_OP_SDIV || op == MIR_OP_SREM) && imm == (-1 as i64)) return false;
  }
  if ((op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL) && instOvfMode(flags) == OVF_TRAP) {
    return false;
  } }
  return true;
}

export function mirIsSecretVal(fn: MirFunc, v: i32): bool {
  return v >= 0 && v < fn.valCount && ((fn.getValSecLabel(v) as i32) & SEC_SECRET) != 0;
}

export function mirComputeSecretTaint(fn: MirFunc): u8* {
  let vc = fn.valCount;
  unsafe { let sec = scratchAlloc((vc + 1) as usize) as u8*;
  if (fn.hasValMeta == 0) return sec;
  for (let v = 0; v < vc; v += 1) {
    sec[v] = (1 if ((fn.getValSecLabel(v) as i32) & SEC_SECRET) != 0 else 0) as u8;
  }
  let changed = true;
  let iters = 0;
  while (changed && iters < 16) {
    changed = false;
    iters += 1;
    for (let ri = 0; ri < fn.rpoCount; ri += 1) {
      let bi = fn.rpo[ri];
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let dst = fn.instDstVal[ii];
        if (dst >= 0 && dst < vc && sec[dst] == 0u8) {
          let ac = fn.instArgCount[ii] as i32;
          let as0 = fn.instArgStart[ii];
          for (let ai = 0; ai < ac; ai += 1) {
            let av = fn.argPool[as0 + ai];
            if (av >= 0 && av < vc && sec[av] != 0u8) {
              sec[dst] = 1u8;
              changed = true;
              break;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }
  return sec; }
}
