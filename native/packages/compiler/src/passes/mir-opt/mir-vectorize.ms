// SPDX-License-Identifier: AGPL-3.0-or-later
// CPU SIMD Loop Auto-Vectorizer on Canonical SoA MIR.
// Vectorizes canonical unit-stride counted loops for:
//   - 128-bit (default): f32x4, f64x2, i32x4, u32x4, i8x16, i16x8, i64x2
//   - 256-bit (--simd-width=256): f32x8, f64x4, i32x8 (other types use 128-bit)
// Supports:
//   - SSA block-param IVs (post-mem2reg) and stack-slot IVs with optional latches
//   - Sum (VEC_HADD), min (VEC_HMIN), and max (VEC_HMAX) reductions (int & float)
//   - If-conversion for simple diamond branchy loop bodies (VEC_CMP_* + VEC_SELECT)
//   - Loop-invariant scalar splats
//   - Exact unsigned runtime non-overlap alias guards (a_end <= b || b_end <= a)
//     for potentially aliasing pointer params, falling back to scalar loop
//   - Disjoint stack-slot & struct-field elimination via areDistinctMirBases
//   - Exact scalar tail fallback into the original loop header. Zero generics.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  CAST_PTRTOINT,
  CC_KERNEL,
  FP_FAST,
  instFpMode,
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
  MIR_OP_CAST,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MUL,
  MIR_OP_ND_LOAD,
  MIR_OP_ND_STORE,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_SUB,
  MIR_OP_VEC_OP,
  MIR_OP_XOR,
  mirVecTyIs256,
  TERM_BR,
  TERM_JMP,
  TY_MIR_BOOL,
  TY_MIR_F32,
  TY_MIR_F32X4,
  TY_MIR_F32X8,
  TY_MIR_F64,
  TY_MIR_F64X2,
  TY_MIR_F64X4,
  TY_MIR_I16,
  TY_MIR_I16X8,
  TY_MIR_I32,
  TY_MIR_I32X4,
  TY_MIR_I32X8,
  TY_MIR_I64,
  TY_MIR_I64X2,
  TY_MIR_I8,
  TY_MIR_I8X16,
  TY_MIR_U32,
  TY_MIR_U32X4,
  TY_MIR_VOID,
  VEC_ADD,
  VEC_AND,
  VEC_CMP_EQ,
  VEC_CMP_GE,
  VEC_CMP_GT,
  VEC_CMP_LE,
  VEC_CMP_LT,
  VEC_CMP_NE,
  VEC_DIV,
  VEC_FMA,
  VEC_HADD,
  VEC_HMAX,
  VEC_HMIN,
  VEC_LOAD_128,
  VEC_LOAD_256,
  VEC_MAX,
  VEC_MIN,
  VEC_MUL,
  VEC_OR,
  VEC_SELECT,
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_STORE_256,
  VEC_SUB,
  VEC_XOR,
} from "../../ir/mir-types";
import { analyzeMirLoopDependenceInto, areDistinctMirBases, MirLoopDepInfo } from "./mir-dependence";

const RED_NONE: i32 = 0;
const RED_ADD: i32 = 1;
const RED_MIN: i32 = 2;
const RED_MAX: i32 = 3;

let gVecDepInfo: MirLoopDepInfo? = null;
let gVecFastMath: bool = false;
let gSimdWidth: i32 = 128;

export function setVecFastMath(enabled: bool): void {
  gVecFastMath = enabled;
}

export function isVecFastMath(): bool {
  return gVecFastMath;
}

export function setSimdWidth(bits: i32): void {
  if (bits == 256) gSimdWidth = 256;
  else gSimdWidth = 128;
}

export function getSimdWidth(): i32 {
  return gSimdWidth;
}

function acquireVecDepInfo(hdrBlk: i32): MirLoopDepInfo {
  let existing = gVecDepInfo;
  if (existing != null) return existing;
  let created = new MirLoopDepInfo(hdrBlk);
  gVecDepInfo = created;
  return created;
}

function vecTyForElem(elemTy: i32): i32 {
  if (gSimdWidth == 256) {
    if (elemTy == TY_MIR_F32) return TY_MIR_F32X8;
    if (elemTy == TY_MIR_F64) return TY_MIR_F64X4;
    if (elemTy == TY_MIR_I32) return TY_MIR_I32X8;
  }
  if (elemTy == TY_MIR_F32) return TY_MIR_F32X4;
  if (elemTy == TY_MIR_F64) return TY_MIR_F64X2;
  if (elemTy == TY_MIR_I32) return TY_MIR_I32X4;
  if (elemTy == TY_MIR_U32) return TY_MIR_U32X4;
  if (elemTy == TY_MIR_I8) return TY_MIR_I8X16;
  if (elemTy == TY_MIR_I16) return TY_MIR_I16X8;
  if (elemTy == TY_MIR_I64) return TY_MIR_I64X2;
  return -1;
}

function vecFactorForTy(vecTy: i32): i32 {
  if (vecTy == TY_MIR_F32X8 || vecTy == TY_MIR_I32X8 || vecTy == TY_MIR_I16X8) return 8;
  if (vecTy == TY_MIR_F64X4 || vecTy == TY_MIR_F32X4 || vecTy == TY_MIR_I32X4 || vecTy == TY_MIR_U32X4) return 4;
  if (vecTy == TY_MIR_I8X16) return 16;
  if (vecTy == TY_MIR_F64X2 || vecTy == TY_MIR_I64X2) return 2;
  return 0;
}

function elemByteSize(elemTy: i32): i32 {
  if (elemTy == TY_MIR_I8) return 1;
  if (elemTy == TY_MIR_I16) return 2;
  if (elemTy == TY_MIR_F64 || elemTy == TY_MIR_I64) return 8;
  return 4;
}

function isFloatElem(elemTy: i32): bool {
  return elemTy == TY_MIR_F32 || elemTy == TY_MIR_F64;
}

function isIntElem(elemTy: i32): bool {
  return (
    elemTy == TY_MIR_I8 || elemTy == TY_MIR_I16 ||
    elemTy == TY_MIR_I32 || elemTy == TY_MIR_U32 || elemTy == TY_MIR_I64
  );
}

function maskVecTyForElem(vecTy: i32, elemTy: i32): i32 {
  if (vecTy == TY_MIR_F32X8) return TY_MIR_I32X8;
  if (vecTy == TY_MIR_F64X4) return TY_MIR_I32X8;
  if (vecTy == TY_MIR_F32X4) return TY_MIR_I32X4;
  if (vecTy == TY_MIR_F64X2) return TY_MIR_I64X2;
  if (elemTy == TY_MIR_U32) return TY_MIR_U32X4;
  return vecTy;
}

