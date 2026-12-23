// SPDX-License-Identifier: AGPL-3.0-or-later
// MIR Scalar Evolution (SCEV) Closed-Form Loop Reduction Pass (`mir-scev.ms`):
// Replaces pure, single-latch, single-exit canonical integer loops with exact
// wrapping-safe (mod 2^W) closed-form expressions:
//   - Primary IV: `iv = {start, +, step}` with positive constant `step > 0` (`OVF_WRAP`)
//   - Degree-0 accumulators: `acc_next = acc +/- c` -> `acc_0 +/- T * c`
//   - Degree-1 accumulators: `acc_next = acc + a*iv + b`
//       -> `acc_0 + T * (a * i_0 + b) + (a * step) * tri(T)`
//       where `tri(T) = select((T & 1) == 0, (T >>> 1) * (T - 1), T * ((T - 1) >>> 1))`
// Zero generics, zero closures; Stage-0 bootstrap compatible.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import {
  instIsVolatile,
  instOvfMode,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_ATOMIC_CAS,
  MIR_OP_ATOMIC_LOAD,
  MIR_OP_ATOMIC_RMW,
  MIR_OP_ATOMIC_STORE,
  MIR_OP_BARRIER,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CALL_INDIRECT,
  MIR_OP_COPY,
  MIR_OP_CONST_INT,
  MIR_OP_DIALECT_OP,
  MIR_OP_FENCE,
  MIR_OP_GC_GET,
  MIR_OP_GC_NEW,
  MIR_OP_GC_SET,
  MIR_OP_GHOST_ASSERT,
  MIR_OP_GLOBAL_LOAD,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_LINEAR_CONSUME,
  MIR_OP_LINEAR_MAKE,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_NEG,
  MIR_OP_PROVED_GUARD,
  MIR_OP_SELECT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_SUBGROUP_OP,
  MIR_OP_UDIV,
  MIR_TY_INT,
  mirOpIsIntDivRem,
  mirOpIsSideEffecting,
  OVF_TRAP,
  OVF_WRAP,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TERM_SWITCH,
  TY_MIR_BOOL,
  VF_NOTRAP,
} from "../../ir/mir-types";
import { mirInitValMap, mirReplaceAllUses } from "./mir-opt-util";

function isInt32Or64Ty(mod: MirModule, ty: i32): bool {
  if (ty < 0 || ty >= mod.tyCount) return false;
  unsafe {
    return mod.tyKind[ty] == MIR_TY_INT && (mod.tyBits[ty] == 32 || mod.tyBits[ty] == 64);
  }
}

function intBits(mod: MirModule, ty: i32): i32 {
  unsafe {
    return mod.tyBits[ty];
  }
}

function followCopies(fn: MirFunc, v: i32): i32 {
  let cur = v;
  let steps = 0;
  while (steps < 16 && cur >= 0 && cur < fn.valCount) {
    unsafe {
      let di = fn.valDefInst[cur];
      if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_COPY || (fn.instArgCount[di] as i32) < 1) break;
      let nxt = fn.argPool[fn.instArgStart[di]];
      if (nxt == cur) break;
      cur = nxt;
    }
    steps += 1;
  }
  return cur;
}

function isConstIntVal(fn: MirFunc, v: i32): bool {
  let cv = followCopies(fn, v);
  if (cv < 0 || cv >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[cv];
    return di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT;
  }
}

function getConstIntVal(fn: MirFunc, v: i32): i64 {
  let cv = followCopies(fn, v);
  unsafe {
    return fn.instImm64[fn.valDefInst[cv]];
  }
}

function isValInLoop(fn: MirFunc, inLoop: u8*, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let db = fn.valDefBlock[v];
    return db >= 0 && db < fn.blkCount && inLoop[db] != 0u8;
  }
}

function isLoopInvariantVal(fn: MirFunc, inLoop: u8*, v: i32): bool {
  let cv = followCopies(fn, v);
  if (cv < 0 || cv >= fn.valCount) return false;
  if (isConstIntVal(fn, cv)) return true;
  return !isValInLoop(fn, inLoop, cv);
}

