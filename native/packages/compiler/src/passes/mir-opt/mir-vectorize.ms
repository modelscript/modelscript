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
import { mirAnalyzeFunc, mirDominates } from "../../ir/mir-cfg";
import { BUILTIN_MIR_SP_RESTORE } from "../../ir/types";
import {
  CAST_PTRTOINT,
  CAST_SEXT,
  CAST_ZEXT,
  CC_KERNEL,
  FP_FAST,
  instFpMode,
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
  MIR_OP_CAST,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FENCE,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_GLOBAL_STORE,
  MIR_OP_ICMP,
  MIR_OP_INDEX_ADDR,
  MIR_OP_LOAD,
  MIR_OP_MEM_COPY,
  MIR_OP_MEM_FILL,
  MIR_OP_MEM_GROW,
  MIR_OP_MEM_ZEROIZE,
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
  MIR_TY_INT,
  MIR_TY_PTR,
  mirVecTyIs256,
  OVF_TRAP,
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
  TY_MIR_I64X4,
  TY_MIR_I8,
  TY_MIR_I8X16,
  TY_MIR_U32,
  TY_MIR_U32X4,
  TY_MIR_U8,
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
  VEC_SEXT,
  VEC_SPLAT,
  VEC_STORE_128,
  VEC_STORE_256,
  VEC_SUB,
  VEC_XOR,
  VEC_ZEXT,
} from "../../ir/mir-types";
import { analyzeMirLoopDependenceInto, areDistinctMirBases, MirLoopDepInfo } from "./mir-dependence";
import { mirUnlinkInst } from "./mir-opt-util";

const RED_NONE: i32 = 0;
const RED_ADD: i32 = 1;
const RED_MIN: i32 = 2;
const RED_MAX: i32 = 3;

let gVecDepInfo: MirLoopDepInfo? = null;
let gVecFastMath: bool = false;
let gSimdWidth: i32 = 128;
let gVecIvNextVal: i32 = -1;
let gVecIvIncInst: i32 = -1;
let gVecIvLatchLoadVal: i32 = -1;
let gVecLoadElemTy: i32 = -1;
let gVecLoadVecTy: i32 = -1;
let gVecIsWidening: bool = false;
let gVecCondAddCondV: i32 = -1;
let gVecCondAddInvert: bool = false;
let gVecCondAddSkipInst: i32 = -1;
let gVecHasAnyShift: bool = false;
let gVecAddrOnly: u8* = 0 as u8*;
let gVecInstToAcc: i32* = 0 as i32*;
let gVecOrigInstCount: i32 = 0;
let gVecShiftedBases: i32* = 0 as i32*;
let gVecIterPtrs: i32* = 0 as i32*;

function resetVecState(): void {
  gVecIvNextVal = -1;
  gVecIvIncInst = -1;
  gVecIvLatchLoadVal = -1;
  gVecLoadElemTy = -1;
  gVecLoadVecTy = -1;
  gVecIsWidening = false;
  gVecCondAddCondV = -1;
  gVecCondAddInvert = false;
  gVecCondAddSkipInst = -1;
  gVecHasAnyShift = false;
  gVecAddrOnly = 0 as u8*;
  gVecInstToAcc = 0 as i32*;
  gVecOrigInstCount = 0;
  gVecShiftedBases = 0 as i32*;
  gVecIterPtrs = 0 as i32*;
}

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
    if (elemTy == TY_MIR_I64) return TY_MIR_I64X4;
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
  if (vecTy == TY_MIR_F64X4 || vecTy == TY_MIR_I64X4 || vecTy == TY_MIR_F32X4 || vecTy == TY_MIR_I32X4 || vecTy == TY_MIR_U32X4) return 4;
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
  if (vecTy == TY_MIR_I64X4) return TY_MIR_I64X4;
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
  unsafe { return isBlkInLoop(fn.valDefBlock[val], dep); }
}

function isInvFieldLoadInst(mod: MirModule, fn: MirFunc, ii: i32, dep: MirLoopDepInfo, needPtrTy: bool): bool {
  if (ii < 0) return false;
  unsafe { let op = fn.instOp[ii] as i32;
  if (op != MIR_OP_LOAD && op != MIR_OP_ND_LOAD) return false;
  if ((fn.instArgCount[ii] as i32) < 1) return false;
  let ty = fn.instTy[ii];
  if (needPtrTy && (ty < 0 || ty >= mod.tyCount || mod.tyKind[ty] != MIR_TY_PTR)) return false;
  let ptrV = fn.argPool[fn.instArgStart[ii]];
  if (ptrV < 0 || ptrV >= fn.valCount) return false;
  let pdi = fn.valDefInst[ptrV];
  if (pdi < 0 || (fn.instOp[pdi] as i32) != MIR_OP_FIELD_ADDR) return false;
  return !isBlkInLoop(fn.valDefBlock[ptrV], dep); }
}

function isAddrCalcInst(fn: MirFunc, ii: i32, ivVal: i32, elemSz: i32): bool {
  unsafe { let op = fn.instOp[ii] as i32;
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
  } }
  return false;
}

function hasExternalUse(fn: MirFunc, val: i32, dep: MirLoopDepInfo): bool {
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    if (isBlkInLoop(bi, dep)) continue;
    unsafe { let ii = fn.blkFirstInst[bi];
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
    if (fn.blkCondVal[bi] == val || fn.blkRetVal[bi] == val) return true; }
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
    unsafe { let ii = fn.blkFirstInst[bid];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        if (fn.argPool[as0 + k] == val) cnt += 1;
      }
      ii = fn.instNext[ii];
    } }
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
  unsafe { if (selInst < 0 || (fn.instOp[selInst] as i32) != MIR_OP_SELECT) return RED_NONE;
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
  } }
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
  unsafe { let cdi = fn.valDefInst[condV];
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
  } }
  return RED_NONE;
}

function isConstZero(fn: MirFunc, val: i32, isFp: bool): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[val];
    if (di < 0) return false;
    let op = fn.instOp[di] as i32;
    if (!isFp && op == MIR_OP_CONST_INT) return fn.instImm64[di] == (0 as i64);
    if (isFp && op == MIR_OP_CONST_FLOAT) {
      let bits = fn.instImm64[di];
      return bits == (0 as i64) || bits == ((-9223372036854775807 as i64) - (1 as i64));
    }
  }
  return false;
}

function isValidWideningCast(fn: MirFunc, di: i32, loadElemTy: i32, accElemTy: i32): bool {
  if (di < 0) return false;
  unsafe {
    if ((fn.instOp[di] as i32) != MIR_OP_CAST) return false;
    if ((fn.instArgCount[di] as i32) != 1) return false;
    let ck = fn.instExtra[di];
    if (ck != CAST_SEXT && ck != CAST_ZEXT) return false;
    if (fn.instTy[di] != accElemTy) return false;
    let srcV = fn.argPool[fn.instArgStart[di]];
    if (srcV < 0 || srcV >= fn.valCount) return false;
    return fn.valTy[srcV] == loadElemTy;
  }
}

function isValidVecCmpSignedness(cc: i32, cmpElemTy: i32): bool {
  if (cc == MIR_CC_EQ || cc == MIR_CC_NE) return true;
  let ccIsUns = cc == MIR_CC_ULT || cc == MIR_CC_ULE || cc == MIR_CC_UGT || cc == MIR_CC_UGE;
  if (cmpElemTy == TY_MIR_U32) return ccIsUns;
  return !ccIsUns;
}

// Matches post-ifconv conditional additive reductions:
//   Case 1: updInst = SELECT(cond, ADD(acc, rhs), acc)  (or symmetric args)
//   Case 2: updInst = ADD(acc, SELECT(cond, rhs, 0))    (or symmetric args)
// Returns true and populates outOther[0], outCond[0], outInvert[0] (1 or 0), outSkipInst[0],
// and outSkipIsAdd[0] (1 for Case 1 where acc is used twice, 0 for Case 2).
function matchCondAddSelect(
  fn: MirFunc,
  updInst: i32,
  accVal: i32,
  addOp: i32,
  elemTy: i32,
  dep: MirLoopDepInfo,
  outOther: i32*,
  outCond: i32*,
  outInvert: i32*,
  outSkipInst: i32*,
  outSkipIsAdd: i32*
): bool {
  if (updInst < 0) return false;
  let isFp = isFloatElem(elemTy);
  unsafe {
    let uop = fn.instOp[updInst] as i32;
    let uas = fn.instArgStart[updInst];
    let uac = fn.instArgCount[updInst] as i32;
    // Case 1: SELECT(cond, ADD(acc, rhs), acc) or SELECT(cond, acc, ADD(acc, rhs))
    if (uop == MIR_OP_SELECT && uac == 3) {
      let condV = fn.argPool[uas];
      let tv = fn.argPool[uas + 1];
      let fv = fn.argPool[uas + 2];
      let candSum = -1;
      let inv = 0;
      if (fv == accVal && tv != accVal) { candSum = tv; inv = 0; }
      else if (tv == accVal && fv != accVal) { candSum = fv; inv = 1; }
      else return false;
      let sdi = fn.valDefInst[candSum];
      if (sdi < 0 || (fn.instOp[sdi] as i32) != addOp || (fn.instArgCount[sdi] as i32) != 2) return false;
      if (fn.instTy[sdi] != elemTy) return false;
      if (countUsesInLoop(fn, dep, candSum) != 1 || hasExternalUse(fn, candSum, dep)) return false;
      let s0 = fn.argPool[fn.instArgStart[sdi]];
      let s1 = fn.argPool[fn.instArgStart[sdi] + 1];
      let rhs = -1;
      if (s0 == accVal && s1 != accVal) rhs = s1;
      else if (s1 == accVal && s0 != accVal) rhs = s0;
      else return false;
      outOther[0] = rhs;
      outCond[0] = condV;
      outInvert[0] = inv;
      outSkipInst[0] = sdi;
      outSkipIsAdd[0] = 1;
      return true;
    }
    // Case 2: ADD(acc, SELECT(cond, rhs, 0)) or ADD(SELECT(cond, 0, rhs), acc)
    if (uop == addOp && uac == 2) {
      let u0 = fn.argPool[uas];
      let u1 = fn.argPool[uas + 1];
      let candSel = -1;
      if (u0 == accVal && u1 != accVal) candSel = u1;
      else if (u1 == accVal && u0 != accVal) candSel = u0;
      else return false;
      let sdi = fn.valDefInst[candSel];
      if (sdi < 0 || (fn.instOp[sdi] as i32) != MIR_OP_SELECT || (fn.instArgCount[sdi] as i32) != 3) return false;
      if (fn.instTy[sdi] != elemTy) return false;
      if (countUsesInLoop(fn, dep, candSel) != 1 || hasExternalUse(fn, candSel, dep)) return false;
      let condV = fn.argPool[fn.instArgStart[sdi]];
      let tv = fn.argPool[fn.instArgStart[sdi] + 1];
      let fv = fn.argPool[fn.instArgStart[sdi] + 2];
      if (isConstZero(fn, fv, isFp) && !isConstZero(fn, tv, isFp)) {
        outOther[0] = tv;
        outCond[0] = condV;
        outInvert[0] = 0;
        outSkipInst[0] = sdi;
        outSkipIsAdd[0] = 0;
        return true;
      }
      if (isConstZero(fn, tv, isFp) && !isConstZero(fn, fv, isFp)) {
        outOther[0] = fv;
        outCond[0] = condV;
        outInvert[0] = 1;
        outSkipInst[0] = sdi;
        outSkipIsAdd[0] = 0;
        return true;
      }
    }
  }
  return false;
}

function depAccessHasShift(dep: MirLoopDepInfo, idx: i32): bool {
  unsafe {
    return (
      dep.accOffset[idx] != 0 ||
      dep.accInvOffVal[idx] >= 0 ||
      dep.accInvAdd2Val[idx] >= 0 ||
      dep.accInvSubVal[idx] >= 0 ||
      dep.accInvSub2Val[idx] >= 0
    );
  }
}

function depSameShift(dep: MirLoopDepInfo, i: i32, j: i32): bool {
  unsafe {
    return (
      dep.accBaseVal[i] == dep.accBaseVal[j] &&
      dep.accOffset[i] == dep.accOffset[j] &&
      dep.accInvOffVal[i] == dep.accInvOffVal[j] &&
      dep.accInvAdd2Val[i] == dep.accInvAdd2Val[j] &&
      dep.accInvSubVal[i] == dep.accInvSubVal[j] &&
      dep.accInvSub2Val[i] == dep.accInvSub2Val[j] &&
      dep.accElemSize[i] == dep.accElemSize[j]
    );
  }
}

function markAddrExprBack(
  fn: MirFunc,
  val: i32,
  dep: MirLoopDepInfo,
  ivVal: i32,
  ivIncInst: i32,
  accUpdInst: i32,
  isAddrOnly: u8*,
  origInstCount: i32,
  depth: i32
): bool {
  if (depth > 12 || val < 0 || val >= fn.valCount) return true;
  if (val == ivVal || !valIsInLoop(fn, val, dep)) return true;
  unsafe {
    let di = fn.valDefInst[val];
    if (di < 0 || di >= origInstCount) return false;
    if (isAddrOnly[di] != 0u8) return true;
    if (di == ivIncInst) {
      // Allow GVN-merged `iv + 1` to feed shifted address expressions; emitShiftedBase
      // precomputes `base + 1 * elemSz` so vecBody never references ivIncInst.
      return true;
    }
    if (di == accUpdInst) return false;
    let db = fn.instBlockId[di];
    if (!isBlkInLoop(db, dep) || db == dep.hdrBlk || db == dep.latchBlk) {
      if (db != dep.bodyBlk && db != dep.mergeBlk && db != dep.thenBlk && db != dep.elseBlk) return false;
    }
    let op = fn.instOp[di] as i32;
    if (op == MIR_OP_CONST_INT) {
      // Do NOT mark constants as addr-only; they may be shared with arithmetic or comparisons.
      return true;
    }
    if (
      op != MIR_OP_INDEX_ADDR && op != MIR_OP_ADD && op != MIR_OP_SUB &&
      op != MIR_OP_MUL && op != MIR_OP_SHL
    ) {
      return false;
    }
    if (hasExternalUse(fn, val, dep)) return false;
    isAddrOnly[di] = 1u8;
    let ac = fn.instArgCount[di] as i32;
    let as0 = fn.instArgStart[di];
    for (let k = 0; k < ac; k += 1) {
      if (!markAddrExprBack(fn, fn.argPool[as0 + k], dep, ivVal, ivIncInst, accUpdInst, isAddrOnly, origInstCount, depth + 1)) {
        return false;
      }
    }
  }
  return true;
}

function markAddrOnlyInsts(
  fn: MirFunc,
  dep: MirLoopDepInfo,
  ivVal: i32,
  ivIncInst: i32,
  accUpdInst: i32,
  isAddrOnly: u8*,
  instToAcc: i32*,
  origInstCount: i32
): bool {
  unsafe {
    for (let i = 0; i <= origInstCount; i += 1) {
      isAddrOnly[i] = 0u8;
      instToAcc[i] = -1;
    }
    for (let k = 0; k < dep.accessCount; k += 1) {
      let ai = dep.accInstId[k];
      if (ai < 0 || ai >= origInstCount) return false;
      instToAcc[ai] = k;
      let ptrV = fn.argPool[fn.instArgStart[ai]];
      if (!markAddrExprBack(fn, ptrV, dep, ivVal, ivIncInst, accUpdInst, isAddrOnly, origInstCount, 0)) {
        return false;
      }
    }
    // Verify no non-addr-only instruction uses a value defined by an addr-only instruction
    // (except as the pointer argument of a memory access in instToAcc).
    for (let p = 0; p < 4; p += 1) {
      let bid = -1;
      if (p == 0) bid = dep.bodyBlk;
      else if (p == 1) bid = dep.thenBlk;
      else if (p == 2) bid = dep.elseBlk;
      else bid = dep.mergeBlk;
      if (bid < 0) continue;
      let ii = fn.blkFirstInst[bid];
      while (ii >= 0) {
        if (ii < origInstCount && isAddrOnly[ii] == 0u8) {
          let ac = fn.instArgCount[ii] as i32;
          let as0 = fn.instArgStart[ii];
          let startK = 1 if (instToAcc[ii] >= 0) else 0;
          for (let k = startK; k < ac; k += 1) {
            let av = fn.argPool[as0 + k];
            if (av >= 0 && av < fn.valCount) {
              let di = fn.valDefInst[av];
              if (di >= 0 && di < origInstCount && isAddrOnly[di] != 0u8) return false;
            }
          }
        }
        ii = fn.instNext[ii];
      }
    }
  }
  return true;
}