function vecArithSubOp(op: i32, elemTy: i32): i32 {
  if (isFloatElem(elemTy)) {
    if (op == MIR_OP_FADD) return VEC_ADD;
    if (op == MIR_OP_FSUB) return VEC_SUB;
    if (op == MIR_OP_FMUL) return VEC_MUL;
    if (op == MIR_OP_FDIV) return VEC_DIV;
    if (op == MIR_OP_FMA) return VEC_FMA;
    return -1;
  }
  if (isIntElem(elemTy)) {
    if (op == MIR_OP_ADD) return VEC_ADD;
    if (op == MIR_OP_SUB) return VEC_SUB;
    if (op == MIR_OP_MUL) return VEC_MUL;
    if (op == MIR_OP_AND) return VEC_AND;
    if (op == MIR_OP_OR) return VEC_OR;
    if (op == MIR_OP_XOR) return VEC_XOR;
    return -1;
  }
  return -1;
}

function vecCmpSubOp(cc: i32): i32 {
  if (cc == MIR_CC_EQ) return VEC_CMP_EQ;
  if (cc == MIR_CC_NE) return VEC_CMP_NE;
  if (cc == MIR_CC_SLT || cc == MIR_CC_ULT) return VEC_CMP_LT;
  if (cc == MIR_CC_SLE || cc == MIR_CC_ULE) return VEC_CMP_LE;
  if (cc == MIR_CC_SGT || cc == MIR_CC_UGT) return VEC_CMP_GT;
  if (cc == MIR_CC_SGE || cc == MIR_CC_UGE) return VEC_CMP_GE;
  return -1;
}

function invertCc(cc: i32): i32 {
  if (cc == MIR_CC_EQ) return MIR_CC_NE;
  if (cc == MIR_CC_NE) return MIR_CC_EQ;
  if (cc == MIR_CC_SLT) return MIR_CC_SGE;
  if (cc == MIR_CC_SGE) return MIR_CC_SLT;
  if (cc == MIR_CC_SLE) return MIR_CC_SGT;
  if (cc == MIR_CC_SGT) return MIR_CC_SLE;
  if (cc == MIR_CC_ULT) return MIR_CC_UGE;
  if (cc == MIR_CC_UGE) return MIR_CC_ULT;
  if (cc == MIR_CC_ULE) return MIR_CC_UGT;
  if (cc == MIR_CC_UGT) return MIR_CC_ULE;
  return -1;
}

function isBlkInLoop(blk: i32, dep: MirLoopDepInfo): bool {
  if (blk < 0) return false;
  return (
    blk == dep.hdrBlk || blk == dep.bodyBlk || blk == dep.latchBlk ||
    blk == dep.thenBlk || blk == dep.elseBlk || blk == dep.mergeBlk
  );
}

function valIsInLoop(fn: MirFunc, val: i32, dep: MirLoopDepInfo): bool {
  if (val < 0 || val >= fn.valCount) return false;
  return isBlkInLoop(fn.valDefBlock[val], dep);
}

function isAddrCalcInst(fn: MirFunc, ii: i32, ivVal: i32, elemSz: i32): bool {
  let op = fn.instOp[ii] as i32;
  if (op == MIR_OP_INDEX_ADDR) return true;
  if (op == MIR_OP_MUL || op == MIR_OP_SHL) {
    let ac = fn.instArgCount[ii] as i32;
    if (ac == 2) {
      let a0 = fn.argPool[fn.instArgStart[ii]];
      let a1 = fn.argPool[fn.instArgStart[ii] + 1];
      if (a0 == ivVal) {
        let d1 = fn.valDefInst[a1];
        if (d1 >= 0 && (fn.instOp[d1] as i32) == MIR_OP_CONST_INT) {
          let cv = fn.instImm64[d1] as i32;
          if (op == MIR_OP_MUL && cv == elemSz) return true;
          if (op == MIR_OP_SHL && cv >= 0 && cv < 8 && (1 << cv) == elemSz) return true;
        }
      }
    }
  }
  if (op == MIR_OP_ADD && (fn.instArgCount[ii] as i32) == 2) {
    let a1 = fn.argPool[fn.instArgStart[ii] + 1];
    let d1 = fn.valDefInst[a1];
    if (d1 >= 0) {
      let oop = fn.instOp[d1] as i32;
      if ((oop == MIR_OP_MUL || oop == MIR_OP_SHL) && isAddrCalcInst(fn, d1, ivVal, elemSz)) return true;
    }
  }
  return false;
}

function hasExternalUse(fn: MirFunc, val: i32, dep: MirLoopDepInfo): bool {
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    if (isBlkInLoop(bi, dep)) continue;
    let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        if (fn.argPool[as0 + k] == val) return true;
      }
      ii = fn.instNext[ii];
    }
    let top = fn.blkTermOp[bi];
    if (top == TERM_BR || top == TERM_JMP) {
      let a0s = fn.blkArg0Start[bi];
      for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
        if (fn.argPool[a0s + k] == val) return true;
      }
      let a1s = fn.blkArg1Start[bi];
      for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
        if (fn.argPool[a1s + k] == val) return true;
      }
    }
    if (fn.blkCondVal[bi] == val || fn.blkRetVal[bi] == val) return true;
  }
  return false;
}

function countUsesInLoop(fn: MirFunc, dep: MirLoopDepInfo, val: i32): i32 {
  let cnt = 0;
  for (let p = 0; p < 4; p += 1) {
    let bid = -1;
    if (p == 0) bid = dep.bodyBlk;
    else if (p == 1) bid = dep.thenBlk;
    else if (p == 2) bid = dep.elseBlk;
    else bid = dep.mergeBlk;
    if (bid < 0) continue;
    let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        if (fn.argPool[as0 + k] == val) cnt += 1;
      }
      ii = fn.instNext[ii];
    }
  }
  return cnt;
}

// Classifies a SELECT(cmp, tVal, fVal) as min or max reduction over accVal.
// Returns RED_MIN, RED_MAX, or RED_NONE; writes the other operand to outOther[0].
function matchMinMaxSelect(
  fn: MirFunc,
  selInst: i32,
  accVal: i32,
  elemTy: i32,
  outOther: i32*
): i32 {
  if (selInst < 0 || (fn.instOp[selInst] as i32) != MIR_OP_SELECT) return RED_NONE;
  if ((fn.instArgCount[selInst] as i32) != 3) return RED_NONE;
  let ast = fn.instArgStart[selInst];
  let condV = fn.argPool[ast];
  let tVal = fn.argPool[ast + 1];
  let fVal = fn.argPool[ast + 2];
  let other = -1;
  if (tVal == accVal && fVal != accVal) other = fVal;
  else if (fVal == accVal && tVal != accVal) other = tVal;
  else return RED_NONE;
  let cdi = fn.valDefInst[condV];
  if (cdi < 0) return RED_NONE;
  let cop = fn.instOp[cdi] as i32;
  if (isFloatElem(elemTy)) {
    if (cop != MIR_OP_FCMP) return RED_NONE;
  } else {
    if (cop != MIR_OP_ICMP) return RED_NONE;
  }
  if ((fn.instArgCount[cdi] as i32) != 2) return RED_NONE;
  let cc = fn.instExtra[cdi];
  let c0 = fn.argPool[fn.instArgStart[cdi]];
  let c1 = fn.argPool[fn.instArgStart[cdi] + 1];
  let isLt = cc == MIR_CC_SLT || cc == MIR_CC_SLE || cc == MIR_CC_ULT || cc == MIR_CC_ULE;
  let isGt = cc == MIR_CC_SGT || cc == MIR_CC_SGE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
  if (!isLt && !isGt) return RED_NONE;
  // Unsigned min/max only valid for unsigned element types.
  let ccIsUns = cc == MIR_CC_ULT || cc == MIR_CC_ULE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
  if (!isFloatElem(elemTy) && ccIsUns != (elemTy == TY_MIR_U32)) return RED_NONE;
  if (c0 == tVal && c1 == fVal) {
    outOther[0] = other;
    return RED_MIN if isLt else RED_MAX;
  }
  if (c0 == fVal && c1 == tVal) {
    outOther[0] = other;
    return RED_MAX if isLt else RED_MIN;
  }
  return RED_NONE;
}