function isPureScevInst(fn: MirFunc, ii: i32): bool {
  unsafe {
    let op = fn.instOp[ii] as i32;
    let flags = fn.instFlags[ii] as i32;
    if (instIsVolatile(flags)) return false;
    if (mirOpIsSideEffecting(op)) return false;
    if (
      op == MIR_OP_LOAD ||
      op == MIR_OP_STORE ||
      op == MIR_OP_STACK_SLOT ||
      op == MIR_OP_STACK_LOAD ||
      op == MIR_OP_STACK_STORE ||
      op == MIR_OP_GLOBAL_LOAD ||
      op == MIR_OP_GLOBAL_STORE ||
      op == MIR_OP_MEM_COPY ||
      op == MIR_OP_MEM_FILL ||
      op == MIR_OP_MEM_GROW ||
      op == MIR_OP_MEM_ZEROIZE ||
      op == MIR_OP_ND_LOAD ||
      op == MIR_OP_ND_STORE ||
      op == MIR_OP_BUILTIN ||
      op == MIR_OP_CALL ||
      op == MIR_OP_CALL_INDIRECT ||
      op == MIR_OP_GC_NEW ||
      op == MIR_OP_GC_GET ||
      op == MIR_OP_GC_SET ||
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
      op == MIR_OP_DIALECT_OP
    ) {
      return false;
    }
    if (mirOpIsIntDivRem(op)) return false;
    if (
      (op == MIR_OP_ADD || op == MIR_OP_SUB || op == MIR_OP_MUL || op == MIR_OP_NEG) &&
      instOvfMode(flags) == OVF_TRAP
    ) {
      return false;
    }
  }
  return true;
}

function getEdgeArg(fn: MirFunc, src: i32, dst: i32, idx: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) {
      if (idx >= 0 && idx < fn.blkArg0Count[src]) return fn.argPool[fn.blkArg0Start[src] + idx];
      return -1;
    }
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst && idx >= 0 && idx < fn.blkArg0Count[src]) {
        return fn.argPool[fn.blkArg0Start[src] + idx];
      }
      if (fn.blkSucc1[src] == dst && idx >= 0 && idx < fn.blkArg1Count[src]) {
        return fn.argPool[fn.blkArg1Start[src] + idx];
      }
    }
  }
  return -1;
}

function getEdgeArgStart(fn: MirFunc, src: i32, dst: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) return fn.blkArg0Start[src];
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst) return fn.blkArg0Start[src];
      if (fn.blkSucc1[src] == dst) return fn.blkArg1Start[src];
    }
  }
  return 0;
}

function getEdgeArgCount(fn: MirFunc, src: i32, dst: i32): i32 {
  unsafe {
    let term = fn.blkTermOp[src];
    if (term == TERM_JMP && fn.blkSucc0[src] == dst) return fn.blkArg0Count[src];
    if (term == TERM_BR) {
      if (fn.blkSucc0[src] == dst) return fn.blkArg0Count[src];
      if (fn.blkSucc1[src] == dst) return fn.blkArg1Count[src];
    }
  }
  return 0;
}

function hasUseOutsideLoop(fn: MirFunc, inLoop: u8*, val: i32): bool {
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe {
      if (inLoop[bi] != 0u8 || fn.rpoPos[bi] < 0) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          if (fn.argPool[as0 + ai] == val) return true;
        }
        ii = fn.instNext[ii];
      }
      let term = fn.blkTermOp[bi];
      if ((term == TERM_BR || term == TERM_SWITCH) && fn.blkCondVal[bi] == val) return true;
      if (term == TERM_RET && fn.blkRetVal[bi] == val) return true;
      let a0c = fn.blkArg0Count[bi];
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < a0c; i += 1) {
        if (fn.argPool[a0s + i] == val) return true;
      }
      let a1c = fn.blkArg1Count[bi];
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < a1c; i += 1) {
        if (fn.argPool[a1s + i] == val) return true;
      }
    }
  }
  return false;
}

function exitHasOnlyLoopPreds(fn: MirFunc, inLoop: u8*, exitBlk: i32): bool {
  unsafe {
    let ps = fn.blkPredStart[exitBlk];
    let pc = fn.blkPredCount[exitBlk];
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (p < 0 || p >= fn.blkCount || inLoop[p] == 0u8) return false;
    }
    return pc > 0;
  }
}

function invertCc(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return MIR_CC_NE;
    case MIR_CC_NE: return MIR_CC_EQ;
    case MIR_CC_SLT: return MIR_CC_SGE;
    case MIR_CC_SLE: return MIR_CC_SGT;
    case MIR_CC_SGT: return MIR_CC_SLE;
    case MIR_CC_SGE: return MIR_CC_SLT;
    case MIR_CC_ULT: return MIR_CC_UGE;
    case MIR_CC_ULE: return MIR_CC_UGT;
    case MIR_CC_UGT: return MIR_CC_ULE;
    case MIR_CC_UGE: return MIR_CC_ULT;
    default: return -1;
  }
}

function swapCc(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return MIR_CC_EQ;
    case MIR_CC_NE: return MIR_CC_NE;
    case MIR_CC_SLT: return MIR_CC_SGT;
    case MIR_CC_SLE: return MIR_CC_SGE;
    case MIR_CC_SGT: return MIR_CC_SLT;
    case MIR_CC_SGE: return MIR_CC_SLE;
    case MIR_CC_ULT: return MIR_CC_UGT;
    case MIR_CC_ULE: return MIR_CC_UGE;
    case MIR_CC_UGT: return MIR_CC_ULT;
    case MIR_CC_UGE: return MIR_CC_ULE;
    default: return -1;
  }
}