// Emits `base + (invAdd1 + invAdd2 - invSub1 - invSub2 + constOff) * elemSz` in vecPre.
function emitShiftedBase(
  bld: MirBuilder,
  fn: MirFunc,
  baseVal: i32,
  invAdd1: i32,
  invAdd2: i32,
  invSub1: i32,
  invSub2: i32,
  constOff: i32,
  elemSz: i32,
  idxTy: i32,
  valVecMap: i32*,
  origValCount: i32
): i32 {
  unsafe {
    let mBase = valVecMap[baseVal] if (baseVal >= 0 && baseVal < origValCount && valVecMap[baseVal] >= 0) else baseVal;
    if (invAdd1 < 0 && invAdd2 < 0 && invSub1 < 0 && invSub2 < 0 && constOff == 0) return mBase;
    let delta = -1;
    if (invAdd1 >= 0) {
      let v = valVecMap[invAdd1] if (invAdd1 < origValCount && valVecMap[invAdd1] >= 0) else invAdd1;
      delta = v;
    }
    if (invAdd2 >= 0) {
      let v = valVecMap[invAdd2] if (invAdd2 < origValCount && valVecMap[invAdd2] >= 0) else invAdd2;
      delta = v if delta < 0 else bld.appendInst2(MIR_OP_ADD, idxTy, 0, 0, 0 as i64, 0, delta, v);
    }
    if (invSub1 >= 0) {
      let v = valVecMap[invSub1] if (invSub1 < origValCount && valVecMap[invSub1] >= 0) else invSub1;
      if (delta < 0) {
        let z = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, 0 as i64, 0);
        delta = bld.appendInst2(MIR_OP_SUB, idxTy, 0, 0, 0 as i64, 0, z, v);
      } else {
        delta = bld.appendInst2(MIR_OP_SUB, idxTy, 0, 0, 0 as i64, 0, delta, v);
      }
    }
    if (invSub2 >= 0) {
      let v = valVecMap[invSub2] if (invSub2 < origValCount && valVecMap[invSub2] >= 0) else invSub2;
      if (delta < 0) {
        let z = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, 0 as i64, 0);
        delta = bld.appendInst2(MIR_OP_SUB, idxTy, 0, 0, 0 as i64, 0, z, v);
      } else {
        delta = bld.appendInst2(MIR_OP_SUB, idxTy, 0, 0, 0 as i64, 0, delta, v);
      }
    }
    if (constOff != 0) {
      let c = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, constOff as i64, 0);
      delta = c if delta < 0 else bld.appendInst2(MIR_OP_ADD, idxTy, 0, 0, 0 as i64, 0, delta, c);
    }
    if (delta < 0) return mBase;
    return bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[mBase], 0, elemSz, 0 as i64, 0, mBase, delta);
  }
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
  if (gVecIvNextVal >= 0 && av == gVecIvNextVal) return false;
  if (gVecIvLatchLoadVal >= 0 && av == gVecIvLatchLoadVal) return false;
  let avOkTy = false;
  unsafe {
    let vt = fn.valTy[av];
    avOkTy = (vt == elemTy) || (gVecIsWidening && vt == gVecLoadElemTy);
  }
  if (!avOkTy) return false;
  if (av == accVal) return true;
  if (!valIsInLoop(fn, av, dep)) return true;
  unsafe { let db = fn.valDefBlock[av];
  if (!isBlkInLoop(db, dep) || db == dep.hdrBlk || db == dep.latchBlk) {
    if (db != dep.bodyBlk && db != dep.mergeBlk) return false;
  }
  let d = fn.valDefInst[av];
  if (d >= 0 && d == gVecIvIncInst) return false;
  if (d < 0) {
    // Allow mergeBlk block params (resolved via VEC_SELECT during if-conversion).
    return dep.mergeBlk >= 0 && db == dep.mergeBlk;
  }
  if (gVecHasAnyShift && d < gVecOrigInstCount && gVecAddrOnly[d] != 0u8) return false;
  if (!gVecHasAnyShift && isAddrCalcInst(fn, d, ivVal, elemSz)) return false;
  let dop = fn.instOp[d] as i32;
  if (dop == MIR_OP_CAST && gVecIsWidening && isValidWideningCast(fn, d, gVecLoadElemTy, elemTy)) return true;
  return (
    dop == MIR_OP_CONST_INT ||
    dop == MIR_OP_CONST_FLOAT ||
    dop == MIR_OP_LOAD ||
    dop == MIR_OP_ND_LOAD ||
    dop == MIR_OP_SELECT ||
    vecArithSubOp(dop, fn.valTy[av]) >= 0
  ); }
}

function isValidCmp(fn: MirFunc, condV: i32, elemTy: i32, elemSz: i32, ivVal: i32, accVal: i32, dep: MirLoopDepInfo): bool {
  if (condV < 0 || condV >= fn.valCount) return false;
  unsafe { let cdi = fn.valDefInst[condV];
  if (cdi < 0) return false;
  let cop = fn.instOp[cdi] as i32;
  if ((fn.instArgCount[cdi] as i32) != 2) return false;
  if (vecCmpSubOp(fn.instExtra[cdi]) < 0) return false;
  let c0 = fn.argPool[fn.instArgStart[cdi]];
  let c1 = fn.argPool[fn.instArgStart[cdi] + 1];
  if (c0 < 0 || c0 >= fn.valCount || c1 < 0 || c1 >= fn.valCount) return false;
  let cmpTy = fn.valTy[c0];
  if (fn.valTy[c1] != cmpTy) return false;
  if (cmpTy != elemTy && !(gVecIsWidening && cmpTy == gVecLoadElemTy)) return false;
  if (isFloatElem(cmpTy)) {
    if (cop != MIR_OP_FCMP) return false;
  } else {
    if (cop != MIR_OP_ICMP) return false;
    if (!isValidVecCmpSignedness(fn.instExtra[cdi], cmpTy)) return false;
  }
  return (
    isValidVecOperand(fn, c0, elemTy, elemSz, ivVal, accVal, dep) &&
    isValidVecOperand(fn, c1, elemTy, elemSz, ivVal, accVal, dep)
  ); }
}

function resolveVecVal(
  bld: MirBuilder,
  fn: MirFunc,
  v: i32,
  wantVecTy: i32,
  locId: i32,
  valVecMap: i32*,
  origValCount: i32
): i32 {
  if (v >= 0 && v < origValCount) {
    unsafe {
      let mv = valVecMap[v];
      if (mv >= 0) return mv;
    }
  }
  if (v >= 0 && v < fn.valCount) {
    unsafe {
      if (vecFactorForTy(fn.valTy[v]) == 0) {
        return bld.appendInst1(MIR_OP_VEC_OP, wantVecTy, 0, VEC_SPLAT, 0 as i64, locId, v);
      }
    }
  }
  return v;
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
  unsafe { let cc = fn.instExtra[condInst];
  if (invert) cc = invertCc(cc);
  let cmpSub = vecCmpSubOp(cc);
  let as0 = fn.instArgStart[condInst];
  let x0 = fn.argPool[as0];
  let x1 = fn.argPool[as0 + 1];
  let cmpElemTy = fn.valTy[x0];
  let cmpVecTy = gVecLoadVecTy if (gVecIsWidening && cmpElemTy == gVecLoadElemTy) else vecTy;
  let locId = fn.getInstLocId(condInst);
  let mx0 = resolveVecVal(bld, fn, x0, cmpVecTy, locId, valVecMap, origValCount);
  let mx1 = resolveVecVal(bld, fn, x1, cmpVecTy, locId, valVecMap, origValCount);
  let maskTy = maskVecTyForElem(cmpVecTy, cmpElemTy);
  return bld.appendInst2(MIR_OP_VEC_OP, maskTy, 0, cmpSub, 0 as i64, locId, mx0, mx1); }
}

function ensurePreSplatVal(
  bld: MirBuilder,
  fn: MirFunc,
  av: i32,
  elemTy: i32,
  vecTy: i32,
  accVal: i32,
  dep: MirLoopDepInfo,
  valVecMap: i32*,
  origValCount: i32
): void {
  unsafe {
    if (
      av >= 0 && av < origValCount &&
      av != accVal &&
      !valIsInLoop(fn, av, dep) &&
      valVecMap[av] < 0
    ) {
      let avTy = fn.valTy[av];
      if (gVecIsWidening && avTy == gVecLoadElemTy) {
        valVecMap[av] = bld.appendInst1(MIR_OP_VEC_OP, gVecLoadVecTy, 0, VEC_SPLAT, 0 as i64, 0, av);
      } else if (avTy == elemTy) {
        valVecMap[av] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, av);
      }
    }
  }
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
  unsafe { let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    if (gVecHasAnyShift && ii < gVecOrigInstCount && gVecAddrOnly[ii] != 0u8) {
      ii = fn.instNext[ii];
      continue;
    }
    let op = fn.instOp[ii] as i32;
    let isArith = vecArithSubOp(op, elemTy) >= 0 || (gVecIsWidening && vecArithSubOp(op, gVecLoadElemTy) >= 0);
    let isSt = op == MIR_OP_STORE || op == MIR_OP_ND_STORE;
    let isCmp = (op == MIR_OP_ICMP || op == MIR_OP_FCMP);
    let isSel = op == MIR_OP_SELECT;
    let isCast = op == MIR_OP_CAST && gVecIsWidening;
    if ((isArith && ii != ivIncInst) || isSt || isCmp || isSel || isCast) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let startK = 1 if (isSt || isSel) else 0;
      for (let k = startK; k < ac; k += 1) {
        let av = fn.argPool[as0 + k];
        ensurePreSplatVal(bld, fn, av, elemTy, vecTy, accVal, dep, valVecMap, origValCount);
      }
    }
    ii = fn.instNext[ii];
  } }
}

function emitCondAddReduction(
  bld: MirBuilder,
  fn: MirFunc,
  locId: i32,
  elemTy: i32,
  vecTy: i32,
  outAccVec: i32,
  accOtherArg: i32,
  valVecMap: i32*,
  origValCount: i32
): i32 {
  let isFp = isFloatElem(elemTy);
  unsafe {
    let vrhs = resolveVecVal(bld, fn, accOtherArg, vecTy, locId, valVecMap, origValCount);
    let condInst = fn.valDefInst[gVecCondAddCondV];
    let mMask = -1;
    if (gVecCondAddInvert && !isFp && condInst >= 0) {
      // Invert integer comparison cc directly (zero extra XOR instruction).
      mMask = emitVecCmp(bld, fn, condInst, true, vecTy, elemTy, valVecMap, origValCount);
    } else if (gVecCondAddCondV >= 0 && gVecCondAddCondV < origValCount && valVecMap[gVecCondAddCondV] >= 0) {
      mMask = valVecMap[gVecCondAddCondV];
    } else if (condInst >= 0) {
      mMask = emitVecCmp(bld, fn, condInst, false, vecTy, elemTy, valVecMap, origValCount);
    }
    if (mMask < 0) {
      return bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_ADD, 0 as i64, locId, outAccVec, vrhs);
    }
    // Widen i32x4/u32x4 comparison mask (0 / -1 lanes) to i64x4 via sign-extension.
    if (gVecIsWidening && fn.valTy[mMask] != vecTy) {
      mMask = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SEXT, 0 as i64, locId, mMask);
    }
    if (!isFp) {
      let masked = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_AND, 0 as i64, locId, mMask, vrhs);
      return bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_ADD, 0 as i64, locId, outAccVec, masked);
    }
    let nextSum = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, VEC_ADD, 0 as i64, locId, outAccVec, vrhs);
    return bld.appendInst3(
      MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, locId, mMask,
      outAccVec if gVecCondAddInvert else nextSum,
      nextSum if gVecCondAddInvert else outAccVec
    );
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
  let ldVecTy = gVecLoadVecTy if (gVecIsWidening && gVecLoadVecTy >= 0) else vecTy;
  let ldSub = VEC_LOAD_256 if mirVecTyIs256(ldVecTy) else VEC_LOAD_128;
  let stSub = VEC_STORE_256 if mirVecTyIs256(vecTy) else VEC_STORE_128;
  let outAccVec = accVecCur;
  unsafe { let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    let op = fn.instOp[ii] as i32;
    let dst = fn.instDstVal[ii];
    let locId = fn.getInstLocId(ii);
    let ac = fn.instArgCount[ii] as i32;
    let as0 = fn.instArgStart[ii];
    if (ii == ivIncInst || ii == ivStoreInst || ii == accLoadInst || ii == accStoreInst || ii == gVecCondAddSkipInst) {
      ii = fn.instNext[ii];
      continue;
    }
    if (gVecHasAnyShift && ii < gVecOrigInstCount && gVecAddrOnly[ii] != 0u8) {
      ii = fn.instNext[ii];
      continue;
    }
    // Skip loop-invariant pointer-field loads already hoisted into vecPre.
    if (
      (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) &&
      dst >= 0 && dst < origValCount &&
      valVecMap[dst] >= 0 &&
      fn.instTy[ii] != elemTy &&
      !(gVecIsWidening && fn.instTy[ii] == gVecLoadElemTy)
    ) {
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
      let cTy = fn.instTy[ii];
      let cVal = bld.appendInst0(op, cTy, fn.instFlags[ii] as i32, fn.instExtra[ii], fn.instImm64[ii], locId);
      if (dst >= 0 && dst < origValCount) {
        if (gVecIsWidening && cTy == gVecLoadElemTy) {
          valVecMap[dst] = bld.appendInst1(MIR_OP_VEC_OP, ldVecTy, 0, VEC_SPLAT, 0 as i64, locId, cVal);
        } else if (cTy == elemTy) {
          valVecMap[dst] = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, locId, cVal);
        } else {
          valVecMap[dst] = cVal;
        }
      }
      ii = fn.instNext[ii];
      continue;
    }
    if (!gVecHasAnyShift && isAddrCalcInst(fn, ii, ivVal, elemSz)) {
      let a0 = fn.argPool[as0];
      let a1 = fn.argPool[as0 + 1];
      let ma0 = valVecMap[a0] if (a0 >= 0 && a0 < origValCount && valVecMap[a0] >= 0) else a0;
      let ma1 = valVecMap[a1] if (a1 >= 0 && a1 < origValCount && valVecMap[a1] >= 0) else a1;
      let nv = bld.appendInst2(op, fn.instTy[ii], fn.instFlags[ii] as i32, fn.instExtra[ii], fn.instImm64[ii], locId, ma0, ma1);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = nv;
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_CAST && ac == 1) {
      if (gVecIsWidening && isValidWideningCast(fn, ii, gVecLoadElemTy, elemTy)) {
        let srcV = fn.argPool[as0];
        let mSrc = resolveVecVal(bld, fn, srcV, ldVecTy, locId, valVecMap, origValCount);
        let vExt = VEC_SEXT if fn.instExtra[ii] == CAST_SEXT else VEC_ZEXT;
        let wv = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, vExt, 0 as i64, locId, mSrc);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = wv;
      }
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
      if (ii == accUpdInst && redKind == RED_ADD && gVecCondAddCondV >= 0) {
        outAccVec = emitCondAddReduction(bld, fn, locId, elemTy, vecTy, outAccVec, accOtherArg, valVecMap, origValCount);
      } else if (ii == accUpdInst && (redKind == RED_MIN || redKind == RED_MAX)) {
        let vrhs = resolveVecVal(bld, fn, accOtherArg, vecTy, locId, valVecMap, origValCount);
        let rSub = VEC_MIN if redKind == RED_MIN else VEC_MAX;
        outAccVec = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, rSub, 0 as i64, locId, outAccVec, vrhs);
      } else {
        let cv = fn.argPool[as0];
        let tv = fn.argPool[as0 + 1];
        let fv = fn.argPool[as0 + 2];
        let mcv = resolveVecVal(bld, fn, cv, vecTy, locId, valVecMap, origValCount);
        let mtv = resolveVecVal(bld, fn, tv, vecTy, locId, valVecMap, origValCount);
        let mfv = resolveVecVal(bld, fn, fv, vecTy, locId, valVecMap, origValCount);
        if (gVecIsWidening && fn.valTy[mcv] != vecTy) {
          mcv = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SEXT, 0 as i64, locId, mcv);
        }
        let sv = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, locId, mcv, mtv, mfv);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = sv;
      }
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
      let ptrV = fn.argPool[as0];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      if (gVecHasAnyShift && ii < gVecOrigInstCount) {
        let accIdx = gVecInstToAcc[ii];
        if (accIdx >= 0) {
          if (gVecIterPtrs != (0 as i32*) && gVecIterPtrs[accIdx] >= 0) {
            mPtr = gVecIterPtrs[accIdx];
          } else {
            let sBase = gVecShiftedBases[accIdx];
            if (sBase >= 0) {
              let mIv = valVecMap[ivVal] if (ivVal >= 0 && ivVal < origValCount && valVecMap[ivVal] >= 0) else ivVal;
              mPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[sBase], 0, elemSz, 0 as i64, locId, sBase, mIv);
            }
          }
        }
      }
      let vl = bld.appendInst1(MIR_OP_VEC_OP, ldVecTy, 0, ldSub, 0 as i64, locId, mPtr);
      if (dst >= 0 && dst < origValCount) valVecMap[dst] = vl;
      ii = fn.instNext[ii];
      continue;
    }
    if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
      let ptrV = fn.argPool[as0];
      let valV = fn.argPool[as0 + 1];
      let mPtr = valVecMap[ptrV] if (ptrV >= 0 && ptrV < origValCount && valVecMap[ptrV] >= 0) else ptrV;
      if (gVecHasAnyShift && ii < gVecOrigInstCount) {
        let accIdx = gVecInstToAcc[ii];
        if (accIdx >= 0) {
          if (gVecIterPtrs != (0 as i32*) && gVecIterPtrs[accIdx] >= 0) {
            mPtr = gVecIterPtrs[accIdx];
          } else {
            let sBase = gVecShiftedBases[accIdx];
            if (sBase >= 0) {
              let mIv = valVecMap[ivVal] if (ivVal >= 0 && ivVal < origValCount && valVecMap[ivVal] >= 0) else ivVal;
              mPtr = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[sBase], 0, elemSz, 0 as i64, locId, sBase, mIv);
            }
          }
        }
      }
      let mVal = resolveVecVal(bld, fn, valV, vecTy, locId, valVecMap, origValCount);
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
    let opElemTy = fn.instTy[ii];
    let opVecTy = ldVecTy if (gVecIsWidening && opElemTy == gVecLoadElemTy) else vecTy;
    let vSub = vecArithSubOp(op, opElemTy);
    if (vSub >= 0) {
      if (ii == accUpdInst && redKind == RED_ADD) {
        if (gVecCondAddCondV >= 0) {
          outAccVec = emitCondAddReduction(bld, fn, locId, elemTy, vecTy, outAccVec, accOtherArg, valVecMap, origValCount);
        } else {
          let vrhs = resolveVecVal(bld, fn, accOtherArg, vecTy, locId, valVecMap, origValCount);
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
        }
      } else if (ac == 2) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let mx0 = resolveVecVal(bld, fn, x0, opVecTy, locId, valVecMap, origValCount);
        let mx1 = resolveVecVal(bld, fn, x1, opVecTy, locId, valVecMap, origValCount);
        let vr = bld.appendInst2(MIR_OP_VEC_OP, opVecTy, 0, vSub, 0 as i64, locId, mx0, mx1);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      } else if (ac == 3) {
        let x0 = fn.argPool[as0];
        let x1 = fn.argPool[as0 + 1];
        let x2 = fn.argPool[as0 + 2];
        let mx0 = resolveVecVal(bld, fn, x0, opVecTy, locId, valVecMap, origValCount);
        let mx1 = resolveVecVal(bld, fn, x1, opVecTy, locId, valVecMap, origValCount);
        let mx2 = resolveVecVal(bld, fn, x2, opVecTy, locId, valVecMap, origValCount);
        let vr = bld.appendInst3(MIR_OP_VEC_OP, opVecTy, 0, vSub, 0 as i64, locId, mx0, mx1, mx2);
        if (dst >= 0 && dst < origValCount) valVecMap[dst] = vr;
      }
    }
    ii = fn.instNext[ii];
  } }
  return outAccVec;
}