// Classifies a diamond `if (cmp) { acc = other; }` as min/max reduction over accVal.
function matchMinMaxBranch(
  fn: MirFunc,
  condV: i32,
  thenArg: i32,
  elseArg: i32,
  accVal: i32,
  elemTy: i32,
  outOther: i32*
): i32 {
  let other = -1;
  if (thenArg == accVal && elseArg != accVal) other = elseArg;
  else if (elseArg == accVal && thenArg != accVal) other = thenArg;
  else return RED_NONE;
  let cdi = fn.valDefInst[condV];
  if (cdi < 0) return RED_NONE;
  let cop = fn.instOp[cdi] as i32;
  if (isFloatElem(elemTy)) {
    if (cop != MIR_OP_FCMP) return RED_NONE;
  } else {
    if (cop != MIR_OP_ICMP) return RED_NONE;
  }
  if ((fn.instArgCount[cdi] as i32) != 2) return RED_NONE;
  let cc = fn.instExtra[cdi];
  let c0 = fn.argPool[fn.instArgStart[cdi]];
  let c1 = fn.argPool[fn.instArgStart[cdi] + 1];
  let isLt = cc == MIR_CC_SLT || cc == MIR_CC_SLE || cc == MIR_CC_ULT || cc == MIR_CC_ULE;
  let isGt = cc == MIR_CC_SGT || cc == MIR_CC_SGE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
  if (!isLt && !isGt) return RED_NONE;
  let ccIsUns = cc == MIR_CC_ULT || cc == MIR_CC_ULE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
  if (!isFloatElem(elemTy) && ccIsUns != (elemTy == TY_MIR_U32)) return RED_NONE;
  if (c0 == thenArg && c1 == elseArg) {
    outOther[0] = other;
    return RED_MIN if isLt else RED_MAX;
  }
  if (c0 == elseArg && c1 == thenArg) {
    outOther[0] = other;
    return RED_MAX if isLt else RED_MIN;
  }
  return RED_NONE;
}

function isValidVecOperand(
  fn: MirFunc,
  av: i32,
  elemTy: i32,
  elemSz: i32,
  ivVal: i32,
  accVal: i32,
  dep: MirLoopDepInfo
): bool {
  if (av < 0 || av >= fn.valCount) return false;
  if (av == ivVal) return false;
  if (fn.valTy[av] != elemTy) return false;
  if (av == accVal) return true;
  if (!valIsInLoop(fn, av, dep)) return true;
  let db = fn.valDefBlock[av];
  if (!isBlkInLoop(db, dep) || db == dep.hdrBlk || db == dep.latchBlk) {
    if (db != dep.bodyBlk && db != dep.mergeBlk) return false;
  }
  let d = fn.valDefInst[av];
  if (d < 0) {
    // Allow mergeBlk block params (resolved via VEC_SELECT during if-conversion).
    return dep.mergeBlk >= 0 && db == dep.mergeBlk;
  }
  if (isAddrCalcInst(fn, d, ivVal, elemSz)) return false;
  let dop = fn.instOp[d] as i32;
  return (
    dop == MIR_OP_CONST_INT ||
    dop == MIR_OP_CONST_FLOAT ||
    dop == MIR_OP_LOAD ||
    dop == MIR_OP_ND_LOAD ||
    dop == MIR_OP_SELECT ||
    vecArithSubOp(dop, elemTy) >= 0
  );
}

function isValidCmp(fn: MirFunc, condV: i32, elemTy: i32, elemSz: i32, ivVal: i32, accVal: i32, dep: MirLoopDepInfo): bool {
  if (condV < 0 || condV >= fn.valCount) return false;
  let cdi = fn.valDefInst[condV];
  if (cdi < 0) return false;
  let cop = fn.instOp[cdi] as i32;
  if (isFloatElem(elemTy)) {
    if (cop != MIR_OP_FCMP) return false;
  } else {
    if (cop != MIR_OP_ICMP) return false;
  }
  if ((fn.instArgCount[cdi] as i32) != 2) return false;
  if (vecCmpSubOp(fn.instExtra[cdi]) < 0) return false;
  let c0 = fn.argPool[fn.instArgStart[cdi]];
  let c1 = fn.argPool[fn.instArgStart[cdi] + 1];
  return (
    isValidVecOperand(fn, c0, elemTy, elemSz, ivVal, accVal, dep) &&
    isValidVecOperand(fn, c1, elemTy, elemSz, ivVal, accVal, dep)
  );
}

function emitVecCmp(
  bld: MirBuilder,
  fn: MirFunc,
  condInst: i32,
  invert: bool,
  vecTy: i32,
  elemTy: i32,
  valVecMap: i32*,
  origValCount: i32
): i32 {
  let cc = fn.instExtra[condInst];
  if (invert) cc = invertCc(cc);
  let cmpSub = vecCmpSubOp(cc);
  let as0 = fn.instArgStart[condInst];
  let x0 = fn.argPool[as0];
  let x1 = fn.argPool[as0 + 1];
  let mx0 = valVecMap[x0] if (x0 >= 0 && x0 < origValCount && valVecMap[x0] >= 0) else x0;
  let mx1 = valVecMap[x1] if (x1 >= 0 && x1 < origValCount && valVecMap[x1] >= 0) else x1;
  let maskTy = maskVecTyForElem(vecTy, elemTy);
  return bld.appendInst2(MIR_OP_VEC_OP, maskTy, 0, cmpSub, 0 as i64, fn.getInstLocId(condInst), mx0, mx1);
}