// Accumulator recurrence descriptors (stored per header param in scratch arrays):
//   ACC_KIND_IV        = 1  (`iv = {start, +, step}`)
//   ACC_KIND_INVARIANT = 2  (`p_next = p`)
//   ACC_KIND_DEG0      = 3  (`acc_next = acc + c` or `acc - c`, c invariant)
//   ACC_KIND_DEG1      = 4  (`acc_next = acc +/- (a * iv + b)`, a/b invariant)
const ACC_KIND_IV: i32 = 1;
const ACC_KIND_INVARIANT: i32 = 2;
const ACC_KIND_DEG0: i32 = 3;
const ACC_KIND_DEG1: i32 = 4;

// Represent a term `aVal * iv + bVal` as (aVal, aNeg, bVal, bNeg) where
// aVal == -1 means a == 0, aVal == -2 means a == 1 (so aNeg=1 means -1).
// bVal == -1 means b == 0.
@alloc(ManualScratch)
function matchAffineTerm(
  fn: MirFunc,
  inLoop: u8*,
  iv: i32,
  ivTy: i32,
  exprVal: i32,
  outInfo: i32*, // [0]=aKind (0=zero, 1=one, 2=val), [1]=aVal, [2]=aNeg, [3]=bKind (0=zero, 2=val), [4]=bVal, [5]=bNeg
  depth: i32
): bool {
  if (depth > 4) return false;
  let v = followCopies(fn, exprVal);
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    if (fn.valTy[v] != ivTy) return false;
    if (v == iv) {
      outInfo[0] = 1; outInfo[1] = -1; outInfo[2] = 0;
      outInfo[3] = 0; outInfo[4] = -1; outInfo[5] = 0;
      return true;
    }
    if (isLoopInvariantVal(fn, inLoop, v)) {
      outInfo[0] = 0; outInfo[1] = -1; outInfo[2] = 0;
      outInfo[3] = 2; outInfo[4] = v; outInfo[5] = 0;
      return true;
    }
    let di = fn.valDefInst[v];
    if (di < 0) return false;
    let op = fn.instOp[di] as i32;
    let flags = fn.instFlags[di] as i32;
    if (instOvfMode(flags) != OVF_WRAP) return false;
    let ac = fn.instArgCount[di] as i32;
    let as0 = fn.instArgStart[di];

    if (op == MIR_OP_NEG && ac == 1) {
      let ok = matchAffineTerm(fn, inLoop, iv, ivTy, fn.argPool[as0], outInfo, depth + 1);
      if (!ok) return false;
      if (outInfo[0] != 0) outInfo[2] = 1 - outInfo[2];
      if (outInfo[3] != 0) outInfo[5] = 1 - outInfo[5];
      return true;
    }
    if (op == MIR_OP_MUL && ac == 2) {
      let lhs = followCopies(fn, fn.argPool[as0]);
      let rhs = followCopies(fn, fn.argPool[as0 + 1]);
      if (lhs == iv && isLoopInvariantVal(fn, inLoop, rhs)) {
        outInfo[0] = 2; outInfo[1] = rhs; outInfo[2] = 0;
        outInfo[3] = 0; outInfo[4] = -1; outInfo[5] = 0;
        return true;
      }
      if (rhs == iv && isLoopInvariantVal(fn, inLoop, lhs)) {
        outInfo[0] = 2; outInfo[1] = lhs; outInfo[2] = 0;
        outInfo[3] = 0; outInfo[4] = -1; outInfo[5] = 0;
        return true;
      }
      return false;
    }
    if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && ac == 2) {
      let sub = 1 if op == MIR_OP_SUB else 0;
      let li = scratchAlloc(24 as usize) as i32*;
      let ri = scratchAlloc(24 as usize) as i32*;
      if (!matchAffineTerm(fn, inLoop, iv, ivTy, fn.argPool[as0], li, depth + 1)) return false;
      if (!matchAffineTerm(fn, inLoop, iv, ivTy, fn.argPool[as0 + 1], ri, depth + 1)) return false;
      if (sub != 0) {
        if (ri[0] != 0) ri[2] = 1 - ri[2];
        if (ri[3] != 0) ri[5] = 1 - ri[5];
      }
      // Combine only if at most one side has an `iv` term and at most one side has a `b` term.
      if (li[0] != 0 && ri[0] != 0) return false;
      if (li[3] != 0 && ri[3] != 0) return false;
      if (li[0] != 0) {
        outInfo[0] = li[0]; outInfo[1] = li[1]; outInfo[2] = li[2];
      } else {
        outInfo[0] = ri[0]; outInfo[1] = ri[1]; outInfo[2] = ri[2];
      }
      if (li[3] != 0) {
        outInfo[3] = li[3]; outInfo[4] = li[4]; outInfo[5] = li[5];
      } else {
        outInfo[3] = ri[3]; outInfo[4] = ri[4]; outInfo[5] = ri[5];
      }
      return true;
    }
  }
  return false;
}