@alloc(ManualScratch)
function tryVectorizeLoop(mod: MirModule, fn: MirFunc, hdrBlk: i32): bool {
  resetVecState();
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

  unsafe { let regId = fn.blkRegionId[hdrBlk];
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

  let isParamIv = dep.ivIsParam;
  let ivParamIdx = dep.ivSlotOrParam if isParamIv else -1;
  let accParamIdx = (1 - ivParamIdx) if (isParamIv && fn.blkParamCount[hdrBlk] == 2 && (ivParamIdx == 0 || ivParamIdx == 1)) else -1;
  let ivSlot = -1;
  if (!isParamIv) ivSlot = dep.ivSlotOrParam;

  // Detect optional i32/u32 -> i64 widening reduction in 256-bit mode.
  let loadElemTy = dep.elemTy;
  let accElemTy = loadElemTy;
  let isWidening = false;
  let hasAnyStoreInDep = false;
  for (let ai = 0; ai < dep.accessCount; ai += 1) {
    if (dep.accIsStore[ai] != 0) { hasAnyStoreInDep = true; break; }
  }
  if (!hasAnyStoreInDep && gSimdWidth == 256 && (loadElemTy == TY_MIR_I32 || loadElemTy == TY_MIR_U32)) {
    let candAccTy = -1;
    if (isParamIv && accParamIdx >= 0) {
      let apv = fn.argPool[fn.blkParamStart[hdrBlk] + accParamIdx];
      if (apv >= 0 && apv < fn.valCount) candAccTy = fn.valTy[apv];
    } else if (!isParamIv) {
      for (let p = 0; p < 4; p += 1) {
        let bid = bodyBlk if p == 0 else (thenBlk if p == 1 else (elseBlk if p == 2 else mergeBlk));
        if (bid < 0) continue;
        let si = fn.blkFirstInst[bid];
        while (si >= 0) {
          if ((fn.instOp[si] as i32) == MIR_OP_STACK_LOAD) {
            let sl = fn.argPool[fn.instArgStart[si]];
            if (sl != ivSlot) { candAccTy = fn.instTy[si]; break; }
          }
          si = fn.instNext[si];
        }
        if (candAccTy >= 0) break;
      }
    }
    if (candAccTy == TY_MIR_I64) {
      accElemTy = TY_MIR_I64;
      isWidening = true;
    }
  }

  let elemTy = accElemTy;
  let vecTy = vecTyForElem(elemTy);
  let loadVecTy = (TY_MIR_U32X4 if loadElemTy == TY_MIR_U32 else TY_MIR_I32X4) if isWidening else vecTy;
  let vf = vecFactorForTy(vecTy);
  if (vecTy < 0 || loadVecTy < 0 || vf <= 1) return false;
  let elemSz = elemByteSize(loadElemTy);
  let isFp = isFloatElem(elemTy);
  let addOp = MIR_OP_FADD if isFp else MIR_OP_ADD;

  gVecLoadElemTy = loadElemTy;
  gVecLoadVecTy = loadVecTy;
  gVecIsWidening = isWidening;

  let hdrCondInst = fn.valDefInst[fn.blkCondVal[hdrBlk]];
  if (hdrCondInst < 0 || (fn.instOp[hdrCondInst] as i32) != MIR_OP_ICMP) { resetVecState(); return false; }
  let cmpCc = fn.instExtra[hdrCondInst];

  let boundVal = dep.boundVal;
  let ivVal = dep.ivVal;
  if (boundVal < 0 || ivVal < 0) { resetVecState(); return false; }

  let preIsSucc0 = fn.blkSucc0[preBlk] == hdrBlk;
  let preIsSucc1 = fn.blkTermOp[preBlk] == TERM_BR && fn.blkSucc1[preBlk] == hdrBlk;
  if (preIsSucc0 == preIsSucc1) { resetVecState(); return false; }

  let ivLoadInst = -1;
  let ivLatchLoadInst = -1;
  let boundLoadInst = -1;
  let boundDefInst = fn.valDefInst[boundVal];
  if (boundDefInst >= 0 && fn.valDefBlock[boundVal] == hdrBlk) {
    if (!isInvFieldLoadInst(mod, fn, boundDefInst, dep, false)) { resetVecState(); return false; }
    boundLoadInst = boundDefInst;
  }
  let invPtrLoads = scratchAlloc(8 * 4) as i32*;
  let invPtrLoadCount = 0;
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
  let condBuf = scratchAlloc(4) as i32*;
  let invBuf = scratchAlloc(4) as i32*;
  let skipBuf = scratchAlloc(4) as i32*;
  let skipAddBuf = scratchAlloc(4) as i32*;
  let condAddSkipIsAdd = 0;

  // Validate diamond condition & merge params up front.
  let brCondV = -1;
  let brCondInst = -1;
  let deferBrCondCheck = false;
  if (isDiamond) {
    brCondV = fn.blkCondVal[bodyBlk];
    if (!isValidCmp(fn, brCondV, elemTy, elemSz, ivVal, -1, dep)) {
      // Retry validation after discovering accVal (param-IV or stack-slot reduction).
      if (isParamIv && fn.blkParamCount[hdrBlk] != 2) { resetVecState(); return false; }
      deferBrCondCheck = true;
    }
    brCondInst = fn.valDefInst[brCondV];
    if (brCondInst < 0) { resetVecState(); return false; }
  }

  if (isParamIv) {
    if (hasSepLatch) { resetVecState(); return false; }
    let hdrParamCount = fn.blkParamCount[hdrBlk];
    if (hdrParamCount != 1 && hdrParamCount != 2) { resetVecState(); return false; }
    if (ivParamIdx < 0 || ivParamIdx >= hdrParamCount) { resetVecState(); return false; }
    ivInit = dep.ivInitVal;
    if (ivInit < 0) { resetVecState(); return false; }

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hi != boundLoadInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) { resetVecState(); return false; }
      hi = fn.instNext[hi];
    }

    ivNext = fn.argPool[fn.blkArg0Start[tailBlk] + ivParamIdx];
    ivIncInst = fn.valDefInst[ivNext];
    if (ivIncInst < 0) { resetVecState(); return false; }

    if (hdrParamCount == 2) {
      if (accParamIdx < 0) { resetVecState(); return false; }
      accVal = fn.argPool[fn.blkParamStart[hdrBlk] + accParamIdx];
      if (fn.valTy[accVal] != elemTy) { resetVecState(); return false; }
      if (preIsSucc0) {
        if (fn.blkArg0Count[preBlk] != 2) { resetVecState(); return false; }
        accInit = fn.argPool[fn.blkArg0Start[preBlk] + accParamIdx];
      } else {
        if (fn.blkArg1Count[preBlk] != 2) { resetVecState(); return false; }
        accInit = fn.argPool[fn.blkArg1Start[preBlk] + accParamIdx];
      }
      if (accInit < 0) { resetVecState(); return false; }
      accNext = fn.argPool[fn.blkArg0Start[tailBlk] + accParamIdx];
      accUpdInst = fn.valDefInst[accNext];
      let expAccUses = 0;
      if (accUpdInst >= 0) {
        if (matchCondAddSelect(fn, accUpdInst, accVal, addOp, elemTy, dep, otherBuf, condBuf, invBuf, skipBuf, skipAddBuf)) {
          redKind = RED_ADD;
          accOtherArg = otherBuf[0];
          gVecCondAddCondV = condBuf[0];
          gVecCondAddInvert = invBuf[0] != 0;
          gVecCondAddSkipInst = skipBuf[0];
          condAddSkipIsAdd = skipAddBuf[0];
          expAccUses = 2 if condAddSkipIsAdd != 0 else 1;
        } else {
          let aop = fn.instOp[accUpdInst] as i32;
          if (aop == addOp) {
            let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
            let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
            if (u0 == accVal && u1 != accVal) { accOtherArg = u1; redKind = RED_ADD; }
            else if (u1 == accVal && u0 != accVal) { accOtherArg = u0; redKind = RED_ADD; }
            else { resetVecState(); return false; }
            expAccUses = 1;
          } else if (aop == MIR_OP_SELECT) {
            redKind = matchMinMaxSelect(fn, accUpdInst, accVal, elemTy, otherBuf);
            if (redKind == RED_NONE) { resetVecState(); return false; }
            accOtherArg = otherBuf[0];
            expAccUses = 2;
          } else {
            resetVecState(); return false;
          }
        }
      } else if (isDiamond && fn.valDefBlock[accNext] == mergeBlk && fn.blkParamCount[mergeBlk] >= 1) {
        // Check if mergeBlk param represents `if (x < acc) acc = x;`.
        let mpIdx = -1;
        let mps = fn.blkParamStart[mergeBlk];
        for (let k = 0; k < fn.blkParamCount[mergeBlk]; k += 1) {
          if (fn.argPool[mps + k] == accNext) { mpIdx = k; break; }
        }
        if (mpIdx < 0) { resetVecState(); return false; }
        let thArg = fn.argPool[fn.blkArg0Start[thenBlk] + mpIdx] if thenBlk >= 0 else fn.argPool[fn.blkArg0Start[bodyBlk] + mpIdx];
        let elArg = fn.argPool[fn.blkArg0Start[elseBlk] + mpIdx] if elseBlk >= 0 else fn.argPool[fn.blkArg1Start[bodyBlk] + mpIdx];
        redKind = matchMinMaxBranch(fn, brCondV, thArg, elArg, accVal, elemTy, otherBuf);
        if (redKind == RED_NONE) { resetVecState(); return false; }
        accOtherArg = otherBuf[0];
        accUpdInst = -1; // Handled via diamond merge block param!
        expAccUses = 1;
      } else {
        resetVecState(); return false;
      }
      if (countUsesInLoop(fn, dep, accVal) != expAccUses) { resetVecState(); return false; }
      if (countUsesInLoop(fn, dep, accNext) != 0 || hasExternalUse(fn, accNext, dep)) { resetVecState(); return false; }
    }
  } else {
    // Stack-slot IV (HIR NodeKind.For lowering).
    if (fn.blkParamCount[hdrBlk] != 0) { resetVecState(); return false; }
    if (hasSepLatch && fn.blkParamCount[latchBlk] != 0) { resetVecState(); return false; }
    ivSlot = dep.ivSlotOrParam;
    if (ivSlot < 0) { resetVecState(); return false; }
    ivLoadInst = fn.valDefInst[ivVal];
    if (ivLoadInst < 0 || (fn.instOp[ivLoadInst] as i32) != MIR_OP_STACK_LOAD) { resetVecState(); return false; }

    let hi = fn.blkFirstInst[hdrBlk];
    while (hi >= 0) {
      let hop = fn.instOp[hi] as i32;
      if (hi != hdrCondInst && hi != ivLoadInst && hi != boundLoadInst && hop != MIR_OP_CONST_INT && hop != MIR_OP_CONST_FLOAT) {
        resetVecState(); return false;
      }
      hi = fn.instNext[hi];
    }

    let li = fn.blkFirstInst[latchBlk];
    while (li >= 0) {
      let lop = fn.instOp[li] as i32;
      if (lop == MIR_OP_STACK_STORE && fn.argPool[fn.instArgStart[li]] == ivSlot) {
        if (ivStoreInst >= 0) { resetVecState(); return false; }
        ivStoreInst = li;
        ivNext = fn.argPool[fn.instArgStart[li] + 1];
        ivIncInst = fn.valDefInst[ivNext];
      } else if (hasSepLatch && lop == MIR_OP_STACK_LOAD && fn.argPool[fn.instArgStart[li]] == ivSlot) {
        if (ivLatchLoadInst >= 0) { resetVecState(); return false; }
        ivLatchLoadInst = li;
      } else if (hasSepLatch && lop != MIR_OP_CONST_INT && lop != MIR_OP_CONST_FLOAT) {
        let lDst = fn.instDstVal[li];
        if (!(lop == MIR_OP_ADD && lDst >= 0)) { resetVecState(); return false; }
      }
      li = fn.instNext[li];
    }
    if (ivStoreInst < 0 || ivIncInst < 0) { resetVecState(); return false; }
    if (hasSepLatch) {
      let lc = fn.blkFirstInst[latchBlk];
      while (lc >= 0) {
        let lcop = fn.instOp[lc] as i32;
        if (lc != ivStoreInst && lc != ivIncInst && lc != ivLatchLoadInst && lcop != MIR_OP_CONST_INT && lcop != MIR_OP_CONST_FLOAT) {
          resetVecState(); return false;
        }
        lc = fn.instNext[lc];
      }
    }
  }

  gVecIvNextVal = ivNext;
  gVecIvIncInst = ivIncInst;
  gVecIvLatchLoadVal = fn.instDstVal[ivLatchLoadInst] if ivLatchLoadInst >= 0 else -1;

  if (isDiamond && !deferBrCondCheck && !isValidCmp(fn, brCondV, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
  if (hasExternalUse(fn, ivVal, dep)) { resetVecState(); return false; }

  // Detect multi-offset / 2D stencil accesses and mark address-only instructions.
  let hasAnyShift = false;
  for (let ai = 0; ai < dep.accessCount; ai += 1) {
    if (depAccessHasShift(dep, ai)) { hasAnyShift = true; break; }
  }
  let origInstCount = fn.instCount;
  gVecOrigInstCount = origInstCount;
  gVecHasAnyShift = hasAnyShift;
  if (hasAnyShift) {
    let idxTy = fn.valTy[ivVal];
    // Validate invariant offset value types & loop-invariance up front.
    for (let ai = 0; ai < dep.accessCount; ai += 1) {
      let i1 = dep.accInvOffVal[ai];
      let i2 = dep.accInvAdd2Val[ai];
      let s1 = dep.accInvSubVal[ai];
      let s2 = dep.accInvSub2Val[ai];
      if (i1 >= 0 && (valIsInLoop(fn, i1, dep) || fn.valTy[i1] != idxTy)) { resetVecState(); return false; }
      if (i2 >= 0 && (valIsInLoop(fn, i2, dep) || fn.valTy[i2] != idxTy)) { resetVecState(); return false; }
      if (s1 >= 0 && (valIsInLoop(fn, s1, dep) || fn.valTy[s1] != idxTy)) { resetVecState(); return false; }
      if (s2 >= 0 && (valIsInLoop(fn, s2, dep) || fn.valTy[s2] != idxTy)) { resetVecState(); return false; }
    }
    let addrOnly = scratchAlloc(((origInstCount + 1) as usize)) as u8*;
    let instToAcc = scratchAlloc(((origInstCount + 1) as usize) * 4) as i32*;
    if (!markAddrOnlyInsts(fn, dep, ivVal, ivIncInst, accUpdInst, addrOnly, instToAcc, origInstCount)) {
      resetVecState(); return false;
    }
    gVecAddrOnly = addrOnly;
    gVecInstToAcc = instToAcc;
  }

  // Validate instructions in all loop body blocks (bodyBlk, [thenBlk], [elseBlk], [mergeBlk]).
  let hasVecStore = false;
  let hasReduce = redKind != RED_NONE;
  let nonAddrInstCount = 0;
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
      if (hasAnyShift && bi < origInstCount && gVecAddrOnly[bi] != 0u8) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_CONST_INT || op == MIR_OP_CONST_FLOAT) {
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_STACK_LOAD) {
        if (isParamIv) { resetVecState(); return false; }
        let sl = fn.argPool[fn.instArgStart[bi]];
        if (sl == ivSlot || fn.instTy[bi] != elemTy) { resetVecState(); return false; }
        if (accSlot >= 0 && accSlot != sl) { resetVecState(); return false; }
        if (accLoadInst >= 0) { resetVecState(); return false; }
        accSlot = sl;
        accLoadInst = bi;
        accVal = dst;
        hasReduce = true;
        bi = fn.instNext[bi];
        continue;
      }
      if (op == MIR_OP_STACK_STORE) {
        if (isParamIv) { resetVecState(); return false; }
        let sl = fn.argPool[fn.instArgStart[bi]];
        if (sl == ivSlot) { resetVecState(); return false; }
        if (accSlot >= 0 && accSlot != sl) { resetVecState(); return false; }
        if (accStoreInst >= 0) { resetVecState(); return false; }
        accSlot = sl;
        accStoreInst = bi;
        accNext = fn.argPool[fn.instArgStart[bi] + 1];
        accUpdInst = fn.valDefInst[accNext];
        bi = fn.instNext[bi];
        continue;
      }
      if (dst >= 0 && dst != ivNext && dst != accNext && hasExternalUse(fn, dst, dep)) {
        resetVecState(); return false;
      }
      if (!hasAnyShift && isAddrCalcInst(fn, bi, ivVal, elemSz)) {
        bi = fn.instNext[bi];
        continue;
      }
      nonAddrInstCount += 1;
      if (op == MIR_OP_CAST) {
        if (!isWidening || !isValidWideningCast(fn, bi, loadElemTy, elemTy)) { resetVecState(); return false; }
      } else if (op == MIR_OP_ICMP || op == MIR_OP_FCMP) {
        if (dst < 0 || !isValidCmp(fn, dst, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
      } else if (op == MIR_OP_SELECT) {
        if (fn.instTy[bi] != elemTy || (fn.instArgCount[bi] as i32) != 3) { resetVecState(); return false; }
        let sas = fn.instArgStart[bi];
        if (!isValidCmp(fn, fn.argPool[sas], elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
        if (
          !isValidVecOperand(fn, fn.argPool[sas + 1], elemTy, elemSz, ivVal, accVal, dep) ||
          !isValidVecOperand(fn, fn.argPool[sas + 2], elemTy, elemSz, ivVal, accVal, dep)
        ) { resetVecState(); return false; }
      } else if (op == MIR_OP_LOAD || op == MIR_OP_ND_LOAD) {
        if (bid == thenBlk || bid == elseBlk) { resetVecState(); return false; }
        if (isInvFieldLoadInst(mod, fn, bi, dep, true)) {
          if (invPtrLoadCount >= 8) { resetVecState(); return false; }
          invPtrLoads[invPtrLoadCount] = bi;
          invPtrLoadCount += 1;
        } else if (fn.instTy[bi] != loadElemTy) {
          resetVecState(); return false;
        }
      } else if (op == MIR_OP_STORE || op == MIR_OP_ND_STORE) {
        if (isWidening) { resetVecState(); return false; }
        if (bid == thenBlk || bid == elseBlk) {
          let brCondInv = !valIsInLoop(fn, brCondV, dep);
          if (!brCondInv && brCondInst >= 0 && (fn.instArgCount[brCondInst] as i32) == 2) {
            let bcAs = fn.instArgStart[brCondInst];
            if (!valIsInLoop(fn, fn.argPool[bcAs], dep) && !valIsInLoop(fn, fn.argPool[bcAs + 1], dep)) {
              brCondInv = true;
            }
          }
          if (brCondInv) { resetVecState(); return false; }
        }
        let stVal = fn.argPool[fn.instArgStart[bi] + 1];
        if (!isValidVecOperand(fn, stVal, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
        hasVecStore = true;
      } else if (vecArithSubOp(op, fn.instTy[bi]) >= 0 && (fn.instTy[bi] == elemTy || (isWidening && fn.instTy[bi] == loadElemTy))) {
        let ac = fn.instArgCount[bi] as i32;
        let as0 = fn.instArgStart[bi];
        for (let k = 0; k < ac; k += 1) {
          let av = fn.argPool[as0 + k];
          if (!isValidVecOperand(fn, av, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
        }
      } else {
        resetVecState(); return false;
      }
      bi = fn.instNext[bi];
    }
  }

  // Ensure every access base is either loop-invariant or one of the hoisted invPtrLoads.
  if (hasAnyShift) {
    for (let ai = 0; ai < dep.accessCount; ai += 1) {
      let bv = dep.accBaseVal[ai];
      if (valIsInLoop(fn, bv, dep)) {
        let isHoisted = false;
        for (let p = 0; p < invPtrLoadCount; p += 1) {
          if (fn.instDstVal[invPtrLoads[p]] == bv) { isHoisted = true; break; }
        }
        if (!isHoisted) { resetVecState(); return false; }
      }
    }
  }

  // Validate diamond mergeBlk params (every param must be of elemTy and come from valid arms).
  if (isDiamond && fn.blkParamCount[mergeBlk] > 0) {
    let mps = fn.blkParamStart[mergeBlk];
    let mpc = fn.blkParamCount[mergeBlk];
    let thArgCnt = fn.blkArg0Count[thenBlk] if thenBlk >= 0 else fn.blkArg0Count[bodyBlk];
    let elArgCnt = fn.blkArg0Count[elseBlk] if elseBlk >= 0 else fn.blkArg1Count[bodyBlk];
    if (thArgCnt != mpc || elArgCnt != mpc) { resetVecState(); return false; }
    let thArgStart = fn.blkArg0Start[thenBlk] if thenBlk >= 0 else fn.blkArg0Start[bodyBlk];
    let elArgStart = fn.blkArg0Start[elseBlk] if elseBlk >= 0 else fn.blkArg1Start[bodyBlk];
    for (let k = 0; k < mpc; k += 1) {
      let mpv = fn.argPool[mps + k];
      if (fn.valTy[mpv] != elemTy) { resetVecState(); return false; }
      if (hasExternalUse(fn, mpv, dep)) { resetVecState(); return false; }
      let thArg = fn.argPool[thArgStart + k];
      let elArg = fn.argPool[elArgStart + k];
      if (!isValidVecOperand(fn, thArg, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
      if (!isValidVecOperand(fn, elArg, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
    }
  }

  if (deferBrCondCheck && !isValidCmp(fn, brCondV, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }

  // Validate stack-slot reduction shape if present.
  let stackDiamondMinMax = false;
  if (!isParamIv && hasReduce) {
    if (accSlot < 0 || accLoadInst < 0 || accStoreInst < 0) { resetVecState(); return false; }
    if (accUpdInst >= 0) {
      let updBlk = fn.instBlockId[accUpdInst];
      let stBlk = fn.instBlockId[accStoreInst];
      let uop = fn.instOp[accUpdInst] as i32;
      if (isDiamond && (stBlk == thenBlk || stBlk == elseBlk) && fn.blkParamCount[mergeBlk] == 0) {
        // Pattern: `if (v < m) { m = v; }` (stack-slot accumulator updated in one branch).
        let thArg = accNext if stBlk == thenBlk else accVal;
        let elArg = accNext if stBlk == elseBlk else accVal;
        redKind = matchMinMaxBranch(fn, brCondV, thArg, elArg, accVal, elemTy, otherBuf);
        if (redKind == RED_NONE) { resetVecState(); return false; }
        if (countUsesInLoop(fn, dep, accVal) != 1) { resetVecState(); return false; }
        accOtherArg = otherBuf[0];
        accUpdInst = -1;
        stackDiamondMinMax = true;
      } else {
        if (!isBlkInLoop(updBlk, dep) || updBlk == hdrBlk || updBlk == latchBlk) { resetVecState(); return false; }
        if (matchCondAddSelect(fn, accUpdInst, accVal, addOp, elemTy, dep, otherBuf, condBuf, invBuf, skipBuf, skipAddBuf)) {
          redKind = RED_ADD;
          accOtherArg = otherBuf[0];
          gVecCondAddCondV = condBuf[0];
          gVecCondAddInvert = invBuf[0] != 0;
          gVecCondAddSkipInst = skipBuf[0];
          condAddSkipIsAdd = skipAddBuf[0];
          let expUses = 2 if condAddSkipIsAdd != 0 else 1;
          if (countUsesInLoop(fn, dep, accVal) != expUses) { resetVecState(); return false; }
        } else if (uop == addOp) {
          let u0 = fn.argPool[fn.instArgStart[accUpdInst]];
          let u1 = fn.argPool[fn.instArgStart[accUpdInst] + 1];
          if (u0 == accVal && u1 != accVal) { accOtherArg = u1; redKind = RED_ADD; }
          else if (u1 == accVal && u0 != accVal) { accOtherArg = u0; redKind = RED_ADD; }
          else { resetVecState(); return false; }
          if (countUsesInLoop(fn, dep, accVal) != 1) { resetVecState(); return false; }
        } else if (uop == MIR_OP_SELECT) {
          redKind = matchMinMaxSelect(fn, accUpdInst, accVal, elemTy, otherBuf);
          if (redKind == RED_NONE) { resetVecState(); return false; }
          if (countUsesInLoop(fn, dep, accVal) != 2) { resetVecState(); return false; }
          accOtherArg = otherBuf[0];
        } else {
          resetVecState(); return false;
        }
        if (hasExternalUse(fn, accVal, dep)) { resetVecState(); return false; }
        // Allow conditional stack-slot sum update only inside thenBlk/elseBlk with single branch.
        if (updBlk != bodyBlk && updBlk != mergeBlk) {
          if (stBlk != updBlk) { resetVecState(); return false; }
          if (redKind != RED_ADD) { resetVecState(); return false; }
        }
      }
    } else if (isDiamond && fn.valDefBlock[accNext] == mergeBlk && fn.blkParamCount[mergeBlk] >= 1) {
      // Pattern: `m = v if v < m else m;` (stack-slot updated from mergeBlk block param).
      let mpIdx = -1;
      let mps = fn.blkParamStart[mergeBlk];
      for (let k = 0; k < fn.blkParamCount[mergeBlk]; k += 1) {
        if (fn.argPool[mps + k] == accNext) { mpIdx = k; break; }
      }
      if (mpIdx < 0) { resetVecState(); return false; }
      let thArg = fn.argPool[fn.blkArg0Start[thenBlk] + mpIdx] if thenBlk >= 0 else fn.argPool[fn.blkArg0Start[bodyBlk] + mpIdx];
      let elArg = fn.argPool[fn.blkArg0Start[elseBlk] + mpIdx] if elseBlk >= 0 else fn.argPool[fn.blkArg1Start[bodyBlk] + mpIdx];
      redKind = matchMinMaxBranch(fn, brCondV, thArg, elArg, accVal, elemTy, otherBuf);
      if (redKind == RED_NONE) { resetVecState(); return false; }
      if (countUsesInLoop(fn, dep, accVal) != 1) { resetVecState(); return false; }
      accOtherArg = otherBuf[0];
      stackDiamondMinMax = true;
    } else {
      resetVecState(); return false;
    }
    if (hasExternalUse(fn, accVal, dep)) { resetVecState(); return false; }
    if (!stackDiamondMinMax) {
      if (countUsesInLoop(fn, dep, accNext) != 1 || hasExternalUse(fn, accNext, dep)) { resetVecState(); return false; }
    }
  }

  if (!hasVecStore && !hasReduce) { resetVecState(); return false; }
  if (gVecCondAddCondV >= 0) {
    if (!isValidCmp(fn, gVecCondAddCondV, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
    if (!isValidVecOperand(fn, accOtherArg, elemTy, elemSz, ivVal, accVal, dep)) { resetVecState(); return false; }
  }
  // Gate floating-point sum-reduction reassociation behind explicit fast-math.
  if (redKind == RED_ADD && isFp) {
    let allowFastFp = gVecFastMath || (accUpdInst >= 0 && instFpMode(fn.instFlags[accUpdInst] as i32) == FP_FAST);
    if (!allowFastFp) { resetVecState(); return false; }
  }

  // Collect runtime non-overlap alias pairs for store-vs-other accesses where !areDistinctMirBases.
  let aliasA = scratchAlloc(8 * 4) as i32*;
  let aliasB = scratchAlloc(8 * 4) as i32*;
  let aliasCount = 0;
  // Also track unique bases for exact multi-offset span guards when hasAnyShift is true.
  let uniqBase = scratchAlloc(8 * 4) as i32*;
  let uniqBaseIsStore = scratchAlloc(8 * 4) as i32*;
  let uniqBaseCount = 0;
  // Also collect field-vs-store alias checks for hoisted loop-invariant FIELD_ADDR loads (`this.x`/`this.y`/`this.n`).
  let fAliasFieldPtr = scratchAlloc(8 * 4) as i32*;
  let fAliasStoreBase = scratchAlloc(8 * 4) as i32*;
  let fAliasFieldSz = scratchAlloc(8 * 4) as i32*;
  let fAliasCount = 0;
  if (hasVecStore) {
    if (hasAnyShift) {
      for (let i = 0; i < dep.accessCount; i += 1) {
        let bv = dep.accBaseVal[i];
        let found = -1;
        for (let u = 0; u < uniqBaseCount; u += 1) {
          if (uniqBase[u] == bv) { found = u; break; }
        }
        if (found < 0) {
          if (uniqBaseCount >= 8) { resetVecState(); return false; }
          uniqBase[uniqBaseCount] = bv;
          uniqBaseIsStore[uniqBaseCount] = 1 if dep.accIsStore[i] != 0 else 0;
          uniqBaseCount += 1;
        } else if (dep.accIsStore[i] != 0) {
          uniqBaseIsStore[found] = 1;
        }
      }
      if (uniqBaseCount > 1) {
        aliasCount = 1; // Triggers exact multi-offset span guard below.
      }
    } else {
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
            if (aliasCount >= 8) { resetVecState(); return false; }
            aliasA[aliasCount] = loB;
            aliasB[aliasCount] = hiB;
            aliasCount += 1;
          }
        }
      }
    }
    for (let i = 0; i < dep.accessCount; i += 1) {
      if (dep.accIsStore[i] == 0) continue;
      let sb = dep.accBaseVal[i];
      if (boundLoadInst >= 0) {
        let bp = fn.argPool[fn.instArgStart[boundLoadInst]];
        let bsz = elemByteSize(fn.instTy[boundLoadInst]);
        if (bsz < 4) bsz = 4;
        if (hasAnyShift || !areDistinctMirBases(mod, fn, sb, bp, 0, bsz)) {
          if (fAliasCount >= 8) { resetVecState(); return false; }
          fAliasFieldPtr[fAliasCount] = bp;
          fAliasStoreBase[fAliasCount] = sb;
          fAliasFieldSz[fAliasCount] = bsz;
          fAliasCount += 1;
        }
      }
      for (let p = 0; p < invPtrLoadCount; p += 1) {
        let pli = invPtrLoads[p];
        let fp = fn.argPool[fn.instArgStart[pli]];
        if (hasAnyShift || !areDistinctMirBases(mod, fn, sb, fp, 0, 8)) {
          if (fAliasCount >= 8) { resetVecState(); return false; }
          fAliasFieldPtr[fAliasCount] = fp;
          fAliasStoreBase[fAliasCount] = sb;
          fAliasFieldSz[fAliasCount] = 8;
          fAliasCount += 1;
        }
      }
    }
  }
  let needGuard = (aliasCount > 0 || fAliasCount > 0);
  // Enable 4x vector unrolling for widening conditional reductions and 256-bit simple elementwise
  // vector store loops (e.g., saxpy, vector add), and 2x vector unrolling for other reductions,
  // 128-bit elementwise stores, and multi-offset stencils.
  let isSimpleElemStore = (
    hasVecStore && !hasAnyShift && !hasReduce && nonAddrInstCount <= 12 && dep.accessCount <= 4
  );
  let useUnroll4 = (
    !isDiamond && !hasSepLatch &&
    (
      (gVecIsWidening && gVecCondAddCondV >= 0 && !hasVecStore && hasReduce && nonAddrInstCount <= 16) ||
      (isSimpleElemStore && gSimdWidth == 256) ||
      (hasVecStore && hasAnyShift && !hasReduce && nonAddrInstCount <= 12 && dep.accessCount <= 6 && gSimdWidth == 128)
    )
  );
  let useUnroll2 = (
    !useUnroll4 && !isDiamond && !hasSepLatch &&
    (
      (!hasVecStore && hasReduce && nonAddrInstCount <= 16) ||
      (hasVecStore && hasAnyShift && !hasReduce && nonAddrInstCount <= 16 && dep.accessCount <= 8) ||
      isSimpleElemStore
    )
  );
  let useUnroll = useUnroll2 || useUnroll4;
  let unrollFactor = 4 if useUnroll4 else (2 if useUnroll2 else 1);

  // Build vectorized preheader, (optional alias-check fallback / unrolled loop), header, body, and exit blocks.
  let bld = new MirBuilder(mod, fn);
  let vecPre = bld.addBlock(regId);
  let vecHdr2 = -1;
  let vecBody2 = -1;
  let vecJoin = -1;
  if (useUnroll) {
    vecHdr2 = bld.addBlock(regId);
    vecBody2 = bld.addBlock(regId);
    if (hasReduce) vecJoin = bld.addBlock(regId);
  }
  let vecHdr = bld.addBlock(regId);
  let vecBody = bld.addBlock(regId);
  let vecExit = bld.addBlock(regId);
  let aliasFallback = -1;
  if (needGuard) aliasFallback = bld.addBlock(regId);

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

  // vecPre: hoist invariant field loads, compute ivStart, shifted bases, optional runtime alias guard, splat invariants.
  bld.positionAtBlock(vecPre);
  let vecBoundVal = boundVal;
  if (boundLoadInst >= 0) {
    let bp = fn.argPool[fn.instArgStart[boundLoadInst]];
    vecBoundVal = bld.appendInst1(
      fn.instOp[boundLoadInst] as i32,
      fn.instTy[boundLoadInst],
      fn.instFlags[boundLoadInst] as i32,
      fn.instExtra[boundLoadInst],
      fn.instImm64[boundLoadInst],
      fn.getInstLocId(boundLoadInst),
      bp
    );
    if (boundVal >= 0 && boundVal < origValCount) valVecMap[boundVal] = vecBoundVal;
  }
  for (let p = 0; p < invPtrLoadCount; p += 1) {
    let pli = invPtrLoads[p];
    let pDst = fn.instDstVal[pli];
    let fp = fn.argPool[fn.instArgStart[pli]];
    let hoisted = bld.appendInst1(
      fn.instOp[pli] as i32,
      fn.instTy[pli],
      fn.instFlags[pli] as i32,
      fn.instExtra[pli],
      fn.instImm64[pli],
      fn.getInstLocId(pli),
      fp
    );
    if (pDst >= 0 && pDst < origValCount) valVecMap[pDst] = hoisted;
  }
  let ivStart = ivInit if isParamIv else bld.appendInst1(MIR_OP_STACK_LOAD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivSlot);
  let vfConst = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, vf as i64, 0);
  let vf2Const = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, (vf * unrollFactor) as i64, 0) if useUnroll else -1;
  let shiftedBases = scratchAlloc(((dep.accessCount + 1) as usize) * 4) as i32*;
  for (let ai = 0; ai < dep.accessCount; ai += 1) shiftedBases[ai] = -1;
  if (hasAnyShift) {
    let idxTy = fn.valTy[ivVal];
    for (let ai = 0; ai < dep.accessCount; ai += 1) {
      let dupIdx = -1;
      for (let aj = 0; aj < ai; aj += 1) {
        if (depSameShift(dep, ai, aj)) { dupIdx = aj; break; }
      }
      if (dupIdx >= 0) {
        shiftedBases[ai] = shiftedBases[dupIdx];
      } else {
        shiftedBases[ai] = emitShiftedBase(
          bld, fn, dep.accBaseVal[ai],
          dep.accInvOffVal[ai], dep.accInvAdd2Val[ai],
          dep.accInvSubVal[ai], dep.accInvSub2Val[ai],
          dep.accOffset[ai], elemSz, idxTy, valVecMap, origValCount
        );
      }
    }
    gVecShiftedBases = shiftedBases;
  }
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
  if (isDiamond && brCondInst >= 0 && (fn.instArgCount[brCondInst] as i32) == 2) {
    let bcAs = fn.instArgStart[brCondInst];
    ensurePreSplatVal(bld, fn, fn.argPool[bcAs], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
    ensurePreSplatVal(bld, fn, fn.argPool[bcAs + 1], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
  }
  if (gVecCondAddCondV >= 0 && gVecCondAddCondV < fn.valCount) {
    let caInst = fn.valDefInst[gVecCondAddCondV];
    if (caInst >= 0 && (fn.instArgCount[caInst] as i32) == 2) {
      let caAs = fn.instArgStart[caInst];
      ensurePreSplatVal(bld, fn, fn.argPool[caAs], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
      ensurePreSplatVal(bld, fn, fn.argPool[caAs + 1], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
    }
  }
  if (hasReduce && accOtherArg >= 0) {
    ensurePreSplatVal(bld, fn, accOtherArg, elemTy, vecTy, accVal, dep, valVecMap, origValCount);
  }
  if (isDiamond && fn.blkParamCount[mergeBlk] > 0) {
    let mpc = fn.blkParamCount[mergeBlk];
    let thArgStart = fn.blkArg0Start[thenBlk] if thenBlk >= 0 else fn.blkArg0Start[bodyBlk];
    let elArgStart = fn.blkArg0Start[elseBlk] if elseBlk >= 0 else fn.blkArg1Start[bodyBlk];
    for (let k = 0; k < mpc; k += 1) {
      ensurePreSplatVal(bld, fn, fn.argPool[thArgStart + k], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
      ensurePreSplatVal(bld, fn, fn.argPool[elArgStart + k], elemTy, vecTy, accVal, dep, valVecMap, origValCount);
    }
  }

  let entryTarget = vecHdr2 if useUnroll else vecHdr;
  let entryArgCount = 0 if useUnroll else (2 if hasReduce else 1);

  if (needGuard) {
    let hasInitRoom = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivStart, vecBoundVal);
    let remTrip = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, vecBoundVal, ivStart);
    let maxTripVal = 0x7fffffff / elemSz;
    let maxTrips = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, maxTripVal as i64, 0);
    let szConst = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, elemSz as i64, 0);
    let tripsLe = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, remTrip, maxTrips);
    let safeTrips = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, hasInitRoom, tripsLe);
    let remBytes = bld.appendInst2(MIR_OP_MUL, fn.valTy[ivVal], 0, 0, 0 as i64, 0, remTrip, szConst);
    let allOk = safeTrips;
    if (hasAnyShift) {
      let uLo = scratchAlloc(8 * 4) as i32*;
      let uHi = scratchAlloc(8 * 4) as i32*;
      let ivStartIsZero = false;
      let isDi = fn.valDefInst[ivStart];
      if (isDi >= 0 && (fn.instOp[isDi] as i32) == MIR_OP_CONST_INT && fn.instImm64[isDi] == (0 as i64)) {
        ivStartIsZero = true;
      }
      for (let u = 0; u < uniqBaseCount; u += 1) {
        let bv = uniqBase[u];
        let loInt = -1;
        let maxStartInt = -1;
        for (let ai = 0; ai < dep.accessCount; ai += 1) {
          if (dep.accBaseVal[ai] != bv) continue;
          let sb = shiftedBases[ai];
          let sp = sb if ivStartIsZero else bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[sb], 0, elemSz, 0 as i64, 0, sb, ivStart);
          let sInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, sp);
          if (loInt < 0) {
            loInt = sInt;
            maxStartInt = sInt;
          } else {
            let isLt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULT, 0 as i64, 0, sInt, loInt);
            loInt = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, isLt, sInt, loInt);
            let isGt = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGT, 0 as i64, 0, sInt, maxStartInt);
            maxStartInt = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, isGt, sInt, maxStartInt);
          }
        }
        let hiInt = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, maxStartInt, remBytes);
        let noWrapEnd = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, maxStartInt, hiInt);
        let noWrapSpan = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, loInt, hiInt);
        let baseOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, noWrapEnd, noWrapSpan);
        allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, baseOk);
        uLo[u] = loInt;
        uHi[u] = hiInt;
      }
      for (let wi = 0; wi < uniqBaseCount; wi += 1) {
        if (uniqBaseIsStore[wi] == 0) continue;
        for (let ri = 0; ri < uniqBaseCount; ri += 1) {
          if (wi == ri) continue;
          let wLeR = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, uHi[wi], uLo[ri]);
          let rLeW = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, uHi[ri], uLo[wi]);
          let pairOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, wLeR, rLeW);
          allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, pairOk);
        }
      }
      for (let k = 0; k < fAliasCount; k += 1) {
        let fp = fAliasFieldPtr[k];
        let rawS = fAliasStoreBase[k];
        let sIdx = -1;
        for (let u = 0; u < uniqBaseCount; u += 1) {
          if (uniqBase[u] == rawS) { sIdx = u; break; }
        }
        let fSzC = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, fAliasFieldSz[k] as i64, 0);
        let fInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, fp);
        let fEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, fInt, fSzC);
        let fNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, fInt, fEnd);
        let sInt = uLo[sIdx] if sIdx >= 0 else bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, rawS);
        let sEnd = uHi[sIdx] if sIdx >= 0 else bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, sInt, remBytes);
        let fLeS = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, fEnd, sInt);
        let sLeF = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, sEnd, fInt);
        let okFS = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, fNoWrap, fLeS);
        let okSF = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, fNoWrap, sLeF);
        let pairOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, okFS, okSF);
        allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, pairOk);
      }
    } else {
      for (let k = 0; k < aliasCount; k += 1) {
        let rawA = aliasA[k];
        let rawB = aliasB[k];
        let mA = valVecMap[rawA] if (rawA >= 0 && rawA < origValCount && valVecMap[rawA] >= 0) else rawA;
        let mB = valVecMap[rawB] if (rawB >= 0 && rawB < origValCount && valVecMap[rawB] >= 0) else rawB;
        // Exact unsigned non-overlap check: (a_end <= b && a <= a_end) || (b_end <= a && b <= b_end)
        let aInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, mA);
        let bInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, mB);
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
      for (let k = 0; k < fAliasCount; k += 1) {
        let fp = fAliasFieldPtr[k];
        let rawS = fAliasStoreBase[k];
        let mS = valVecMap[rawS] if (rawS >= 0 && rawS < origValCount && valVecMap[rawS] >= 0) else rawS;
        let fSzC = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, fAliasFieldSz[k] as i64, 0);
        let fInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, fp);
        let sInt = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, mS);
        let fEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, fInt, fSzC);
        let sEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, sInt, remBytes);
        let fNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, fInt, fEnd);
        let sNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, sInt, sEnd);
        let fLeS = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, fEnd, sInt);
        let sLeF = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, sEnd, fInt);
        let okFS = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, fNoWrap, fLeS);
        let okSF = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, sNoWrap, sLeF);
        let pairOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, okFS, okSF);
        allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, pairOk);
      }
    }
    let vpArgs = fn.argCount;
    if (!useUnroll) {
      fn.pushArg(ivStart);
      if (hasReduce) fn.pushArg(initAccVec);
    }
    bld.setTermBr(vecPre, allOk, entryTarget, vpArgs, entryArgCount, aliasFallback, 0, 0);

    bld.positionAtBlock(aliasFallback);
    if (isParamIv) {
      let fbArgs = fn.argCount;
      if (hasReduce) {
        if (ivParamIdx == 0) { fn.pushArg(ivInit); fn.pushArg(accInit); }
        else { fn.pushArg(accInit); fn.pushArg(ivInit); }
        bld.setTermJmp(aliasFallback, hdrBlk, fbArgs, 2);
      } else {
        fn.pushArg(ivInit);
        bld.setTermJmp(aliasFallback, hdrBlk, fbArgs, 1);
      }
    } else {
      bld.setTermJmp(aliasFallback, hdrBlk, 0, 0);
    }
  } else {
    let vpArgs = fn.argCount;
    if (!useUnroll) {
      fn.pushArg(ivStart);
      if (hasReduce) fn.pushArg(initAccVec);
    }
    bld.setTermJmp(vecPre, entryTarget, vpArgs, entryArgCount);
  }

  // Optional 2x/4x unrolled vector loop (multi-accumulator for reductions, ILP unroll for elementwise stores & stencils).
  // Uses an overflow-safe precomputed `vecEnd2` in `vecHdr2` and a bottom-tested `vecBody2` so the inner loop
  // pays only a single `icmp + br` per unrolled iteration instead of `icmp + sub + icmp + and + br`.
  if (useUnroll) {
    bld.positionAtBlock(vecHdr2);
    let hasRoom2 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivStart, vecBoundVal);
    let rem2 = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, vecBoundVal, ivStart);
    let enough2 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_UGE, 0 as i64, 0, rem2, vf2Const);
    let enter2 = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, hasRoom2, enough2);
    let negVf2 = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, (0 - (vf * unrollFactor)) as i64, 0);
    let aligned2 = bld.appendInst2(MIR_OP_AND, fn.valTy[ivVal], 0, 0, 0 as i64, 0, rem2, negVf2);
    let vecEnd2 = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivStart, aligned2);
    let uniqShiftCnt = 0;
    let uniqShiftBase = scratchAlloc(8 * 4) as i32*;
    let accToUniqShift = scratchAlloc(((dep.accessCount + 1) as usize) * 4) as i32*;
    let uniqShiftInit = scratchAlloc(8 * 4) as i32*;
    let uniqShiftParam = scratchAlloc(8 * 4) as i32*;
    let uniqShiftCur = scratchAlloc(8 * 4) as i32*;
    let iterPtrBuf = scratchAlloc(((dep.accessCount + 1) as usize) * 4) as i32*;
    let useShiftPtrIvs = false;
    if (hasAnyShift && !hasReduce && hasVecStore && dep.accessCount > 0) {
      let okPtrIvs = true;
      for (let ai = 0; ai < dep.accessCount; ai += 1) {
        let sb = shiftedBases[ai];
        if (sb < 0) { okPtrIvs = false; break; }
        let found = -1;
        for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
          if (uniqShiftBase[uj] == sb) { found = uj; break; }
        }
        if (found < 0) {
          if (uniqShiftCnt >= 6) { okPtrIvs = false; break; }
          found = uniqShiftCnt;
          uniqShiftBase[uniqShiftCnt] = sb;
          uniqShiftCnt += 1;
        }
        accToUniqShift[ai] = found;
      }
      if (okPtrIvs && uniqShiftCnt > 0) useShiftPtrIvs = true;
    }
    if (useShiftPtrIvs) {
      for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
        let sb = uniqShiftBase[uj];
        uniqShiftInit[uj] = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[sb], 0, elemSz, 0 as i64, 0, sb, ivStart);
      }
    }
    let vf2Step = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, (vf * 2) as i64, 0) if (useShiftPtrIvs && useUnroll4) else -1;
    let vf3Step = bld.appendInst0(MIR_OP_CONST_INT, fn.valTy[ivVal], 0, 0, (vf * 3) as i64, 0) if (useShiftPtrIvs && useUnroll4) else -1;

    let t2Args = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) {
      for (let ui = 0; ui < unrollFactor; ui += 1) fn.pushArg(initAccVec);
    } else if (useShiftPtrIvs) {
      for (let uj = 0; uj < uniqShiftCnt; uj += 1) fn.pushArg(uniqShiftInit[uj]);
    }
    let t2ArgCnt = (1 + unrollFactor) if hasReduce else (1 + uniqShiftCnt if useShiftPtrIvs else 1);
    let f2Args = fn.argCount;
    fn.pushArg(ivStart);
    if (hasReduce) fn.pushArg(initAccVec);
    let f2ArgCnt = 2 if hasReduce else 1;
    bld.setTermBr(vecHdr2, enter2, vecBody2, t2Args, t2ArgCnt, vecHdr, f2Args, f2ArgCnt);

    let ivVec2 = bld.addBlockParam(vecBody2, fn.valTy[ivVal]);
    let accVec0 = bld.addBlockParam(vecBody2, vecTy) if hasReduce else -1;
    let accVec1 = bld.addBlockParam(vecBody2, vecTy) if hasReduce else -1;
    let accVec2 = bld.addBlockParam(vecBody2, vecTy) if (hasReduce && useUnroll4) else -1;
    let accVec3 = bld.addBlockParam(vecBody2, vecTy) if (hasReduce && useUnroll4) else -1;
    if (useShiftPtrIvs) {
      for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
        uniqShiftParam[uj] = bld.addBlockParam(vecBody2, fn.valTy[uniqShiftBase[uj]]);
      }
    }

    let map1 = scratchAlloc(((origValCount + 1) as usize) * 4) as i32*;
    let map2 = scratchAlloc(((origValCount + 1) as usize) * 4) as i32*;
    let map3 = scratchAlloc(((origValCount + 1) as usize) * 4) as i32* if useUnroll4 else (0 as i32*);
    let map4 = scratchAlloc(((origValCount + 1) as usize) * 4) as i32* if useUnroll4 else (0 as i32*);
    for (let i = 0; i <= origValCount; i += 1) {
      map1[i] = valVecMap[i];
      map2[i] = valVecMap[i];
      if (useUnroll4) {
        map3[i] = valVecMap[i];
        map4[i] = valVecMap[i];
      }
    }

    bld.positionAtBlock(vecBody2);
    map1[ivVal] = ivVec2;
    if (hasReduce) map1[accVal] = accVec0;
    if (useShiftPtrIvs) {
      for (let ai = 0; ai < dep.accessCount; ai += 1) {
        iterPtrBuf[ai] = uniqShiftParam[accToUniqShift[ai]];
      }
      gVecIterPtrs = iterPtrBuf;
    }
    let acc0Next = emitVecBlockInsts(
      bld, fn, bodyBlk, -1, false,
      elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
      accLoadInst, accStoreInst, accUpdInst, accVec0, accOtherArg, redKind,
      map1, origValCount
    );
    let ivVec2Mid = -1;
    if (useShiftPtrIvs) {
      for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
        let p = uniqShiftParam[uj];
        uniqShiftCur[uj] = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[p], 0, elemSz, 0 as i64, 0, p, vfConst);
      }
      for (let ai = 0; ai < dep.accessCount; ai += 1) {
        iterPtrBuf[ai] = uniqShiftCur[accToUniqShift[ai]];
      }
      gVecIterPtrs = iterPtrBuf;
      map2[ivVal] = ivVec2;
    } else {
      ivVec2Mid = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec2, vfConst);
      map2[ivVal] = ivVec2Mid;
    }
    if (hasReduce) map2[accVal] = accVec1;
    let acc1Next = emitVecBlockInsts(
      bld, fn, bodyBlk, -1, false,
      elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
      accLoadInst, accStoreInst, accUpdInst, accVec1, accOtherArg, redKind,
      map2, origValCount
    );
    let acc2Next = -1;
    let acc3Next = -1;
    if (useUnroll4) {
      let ivVec2Mid2 = -1;
      if (useShiftPtrIvs) {
        for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
          let p = uniqShiftParam[uj];
          uniqShiftCur[uj] = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[p], 0, elemSz, 0 as i64, 0, p, vf2Step);
        }
        for (let ai = 0; ai < dep.accessCount; ai += 1) {
          iterPtrBuf[ai] = uniqShiftCur[accToUniqShift[ai]];
        }
        gVecIterPtrs = iterPtrBuf;
        map3[ivVal] = ivVec2;
      } else {
        ivVec2Mid2 = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec2Mid, vfConst);
        map3[ivVal] = ivVec2Mid2;
      }
      if (hasReduce) map3[accVal] = accVec2;
      acc2Next = emitVecBlockInsts(
        bld, fn, bodyBlk, -1, false,
        elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
        accLoadInst, accStoreInst, accUpdInst, accVec2, accOtherArg, redKind,
        map3, origValCount
      );
      if (useShiftPtrIvs) {
        for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
          let p = uniqShiftParam[uj];
          uniqShiftCur[uj] = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[p], 0, elemSz, 0 as i64, 0, p, vf3Step);
        }
        for (let ai = 0; ai < dep.accessCount; ai += 1) {
          iterPtrBuf[ai] = uniqShiftCur[accToUniqShift[ai]];
        }
        gVecIterPtrs = iterPtrBuf;
        map4[ivVal] = ivVec2;
      } else {
        let ivVec2Mid3 = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec2Mid2, vfConst);
        map4[ivVal] = ivVec2Mid3;
      }
      if (hasReduce) map4[accVal] = accVec3;
      acc3Next = emitVecBlockInsts(
        bld, fn, bodyBlk, -1, false,
        elemTy, elemSz, vecTy, ivVal, ivIncInst, ivStoreInst,
        accLoadInst, accStoreInst, accUpdInst, accVec3, accOtherArg, redKind,
        map4, origValCount
      );
    }
    gVecIterPtrs = 0 as i32*;
    let ivVec2Next = bld.appendInst2(MIR_OP_ADD, fn.valTy[ivVal], 0, 0, 0 as i64, 0, ivVec2, vf2Const);
    if (useShiftPtrIvs) {
      for (let uj = 0; uj < uniqShiftCnt; uj += 1) {
        let p = uniqShiftParam[uj];
        uniqShiftCur[uj] = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[p], 0, elemSz, 0 as i64, 0, p, vf2Const);
      }
    }
    let vCond2 = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivVec2Next, vecEnd2);
    let vb2Args = fn.argCount;
    fn.pushArg(ivVec2Next);
    if (hasReduce) {
      fn.pushArg(acc0Next);
      fn.pushArg(acc1Next);
      if (useUnroll4) {
        fn.pushArg(acc2Next);
        fn.pushArg(acc3Next);
      }
      bld.setTermBr(vecBody2, vCond2, vecBody2, vb2Args, 1 + unrollFactor, vecJoin, 0, 0);

      bld.positionAtBlock(vecJoin);
      let mSub = VEC_ADD if redKind == RED_ADD else (VEC_MIN if redKind == RED_MIN else VEC_MAX);
      let accMerged = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, mSub, 0 as i64, 0, acc0Next, acc1Next);
      if (useUnroll4) {
        let m23 = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, mSub, 0 as i64, 0, acc2Next, acc3Next);
        accMerged = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, mSub, 0 as i64, 0, accMerged, m23);
      }
      let vjArgs = fn.argCount;
      fn.pushArg(ivVec2Next);
      fn.pushArg(accMerged);
      bld.setTermJmp(vecJoin, vecHdr, vjArgs, 2);
    } else {
      if (useShiftPtrIvs) {
        for (let uj = 0; uj < uniqShiftCnt; uj += 1) fn.pushArg(uniqShiftCur[uj]);
      }
      let jArgs = fn.argCount;
      fn.pushArg(ivVec2Next);
      let vb2Cnt = (1 + uniqShiftCnt) if useShiftPtrIvs else 1;
      bld.setTermBr(vecBody2, vCond2, vecBody2, vb2Args, vb2Cnt, vecHdr, jArgs, 1);
    }
  }

  // vecHdr params: ivVec[, accVec]
  let ivVec = bld.addBlockParam(vecHdr, fn.valTy[ivVal]);
  let accVec = bld.addBlockParam(vecHdr, vecTy) if hasReduce else -1;
  valVecMap[ivVal] = ivVec;
  if (hasReduce) valVecMap[accVal] = accVec;

  bld.positionAtBlock(vecHdr);
  // Guard ivVec < vecBoundVal before wrapping subtraction to avoid signed underflow near INT_MIN.
  let hasRoom = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, ivVec, vecBoundVal);
  let rem = bld.appendInst2(MIR_OP_SUB, fn.valTy[ivVal], 0, 0, 0 as i64, 0, vecBoundVal, ivVec);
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
    if (isWidening && fn.valTy[brMask] != vecTy) {
      brMask = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SEXT, 0 as i64, 0, brMask);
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
        let mTh = resolveVecVal(bld, fn, thArg, vecTy, 0, valVecMap, origValCount);
        let mEl = resolveVecVal(bld, fn, elArg, vecTy, 0, valVecMap, origValCount);
        if (hasReduce && (redKind == RED_MIN || redKind == RED_MAX) && ((isParamIv && mpv == accNext) || stackDiamondMinMax && mpv == accNext)) {
          let rSub = VEC_MIN if redKind == RED_MIN else VEC_MAX;
          let vrhs = resolveVecVal(bld, fn, accOtherArg, vecTy, 0, valVecMap, origValCount);
          accVecNext = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, rSub, 0 as i64, 0, accVecNext, vrhs);
          if (mpv < origValCount) valVecMap[mpv] = accVecNext;
        } else {
          let sv = bld.appendInst3(MIR_OP_VEC_OP, vecTy, 0, VEC_SELECT, 0 as i64, 0, brMask, mTh, mEl);
          if (mpv >= 0 && mpv < origValCount) valVecMap[mpv] = sv;
          if (isParamIv && hasReduce && mpv == accNext) accVecNext = sv;
        }
      }
    } else if (stackDiamondMinMax && hasReduce && (redKind == RED_MIN || redKind == RED_MAX)) {
      let rSub = VEC_MIN if redKind == RED_MIN else VEC_MAX;
      let vrhs = resolveVecVal(bld, fn, accOtherArg, vecTy, 0, valVecMap, origValCount);
      accVecNext = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, rSub, 0 as i64, 0, accVecNext, vrhs);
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
    if (hasReduce) {
      if (ivParamIdx == 0) { fn.pushArg(ivVec); fn.pushArg(accMid); }
      else { fn.pushArg(accMid); fn.pushArg(ivVec); }
      bld.setTermJmp(vecExit, hdrBlk, veArgs, 2);
    } else {
      fn.pushArg(ivVec);
      bld.setTermJmp(vecExit, hdrBlk, veArgs, 1);
    }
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
  } }

  resetVecState();
  fn.cfgDirty = 1;
  mirAnalyzeFunc(fn);
  return true;
}