function preSplatInvariantsInBlk(
  bld: MirBuilder,
  fn: MirFunc,
  bid: i32,
  elemTy: i32,
  vecTy: i32,
  ivIncInst: i32,
  accVal: i32,
  dep: MirLoopDepInfo,
  valVecMap: i32*,
  origValCount: i32
): void {
  if (bid < 0) return;
  let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    let op = fn.instOp[ii] as i32;
    let isArith = vecArithSubOp(op, elemTy) >= 0;
    let isSt = op == MIR_OP_STORE || op == MIR_OP_ND_STORE;
    let isCmp = (op == MIR_OP_ICMP || op == MIR_OP_FCMP);
    let isSel = op == MIR_OP_SELECT;
    if ((isArith && ii != ivIncInst) || isSt || isCmp || isSel) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let startK = 1 if (isSt || isSel) else 0;
      for (let k = startK; k < ac; k += 1) {
        let av = fn.argPool[as0 + k];
        if (
          av >= 0 && av < origValCount &&
          av != accVal &&
          !valIsInLoop(fn, av, dep) &&
          fn.valTy[av] == elemTy &&
          valVecMap[av] < 0
        ) {
          valVecMap[av] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, av);
        }
      }
    }
    ii = fn.instNext[ii];
  }
}

function emitVecBlockInsts(
  bld: MirBuilder,
  fn: MirFunc,
  bid: i32,
  predMask: i32,
  invertStoreMask: bool,
  elemTy: i32,
  elemSz: i32,
  vecTy: i32,
  ivVal: i32,
  ivIncInst: i32,
  ivStoreInst: i32,
  accLoadInst: i32,
  accStoreInst: i32,
  accUpdInst: i32,
  accVecCur: i32,
  accOtherArg: i32,
  redKind: i32,
  valVecMap: i32*,
  origValCount: i32
): i32 {
  let ldSub = VEC_LOAD_256 if mirVecTyIs256(vecTy) else VEC_LOAD_128;
  let stSub = VEC_STORE_256 if mirVecTyIs256(vecTy) else VEC_STORE_128;
  let outAccVec = accVecCur;
  let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    let op = fn.instOp[ii] as i32;
    let dst = fn.instDstVal[ii];
    let locId = fn.getInstLocId(ii);
    let ac = fn.instArgCount[ii] as i32;
    let as0 = fn.instArgStart[ii];
    if (ii == ivIncInst || ii == ivStoreInst || ii == accLoadInst || ii == accStoreInst) {
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
      let cTy = fn.instTy[ii];
      let cVal = bld.appendInst0(op, cTy, fn.instFlags[ii] as i32, fn.instExtra[ii], fn.instImm64[ii], locId);
      if (dst >= 0 && dst < origValCount) {
        if (cTy == elemTy) {
          valVecMap[dst] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, locId, cVal);
        } else {
          valVecMap[dst] = cVal;
        }
      }
      ii = fn.instNext[ii];
      continue;
    }
    if (isAddrCalcInst(fn, ii, ivVal, elemSz)) {
      let a0 = fn.argPool[as0];
      let a1 = fn.argPool[as0 + 1];
      let ma0 = valVecMap[a0] if (a0 >= 0 && a0 < origValCount && valVecMap[a0] >= 0) else a0;
      let ma1 = valVecMap[a1] if (a1 >= 0 && a1 < origValCount && valVecMap[a1] >= 0) else a1;
      let nv = bld.appendInst2(op, fn.instTy[ii], fn.instFlags[ii] as i32, fn.instExtra[ii], fn.instImm64[ii], locId, ma0, ma1);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = nv;
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
      if (dst >= 0 && dst < origValCount && ac == 2 && vecCmpSubOp(fn.instExtra[ii]) >= 0) {
        let mv = emitVecCmp(bld, fn, ii, false, vecTy, elemTy, valVecMap, origValCount);
        valVecMap[dst] = mv;
      }
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_SELECT && ac == 3) {
      if (ii == accUpdInst && (redKind == RED_MIN || redKind == RED_MAX)) {
        let vrhs = valVecMap[accOtherArg] if (accOtherArg >= 0 && accOtherArg < origValCount && valVecMap[accOtherArg] >= 0) else accOtherArg;
        let rSub = VEC_MIN if redKind == RED_MIN else VEC_MAX;
        outAccVec = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, rSub, 0 as i64, locId, outAccVec, vrhs);
      } else {
        let cv = fn.argPool[as0];
        let tv = fn.argPool[as0 + 1];
        let fv = fn.argPool[as0 + 2];
        let mcv = valVecMap[cv] if (cv >= 0 && cv < origValCount && valVecMap[cv] >= 0) else cv;
        let mtv = valVecMap[tv] if (tv >= 0 && tv < origValCount && valVecMap[tv] >= 0) else tv;
        let mfv = valVecMap[fv] if (fv >= 0 && fv < origValCount && valVecMap[fv] >= 0) else fv;
        let sv = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, locId, mcv, mtv, mfv);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = sv;
      }
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
      let ptrV = fn.argPool[as0];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      let vl = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, ldSub, 0 as i64, locId, mPtr);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = vl;
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
      let ptrV = fn.argPool[as0];
      let valV = fn.argPool[as0 + 1];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      let mVal = valVecMap[valV] if (valV >= 0 && valV < origValCount && valVecMap[valV] >= 0) else valV;
      if (predMask >= 0) {
        let oldV = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, ldSub, 0 as i64, locId, mPtr);
        let blended = bld.appendInst3(
          MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, locId, predMask,
          oldV if invertStoreMask else mVal,
          mVal if invertStoreMask else oldV
        );
        bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_VOID, 0, stSub, 0 as i64, locId, mPtr, blended);
      } else {
        bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_VOID, 0, stSub, 0 as i64, locId, mPtr, mVal);
      }
      ii = fn.instNext[ii];
      continue;
    }
    let vSub = vecArithSubOp(op, elemTy);
    if (vSub >= 0) {
      if (ii == accUpdInst && redKind == RED_ADD) {
        let vrhs = valVecMap[accOtherArg] if (accOtherArg >= 0 && accOtherArg < origValCount && valVecMap[accOtherArg] >= 0) else accOtherArg;
        let nextSum = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_ADD, 0 as i64, locId, outAccVec, vrhs);
        if (predMask >= 0) {
          outAccVec = bld.appendInst3(
            MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, locId, predMask,
            outAccVec if invertStoreMask else nextSum,
            nextSum if invertStoreMask else outAccVec
          );
        } else {
          outAccVec = nextSum;
        }
      } else if (ac == 2) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let mx0 = valVecMap[x0] if (x0 >= 0 && x0 < origValCount && valVecMap[x0] >= 0) else x0;
        let mx1 = valVecMap[x1] if (x1 >= 0 && x1 < origValCount && valVecMap[x1] >= 0) else x1;
        let vr = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, vSub, 0 as i64, locId, mx0, mx1);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      } else if (ac == 3) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let x2 = fn.argPool[as0 + 2];
        let mx0 = valVecMap[x0] if (x0 >= 0 && x0 < origValCount && valVecMap[x0] >= 0) else x0;
        let mx1 = valVecMap[x1] if (x1 >= 0 && x1 < origValCount && valVecMap[x1] >= 0) else x1;
        let mx2 = valVecMap[x2] if (x2 >= 0 && x2 < origValCount && valVecMap[x2] >= 0) else x2;
        let vr = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, vSub, 0 as i64, locId, mx0, mx1, mx2);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      }
    }
    ii = fn.instNext[ii];
  }
  return outAccVec;
}