// Decompose `exprVal` into `acc + delta` (with coeff +1 on `acc`) where `delta`
// is an affine term in `iv` (`a*iv + b`), supporting nested chains like `(acc + b) + a*iv`.
@alloc(ManualScratch)
function decomposeAccDelta(
  fn: MirFunc,
  inLoop: u8*,
  acc: i32,
  iv: i32,
  ivTy: i32,
  exprVal: i32,
  outA: i32*, // [0]=aKind, [1]=aVal, [2]=aNeg, [3]=bKind, [4]=bVal, [5]=bNeg
  outFoundAcc: i32*, // [0]=1 if acc matched once
  depth: i32
): bool {
  if (depth > 4) return false;
  let v = followCopies(fn, exprVal);
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    if (fn.valTy[v] != ivTy) return false;
    if (v == acc) {
      if (outFoundAcc[0] != 0) return false;
      outFoundAcc[0] = 1;
      return true;
    }
    let di = fn.valDefInst[v];
    if (di >= 0) {
      let op = fn.instOp[di] as i32;
      let flags = fn.instFlags[di] as i32;
      if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && (fn.instArgCount[di] as i32) == 2 && instOvfMode(flags) == OVF_WRAP) {
        let lhs = followCopies(fn, fn.argPool[fn.instArgStart[di]]);
        let rhs = followCopies(fn, fn.argPool[fn.instArgStart[di] + 1]);
        let isSub = op == MIR_OP_SUB;
        // Try matching acc on lhs first, with rhs as affine delta.
        let savedFound = outFoundAcc[0];
        let rhsAff = scratchAlloc(24 as usize) as i32*;
        if (savedFound == 0 && matchAffineTerm(fn, inLoop, iv, ivTy, rhs, rhsAff, 0)) {
          let prevA = outA[0]; let prevAV = outA[1]; let prevAN = outA[2];
          let prevB = outA[3]; let prevBV = outA[4]; let prevBN = outA[5];
          if (isSub) {
            if (rhsAff[0] != 0) rhsAff[2] = 1 - rhsAff[2];
            if (rhsAff[3] != 0) rhsAff[5] = 1 - rhsAff[5];
          }
          if (!(prevA != 0 && rhsAff[0] != 0) && !(prevB != 0 && rhsAff[3] != 0)) {
            if (rhsAff[0] != 0) { outA[0] = rhsAff[0]; outA[1] = rhsAff[1]; outA[2] = rhsAff[2]; }
            if (rhsAff[3] != 0) { outA[3] = rhsAff[3]; outA[4] = rhsAff[4]; outA[5] = rhsAff[5]; }
            if (decomposeAccDelta(fn, inLoop, acc, iv, ivTy, lhs, outA, outFoundAcc, depth + 1)) {
              return true;
            }
            outA[0] = prevA; outA[1] = prevAV; outA[2] = prevAN;
            outA[3] = prevB; outA[4] = prevBV; outA[5] = prevBN;
            outFoundAcc[0] = savedFound;
          }
        }
        // Try matching acc on rhs (only for ADD, since SUB gives -acc).
        if (!isSub && savedFound == 0) {
          let lhsAff = scratchAlloc(24 as usize) as i32*;
          if (matchAffineTerm(fn, inLoop, iv, ivTy, lhs, lhsAff, 0)) {
            let prevA = outA[0]; let prevAV = outA[1]; let prevAN = outA[2];
            let prevB = outA[3]; let prevBV = outA[4]; let prevBN = outA[5];
            if (!(prevA != 0 && lhsAff[0] != 0) && !(prevB != 0 && lhsAff[3] != 0)) {
              if (lhsAff[0] != 0) { outA[0] = lhsAff[0]; outA[1] = lhsAff[1]; outA[2] = lhsAff[2]; }
              if (lhsAff[3] != 0) { outA[3] = lhsAff[3]; outA[4] = lhsAff[4]; outA[5] = lhsAff[5]; }
              if (decomposeAccDelta(fn, inLoop, acc, iv, ivTy, rhs, outA, outFoundAcc, depth + 1)) {
                return true;
              }
              outA[0] = prevA; outA[1] = prevAV; outA[2] = prevAN;
              outA[3] = prevB; outA[4] = prevBV; outA[5] = prevBN;
              outFoundAcc[0] = savedFound;
            }
          }
        }
      }
    }
  }
  return false;
}