// ===========================================================================
// Basic-Block SLP (Superword-Level Parallelism) Vectorizer.
// Packs adjacent isomorphic 2/4/8-lane scalar loads, binary ops, and stores
// within a single basic block into MIR_OP_VEC_OP instructions when no
// intra-group RAW/WAR/WAW dependence hazards exist. Zero generics.
// ===========================================================================

function slpGetConstInt(fn: MirFunc, val: i32, outVal: i32*): bool {
  if (val < 0 || val >= fn.valCount) return false;
  unsafe { let di = fn.valDefInst[val];
  if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_CONST_INT) return false;
  outVal[0] = fn.instImm64[di] as i32; }
  return true;
}

// Extracts (basePtrVal, elemOffset) for constant-indexed accesses of element size `elemSz`.
@alloc(ManualScratch)
function slpExtractBaseElemOff(fn: MirFunc, ptrV: i32, elemSz: i32, outBase: i32*, outElemOff: i32*): bool {
  if (ptrV < 0 || ptrV >= fn.valCount || elemSz <= 0) return false;
  unsafe { let di = fn.valDefInst[ptrV];
  if (di < 0) {
    outBase[0] = ptrV;
    outElemOff[0] = 0;
    return true;
  }
  let op = fn.instOp[di] as i32;
  let ac = fn.instArgCount[di] as i32;
  let as0 = fn.instArgStart[di];
  let cBuf = scratchAlloc(4) as i32*;
  if (op == MIR_OP_INDEX_ADDR && ac == 2) {
    let esz = fn.instExtra[di];
    if (esz <= 0) esz = elemSz;
    if (esz != elemSz) return false;
    if (slpGetConstInt(fn, fn.argPool[as0 + 1], cBuf)) {
      outBase[0] = fn.argPool[as0];
      outElemOff[0] = cBuf[0];
      return true;
    }
    return false;
  }
  if (op == MIR_OP_ADD && ac == 2) {
    let a0 = fn.argPool[as0];
    let a1 = fn.argPool[as0 + 1];
    if (slpGetConstInt(fn, a1, cBuf) && (cBuf[0] % elemSz) == 0) {
      outBase[0] = a0;
      outElemOff[0] = cBuf[0] / elemSz;
      return true;
    }
    if (slpGetConstInt(fn, a0, cBuf) && (cBuf[0] % elemSz) == 0) {
      outBase[0] = a1;
      outElemOff[0] = cBuf[0] / elemSz;
      return true;
    }
    return false;
  }
  if (op == MIR_OP_FIELD_ADDR && ac >= 1) {
    let fOff = fn.instExtra[di];
    if ((fOff % elemSz) == 0) {
      outBase[0] = fn.argPool[as0];
      outElemOff[0] = fOff / elemSz;
      return true;
    }
    return false;
  }
  outBase[0] = ptrV;
  outElemOff[0] = 0; }
  return true;
}