@alloc(ManualScratch)
function tryVectorizeLoop(mod: MirModule, fn: MirFunc, hdrBlk: i32): bool {
  let dep = acquireVecDepInfo(hdrBlk);
  analyzeMirLoopDependenceInto(mod, fn, hdrBlk, dep);
  if (!dep.canVectorize) return false;

  let bodyBlk = dep.bodyBlk;
  let thenBlk = dep.thenBlk;
  let elseBlk = dep.elseBlk;
  let mergeBlk = dep.mergeBlk;
  let latchBlk = dep.latchBlk;
  let preBlk = dep.preheaderBlk;
  if (bodyBlk < 0 || latchBlk < 0 || preBlk < 0) return false;

  let isDiamond = mergeBlk >= 0;
  let tailBlk = mergeBlk if isDiamond else bodyBlk;
  let hasSepLatch = latchBlk != tailBlk;

  let regId = fn.blkRegionId[hdrBlk];
  if (fn.blkRegionId[bodyBlk] != regId || fn.blkRegionId[latchBlk] != regId || fn.blkRegionId[preBlk] != regId) {
    return false;
  }
  if (isDiamond) {
    if (fn.blkRegionId[mergeBlk] != regId) return false;
    if (thenBlk >= 0 && fn.blkRegionId[thenBlk] != regId) return false;
    if (elseBlk >= 0 && fn.blkRegionId[elseBlk] != regId) return false;
    if (thenBlk >= 0 && fn.blkParamCount[thenBlk] != 0) return false;
    if (elseBlk >= 0 && fn.blkParamCount[elseBlk] != 0) return false;
  }

  let elemTy = dep.elemTy;
  let vecTy = vecTyForElem(elemTy);
  let vf = vecFactorForTy(vecTy);
  if (vecTy < 0 || vf <= 1) return false;
  let elemSz = elemByteSize(elemTy);
  let isFp = isFloatElem(elemTy);
  let addOp = MIR_OP_FADD if isFp else MIR_OP_ADD;

  let hdrCondInst = fn.valDefInst[fn.blkCondVal[hdrBlk]];
  if (hdrCondInst < 0 || (fn.instOp[hdrCondInst] as i32) != MIR_OP_ICMP) return false;
  let cmpCc = fn.instExtra[hdrCondInst];

  let boundVal = dep.boundVal;
  let ivVal = dep.ivVal;
  if (boundVal < 0 || ivVal < 0) return false;

  let preIsSucc0 = fn.blkSucc0[preBlk] == hdrBlk;
  let preIsSucc1 = fn.blkTermOp[preBlk] == TERM_BR && fn.blkSucc1[preBlk] == hdrBlk;
  if (preIsSucc0 == preIsSucc1) return false;

  let isParamIv = dep.ivIsParam;
  let ivSlot = -1;
  let ivLoadInst = -1;
  let ivInit = -1;
  let ivNext = -1;
  let ivIncInst = -1;
  let ivStoreInst = -1;

  let redKind = RED_NONE;
  let accSlot = -1;
  let accLoadInst = -1;
  let accStoreInst = -1;
  let accVal = -1;
  let accInit = -1;
  let accNext = -1;
  let accUpdInst = -1;
  let accOtherArg = -1;
  let otherBuf = scratchAlloc(4) as i32*;

  // Validate diamond condition & merge params up front.
  let brCondV = -1;
  let brCondInst = -1;
  if (isDiamond) {
    brCondV = fn.blkCondVal[bodyBlk];
    if (!isValidCmp(fn, brCondV, elemTy, elemSz, ivVal, -1, dep)) {
      // Retry validation after discovering accVal if it's a param IV reduction.
      if (!isParamIv || fn.blkParamCount[hdrBlk] != 2) return false;
    }
    brCondInst = fn.valDefInst[brCondV];
    if (brCondInst < 0) return false;
  }

  if (isParamIv) {
    if (hasSepLatch) return false;
    let hdrParamCount = fn.blkParamCount[hdrBlk];
    if (hdrParamCount != 1 && hdrParamCount != 2) return false;
    ivInit = dep.ivInitVal;
    if (ivInit < 0) return false;

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) return false;
      hi = fn.instNext[hi];
    }

    ivNext = fn.argPool[fn.blkArg0Start[tailBlk]];
    ivIncInst = fn.valDefInst[ivNext];
    if (ivIncInst < 0) return false;

    if (hdrParamCount == 2) {
      accVal = fn.argPool[fn.blkParamStart[hdrBlk] + 1];
      if (fn.valTy[accVal] != elemTy) return false;
      if (preIsSucc0) {
        if (fn.blkArg0Count[preBlk] != 2) return false;
        accInit = fn.argPool[fn.blkArg0Start[preBlk] + 1];
      } else {
        if (fn.blkArg1Count[preBlk] != 2) return false;
        accInit = fn.argPool[fn.blkArg1Start[preBlk] + 1];
      }
      if (accInit < 0) return false;
      accNext = fn.argPool[fn.blkArg0Start[tailBlk] + 1];
      accUpdInst = fn.valDefInst[accNext];
      if (accUpdInst >= 0) {
        let aop = fn.instOp[accUpdInst] as i32;
        if (aop == addOp) {
          let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
          let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
          if (u0 == accVal && u1 != accVal) { accOtherArg = u1; redKind = RED_ADD; }
          else if (u1 == accVal && u0 != accVal) { accOtherArg = u0; redKind = RED_ADD; }
          else return false;
        } else if (aop == MIR_OP_SELECT) {
          redKind = matchMinMaxSelect(fn, accUpdInst, accVal, elemTy, otherBuf);
          if (redKind == RED_NONE) return false;
          accOtherArg = otherBuf[0];
        } else {
          return false;
        }
      } else if (isDiamond && fn.valDefBlock[accNext] == mergeBlk && fn.blkParamCount[mergeBlk] >= 1) {
        // Check if mergeBlk param represents `if (x < acc) acc = x;`.
        let mpIdx = -1;
        let mps = fn.blkParamStart[mergeBlk];
        for (let k = 0; k < fn.blkParamCount[mergeBlk]; k += 1) {
          if (fn.argPool[mps + k] == accNext) { mpIdx = k; break; }
        }
        if (mpIdx < 0) return false;
        let thArg = fn.argPool[fn.blkArg0Start[thenBlk] + mpIdx] if thenBlk >= 0 else fn.argPool[fn.blkArg0Start[bodyBlk] + mpIdx];
        let elArg = fn.argPool[fn.blkArg0Start[elseBlk] + mpIdx] if elseBlk >= 0 else fn.argPool[fn.blkArg1Start[bodyBlk] + mpIdx];
        redKind = matchMinMaxBranch(fn, brCondV, thArg, elArg, accVal, elemTy, otherBuf);
        if (redKind == RED_NONE) return false;
        accOtherArg = otherBuf[0];
        accUpdInst = -1; // Handled via diamond merge block param!
      } else {
        return false;
      }
    }
  } else {
    // Stack-slot IV (HIR NodeKind.For lowering).
    if (fn.blkParamCount[hdrBlk] != 0) return false;
    if (hasSepLatch && fn.blkParamCount[latchBlk] != 0) return false;
    ivSlot = dep.ivSlotOrParam;
    if (ivSlot < 0) return false;
    ivLoadInst = fn.valDefInst[ivVal];
    if (ivLoadInst < 0 || (fn.instOp[ivLoadInst] as i32) != MIR_OP_STACK_LOAD) return false;

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hi != ivLoadInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) {
        return false;
      }
      hi = fn.instNext[hi];
    }

    let li = fn.blkFirstInst[latchBlk];
    while (li >= 0) {
      let lop = fn.instOp[li] as i32;
      if (lop == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[li]] == ivSlot) {
        if (ivStoreInst >= 0) return false;
        ivStoreInst = li;
        ivNext = fn.argPool[fn.instArgStart[li] + 1];
        ivIncInst = fn.valDefInst[ivNext];
      } else if (hasSepLatch && lop != MIR_OP_CONST_INT && lop != MIR_OP_CONST_FLOAT) {
        let lDst = fn.instDstVal[li];
        if (!(lop == MIR_OP_ADD && lDst >= 0)) return false;
      }
      li = fn.instNext[li];
    }
    if (ivStoreInst < 0 || ivIncInst < 0) return false;
    if (hasSepLatch) {
      let lc = fn.blkFirstInst[latchBlk];
      while (lc >= 0) {
        let lcop = fn.instOp[lc] as i32;
        if (lc != ivStoreInst && lc != ivIncInst && lcop != MIR_OP_CONST_INT && lcop != MIR_OP_CONST_FLOAT) {
          return false;
        }
        lc = fn.instNext[lc];
      }
    }
  }

  if (isDiamond && !isValidCmp(fn, brCondV, elemTy, elemSz, ivVal, accVal, dep)) return false;
  if (hasExternalUse(fn, ivVal, dep)) return false;

  // Validate instructions in all loop body blocks (bodyBlk, [thenBlk], [elseBlk], [mergeBlk]).
  let hasVecStore = false;
  let hasReduce = redKind != RED_NONE;
  for (let p = 0; p < 4; p += 1) {
    let bid = -1;
    if (p == 0) bid = bodyBlk;
    else if (p == 1) bid = thenBlk;
    else if (p == 2) bid = elseBlk;
    else bid = mergeBlk;
    if (bid < 0) continue;

    let bi = fn.blkFirstInst[bid];
    while (bi >= 0) {
      let op = fn.instOp[bi] as i32;
      let dst = fn.instDstVal[bi];
      if (bi == ivIncInst || bi == ivStoreInst) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_STACK_LOAD) {
        if (isParamIv) return false;
        let sl = fn.argPool[fn.instArgStart[bi]];
        if (sl == ivSlot || fn.instTy[bi] != elemTy) return false;
        if (accSlot >= 0 && accSlot != sl) return false;
        if (accLoadInst >= 0) return false;
        accSlot = sl;
        accLoadInst = bi;
        accVal = dst;
        hasReduce = true;
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_STACK_STORE) {
        if (isParamIv) return false;
        let sl = fn.argPool[fn.instArgStart[bi]];
        if (sl == ivSlot) return false;
        if (accSlot >= 0 && accSlot != sl) return false;
        if (accStoreInst >= 0) return false;
        accSlot = sl;
        accStoreInst = bi;
        accNext = fn.argPool[fn.instArgStart[bi] + 1];
        accUpdInst = fn.valDefInst[accNext];
        bi = fn.instNext[bi];
        continue;
      }
      if (dst >= 0 && dst != ivNext && dst != accNext && hasExternalUse(fn, dst, dep)) {
        return false;
      }
      if (isAddrCalcInst(fn, bi, ivVal, elemSz)) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
        if (dst < 0 || !isValidCmp(fn, dst, elemTy, elemSz, ivVal, accVal, dep)) return false;
      } else if (op == MIR_OP_SELECT) {
        if (fn.instTy[bi] != elemTy || (fn.instArgCount[bi] as i32) != 3) return false;
        let sas = fn.instArgStart[bi];
        if (!isValidCmp(fn, fn.argPool[sas], elemTy, elemSz, ivVal, accVal, dep)) return false;
        if (
          !isValidVecOperand(fn, fn.argPool[sas + 1], elemTy, elemSz, ivVal, accVal, dep) ||
          !isValidVecOperand(fn, fn.argPool[sas + 2], elemTy, elemSz, ivVal, accVal, dep)
        ) return false;
      } else if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
        if (fn.instTy[bi] != elemTy) return false;
      } else if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
        let stVal = fn.argPool[fn.instArgStart[bi] + 1];
        if (!isValidVecOperand(fn, stVal, elemTy, elemSz, ivVal, accVal, dep)) return false;
        hasVecStore = true;
      } else if (vecArithSubOp(op, elemTy) >= 0) {
        if (fn.instTy[bi] != elemTy) return false;
        let ac = fn.instArgCount[bi] as i32;
        let as0 = fn.instArgStart[bi];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[as0 + k];
          if (!isValidVecOperand(fn, av, elemTy, elemSz, ivVal, accVal, dep)) return false;
        }
      } else {
        return false;
      }
      bi = fn.instNext[bi];
    }
  }

  // Validate diamond mergeBlk params (every param must be of elemTy and come from valid arms).
  if (isDiamond && fn.blkParamCount[mergeBlk] > 0) {
    let mps = fn.blkParamStart[mergeBlk];
    let mpc = fn.blkParamCount[mergeBlk];
    for (let k = 0; k < mpc; k += 1) {
      let mpv = fn.argPool[mps + k];
      if (fn.valTy[mpv] != elemTy) return false;
      if (hasExternalUse(fn, mpv, dep)) return false;
    }
  }

  // Validate stack-slot reduction shape if present.
  if (!isParamIv && hasReduce) {
    if (accSlot < 0 || accLoadInst < 0 || accStoreInst < 0 || accUpdInst < 0) return false;
    let updBlk = fn.instBlockId[accUpdInst];
    if (!isBlkInLoop(updBlk, dep) || updBlk == hdrBlk || updBlk == latchBlk) return false;
    let uop = fn.instOp[accUpdInst] as i32;
    if (uop == addOp) {
      let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
      let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
      if (u0 == accVal && u1 != accVal) { accOtherArg = u1; redKind = RED_ADD; }
      else if (u1 == accVal && u0 != accVal) { accOtherArg = u0; redKind = RED_ADD; }
      else return false;
      if (countUsesInLoop(fn, dep, accVal) != 1) return false;
    } else if (uop == MIR_OP_SELECT) {
      redKind = matchMinMaxSelect(fn, accUpdInst, accVal, elemTy, otherBuf);
      if (redKind == RED_NONE) return false;
      accOtherArg = otherBuf[0];
    } else {
      return false;
    }
    if (hasExternalUse(fn, accVal, dep)) return false;
    // Allow conditional stack-slot sum update only inside thenBlk/elseBlk with single branch.
    if (updBlk != bodyBlk && updBlk != mergeBlk) {
      if (fn.instBlockId[accStoreInst] != updBlk) return false;
      if (redKind != RED_ADD) return false;
    }
  }

  if (!hasVecStore && !hasReduce) return false;
  // Gate floating-point sum-reduction reassociation behind explicit fast-math.
  if (redKind == RED_ADD && isFp) {
    let allowFastFp = gVecFastMath || (accUpdInst >= 0 && instFpMode(fn.instFlags[accUpdInst] as i32) == FP_FAST);
    if (!allowFastFp) return false;
  }

  // Collect runtime non-overlap alias pairs for store-vs-other accesses where !areDistinctMirBases.
  let aliasA = scratchAlloc(4 * 4) as i32*;
  let aliasB = scratchAlloc(4 * 4) as i32*;
  let aliasCount = 0;
  if (hasVecStore) {
    for (let i = 0; i < dep.accessCount; i += 1) {
      if (dep.accIsStore[i] == 0) continue;
      for (let j = 0; j < dep.accessCount; j += 1) {
        if (i == j) continue;
        let b1 = dep.accBaseVal[i];
        let b2 = dep.accBaseVal[j];
        if (b1 == b2 || areDistinctMirBases(mod, fn, b1, b2, 0, 0)) continue;
        let loB = b1 if b1 < b2 else b2;
        let hiB = b2 if b1 < b2 else b1;
        let dup = false;
        for (let k = 0; k < aliasCount; k += 1) {
          if (aliasA[k] == loB && aliasB[k] == hiB) { dup = true; break; }
        }
        if (!dup) {
          if (aliasCount >= 4) return false;
          aliasA[aliasCount] = loB;
          aliasB[aliasCount] = hiB;
          aliasCount += 1;
        }
      }
    }
  }

  // Build vectorized preheader, (optional alias-check fallback), header, body, and exit blocks.
  let bld = new MirBuilder(mod, fn);
  let vecPre = bld.addBlock(regId);
  let vecHdr = bld.addBlock(regId);
  let vecBody = bld.addBlock(regId);
  let vecExit = bld.addBlock(regId);
  let aliasFallback = -1;
  if (aliasCount > 0) aliasFallback = bld.addBlock(regId);

  // Redirect preBlk edge from hdrBlk -> vecPre.
  if (preIsSucc0) {
    fn.blkSucc0[preBlk] = vecPre;
    fn.blkArg0Count[preBlk] = 0;
  } else {
    fn.blkSucc1[preBlk] = vecPre;
    fn.blkArg1Count[preBlk] = 0;
  }

  let origValCount = fn.valCount;
  let valVecMap = scratchAlloc(((origValCount + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= origValCount; i += 1) valVecMap[i] = -1;

  // vecPre: compute ivStart, optional runtime alias guard, splat invariants, jump to vecHdr.
  bld.positionAtBlock(vecPre);
  let ivStart = ivInit if isParamIv else bld.appendInst1(MIR_OP_STACK_LOAD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivSlot);
  let vfConst = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, vf as i64, 0);
  let initAccVec = -1;
  if (hasReduce) {
    if (redKind == RED_ADD) {
      // Initialize FP reduction accumulator lanes with -0.0 so (-0.0) + (-0.0) == -0.0.
      let negZeroBits: i64 = ((-9223372036854775807 as i64) - (1 as i64));
      let zScalar = bld.appendInst0(
        MIR_OP_CONST_FLOAT if isFp else MIR_OP_CONST_INT,
        elemTy,
        0,
        0,
        negZeroBits if isFp else 0 as i64,
        0
      );
      initAccVec = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, zScalar);
    } else {
      // For min/max reductions, splat the exact initial scalar accumulator across all lanes.
      let aInitS = accInit if isParamIv else bld.appendInst1(MIR_OP_STACK_LOAD, elemTy, 0, 0, 0 as i64, 0, accSlot);
      initAccVec = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, aInitS);
    }
  }

  // Pre-splat loop-invariant scalar operands across all loop blocks.
  preSplatInvariantsInBlk(bld, fn, bodyBlk, elemTy, vecTy, ivIncInst, accVal, dep, valVecMap, origValCount);
  preSplatInvariantsInBlk(bld, fn, thenBlk, elemTy, vecTy, ivIncInst, accVal, dep, valVecMap, origValCount);
  preSplatInvariantsInBlk(bld, fn, elseBlk, elemTy, vecTy, ivIncInst, accVal, dep, valVecMap, origValCount);
  preSplatInvariantsInBlk(bld, fn, mergeBlk, elemTy, vecTy, ivIncInst, accVal, dep, valVecMap, origValCount);

  if (aliasCount > 0) {
    let hasInitRoom = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivStart, boundVal);
    let remTrip = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, boundVal, ivStart);
    let maxTripVal = 0x7fffffff / elemSz;
    let maxTrips = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, maxTripVal as i64, 0);
    let szConst = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, elemSz as i64, 0);
    let tripsLe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, remTrip, maxTrips);
    let safeTrips = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, hasInitRoom, tripsLe);
    let remBytes = bld.appendInst2(MIR_OP_MUL, fn.valTy[ivVal], 0, 0, 0 as i64, 0, remTrip, szConst);
    let allOk = safeTrips;
    for (let k = 0; k < aliasCount; k += 1) {
      // Exact unsigned non-overlap check: (a_end <= b && a <= a_end) || (b_end <= a && b <= b_end)
      let aInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, aliasA[k]);
      let bInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, aliasB[k]);
      let aEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, aInt, remBytes);
      let bEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, bInt, remBytes);
      let aNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, aInt, aEnd);
      let bNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, bInt, bEnd);
      let aLeB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, aEnd, bInt);
      let bLeA = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, bEnd, aInt);
      let okAB = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, aNoWrap, aLeB);
      let okBA = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, bNoWrap, bLeA);
      // MIR_OP_OR is integer bitwise OR on bool (0/1).
      let pairOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, okAB, okBA);
      allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, pairOk);
    }
    let vpArgs = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) fn.pushArg(initAccVec);
    bld.setTermBr(vecPre, allOk, vecHdr, vpArgs, 2 if hasReduce else 1, aliasFallback, 0, 0);

    bld.positionAtBlock(aliasFallback);
    if (isParamIv) {
      let fbArgs = fn.argCount;
      fn.pushArg(ivInit);
      if (hasReduce) fn.pushArg(accInit);
      bld.setTermJmp(aliasFallback, hdrBlk, fbArgs, 2 if hasReduce else 1);
    } else {
      bld.setTermJmp(aliasFallback, hdrBlk, 0, 0);
    }
  } else {
    let vpArgs = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) fn.pushArg(initAccVec);
    bld.setTermJmp(vecPre, vecHdr, vpArgs, 2 if hasReduce else 1);
  }

  // vecHdr params: ivVec[, accVec]
  let ivVec = bld.addBlockParam(vecHdr, fn.valTy[ivVal]);
  let accVec = bld.addBlockParam(vecHdr, vecTy) if hasReduce else -1;
  valVecMap[ivVal] = ivVec;
  if (hasReduce) valVecMap[accVal] = accVec;

  bld.positionAtBlock(vecHdr);
  // Guard ivVec < boundVal before wrapping subtraction to avoid signed underflow near INT_MIN.
  let hasRoom = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivVec, boundVal);
  let rem = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, boundVal, ivVec);
  let enough = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, rem, vfConst);
  let vCond = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, hasRoom, enough);
  bld.setTermBr(vecHdr, vCond, vecBody, 0, 0, vecExit, 0, 0);

  // vecBody: emit vectorized body (with if-conversion for diamond loops).
  bld.positionAtBlock(vecBody);
  let accVecNext = emitVecBlockInsts(
    bld, fn, bodyBlk, -1, false,
    elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
    accLoadInst, accStoreInst, accUpdInst, accVec, accOtherArg, redKind,
    valVecMap, origValCount
  );

  if (isDiamond) {
    let brMask = valVecMap[brCondV] if (brCondV >= 0 && brCondV < origValCount && valVecMap[brCondV] >= 0) else -1;
    if (brMask < 0) {
      brMask = emitVecCmp(bld, fn, brCondInst, false, vecTy, elemTy, valVecMap, origValCount);
      if (brCondV >= 0 && brCondV < origValCount) valVecMap[brCondV] = brMask;
    }
    if (thenBlk >= 0) {
      accVecNext = emitVecBlockInsts(
        bld, fn, thenBlk, brMask, false,
        elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
        accLoadInst, accStoreInst, accUpdInst, accVecNext, accOtherArg, redKind,
        valVecMap, origValCount
      );
    }
    if (elseBlk >= 0) {
      accVecNext = emitVecBlockInsts(
        bld, fn, elseBlk, brMask, true,
        elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
        accLoadInst, accStoreInst, accUpdInst, accVecNext, accOtherArg, redKind,
        valVecMap, origValCount
      );
    }
    // Resolve mergeBlk block params via VEC_SELECT(brMask, thenArg, elseArg).
    let mpc = fn.blkParamCount[mergeBlk];
    if (mpc > 0) {
      let mps = fn.blkParamStart[mergeBlk];
      for (let k = 0; k < mpc; k += 1) {
        let mpv = fn.argPool[mps + k];
        let thArg = fn.argPool[fn.blkArg0Start[thenBlk] + k] if thenBlk >= 0 else fn.argPool[fn.blkArg0Start[bodyBlk] + k];
        let elArg = fn.argPool[fn.blkArg0Start[elseBlk] + k] if elseBlk >= 0 else fn.argPool[fn.blkArg1Start[bodyBlk] + k];
        let mTh = valVecMap[thArg] if (thArg >= 0 && thArg < origValCount && valVecMap[thArg] >= 0) else thArg;
        let mEl = valVecMap[elArg] if (elArg >= 0 && elArg < origValCount && valVecMap[elArg] >= 0) else elArg;
        if (isParamIv && hasReduce && mpv == accNext && (redKind == RED_MIN || redKind == RED_MAX)) {
          let rSub = VEC_MIN if redKind == RED_MIN else VEC_MAX;
          let vrhs = valVecMap[accOtherArg] if (accOtherArg >= 0 && accOtherArg < origValCount && valVecMap[accOtherArg] >= 0) else accOtherArg;
          accVecNext = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, rSub, 0 as i64, 0, accVecNext, vrhs);
          if (mpv < origValCount) valVecMap[mpv] = accVecNext;
        } else {
          let sv = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, 0, brMask, mTh, mEl);
          if (mpv >= 0 && mpv < origValCount) valVecMap[mpv] = sv;
          if (isParamIv && hasReduce && mpv == accNext) accVecNext = sv;
        }
      }
    }
    accVecNext = emitVecBlockInsts(
      bld, fn, mergeBlk, -1, false,
      elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
      accLoadInst, accStoreInst, accUpdInst, accVecNext, accOtherArg, redKind,
      valVecMap, origValCount
    );
  }

  let ivVecNext = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec, vfConst);
  let vbArgs = fn.argCount;
  fn.pushArg(ivVecNext);
  if (hasReduce) fn.pushArg(accVecNext);
  bld.setTermJmp(vecBody, vecHdr, vbArgs, 2 if hasReduce else 1);

  // vecExit: horizontally reduce accumulator (if any), write back IV/acc slots if stack-slot form,
  // and jump to original scalar tail loop header.
  bld.positionAtBlock(vecExit);
  let hRedSub = VEC_HADD if redKind == RED_ADD else (VEC_HMIN if redKind == RED_MIN else VEC_HMAX);
  if (isParamIv) {
    let accMid = -1;
    if (hasReduce) {
      let hVal = bld.appendInst1(MIR_OP_VEC_OP, elemTy, 0, hRedSub, 0 as i64, 0, accVec);
      if (redKind == RED_ADD) {
        accMid = bld.appendInst2(addOp, elemTy, 0, 0, 0 as i64, 0, accInit, hVal);
      } else {
        accMid = hVal;
      }
    }
    let veArgs = fn.argCount;
    fn.pushArg(ivVec);
    if (hasReduce) fn.pushArg(accMid);
    bld.setTermJmp(vecExit, hdrBlk, veArgs, 2 if hasReduce else 1);
  } else {
    bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, ivSlot, ivVec);
    if (hasReduce) {
      let hVal = bld.appendInst1(MIR_OP_VEC_OP, elemTy, 0, hRedSub, 0 as i64, 0, accVec);
      let accMid = hVal;
      if (redKind == RED_ADD) {
        let curAcc = bld.appendInst1(MIR_OP_STACK_LOAD, elemTy, 0, 0, 0 as i64, 0, accSlot);
        accMid = bld.appendInst2(addOp, elemTy, 0, 0, 0 as i64, 0, curAcc, hVal);
      }
      bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, accSlot, accMid);
    }
    bld.setTermJmp(vecExit, hdrBlk, 0, 0);
  }

  fn.cfgDirty = 1;
  mirAnalyzeFunc(fn);
  return true;
}

@alloc(ManualScratch)
export function mirRunVectorize(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.cc == CC_KERNEL) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let scM = scratchMark();
  let origBlkCount = fn.blkCount;
  let vectorized = 0;
  let headers = scratchAlloc(((origBlkCount + 1) as usize) * 4) as i32*;
  let hCount = 0;
  for (let bi = 0; bi < origBlkCount; bi += 1) {
    if (fn.blkLoopHeader[bi] == bi) {
      headers[hCount] = bi;
      hCount += 1;
    }
  }
  for (let hi = 0; hi < hCount; hi += 1) {
    if (tryVectorizeLoop(mod, fn, headers[hi])) {
      vectorized += 1;
    }
  }
  scratchReset(scM);
  return vectorized;
}