// Match `iv_next = iv + step` with positive constant `step > 0` (`OVF_WRAP`).
// Returns step (> 0), or 0 if not matched.
function matchIvStep(fn: MirFunc, ivNext: i32, iv: i32, bits: i32): i64 {
  let v = followCopies(fn, ivNext);
  if (v < 0 || v >= fn.valCount) return 0 as i64;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_ADD || (fn.instArgCount[di] as i32) != 2) return 0 as i64;
    if (instOvfMode(fn.instFlags[di] as i32) != OVF_WRAP) return 0 as i64;
    let as0 = fn.instArgStart[di];
    let a = followCopies(fn, fn.argPool[as0]);
    let b = followCopies(fn, fn.argPool[as0 + 1]);
    let cVal = -1;
    if (a == iv && isConstIntVal(fn, b)) cVal = b;
    else if (b == iv && isConstIntVal(fn, a)) cVal = a;
    else return 0 as i64;
    let raw = getConstIntVal(fn, cVal);
    if (bits == 32) {
      let s32 = raw as i32;
      if (s32 <= 0) return 0 as i64;
      return s32 as i64;
    }
    if (raw <= (0 as i64)) return 0 as i64;
    return raw;
  }
}

@alloc(ManualScratch)
function tryScevLoop(mod: MirModule, fn: MirFunc, hdr: i32, inLoop: u8*): bool {
  let nb = fn.blkCount;
  unsafe {
    if (fn.rpoPos[hdr] < 0) return false;
    if (fn.blkTermOp[hdr] != TERM_BR) return false;
    let hpCnt = fn.blkParamCount[hdr];
    if (hpCnt <= 0) return false;

    let ps = fn.blkPredStart[hdr];
    let pc = fn.blkPredCount[hdr];
    let pre = -1;
    let preCount = 0;
    let latch = -1;
    let latchCount = 0;
    for (let pi = 0; pi < pc; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, hdr, p)) {
        latch = p;
        latchCount += 1;
      } else {
        pre = p;
        preCount += 1;
      }
    }
    if (latchCount != 1 || preCount != 1 || pre < 0 || latch < 0) return false;
    if (fn.blkTermOp[pre] != TERM_JMP || fn.blkSucc0[pre] != hdr) return false;
    if (getEdgeArgCount(fn, pre, hdr) != hpCnt || getEdgeArgCount(fn, latch, hdr) != hpCnt) return false;

    for (let i = 0; i < nb; i += 1) inLoop[i] = 0u8;
    inLoop[hdr] = 1u8;

    let s0 = fn.blkSucc0[hdr];
    let s1 = fn.blkSucc1[hdr];
    let body = -1;
    let exitBlk = -1;
    let loopIsThen = false;

    if (latch == hdr) {
      if (s0 == hdr && s1 != hdr && s1 >= 0 && s1 < nb) {
        exitBlk = s1;
        loopIsThen = true;
      } else if (s1 == hdr && s0 != hdr && s0 >= 0 && s0 < nb) {
        exitBlk = s0;
        loopIsThen = false;
      } else {
        return false;
      }
    } else {
      if (fn.blkTermOp[latch] != TERM_JMP || fn.blkSucc0[latch] != hdr) return false;
      if (fn.blkParamCount[latch] != 0) return false;
      if (fn.blkPredCount[latch] != 1 || fn.preds[fn.blkPredStart[latch]] != hdr) return false;
      if (s0 == latch && s1 != latch && s1 != hdr && s1 >= 0 && s1 < nb) {
        exitBlk = s1;
        loopIsThen = true;
      } else if (s1 == latch && s0 != latch && s0 != hdr && s0 >= 0 && s0 < nb) {
        exitBlk = s0;
        loopIsThen = false;
      } else {
        return false;
      }
      body = latch;
      inLoop[body] = 1u8;
    }

    // Verify all instructions in loop are strictly pure and trap-free.
    let chk = hdr;
    while (chk >= 0) {
      let ii = fn.blkFirstInst[chk];
      while (ii >= 0) {
        if (!isPureScevInst(fn, ii)) return false;
        ii = fn.instNext[ii];
      }
      if (chk == body) break;
      chk = body;
    }

    // Parse header branch condition `ICMP(cc, iv, bound)`.
    let condVal = followCopies(fn, fn.blkCondVal[hdr]);
    if (condVal < 0 || condVal >= fn.valCount) return false;
    let ci = fn.valDefInst[condVal];
    if (ci < 0 || (fn.instOp[ci] as i32) != MIR_OP_ICMP || (fn.instArgCount[ci] as i32) != 2) return false;
    let cc = fn.instExtra[ci];
    if (!loopIsThen) {
      cc = invertCc(cc);
      if (cc < 0) return false;
    }
    let cLhs = followCopies(fn, fn.argPool[fn.instArgStart[ci]]);
    let cRhs = followCopies(fn, fn.argPool[fn.instArgStart[ci] + 1]);
    let hpStart = fn.blkParamStart[hdr];

    let ivIdx = -1;
    let iv = -1;
    let bound = -1;
    for (let k = 0; k < hpCnt; k += 1) {
      let pv = fn.argPool[hpStart + k];
      if (cLhs == pv && isLoopInvariantVal(fn, inLoop, cRhs)) {
        ivIdx = k; iv = pv; bound = cRhs;
        break;
      }
      if (cRhs == pv && isLoopInvariantVal(fn, inLoop, cLhs)) {
        let sc = swapCc(cc);
        if (sc >= 0) {
          cc = sc;
          ivIdx = k; iv = pv; bound = cLhs;
          break;
        }
      }
    }
    if (ivIdx < 0 || iv < 0 || bound < 0) return false;
    if (cc != MIR_CC_SLT && cc != MIR_CC_SLE && cc != MIR_CC_ULT && cc != MIR_CC_ULE && cc != MIR_CC_NE) {
      return false;
    }

    let ivTy = fn.valTy[iv];
    if (!isInt32Or64Ty(mod, ivTy)) return false;
    if (!mod.typeEquals(fn.valTy[bound], ivTy)) return false;
    let bits = intBits(mod, ivTy);

    let ivStart = getEdgeArg(fn, pre, hdr, ivIdx);
    let ivNext = getEdgeArg(fn, latch, hdr, ivIdx);
    if (ivStart < 0 || ivNext < 0) return false;
    let step = matchIvStep(fn, ivNext, iv, bits);
    if (step <= (0 as i64)) return false;

    // Verify exact wrapping-safe trip count feasibility.
    let sMax: i64 = (2147483647 as i64) if bits == 32 else (9223372036854775807 as i64);
    let uMaxU64: u64 = (4294967295 as u64) if bits == 32 else (0xffffffffffffffff as u64);
    let needDiv = false;
    let isLe = cc == MIR_CC_SLE || cc == MIR_CC_ULE;

    if (cc == MIR_CC_NE) {
      if (step != (1 as i64)) return false;
    } else if (isLe) {
      if (step != (1 as i64)) return false;
      if (!isConstIntVal(fn, bound)) return false;
      let bVal = getConstIntVal(fn, bound);
      if (cc == MIR_CC_SLE) {
        let bs = (bVal as i32) as i64 if bits == 32 else bVal;
        if (bs >= sMax) return false;
      } else {
        let bu = ((bVal as u32) as u64) if bits == 32 else (bVal as u64);
        if (bu >= uMaxU64) return false;
      }
    } else if (step > (1 as i64)) {
      if (!isConstIntVal(fn, bound)) return false;
      let bVal = getConstIntVal(fn, bound);
      if (cc == MIR_CC_SLT) {
        let bs = (bVal as i32) as i64 if bits == 32 else bVal;
        if (bs > sMax - (step - (1 as i64))) return false;
      } else {
        let bu = ((bVal as u32) as u64) if bits == 32 else (bVal as u64);
        let margin = (step - (1 as i64)) as u64;
        if (margin > uMaxU64 || bu > uMaxU64 - margin) return false;
      }
      needDiv = true;
    }

    // Classify every header block parameter.
    let accKinds = scratchAlloc((hpCnt as usize) * 4) as i32*;
    let accData = scratchAlloc((hpCnt as usize) * 24) as i32*; // 6 ints per param (affine term)
    let hasDeg1 = false;
    for (let k = 0; k < hpCnt; k += 1) {
      if (k == ivIdx) {
        accKinds[k] = ACC_KIND_IV;
        continue;
      }
      let p = fn.argPool[hpStart + k];
      let pNext = followCopies(fn, getEdgeArg(fn, latch, hdr, k));
      if (pNext == p) {
        accKinds[k] = ACC_KIND_INVARIANT;
        continue;
      }
      if (!mod.typeEquals(fn.valTy[p], ivTy)) return false;

      let slot = ((accData as usize) + ((k * 24) as usize)) as i32*;
      slot[0] = 0; slot[1] = -1; slot[2] = 0;
      slot[3] = 0; slot[4] = -1; slot[5] = 0;
      let foundAcc = scratchAlloc(4 as usize) as i32*;
      foundAcc[0] = 0;
      if (!decomposeAccDelta(fn, inLoop, p, iv, ivTy, pNext, slot, foundAcc, 0) || foundAcc[0] == 0) {
        return false;
      }
      if (slot[0] != 0) {
        accKinds[k] = ACC_KIND_DEG1;
        hasDeg1 = true;
      } else if (slot[3] != 0) {
        accKinds[k] = ACC_KIND_DEG0;
      } else {
        // p_next = p + 0 -> invariant
        accKinds[k] = ACC_KIND_INVARIANT;
      }
    }

    // Ensure no internal instruction escapes, and exit edge only references header params or invariants.
    let eArgStart = getEdgeArgStart(fn, hdr, exitBlk);
    let eArgCount = getEdgeArgCount(fn, hdr, exitBlk);
    if (eArgCount != fn.blkParamCount[exitBlk]) return false;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      if (isValInLoop(fn, inLoop, ev)) {
        let isHdrParam = false;
        for (let j = 0; j < hpCnt; j += 1) {
          if (fn.argPool[hpStart + j] == ev) { isHdrParam = true; break; }
        }
        if (!isHdrParam) return false;
      }
    }
    let chk2 = hdr;
    while (chk2 >= 0) {
      let ii = fn.blkFirstInst[chk2];
      while (ii >= 0) {
        let d = fn.instDstVal[ii];
        if (d >= 0 && hasUseOutsideLoop(fn, inLoop, d)) return false;
        ii = fn.instNext[ii];
      }
      if (chk2 == body) break;
      chk2 = body;
    }

    let exitOnlyLoop = exitHasOnlyLoopPreds(fn, inLoop, exitBlk);
    if (!exitOnlyLoop) {
      for (let k = 0; k < hpCnt; k += 1) {
        if (hasUseOutsideLoop(fn, inLoop, fn.argPool[hpStart + k])) return false;
      }
    }

    // Emit exact closed form in `pre`.
    let bld = new MirBuilder(mod, fn);
    bld.positionAtBlock(pre);
    let zeroV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 0 as i64, 0);
    let oneV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, 1 as i64, 0);

    let diff = bld.appendInst2(MIR_OP_SUB, ivTy, OVF_WRAP, 0, 0 as i64, 0, bound, ivStart);
    let trip = -1;
    if (cc == MIR_CC_NE) {
      trip = diff;
    } else if (isLe) {
      let condLe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, ivStart, bound);
      let cnt = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, diff, oneV);
      trip = bld.appendInst3(MIR_OP_SELECT, ivTy, 0, 0, 0 as i64, 0, condLe, cnt, zeroV);
    } else if (!needDiv) {
      let condLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, ivStart, bound);
      trip = bld.appendInst3(MIR_OP_SELECT, ivTy, 0, 0, 0 as i64, 0, condLt, diff, zeroV);
    } else {
      let condLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, ivStart, bound);
      let dm1 = bld.appendInst2(MIR_OP_SUB, ivTy, OVF_WRAP, 0, 0 as i64, 0, diff, oneV);
      let stepV = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, step, 0);
      let q = bld.appendInst2(MIR_OP_UDIV, ivTy, 0, 0, 0 as i64, 0, dm1, stepV);
      fn.orValFlags(q, VF_NOTRAP);
      let cnt = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, q, oneV);
      trip = bld.appendInst3(MIR_OP_SELECT, ivTy, 0, 0, 0 as i64, 0, condLt, cnt, zeroV);
    }

    // Compute overflow-free triangular number tri(T) = T*(T-1)/2 (mod 2^W) if needed.
    // Uses unsigned LSHR so it is exact for T >= 2^(W-1).
    let triT = -1;
    let stepConstV = -1;
    if (hasDeg1) {
      let tm1 = bld.appendInst2(MIR_OP_SUB, ivTy, OVF_WRAP, 0, 0 as i64, 0, trip, oneV);
      let tLow = bld.appendInst2(MIR_OP_AND, ivTy, 0, 0, 0 as i64, 0, trip, oneV);
      let tEven = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, tLow, zeroV);
      let tHalf = bld.appendInst2(MIR_OP_LSHR, ivTy, 0, 0, 0 as i64, 0, trip, oneV);
      let tm1Half = bld.appendInst2(MIR_OP_LSHR, ivTy, 0, 0, 0 as i64, 0, tm1, oneV);
      let evenProd = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, tHalf, tm1);
      let oddProd = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, trip, tm1Half);
      triT = bld.appendInst3(MIR_OP_SELECT, ivTy, 0, 0, 0 as i64, 0, tEven, evenProd, oddProd);
      stepConstV = oneV if step == (1 as i64) else bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, step, 0);
    }

    // Snapshot header params and compute exit values for every header param.
    let hdrParams = scratchAlloc((hpCnt as usize) * 4) as i32*;
    let exitVals = scratchAlloc((hpCnt as usize) * 4) as i32*;
    for (let k = 0; k < hpCnt; k += 1) {
      let p = fn.argPool[hpStart + k];
      hdrParams[k] = p;
      let pInit = getEdgeArg(fn, pre, hdr, k);
      let kind = accKinds[k];
      if (kind == ACC_KIND_INVARIANT) {
        exitVals[k] = pInit;
      } else if (kind == ACC_KIND_IV) {
        let delta = trip;
        if (step != (1 as i64)) {
          let sv = stepConstV;
          if (sv < 0) sv = bld.appendInst0(MIR_OP_CONST_INT, ivTy, 0, 0, step, 0);
          delta = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, trip, sv);
        }
        exitVals[k] = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, pInit, delta);
      } else if (kind == ACC_KIND_DEG0) {
        let slot = ((accData as usize) + ((k * 24) as usize)) as i32*;
        let bv = slot[4];
        let bNeg = slot[5] != 0;
        let prod = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, trip, bv);
        if (bNeg) {
          exitVals[k] = bld.appendInst2(MIR_OP_SUB, ivTy, OVF_WRAP, 0, 0 as i64, 0, pInit, prod);
        } else {
          exitVals[k] = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, pInit, prod);
        }
      } else {
        // Degree-1: acc_0 + T * (a * i_0 + b) + (a * step) * tri(T)
        let slot = ((accData as usize) + ((k * 24) as usize)) as i32*;
        let aKind = slot[0];
        let aVal = slot[1];
        let aNeg = slot[2] != 0;
        let bKind = slot[3];
        let bVal = slot[4];
        let bNeg = slot[5] != 0;

        let aSigned = -1;
        let ai0 = -1;
        if (aKind == 1) {
          aSigned = bld.appendInst1(MIR_OP_NEG, ivTy, OVF_WRAP, 0, 0 as i64, 0, oneV) if aNeg else oneV;
          ai0 = bld.appendInst1(MIR_OP_NEG, ivTy, OVF_WRAP, 0, 0 as i64, 0, ivStart) if aNeg else ivStart;
        } else {
          aSigned = bld.appendInst1(MIR_OP_NEG, ivTy, OVF_WRAP, 0, 0 as i64, 0, aVal) if aNeg else aVal;
          ai0 = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, aSigned, ivStart);
        }

        let base = ai0;
        if (bKind != 0) {
          if (bNeg) base = bld.appendInst2(MIR_OP_SUB, ivTy, OVF_WRAP, 0, 0 as i64, 0, ai0, bVal);
          else base = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, ai0, bVal);
        }
        let linTerm = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, trip, base);
        let aStep = aSigned if step == (1 as i64) else bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, aSigned, stepConstV);
        let quadTerm = bld.appendInst2(MIR_OP_MUL, ivTy, OVF_WRAP, 0, 0 as i64, 0, aStep, triT);
        let totalDelta = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, linTerm, quadTerm);
        exitVals[k] = bld.appendInst2(MIR_OP_ADD, ivTy, OVF_WRAP, 0, 0 as i64, 0, pInit, totalDelta);
      }
    }

    // Redirect pre -> exitBlk with substituted exit block arguments.
    let newArgStart = fn.argCount;
    for (let k = 0; k < eArgCount; k += 1) {
      let ev = followCopies(fn, fn.argPool[eArgStart + k]);
      let mapped = fn.argPool[eArgStart + k];
      for (let j = 0; j < hpCnt; j += 1) {
        if (ev == hdrParams[j]) {
          mapped = exitVals[j];
          break;
        }
      }
      fn.pushArg(mapped);
    }
    bld.setTermJmp(pre, exitBlk, newArgStart, eArgCount);

    // If exitBlk is dominated solely by the loop, rewrite any direct uses of header params.
    if (exitOnlyLoop) {
      let valMap = mirInitValMap(fn.valCount);
      for (let k = 0; k < hpCnt; k += 1) {
        valMap[hdrParams[k]] = exitVals[k];
      }
      mirReplaceAllUses(fn, valMap);
    }
    return true;
  }
}

@alloc(ManualScratch)
export function mirRunScev(mod: MirModule, fn: MirFunc): i32 {
  if (fn.instCount > 4096 || fn.blkCount <= 0) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);
  let reduced = 0;
  let scMark = scratchMark();
  let nb = fn.blkCount;
  unsafe {
    let inLoop = scratchAlloc((nb + 1) as usize) as u8*;
    for (let h = 0; h < nb; h += 1) {
      if (fn.rpoPos[h] < 0) continue;
      if (tryScevLoop(mod, fn, h, inLoop)) {
        reduced += 1;
        mirAnalyzeFunc(fn);
      }
    }
  }
  scratchReset(scMark);
  return reduced;
}