function slpIsBarrierOrStore(op: i32): bool {
  return (
    op == MIR_OP_STORE || op == MIR_OP_ND_STORE || op == MIR_OP_GLOBAL_STORE ||
    op == MIR_OP_STACK_STORE ||
    op == MIR_OP_CALL || op == MIR_OP_CALL_INDIRECT || op == MIR_OP_BUILTIN ||
    op == MIR_OP_ATOMIC_LOAD || op == MIR_OP_ATOMIC_STORE || op == MIR_OP_ATOMIC_RMW ||
    op == MIR_OP_ATOMIC_CAS || op == MIR_OP_FENCE || op == MIR_OP_BARRIER ||
    op == MIR_OP_MEM_COPY || op == MIR_OP_MEM_FILL || op == MIR_OP_MEM_GROW || op == MIR_OP_MEM_ZEROIZE
  );
}

function slpVecTyForWidth(elemTy: i32, lanes: i32): i32 {
  if (elemTy == TY_MIR_F32) {
    if (lanes == 8 && gSimdWidth == 256) return TY_MIR_F32X8;
    if (lanes == 4) return TY_MIR_F32X4;
  } else if (elemTy == TY_MIR_F64) {
    if (lanes == 4 && gSimdWidth == 256) return TY_MIR_F64X4;
    if (lanes == 2) return TY_MIR_F64X2;
  } else if (elemTy == TY_MIR_I32) {
    if (lanes == 8 && gSimdWidth == 256) return TY_MIR_I32X8;
    if (lanes == 4) return TY_MIR_I32X4;
  } else if (elemTy == TY_MIR_U32) {
    if (lanes == 4) return TY_MIR_U32X4;
  }
  return -1;
}

function slpInsertInstBefore(fn: MirFunc, bid: i32, anchor: i32, ii: i32): void {
  // Detach ii from end of block (where MirBuilder appended it) and insert immediately before anchor.
  if (ii == anchor || bid < 0 || anchor < 0) return;
  unsafe { let oldBid = fn.instBlockId[ii];
  if (oldBid >= 0 && oldBid < fn.blkCount) {
    let op = fn.instPrev[ii];
    let on = fn.instNext[ii];
    if (op >= 0) fn.instNext[op] = on;
    else fn.blkFirstInst[oldBid] = on;
    if (on >= 0) fn.instPrev[on] = op;
    else fn.blkLastInst[oldBid] = op;
    if (fn.blkInstCount[oldBid] > 0) fn.blkInstCount[oldBid] -= 1;
  }
  let ap = fn.instPrev[anchor];
  fn.instPrev[ii] = ap;
  fn.instNext[ii] = anchor;
  if (ap >= 0) fn.instNext[ap] = ii;
  else fn.blkFirstInst[bid] = ii;
  fn.instPrev[anchor] = ii;
  fn.instBlockId[ii] = bid;
  fn.blkInstCount[bid] += 1; }
}

function slpCountValUses(fn: MirFunc, val: i32): i32 {
  let cnt = 0;
  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { let ii = fn.blkFirstInst[bi];
    while (ii >= 0) {
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      for (let k = 0; k < ac; k += 1) {
        if (fn.argPool[as0 + k] == val) cnt += 1;
      }
      ii = fn.instNext[ii];
    }
    if (fn.blkCondVal[bi] == val) cnt += 1;
    if (fn.blkRetVal[bi] == val) cnt += 1;
    for (let k = 0; k < fn.blkArg0Count[bi]; k += 1) {
      if (fn.argPool[fn.blkArg0Start[bi] + k] == val) cnt += 1;
    }
    for (let k = 0; k < fn.blkArg1Count[bi]; k += 1) {
      if (fn.argPool[fn.blkArg1Start[bi] + k] == val) cnt += 1;
    } }
  }
  return cnt;
}

// Validates that `vals[0..lanes-1]` can be packed as an isomorphic SIMD tree inside `blk`.
// Records every member instruction in `memberInsts[0..memberCount[0]-1]` and every packed
// load base/offset in `ldBases`/`ldOffs`.
@alloc(ManualScratch)
function slpCheckTree(
  fn: MirFunc,
  blk: i32,
  elemTy: i32,
  elemSz: i32,
  lanes: i32,
  vals: i32*,
  depth: i32,
  memberInsts: i32*,
  memberCount: i32*,
  ldBases: i32*,
  ldOffs: i32*,
  ldCount: i32*,
  maxMembers: i32,
  maxLoads: i32
): bool {
  if (depth > 8) return false;
  unsafe { let v0 = vals[0];
  if (v0 < 0 || v0 >= fn.valCount || fn.valTy[v0] != elemTy) return false;

  // Case 1: All lanes are the exact same scalar value (splat) defined outside the pack or constant.
  let allSame = true;
  for (let k = 1; k < lanes; k += 1) {
    if (vals[k] != v0) { allSame = false; break; }
  }
  if (allSame) return true;

  // Ensure all values are distinct definitions in `blk` with single use (inside this tree).
  let d0 = fn.valDefInst[v0];
  if (d0 < 0 || fn.instBlockId[d0] != blk) return false;
  let op0 = fn.instOp[d0] as i32;

  for (let k = 0; k < lanes; k += 1) {
    let vk = vals[k];
    if (vk < 0 || vk >= fn.valCount || fn.valTy[vk] != elemTy) return false;
    let dk = fn.valDefInst[vk];
    if (dk < 0 || fn.instBlockId[dk] != blk) return false;
    if ((fn.instOp[dk] as i32) != op0) return false;
    for (let j = 0; j < k; j += 1) {
      if (vals[j] == vk) return false;
    }
    if (slpCountValUses(fn, vk) != 1) return false;
    if (memberCount[0] >= maxMembers) return false;
  }

  // Case 2: Adjacent unit-stride loads from the same base pointer.
  if (op0 == MIR_OP_LOAD || op0 == MIR_OP_ND_LOAD) {
    let bBuf = scratchAlloc(4) as i32*;
    let oBuf = scratchAlloc(4) as i32*;
    if (!slpExtractBaseElemOff(fn, fn.argPool[fn.instArgStart[d0]], elemSz, bBuf, oBuf)) return false;
    let base0 = bBuf[0];
    let off0 = oBuf[0];
    for (let k = 1; k < lanes; k += 1) {
      let dk = fn.valDefInst[vals[k]];
      if (!slpExtractBaseElemOff(fn, fn.argPool[fn.instArgStart[dk]], elemSz, bBuf, oBuf)) return false;
      if (bBuf[0] != base0 || oBuf[0] != off0 + k) return false;
    }
    if (ldCount[0] >= maxLoads) return false;
    ldBases[ldCount[0]] = base0;
    ldOffs[ldCount[0]] = off0;
    ldCount[0] += 1;
    for (let k = 0; k < lanes; k += 1) {
      memberInsts[memberCount[0]] = fn.valDefInst[vals[k]];
      memberCount[0] += 1;
    }
    return true;
  }

  // Case 3: Isomorphic binary vectorizable ops (`+`, `-`, `*`, `/`, `&`, `|`, `^`).
  if (vecArithSubOp(op0, elemTy) >= 0 && (fn.instArgCount[d0] as i32) == 2) {
    for (let k = 0; k < lanes; k += 1) {
      let dk = fn.valDefInst[vals[k]];
      if ((fn.instArgCount[dk] as i32) != 2) return false;
    }
    let lhsVals = scratchAlloc((lanes as usize) * 4) as i32*;
    let rhsVals = scratchAlloc((lanes as usize) * 4) as i32*;
    for (let k = 0; k < lanes; k += 1) {
      let dk = fn.valDefInst[vals[k]];
      let ask = fn.instArgStart[dk];
      lhsVals[k] = fn.argPool[ask];
      rhsVals[k] = fn.argPool[ask + 1];
      memberInsts[memberCount[0]] = dk;
      memberCount[0] += 1;
    }
    if (!slpCheckTree(fn, blk, elemTy, elemSz, lanes, lhsVals, depth + 1, memberInsts, memberCount, ldBases, ldOffs, ldCount, maxMembers, maxLoads)) return false;
    if (!slpCheckTree(fn, blk, elemTy, elemSz, lanes, rhsVals, depth + 1, memberInsts, memberCount, ldBases, ldOffs, ldCount, maxMembers, maxLoads)) return false;
    return true;
  } }

  return false;
}

@alloc(ManualScratch)
function slpEmitTree(
  bld: MirBuilder,
  fn: MirFunc,
  bid: i32,
  anchor: i32,
  elemTy: i32,
  vecTy: i32,
  lanes: i32,
  vals: i32*
): i32 {
  unsafe { let v0 = vals[0];
  let allSame = true;
  for (let k = 1; k < lanes; k += 1) {
    if (vals[k] != v0) { allSame = false; break; }
  }
  if (allSame) {
    let sv = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, VEC_SPLAT, 0 as i64, 0, v0);
    slpInsertInstBefore(fn, bid, anchor, fn.valDefInst[sv]);
    return sv;
  }
  let d0 = fn.valDefInst[v0];
  let op0 = fn.instOp[d0] as i32;
  if (op0 == MIR_OP_LOAD || op0 == MIR_OP_ND_LOAD) {
    let ldSub = VEC_LOAD_256 if mirVecTyIs256(vecTy) else VEC_LOAD_128;
    let ptr0 = fn.argPool[fn.instArgStart[d0]];
    let lv = bld.appendInst1(MIR_OP_VEC_OP, vecTy, 0, ldSub, 0 as i64, fn.getInstLocId(d0), ptr0);
    slpInsertInstBefore(fn, bid, anchor, fn.valDefInst[lv]);
    return lv;
  }
  let lhsVals = scratchAlloc((lanes as usize) * 4) as i32*;
  let rhsVals = scratchAlloc((lanes as usize) * 4) as i32*;
  for (let k = 0; k < lanes; k += 1) {
    let dk = fn.valDefInst[vals[k]];
    let ask = fn.instArgStart[dk];
    lhsVals[k] = fn.argPool[ask];
    rhsVals[k] = fn.argPool[ask + 1];
  }
  let vl = slpEmitTree(bld, fn, bid, anchor, elemTy, vecTy, lanes, lhsVals);
  let vr = slpEmitTree(bld, fn, bid, anchor, elemTy, vecTy, lanes, rhsVals);
  let vSub = vecArithSubOp(op0, elemTy);
  let rv = bld.appendInst2(MIR_OP_VEC_OP, vecTy, 0, vSub, 0 as i64, fn.getInstLocId(d0), vl, vr);
  slpInsertInstBefore(fn, bid, anchor, fn.valDefInst[rv]);
  return rv; }
}

@alloc(ManualScratch)
function trySlpVectorizeBlock(mod: MirModule, fn: MirFunc, bid: i32): i32 {
  unsafe { let instCap = fn.blkInstCount[bid];
  if (instCap < 4) return 0;
  let scM = scratchMark();
  let stInsts = scratchAlloc((instCap as usize) * 4) as i32*;
  let stBases = scratchAlloc((instCap as usize) * 4) as i32*;
  let stOffs = scratchAlloc((instCap as usize) * 4) as i32*;
  let stTys = scratchAlloc((instCap as usize) * 4) as i32*;
  let stVals = scratchAlloc((instCap as usize) * 4) as i32*;
  let stOrder = scratchAlloc((instCap as usize) * 4) as i32*;
  let stUsed = scratchAlloc(instCap as usize) as u8*;
  let origInstCount = fn.instCount;
  let instOrderMap = scratchAlloc(((origInstCount + 1) as usize) * 4) as i32*;
  for (let i = 0; i <= origInstCount; i += 1) instOrderMap[i] = -1;

  let bBuf = scratchAlloc(4) as i32*;
  let oBuf = scratchAlloc(4) as i32*;
  let stCount = 0;
  let ord = 0;
  let ii = fn.blkFirstInst[bid];
  while (ii >= 0) {
    instOrderMap[ii] = ord;
    let op = fn.instOp[ii] as i32;
    if ((op == MIR_OP_STORE || op == MIR_OP_ND_STORE) && (fn.instArgCount[ii] as i32) >= 2) {
      let ptrV = fn.argPool[fn.instArgStart[ii]];
      let valV = fn.argPool[fn.instArgStart[ii] + 1];
      let ty = fn.valTy[valV];
      if (ty == TY_MIR_F32 || ty == TY_MIR_F64 || ty == TY_MIR_I32 || ty == TY_MIR_U32) {
        let esz = elemByteSize(ty);
        if (slpExtractBaseElemOff(fn, ptrV, esz, bBuf, oBuf)) {
          stInsts[stCount] = ii;
          stBases[stCount] = bBuf[0];
          stOffs[stCount] = oBuf[0];
          stTys[stCount] = ty;
          stVals[stCount] = valV;
          stOrder[stCount] = ord;
          stUsed[stCount] = 0u8;
          stCount += 1;
        }
      }
    }
    ord += 1;
    ii = fn.instNext[ii];
  }
  if (stCount < 2) {
    scratchReset(scM);
    return 0;
  }

  let packed = 0;
  let maxMembers = 128;
  let maxLoads = 32;
  let memberInsts = scratchAlloc((maxMembers as usize) * 4) as i32*;
  let memberCount = scratchAlloc(4) as i32*;
  let ldBases = scratchAlloc((maxLoads as usize) * 4) as i32*;
  let ldOffs = scratchAlloc((maxLoads as usize) * 4) as i32*;
  let ldCount = scratchAlloc(4) as i32*;
  let laneStoreIdx = scratchAlloc(8 * 4) as i32*;
  let laneVals = scratchAlloc(8 * 4) as i32*;

  for (let s0 = 0; s0 < stCount; s0 += 1) {
    if (stUsed[s0] != 0u8) continue;
    let dstBase = stBases[s0];
    let dstOff0 = stOffs[s0];
    let elemTy = stTys[s0];
    let elemSz = elemByteSize(elemTy);
    // Try widest vector width first (8 -> 4 -> 2).
    let chosenW = 0;
    let chosenVecTy = -1;
    for (let wi = 0; wi < 3; wi += 1) {
      let candW = 8 if wi == 0 else (4 if wi == 1 else 2);
      let candVecTy = slpVecTyForWidth(elemTy, candW);
      if (candVecTy < 0) continue;
      let foundAll = true;
      laneStoreIdx[0] = s0;
      for (let k = 1; k < candW; k += 1) {
        let matchIdx = -1;
        for (let sj = 0; sj < stCount; sj += 1) {
          if (stUsed[sj] != 0u8) continue;
          if (stBases[sj] == dstBase && stTys[sj] == elemTy && stOffs[sj] == dstOff0 + k) {
            matchIdx = sj;
            break;
          }
        }
        if (matchIdx < 0) { foundAll = false; break; }
        laneStoreIdx[k] = matchIdx;
      }
      if (!foundAll) continue;
      for (let k = 0; k < candW; k += 1) laneVals[k] = stVals[laneStoreIdx[k]];

      memberCount[0] = 0;
      ldCount[0] = 0;
      if (!slpCheckTree(fn, bid, elemTy, elemSz, candW, laneVals, 0, memberInsts, memberCount, ldBases, ldOffs, ldCount, maxMembers, maxLoads)) {
        continue;
      }
      // Require at least one packed load or op to make SLP profitable (no pure splat-only store unless 4+ lanes).
      if (memberCount[0] == 0 && candW < 4) continue;

      // Compute [minOrd, maxOrd], maxLoadOrd, minStoreOrd for RAW/WAR/WAW hazard checks.
      let minOrd = stOrder[laneStoreIdx[0]];
      let maxOrd = minOrd;
      let minStOrd = minOrd;
      let anchorStore = stInsts[laneStoreIdx[0]];
      for (let k = 1; k < candW; k += 1) {
        let ko = stOrder[laneStoreIdx[k]];
        if (ko < minOrd) minOrd = ko;
        if (ko < minStOrd) minStOrd = ko;
        if (ko > maxOrd) { maxOrd = ko; anchorStore = stInsts[laneStoreIdx[k]]; }
      }
      let maxLdOrd = -1;
      let m = 0;
      while (m < memberCount[0]) {
        let mi = memberInsts[m];
        let mo = instOrderMap[mi] if (mi >= 0 && mi <= origInstCount) else -1;
        if (mo < minOrd) minOrd = mo;
        if (mo > maxOrd) maxOrd = mo;
        let mop = fn.instOp[mi] as i32;
        if ((mop == MIR_OP_LOAD || mop == MIR_OP_ND_LOAD) && mo > maxLdOrd) maxLdOrd = mo;
        m += 1;
      }

      // Check intra-group aliasing between packed loads and the packed store.
      let aliasOk = true;
      for (let li = 0; li < ldCount[0]; li += 1) {
        let lb = ldBases[li];
        let lo = ldOffs[li];
        if (lb == dstBase) {
          let disjoint = (lo + candW <= dstOff0) || (dstOff0 + candW <= lo);
          if (!disjoint && lo != dstOff0) { aliasOk = false; break; }
        } else if (!areDistinctMirBases(mod, fn, lb, dstBase, candW * elemSz, candW * elemSz)) {
          // Unknown aliasing pointers: safe only if every load already precedes every store.
          if (maxLdOrd >= minStOrd) { aliasOk = false; break; }
        }
      }
      if (!aliasOk) continue;

      // Check no non-member store/barrier/call (or earlier emitted vec op) lies between [minOrd, maxOrd].
      let hazard = false;
      let chk = fn.blkFirstInst[bid];
      while (chk >= 0) {
        if (chk >= origInstCount) {
          // Newly emitted vector op from an earlier pack in this block.
          chk = fn.instNext[chk];
          continue;
        }
        let co = instOrderMap[chk];
        if (co >= minOrd && co <= maxOrd && (slpIsBarrierOrStore(fn.instOp[chk] as i32) || (fn.instOp[chk] as i32) == MIR_OP_VEC_OP)) {
          let isMem = false;
          for (let k = 0; k < candW; k += 1) {
            if (stInsts[laneStoreIdx[k]] == chk) { isMem = true; break; }
          }
          if (!isMem) { hazard = true; break; }
        }
        chk = fn.instNext[chk];
      }
      if (hazard) continue;

      // Check anchorStore pointer operand is defined before/at minOrd (actually, lane 0's ptr dominates anchor).
      let ptr0 = fn.argPool[fn.instArgStart[stInsts[laneStoreIdx[0]]]];
      let p0Def = fn.valDefInst[ptr0];
      if (p0Def >= 0 && fn.instBlockId[p0Def] == bid && instOrderMap[p0Def] > instOrderMap[anchorStore]) {
        continue;
      }

      chosenW = candW;
      chosenVecTy = candVecTy;
      break;
    }
    if (chosenW <= 0) continue;

    // Recompute anchorStore (latest store in group) and emit packed vector tree before it.
    let anchorStore = stInsts[laneStoreIdx[0]];
    let maxStOrd = stOrder[laneStoreIdx[0]];
    for (let k = 1; k < chosenW; k += 1) {
      let ko = stOrder[laneStoreIdx[k]];
      if (ko > maxStOrd) { maxStOrd = ko; anchorStore = stInsts[laneStoreIdx[k]]; }
    }
    let bld = new MirBuilder(mod, fn);
    bld.positionAtBlock(bid);
    let vecRes = slpEmitTree(bld, fn, bid, anchorStore, elemTy, chosenVecTy, chosenW, laneVals);
    let stSub = VEC_STORE_256 if mirVecTyIs256(chosenVecTy) else VEC_STORE_128;
    let ptr0 = fn.argPool[fn.instArgStart[stInsts[laneStoreIdx[0]]]];
    bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_VOID, 0, stSub, 0 as i64, fn.getInstLocId(anchorStore), ptr0, vecRes);
    let stVecInst = fn.blkLastInst[bid];
    if (stVecInst >= 0 && stVecInst != anchorStore) {
      slpInsertInstBefore(fn, bid, anchorStore, stVecInst);
    }

    // Unlink original scalar stores and packed dead ops/loads.
    for (let k = 0; k < chosenW; k += 1) {
      let idx = laneStoreIdx[k];
      stUsed[idx] = 1u8;
      mirUnlinkInst(fn, stInsts[idx]);
    }
    for (let m = 0; m < memberCount[0]; m += 1) {
      let mi = memberInsts[m];
      if (mi >= 0 && fn.instBlockId[mi] == bid) mirUnlinkInst(fn, mi);
    }
    packed += 1;
  }

  scratchReset(scM);
  return packed; }
}

function isConstIntZero(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    return di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT && fn.instImm64[di] == (0 as i64);
  }
}

function isConstIntOne(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    return di >= 0 && (fn.instOp[di] as i32) == MIR_OP_CONST_INT && fn.instImm64[di] == (1 as i64);
  }
}

function isConstFloatZero(fn: MirFunc, v: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_CONST_FLOAT) return false;
    let bits = fn.instImm64[di];
    return bits == (0 as i64);
  }
}

function valUsedOutside4(fn: MirFunc, b0: i32, b1: i32, b2: i32, b3: i32, val: i32): bool {
  unsafe {
    for (let bi = 0; bi < fn.blkCount; bi += 1) {
      if (bi == b0 || bi == b1 || bi == b2 || bi == b3) continue;
      let ii = fn.blkFirstInst[bi];
      while (ii >= 0) {
        let ac = fn.instArgCount[ii] as i32;
        let as0 = fn.instArgStart[ii];
        for (let ai = 0; ai < ac; ai += 1) {
          if (fn.argPool[as0 + ai] == val) return true;
        }
        ii = fn.instNext[ii];
      }
      let a0s = fn.blkArg0Start[bi];
      for (let i = 0; i < fn.blkArg0Count[bi]; i += 1) {
        if (fn.argPool[a0s + i] == val) return true;
      }
      let a1s = fn.blkArg1Start[bi];
      for (let i = 0; i < fn.blkArg1Count[bi]; i += 1) {
        if (fn.argPool[a1s + i] == val) return true;
      }
      if (fn.blkCondVal[bi] == val || fn.blkRetVal[bi] == val) return true;
    }
  }
  return false;
}

function headerSingleIcmpAllowSpRestore(fn: MirFunc, hdr: i32): i32 {
  unsafe {
    let ii = fn.blkFirstInst[hdr];
    if (ii < 0) return -1;
    if ((fn.instOp[ii] as i32) == MIR_OP_BUILTIN && fn.instExtra[ii] == BUILTIN_MIR_SP_RESTORE) {
      ii = fn.instNext[ii];
      if (ii < 0) return -1;
    }
    if (fn.instNext[ii] >= 0) return -1;
    if ((fn.instOp[ii] as i32) != MIR_OP_ICMP || (fn.instArgCount[ii] as i32) != 2) return -1;
    return ii;
  }
}

function matchAddWith(fn: MirFunc, v: i32, expected: i32): i32 {
  if (v < 0 || v >= fn.valCount) return -1;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_ADD || instOvfMode(fn.instFlags[di] as i32) == OVF_TRAP) return -1;
    if ((fn.instArgCount[di] as i32) != 2) return -1;
    let as0 = fn.instArgStart[di];
    let a0 = fn.argPool[as0];
    let a1 = fn.argPool[as0 + 1];
    if (a0 == expected) return a1;
    if (a1 == expected) return a0;
  }
  return -1;
}

function matchMulPair(fn: MirFunc, v: i32, expectedA: i32, expectedB: i32): bool {
  if (v < 0 || v >= fn.valCount) return false;
  unsafe {
    let di = fn.valDefInst[v];
    if (di < 0 || (fn.instOp[di] as i32) != MIR_OP_MUL || instOvfMode(fn.instFlags[di] as i32) == OVF_TRAP) return false;
    if ((fn.instArgCount[di] as i32) != 2) return false;
    let as0 = fn.instArgStart[di];
    let a0 = fn.argPool[as0];
    let a1 = fn.argPool[as0 + 1];
    return (a0 == expectedA && a1 == expectedB) || (a0 == expectedB && a1 == expectedA);
  }
}

// Matches a single-row 2-level j-k matrix multiply inner loop:
//   for (j = 0; j < n; j++) {
//     sum = 0;
//     for (k = 0; k < n; k++) sum += a[rowA + k] * b[k * n + j];
//     c[rowA + j] = sum;
//   }
// Guards against n <= 0, n*n*elemSz overflow, and cRow overlapping aRow or b[0..n*n],
// falling back to the untouched original j-k loop if violated. On the fast path, zeroes
// cRow via MIR_OP_MEM_FILL and emits the unit-stride k-j loop so `tryVectorizeLoop`
// vectorizes the inner j loop directly into AVX2/SSE SIMD.
@alloc(ManualScratch)
function tryInterchangeMatmul(mod: MirModule, fn: MirFunc, jHdr: i32): bool {
  unsafe {
    if (jHdr < 0 || jHdr >= fn.blkCount) return false;
    let jDepth = fn.blkLoopDepth[jHdr];
    if (jDepth < 1 || fn.blkPredCount[jHdr] != 2 || fn.blkParamCount[jHdr] != 1) return false;
    let regId = fn.blkRegionId[jHdr];

    let ps = fn.blkPredStart[jHdr];
    let jPre = -1;
    let kExit = -1;
    for (let pi = 0; pi < 2; pi += 1) {
      let p = fn.preds[ps + pi];
      if (mirDominates(fn, jHdr, p)) kExit = p;
      else jPre = p;
    }
    if (jPre < 0 || kExit < 0 || jPre == kExit || jPre == jHdr) return false;
    if (fn.blkRegionId[jPre] != regId || fn.blkRegionId[kExit] != regId) return false;
    if (fn.blkTermOp[jPre] != TERM_JMP || fn.blkSucc0[jPre] != jHdr || fn.blkArg0Count[jPre] != 1) return false;
    let jInit = fn.argPool[fn.blkArg0Start[jPre]];
    if (!isConstIntZero(fn, jInit)) return false;

    let jVal = fn.argPool[fn.blkParamStart[jHdr]];
    let idxTy = fn.valTy[jVal];
    if (idxTy < 0 || idxTy >= mod.tyCount || mod.tyKind[idxTy] != MIR_TY_INT || mod.tyBits[idxTy] != 32) return false;
    let jCmp = headerSingleIcmpAllowSpRestore(fn, jHdr);
    if (jCmp < 0 || fn.instDstVal[jCmp] != fn.blkCondVal[jHdr]) return false;
    let cmpCc = fn.instExtra[jCmp];
    if (cmpCc != MIR_CC_SLT && cmpCc != MIR_CC_ULT) return false;
    if (fn.argPool[fn.instArgStart[jCmp]] != jVal) return false;
    let nVal = fn.argPool[fn.instArgStart[jCmp] + 1];
    if (nVal < 0 || nVal >= fn.valCount || fn.valTy[nVal] != idxTy) return false;
    if (fn.valDefBlock[nVal] < 0 || !mirDominates(fn, fn.valDefBlock[nVal], jPre)) return false;

    if (fn.blkTermOp[jHdr] != TERM_BR || fn.blkArg0Count[jHdr] != 2 || fn.blkArg1Count[jHdr] != 0) return false;
    let kHdr = fn.blkSucc0[jHdr];
    let jExit = fn.blkSucc1[jHdr];
    if (kHdr == jHdr || kHdr == jPre || kHdr == kExit || kHdr == jExit) return false;
    if (jExit == jHdr || jExit == jPre || jExit == kExit) return false;
    if (fn.blkParamCount[jExit] != 0 || fn.blkLoopDepth[jExit] >= jDepth) return false;
    if (fn.blkRegionId[kHdr] != regId || fn.blkLoopDepth[kHdr] != jDepth + 1) return false;
    if (fn.blkPredCount[kHdr] != 2 || fn.blkParamCount[kHdr] != 2) return false;

    let kCmp = headerSingleIcmpAllowSpRestore(fn, kHdr);
    if (kCmp < 0 || fn.instDstVal[kCmp] != fn.blkCondVal[kHdr]) return false;
    if (fn.instExtra[kCmp] != cmpCc || fn.argPool[fn.instArgStart[kCmp] + 1] != nVal) return false;
    let kVal = fn.argPool[fn.instArgStart[kCmp]];
    let kp0 = fn.argPool[fn.blkParamStart[kHdr]];
    let kp1 = fn.argPool[fn.blkParamStart[kHdr] + 1];
    let kParamIdx = 0 if kp0 == kVal else (1 if kp1 == kVal else -1);
    if (kParamIdx < 0) return false;
    let sumParamIdx = 1 - kParamIdx;
    let sumVal = kp1 if kParamIdx == 0 else kp0;
    let elemTy = fn.valTy[sumVal];
    if (elemTy != TY_MIR_I32 && elemTy != TY_MIR_U32 && elemTy != TY_MIR_F32 && elemTy != TY_MIR_F64) return false;
    let isFp = isFloatElem(elemTy);
    let elemSz = elemByteSize(elemTy);

    let jHdrA0 = fn.blkArg0Start[jHdr];
    let kInit = fn.argPool[jHdrA0 + kParamIdx];
    let sumInit = fn.argPool[jHdrA0 + sumParamIdx];
    if (!isConstIntZero(fn, kInit)) return false;
    if (isFp) {
      if (!isConstFloatZero(fn, sumInit)) return false;
    } else {
      if (!isConstIntZero(fn, sumInit)) return false;
    }

    if (fn.blkTermOp[kHdr] != TERM_BR || fn.blkArg0Count[kHdr] != 0 || fn.blkArg1Count[kHdr] != 0) return false;
    let kBody = fn.blkSucc0[kHdr];
    if (fn.blkSucc1[kHdr] != kExit) return false;
    if (fn.blkPredCount[kBody] != 1 || fn.blkRegionId[kBody] != regId || fn.blkLoopDepth[kBody] != jDepth + 1) return false;
    if (fn.blkTermOp[kBody] != TERM_JMP || fn.blkSucc0[kBody] != kHdr || fn.blkArg0Count[kBody] != 2) return false;
    if (fn.blkPredCount[kExit] != 1 || fn.blkLoopDepth[kExit] != jDepth) return false;
    if (fn.blkTermOp[kExit] != TERM_JMP || fn.blkSucc0[kExit] != jHdr || fn.blkArg0Count[kExit] != 1) return false;

    // Validate kBody instructions & match `sum + a[rowA + k] * b[k * n + j]`.
    let kbA0 = fn.blkArg0Start[kBody];
    let kNext = fn.argPool[kbA0 + kParamIdx];
    let sumNext = fn.argPool[kbA0 + sumParamIdx];
    let kStep = matchAddWith(fn, kNext, kVal);
    if (!isConstIntOne(fn, kStep)) return false;

    let addOp = MIR_OP_FADD if isFp else MIR_OP_ADD;
    let mulOp = MIR_OP_FMUL if isFp else MIR_OP_MUL;
    let sumDi = fn.valDefInst[sumNext];
    if (sumDi < 0 || fn.instBlockId[sumDi] != kBody || (fn.instOp[sumDi] as i32) != addOp) return false;
    if ((fn.instArgCount[sumDi] as i32) != 2 || fn.instTy[sumDi] != elemTy) return false;
    if (isFp) {
      if (!gVecFastMath && instFpMode(fn.instFlags[sumDi] as i32) != FP_FAST) return false;
    } else if (instOvfMode(fn.instFlags[sumDi] as i32) == OVF_TRAP) {
      return false;
    }
    let s0 = fn.argPool[fn.instArgStart[sumDi]];
    let s1 = fn.argPool[fn.instArgStart[sumDi] + 1];
    let prodVal = s1 if s0 == sumVal else (s0 if s1 == sumVal else -1);
    if (prodVal < 0) return false;

    let prodDi = fn.valDefInst[prodVal];
    if (prodDi < 0 || fn.instBlockId[prodDi] != kBody || (fn.instOp[prodDi] as i32) != mulOp) return false;
    if ((fn.instArgCount[prodDi] as i32) != 2 || fn.instTy[prodDi] != elemTy) return false;
    if (!isFp && instOvfMode(fn.instFlags[prodDi] as i32) == OVF_TRAP) return false;

    let p0 = fn.argPool[fn.instArgStart[prodDi]];
    let p1 = fn.argPool[fn.instArgStart[prodDi] + 1];
    let aBase = -1;
    let bBase = -1;
    let rowA = -1;
    let aPtrTy = -1;
    let bPtrTy = -1;
    for (let ord = 0; ord < 2; ord += 1) {
      let candA = p0 if ord == 0 else p1;
      let candB = p1 if ord == 0 else p0;
      let aLd = fn.valDefInst[candA];
      let bLd = fn.valDefInst[candB];
      if (aLd < 0 || bLd < 0 || fn.instBlockId[aLd] != kBody || fn.instBlockId[bLd] != kBody) continue;
      if ((fn.instOp[aLd] as i32) != MIR_OP_LOAD || instIsVolatile(fn.instFlags[aLd] as i32) || fn.instTy[aLd] != elemTy) continue;
      if ((fn.instOp[bLd] as i32) != MIR_OP_LOAD || instIsVolatile(fn.instFlags[bLd] as i32) || fn.instTy[bLd] != elemTy) continue;
      let aPtr = fn.argPool[fn.instArgStart[aLd]];
      let bPtr = fn.argPool[fn.instArgStart[bLd]];
      let aPi = fn.valDefInst[aPtr];
      let bPi = fn.valDefInst[bPtr];
      if (aPi < 0 || bPi < 0 || fn.instBlockId[aPi] != kBody || fn.instBlockId[bPi] != kBody) continue;
      if ((fn.instOp[aPi] as i32) != MIR_OP_INDEX_ADDR || fn.instExtra[aPi] != elemSz || (fn.instArgCount[aPi] as i32) != 2) continue;
      if ((fn.instOp[bPi] as i32) != MIR_OP_INDEX_ADDR || fn.instExtra[bPi] != elemSz || (fn.instArgCount[bPi] as i32) != 2) continue;
      let ab = fn.argPool[fn.instArgStart[aPi]];
      let aIdx = fn.argPool[fn.instArgStart[aPi] + 1];
      let bb = fn.argPool[fn.instArgStart[bPi]];
      let bIdx = fn.argPool[fn.instArgStart[bPi] + 1];
      if (fn.valDefBlock[ab] < 0 || !mirDominates(fn, fn.valDefBlock[ab], jPre)) continue;
      if (fn.valDefBlock[bb] < 0 || !mirDominates(fn, fn.valDefBlock[bb], jPre)) continue;
      let rA = matchAddWith(fn, aIdx, kVal);
      if (rA < 0 || fn.valTy[rA] != idxTy || fn.valDefBlock[rA] < 0 || !mirDominates(fn, fn.valDefBlock[rA], jPre)) continue;
      let kMulN = matchAddWith(fn, bIdx, jVal);
      if (kMulN < 0 || !matchMulPair(fn, kMulN, kVal, nVal)) continue;
      aBase = ab;
      bBase = bb;
      rowA = rA;
      aPtrTy = fn.instTy[aPi];
      bPtrTy = fn.instTy[bPi];
      break;
    }
    if (aBase < 0 || bBase < 0 || rowA < 0) return false;

    // Ensure kBody has only pure/load/addr ops and no side effects.
    let ki = fn.blkFirstInst[kBody];
    while (ki >= 0) {
      let kop = fn.instOp[ki] as i32;
      if (kop != MIR_OP_CONST_INT && kop != MIR_OP_ADD && kop != MIR_OP_MUL &&
          kop != MIR_OP_FADD && kop != MIR_OP_FMUL && kop != MIR_OP_INDEX_ADDR && kop != MIR_OP_LOAD) {
        return false;
      }
      if (kop == MIR_OP_LOAD && instIsVolatile(fn.instFlags[ki] as i32)) return false;
      ki = fn.instNext[ki];
    }

    // Validate kExit instructions & match `c[rowA + j] = sum; j += 1;`.
    let jNext = fn.argPool[fn.blkArg0Start[kExit]];
    if (!isConstIntOne(fn, matchAddWith(fn, jNext, jVal))) return false;
    let storeInst = -1;
    let ei = fn.blkFirstInst[kExit];
    while (ei >= 0) {
      let eop = fn.instOp[ei] as i32;
      if (eop == MIR_OP_STORE || eop == MIR_OP_ND_STORE) {
        if (storeInst >= 0 || instIsVolatile(fn.instFlags[ei] as i32)) return false;
        storeInst = ei;
      } else if (eop != MIR_OP_CONST_INT && eop != MIR_OP_ADD && eop != MIR_OP_INDEX_ADDR) {
        return false;
      }
      ei = fn.instNext[ei];
    }
    if (storeInst < 0 || (fn.instArgCount[storeInst] as i32) < 2) return false;
    let cPtr = fn.argPool[fn.instArgStart[storeInst]];
    let stVal = fn.argPool[fn.instArgStart[storeInst] + 1];
    if (stVal != sumVal) return false;
    let cPi = fn.valDefInst[cPtr];
    if (cPi < 0 || fn.instBlockId[cPi] != kExit || (fn.instOp[cPi] as i32) != MIR_OP_INDEX_ADDR) return false;
    if (fn.instExtra[cPi] != elemSz || (fn.instArgCount[cPi] as i32) != 2) return false;
    let cBase = fn.argPool[fn.instArgStart[cPi]];
    let cIdx = fn.argPool[fn.instArgStart[cPi] + 1];
    if (fn.valDefBlock[cBase] < 0 || !mirDominates(fn, fn.valDefBlock[cBase], jPre)) return false;
    if (matchAddWith(fn, cIdx, rowA) != jVal) return false;
    let cPtrTy = fn.instTy[cPi];

    // Verify no value defined inside {jHdr, kHdr, kBody, kExit} escapes.
    let scMm = scratchMark();
    let blks4 = scratchAlloc(16) as i32*;
    blks4[0] = jHdr; blks4[1] = kHdr; blks4[2] = kBody; blks4[3] = kExit;
    for (let bi4 = 0; bi4 < 4; bi4 += 1) {
      let bk = blks4[bi4];
      let ps4 = fn.blkParamStart[bk];
      for (let pi = 0; pi < fn.blkParamCount[bk]; pi += 1) {
        if (valUsedOutside4(fn, jHdr, kHdr, kBody, kExit, fn.argPool[ps4 + pi])) {
          scratchReset(scMm);
          return false;
        }
      }
      let ii = fn.blkFirstInst[bk];
      while (ii >= 0) {
        let d = fn.instDstVal[ii];
        if (d >= 0 && valUsedOutside4(fn, jHdr, kHdr, kBody, kExit, d)) {
          scratchReset(scMm);
          return false;
        }
        ii = fn.instNext[ii];
      }
    }
    scratchReset(scMm);

    // Emit guarded interchanged k-j loop; fallback jumps to untouched original jHdr(jInit).
    let bld = new MirBuilder(mod, fn);
    let mmGuard = bld.addBlock(regId);
    let kPre = bld.addBlock(regId);
    let kHdrNew = bld.addBlock(regId);
    let jPreNew = bld.addBlock(regId);
    let jHdrNew = bld.addBlock(regId);
    let jBodyNew = bld.addBlock(regId);
    let kLatchNew = bld.addBlock(regId);

    // Redirect jPre -> mmGuard().
    bld.setTermJmp(jPre, mmGuard, fn.argCount, 0);

    // mmGuard: check n > 0, n <= maxDim (no overflow in n*n*elemSz), and cRow disjoint from aRow & b[0..n*n].
    bld.positionAtBlock(mmGuard);
    let maxDim = 23170 if elemSz == 4 else 16383;
    let c0 = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, 0 as i64, 0);
    let c1 = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, 1 as i64, 0);
    let cElemSz = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, elemSz as i64, 0);
    let cMaxDim = bld.appendInst0(MIR_OP_CONST_INT, idxTy, 0, 0, maxDim as i64, 0);
    let nPos = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, c0, nVal);
    let nFits = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, nVal, cMaxDim);
    let allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, nPos, nFits);

    let rowBytes = bld.appendInst2(MIR_OP_MUL, idxTy, 0, 0, 0 as i64, 0, nVal, cElemSz);
    let nSq = bld.appendInst2(MIR_OP_MUL, idxTy, 0, 0, 0 as i64, 0, nVal, nVal);
    let bBytes = bld.appendInst2(MIR_OP_MUL, idxTy, 0, 0, 0 as i64, 0, nSq, cElemSz);

    let cRow = bld.appendInst2(MIR_OP_INDEX_ADDR, cPtrTy, 0, elemSz, 0 as i64, 0, cBase, rowA);
    let aRow = bld.appendInst2(MIR_OP_INDEX_ADDR, aPtrTy, 0, elemSz, 0 as i64, 0, aBase, rowA);
    let cStart = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, cRow);
    let aStart = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, aRow);
    let bStart = bld.appendInst1(MIR_OP_CAST, TY_MIR_I32, 0, CAST_PTRTOINT, 0 as i64, 0, bBase);
    let cEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, cStart, rowBytes);
    let aEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, aStart, rowBytes);
    let bEnd = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, bStart, bBytes);

    let cNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, cStart, cEnd);
    let aNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, aStart, aEnd);
    let bNoWrap = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, bStart, bEnd);
    allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, cNoWrap);
    allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, aNoWrap);
    allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, bNoWrap);

    let cLeA = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, cEnd, aStart);
    let aLeC = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, aEnd, cStart);
    let caOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, cLeA, aLeC);
    let cLeB = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, cEnd, bStart);
    let bLeC = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_ULE, 0 as i64, 0, bEnd, cStart);
    let cbOk = bld.appendInst2(MIR_OP_OR, TY_MIR_BOOL, 0, 0, 0 as i64, 0, cLeB, bLeC);
    allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, caOk);
    allOk = bld.appendInst2(MIR_OP_AND, TY_MIR_BOOL, 0, 0, 0 as i64, 0, allOk, cbOk);

    let fbArgs = fn.argCount;
    fn.pushArg(jInit);
    bld.setTermBr(mmGuard, allOk, kPre, fn.argCount, 0, jHdr, fbArgs, 1);

    // kPre: zero cRow[0..n] via MIR_OP_MEM_FILL and enter kHdrNew(0, bBase).
    bld.positionAtBlock(kPre);
    let c0u8 = bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_U8, 0, 0, 0 as i64, 0);
    bld.appendInst3(MIR_OP_MEM_FILL, TY_MIR_VOID, 0, 0, 0 as i64, 0, cRow, c0u8, rowBytes);
    let kpArgs = fn.argCount;
    fn.pushArg(c0);
    fn.pushArg(bBase);
    bld.setTermJmp(kPre, kHdrNew, kpArgs, 2);

    // kHdrNew(k, bRow)
    let kNew = bld.addBlockParam(kHdrNew, idxTy);
    let bRow = bld.addBlockParam(kHdrNew, fn.valTy[bBase]);
    bld.positionAtBlock(kHdrNew);
    let kCondNew = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, kNew, nVal);
    bld.setTermBr(kHdrNew, kCondNew, jPreNew, fn.argCount, 0, jExit, fn.argCount, 0);

    // jPreNew: load aik = aRow[k] once for the entire inner j loop.
    bld.positionAtBlock(jPreNew);
    let aPtrK = bld.appendInst2(MIR_OP_INDEX_ADDR, aPtrTy, 0, elemSz, 0 as i64, 0, aRow, kNew);
    let aik = bld.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, aPtrK);
    let jpArgs = fn.argCount;
    fn.pushArg(c0);
    bld.setTermJmp(jPreNew, jHdrNew, jpArgs, 1);

    // jHdrNew(j)
    let jNew = bld.addBlockParam(jHdrNew, idxTy);
    bld.positionAtBlock(jHdrNew);
    let jCondNew = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, cmpCc, 0 as i64, 0, jNew, nVal);
    bld.setTermBr(jHdrNew, jCondNew, jBodyNew, fn.argCount, 0, kLatchNew, fn.argCount, 0);

    // jBodyNew: cRow[j] = cRow[j] + aik * bRow[j] (unit-stride vectorizable!)
    bld.positionAtBlock(jBodyNew);
    let cPtrJ = bld.appendInst2(MIR_OP_INDEX_ADDR, cPtrTy, 0, elemSz, 0 as i64, 0, cRow, jNew);
    let cOld = bld.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, cPtrJ);
    let bPtrJ = bld.appendInst2(MIR_OP_INDEX_ADDR, bPtrTy, 0, elemSz, 0 as i64, 0, bRow, jNew);
    let bVal = bld.appendInst1(MIR_OP_LOAD, elemTy, 0, 0, 0 as i64, 0, bPtrJ);
    let fpFl = FP_FAST if (isFp && gVecFastMath) else 0;
    let prodNew = bld.appendInst2(mulOp, elemTy, fpFl, 0, 0 as i64, 0, aik, bVal);
    let sumNew = bld.appendInst2(addOp, elemTy, fpFl, 0, 0 as i64, 0, cOld, prodNew);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, cPtrJ, sumNew);
    let jNextNew = bld.appendInst2(MIR_OP_ADD, idxTy, 0, 0, 0 as i64, 0, jNew, c1);
    let jbArgs = fn.argCount;
    fn.pushArg(jNextNew);
    bld.setTermJmp(jBodyNew, jHdrNew, jbArgs, 1);

    // kLatchNew: k += 1; bRow += n;
    bld.positionAtBlock(kLatchNew);
    let kNextNew = bld.appendInst2(MIR_OP_ADD, idxTy, 0, 0, 0 as i64, 0, kNew, c1);
    let bRowNext = bld.appendInst2(MIR_OP_INDEX_ADDR, fn.valTy[bBase], 0, elemSz, 0 as i64, 0, bRow, nVal);
    let klArgs = fn.argCount;
    fn.pushArg(kNextNew);
    fn.pushArg(bRowNext);
    bld.setTermJmp(kLatchNew, kHdrNew, klArgs, 2);

    fn.cfgDirty = 1;
    mirAnalyzeFunc(fn);
    return true;
  }
}

@alloc(ManualScratch)
export function mirRunVectorize(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.cc == CC_KERNEL) return 0;
  if (fn.cfgDirty != 0) mirAnalyzeFunc(fn);

  let scM = scratchMark();
  let origBlkCount = fn.blkCount;
  let vectorized = 0;
  unsafe {
    let initHeaders = scratchAlloc(((origBlkCount + 1) as usize) * 4) as i32*;
    let initCount = 0;
    for (let bi = 0; bi < origBlkCount; bi += 1) {
      if (fn.blkLoopHeader[bi] == bi) {
        initHeaders[initCount] = bi;
        initCount += 1;
      }
    }
    let interchanged = 0;
    for (let hi = 0; hi < initCount; hi += 1) {
      if (tryInterchangeMatmul(mod, fn, initHeaders[hi])) {
        interchanged += 1;
      }
    }
    if (interchanged > 0) {
      origBlkCount = fn.blkCount;
      vectorized += interchanged;
    }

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
  }
  // Run basic-block SLP vectorization on original non-vectorized blocks.
  for (let bi = 0; bi < origBlkCount; bi += 1) {
    vectorized += trySlpVectorizeBlock(mod, fn, bi);
  }
  scratchReset(scM);
  return vectorized;
}
