// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 1: Interval Arithmetic Lifting & Portable FpRound Lowering on MIR.
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
// Provides:
//   - `mirLowerFpRounding`: lowers FPR_RTN / FPR_RTP ops to portable IEEE-754 RNE
//     outward-widened sequences (zero fesetround dependency; identical WASM == C23).
//   - `mirBuildIntervalFunc`: lifts a scalar f64 MirFunc into a validated outward-rounded
//     interval enclosure MirFunc supporting `@join(hull)` and `@join(split, max=K)`.
//   - `mirEmitSimdNegLoHiAdd`: SIMD `(-lo, +hi)` f64x2 interval addition helper.
import { alloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  CAST_SITOFP,
  EFF_ALL,
  FP_STRICT,
  FPR_RNE,
  FPR_RTN,
  FPR_RTP,
  instFpMode,
  instFpRound,
  instIsConstTime,
  instIsVolatile,
  instMemOrder,
  instMemScope,
  instOvfMode,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_BUILTIN,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_BOOL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_FADD,
  MIR_OP_FCMP,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMA,
  MIR_OP_FMUL,
  MIR_OP_FNEG,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_NOP,
  MIR_OP_OR,
  MIR_OP_SELECT,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_VEC_OP,
  packInstFlags,
  REG_SEQ,
  TERM_BR,
  TERM_JMP,
  TERM_RET,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_F64X2,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
  VEC_ADD,
} from "../../ir/mir-types";
import {
  BUILTIN_F64_ABS,
  BUILTIN_F64_MAX,
  BUILTIN_F64_MIN,
  BUILTIN_F64_SQRT,
} from "../../ir/types";
import { mirInitValMap, mirReplaceAllUses } from "./mir-opt-util";

export const IV_JOIN_HULL: i32 = 0;
export const IV_JOIN_SPLIT: i32 = 1;
export const F64_OUTWARD_EPS: f64 = 2.220446049250313e-16;
export const F64_MIN_POS: f64 = 2.2250738585072014e-308;

const F64_HUGE: f64 = 1.0e308;

// ─── Shared Helpers ──────────────────────────────────────────────────────────

function ivIntArr(n: i32, initVal: i32): i32* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) arr[i] = initVal;
  return arr; }
}

function ivGetBound(map: i32*, vc: i32, v: i32, fallback: i32): i32 {
  unsafe {
    if (v >= 0 && v < vc && map[v] >= 0) return map[v];
  }
  return fallback;
}

function ivConstF64(bld: MirBuilder, v: f64): i32 {
  return bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(v), 0);
}

function ivConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function ivFlagsRound(roundMode: i32): i32 {
  return packInstFlags(0, FP_STRICT, roundMode, 0, 0, 0, 0);
}

function ivFaddR(bld: MirBuilder, a: i32, b: i32, r: i32): i32 {
  return bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, ivFlagsRound(r), 0, 0 as i64, 0, a, b);
}

function ivFsubR(bld: MirBuilder, a: i32, b: i32, r: i32): i32 {
  return bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, ivFlagsRound(r), 0, 0 as i64, 0, a, b);
}

function ivFmulR(bld: MirBuilder, a: i32, b: i32, r: i32): i32 {
  return bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, ivFlagsRound(r), 0, 0 as i64, 0, a, b);
}

function ivFdivR(bld: MirBuilder, a: i32, b: i32, r: i32): i32 {
  return bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, ivFlagsRound(r), 0, 0 as i64, 0, a, b);
}

function ivFneg(bld: MirBuilder, a: i32): i32 {
  return bld.appendInst1(MIR_OP_FNEG, TY_MIR_F64, 0, 0, 0 as i64, 0, a);
}

function ivMin(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_MIN, 0 as i64, 0, a, b);
}

function ivMax(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_MAX, 0 as i64, 0, a, b);
}

function ivAbs(bld: MirBuilder, a: i32): i32 {
  return bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_ABS, 0 as i64, 0, a);
}

function ivSqrt(bld: MirBuilder, a: i32): i32 {
  return bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, a);
}

function ivSelF64(bld: MirBuilder, c: i32, t: i32, f: i32): i32 {
  return bld.appendInst3(MIR_OP_SELECT, TY_MIR_F64, 0, 0, 0 as i64, 0, c, t, f);
}

function ivFcmp(bld: MirBuilder, cc: i32, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FCMP, TY_MIR_BOOL, 0, cc, 0 as i64, 0, a, b);
}

function ivAllocI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function ivAllocF64Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_F64, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 8, 0 as i64, 0);
}

function ivSetErrFlag(bld: MirBuilder, errSlot: i32, cond: i32): void {
  let cur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, errSlot);
  let one = ivConstI32(bld, 1);
  let nxt = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, cond, one, cur);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, errSlot, nxt);
}

function ivStorePtrOffsetF64(bld: MirBuilder, basePtr: i32, byteOff: i32, v: i32): void {
  if (byteOff == 0) {
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, basePtr, v);
  } else {
    let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, v);
  }
}

function ivLoadPtrOffsetF64(bld: MirBuilder, basePtr: i32, byteOff: i32): i32 {
  if (byteOff == 0) {
    return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, basePtr);
  }
  let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, addr);
}

function ivMakeFnSig(mod: MirModule, paramTys: i32*, paramCount: i32, retTy: i32, cc: i32, eff: i32): i32 {
  let start = mod.tyExtraUsed;
  for (let i = 0; i < paramCount; i += 1) {
    unsafe { mod.pushTypeExtra(paramTys[i]); }
  }
  return mod.internFnType(retTy, start, paramCount, cc, eff);
}

function ivCountF64Params(fn: MirFunc): i32 {
  let k = 0;
  for (let i = 0; i < fn.paramCount; i += 1) {
    unsafe { if (fn.valTy[fn.paramValStart + i] == TY_MIR_F64) k += 1; }
  }
  return k;
}

// ─── 1. SIMD `(-lo, +hi)` f64x2 Interval Addition Helper ─────────────────────
// Encodes interval [lo, hi] as lane0 = -lo, lane1 = +hi so a single `v128` add
// computes [a.lo + b.lo, a.hi + b.hi] using uniform rounding.
export function mirEmitSimdNegLoHiAdd(bld: MirBuilder, aVec: i32, bVec: i32, locId: i32): i32 {
  return bld.appendInst2(MIR_OP_VEC_OP, TY_MIR_F64X2, 0, VEC_ADD, 0 as i64, locId, aVec, bVec);
}

// ─── 2. Portable IEEE-754 FpRound Lowering ───────────────────────────────────
// Rewrites every f64 FADD/FSUB/FMUL/FDIV/FMA carrying FPR_RTN or FPR_RTP into
// an RNE operation widened outward by `|raw| * 2^-52 + DBL_MIN`.
// Guarantees identical bit-level behavior on WASM-MIR and C23-MIR without fesetround.
export function mirLowerFpRounding(mod: MirModule, fn: MirFunc): i32 {
  if (fn.blkCount <= 0 || fn.instCount <= 0) return 0;
  let scMark = scratchMark();
  let oldValCap = fn.valCount;
  let valMap = mirInitValMap(oldValCap);
  let extraMapCap = oldValCap * 10 + 64;
  let loweredCount = 0;

  let bld = new MirBuilder(mod, fn);

  for (let bi = 0; bi < fn.blkCount; bi += 1) {
    unsafe { let origCount = fn.blkInstCount[bi];
    if (origCount <= 0) continue;

    // Collect original instructions in order.
    let origInsts = ivIntArr(origCount, -1);
    let n = 0;
    let cur = fn.blkFirstInst[bi];
    while (cur >= 0) {
      origInsts[n] = cur;
      n += 1;
      cur = fn.instNext[cur];
    }

    // Check if any instruction in this block needs lowering.
    let needsBlock = false;
    for (let i = 0; i < n; i += 1) {
      let ii = origInsts[i];
      let op = fn.instOp[ii] as i32;
      let rm = instFpRound(fn.instFlags[ii] as i32);
      if (
        fn.instTy[ii] == TY_MIR_F64 &&
        (rm == FPR_RTN || rm == FPR_RTP) &&
        (op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL || op == MIR_OP_FDIV || op == MIR_OP_FMA)
      ) {
        needsBlock = true;
        break;
      }
    }
    if (!needsBlock) continue;

    // Reset block instruction list and rebuild preserving exact order.
    fn.blkFirstInst[bi] = -1;
    fn.blkLastInst[bi] = -1;
    fn.blkInstCount[bi] = 0;
    bld.positionAtBlock(bi);

    for (let i = 0; i < n; i += 1) {
      let ii = origInsts[i];
      let op = fn.instOp[ii] as i32;
      let flags = fn.instFlags[ii] as i32;
      let rm = instFpRound(flags);
      let isRoundOp = fn.instTy[ii] == TY_MIR_F64 &&
        (rm == FPR_RTN || rm == FPR_RTP) &&
        (op == MIR_OP_FADD || op == MIR_OP_FSUB || op == MIR_OP_FMUL || op == MIR_OP_FDIV || op == MIR_OP_FMA);

      if (!isRoundOp) {
        // Relink existing instruction untouched.
        let prev = fn.blkLastInst[bi];
        fn.instBlockId[ii] = bi;
        fn.instPrev[ii] = prev;
        fn.instNext[ii] = -1;
        if (prev >= 0) fn.instNext[prev] = ii;
        else fn.blkFirstInst[bi] = ii;
        fn.blkLastInst[bi] = ii;
        fn.blkInstCount[bi] += 1;
        continue;
      }

      let oldDst = fn.instDstVal[ii];
      let clearedFlags = packInstFlags(
        instOvfMode(flags),
        instFpMode(flags),
        FPR_RNE,
        1 if instIsConstTime(flags) else 0,
        1 if instIsVolatile(flags) else 0,
        instMemOrder(flags),
        instMemScope(flags)
      );
      let ac = fn.instArgCount[ii] as i32;
      let as0 = fn.instArgStart[ii];
      let args = ivIntArr(ac, 0);
      for (let ai = 0; ai < ac; ai += 1) args[ai] = fn.argPool[as0 + ai];
      let locId = fn.getInstLocId(ii);
      let rawV = bld.appendInstN(op, TY_MIR_F64, clearedFlags, fn.instExtra[ii], fn.instImm64[ii], locId, args, ac);
      let absV = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_ABS, 0 as i64, locId, rawV);
      let epsV = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(F64_OUTWARD_EPS), locId);
      let minV = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(F64_MIN_POS), locId);
      let scaled = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, locId, absV, epsV);
      let delta = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, locId, scaled, minV);
      let widened = bld.appendInst2(
        MIR_OP_FSUB if rm == FPR_RTN else MIR_OP_FADD,
        TY_MIR_F64,
        0,
        0,
        0 as i64,
        locId,
        rawV,
        delta
      );
      fn.instOp[ii] = MIR_OP_NOP as u16;
      fn.instFlags[ii] = 0 as u16;
      if (oldDst >= 0 && oldDst < oldValCap) {
        valMap[oldDst] = widened;
      }
      loweredCount += 1;
    } }
  }

  if (loweredCount > 0 && extraMapCap > 0) {
    // Extend valMap with identity entries for any newly allocated SSA values.
    let fullMap = ivIntArr(fn.valCount, 0);
    for (let v = 0; v < fn.valCount; v += 1) {
      if (v < oldValCap) unsafe { fullMap[v] = valMap[v]; }
      else unsafe { fullMap[v] = v; }
    }
    mirReplaceAllUses(fn, fullMap);
  }
  scratchReset(scMark);
  return loweredCount;
}

// ─── 3. Outward-Rounded Interval Kernel Lifting ──────────────────────────────

function emitIvMul(bld: MirBuilder, aLo: i32, aHi: i32, bLo: i32, bHi: i32, outPair: i32*): void {
  let p00l = ivFmulR(bld, aLo, bLo, FPR_RTN);
  let p01l = ivFmulR(bld, aLo, bHi, FPR_RTN);
  let p10l = ivFmulR(bld, aHi, bLo, FPR_RTN);
  let p11l = ivFmulR(bld, aHi, bHi, FPR_RTN);
  unsafe { outPair[0] = ivMin(bld, ivMin(bld, p00l, p01l), ivMin(bld, p10l, p11l)); }

  let p00h = ivFmulR(bld, aLo, bLo, FPR_RTP);
  let p01h = ivFmulR(bld, aLo, bHi, FPR_RTP);
  let p10h = ivFmulR(bld, aHi, bLo, FPR_RTP);
  let p11h = ivFmulR(bld, aHi, bHi, FPR_RTP);
  unsafe { outPair[1] = ivMax(bld, ivMax(bld, p00h, p01h), ivMax(bld, p10h, p11h)); }
}

function emitIvDiv(
  bld: MirBuilder,
  aLo: i32,
  aHi: i32,
  bLo: i32,
  bHi: i32,
  errSlot: i32,
  outPair: i32*
): void {
  let z = ivConstF64(bld, 0.0);
  let loLe0 = ivFcmp(bld, MIR_CC_SLE, bLo, z);
  let hiGe0 = ivFcmp(bld, MIR_CC_SGE, bHi, z);
  let falseB = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, 0);
  let spansZero = bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, loLe0, hiGe0, falseB);
  ivSetErrFlag(bld, errSlot, spansZero);

  // Safe divisor substitute when spansZero is true to avoid IEEE Inf/NaN poisoning.
  let one = ivConstF64(bld, 1.0);
  let sbLo = ivSelF64(bld, spansZero, one, bLo);
  let sbHi = ivSelF64(bld, spansZero, one, bHi);

  let q00l = ivFdivR(bld, aLo, sbLo, FPR_RTN);
  let q01l = ivFdivR(bld, aLo, sbHi, FPR_RTN);
  let q10l = ivFdivR(bld, aHi, sbLo, FPR_RTN);
  let q11l = ivFdivR(bld, aHi, sbHi, FPR_RTN);
  let qLo = ivMin(bld, ivMin(bld, q00l, q01l), ivMin(bld, q10l, q11l));

  let q00h = ivFdivR(bld, aLo, sbLo, FPR_RTP);
  let q01h = ivFdivR(bld, aLo, sbHi, FPR_RTP);
  let q10h = ivFdivR(bld, aHi, sbLo, FPR_RTP);
  let q11h = ivFdivR(bld, aHi, sbHi, FPR_RTP);
  let qHi = ivMax(bld, ivMax(bld, q00h, q01h), ivMax(bld, q10h, q11h));

  let negHuge = ivConstF64(bld, -F64_HUGE);
  let posHuge = ivConstF64(bld, F64_HUGE);
  unsafe { outPair[0] = ivSelF64(bld, spansZero, negHuge, qLo); }
  unsafe { outPair[1] = ivSelF64(bld, spansZero, posHuge, qHi); }
}

function buildIntervalKernel(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32,
  linkage: i32
): MirFunc {
  if (primalFn.cfgDirty != 0) mirAnalyzeFunc(primalFn);
  let vc = primalFn.valCount;
  let pCount = primalFn.paramCount;
  let fCount = ivCountF64Params(primalFn);
  let totalParams = (pCount - fCount) + fCount * 2 + 1;

  let paramTys = ivIntArr(totalParams, TY_MIR_F64);
  let pi = 0;
  for (let i = 0; i < pCount; i += 1) {
    unsafe { let pt = primalFn.valTy[primalFn.paramValStart + i];
    if (pt == TY_MIR_F64) {
      paramTys[pi] = TY_MIR_F64;
      paramTys[pi + 1] = TY_MIR_F64;
      pi += 2;
    } else {
      paramTys[pi] = pt;
      pi += 1;
    } }
  }
  unsafe { paramTys[pi] = TY_MIR_PTR_U8; }

  let sigTy = ivMakeFnSig(mod, paramTys, totalParams, TY_MIR_I32, primalFn.cc, EFF_ALL);
  let ivFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_I32, linkage, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, ivFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let loMap = ivIntArr(vc, -1);
  let hiMap = ivIntArr(vc, -1);
  let scalarMap = ivIntArr(vc, -1);
  let isFcmpMap = ivIntArr(vc, 0);
  let fcmpDefOk = ivIntArr(vc, -1);
  let fcmpDefBad = ivIntArr(vc, -1);

  for (let i = 0; i < pCount; i += 1) {
    let oldPv = primalFn.paramValStart + i;
    unsafe { let pt = primalFn.valTy[oldPv];
    if (pt == TY_MIR_F64) {
      loMap[oldPv] = bld.addFuncParam(TY_MIR_F64);
      hiMap[oldPv] = bld.addFuncParam(TY_MIR_F64);
    } else {
      scalarMap[oldPv] = bld.addFuncParam(pt);
    } }
  }
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let errSlot = ivAllocI32Slot(mod, bld);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, errSlot, ivConstI32(bld, 0));

  let pair = ivIntArr(2, -1);
  let z = ivConstF64(bld, 0.0);
  let retLo = z;
  let retHi = z;

  for (let ri = 0; ri < primalFn.rpoCount; ri += 1) {
    unsafe { let bi = primalFn.rpo[ri];
    let ii = primalFn.blkFirstInst[bi];
    while (ii >= 0) {
      let op = primalFn.instOp[ii] as i32;
      let dst = primalFn.instDstVal[ii];
      let ac = primalFn.instArgCount[ii] as i32;
      let as0 = primalFn.instArgStart[ii];
      let ex = primalFn.instExtra[ii];
      let ty = primalFn.instTy[ii];

      if (ty == TY_MIR_F64 && dst >= 0 && dst < vc) {
        if (op == MIR_OP_CONST_FLOAT) {
          let c = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, primalFn.instImm64[ii], 0);
          loMap[dst] = c;
          hiMap[dst] = c;
        } else if (op == MIR_OP_COPY && ac >= 1) {
          let a = primalFn.argPool[as0];
          loMap[dst] = ivGetBound(loMap, vc, a, z);
          hiMap[dst] = ivGetBound(hiMap, vc, a, z);
        } else if (op == MIR_OP_FNEG && ac >= 1) {
          let a = primalFn.argPool[as0];
          loMap[dst] = ivFneg(bld, ivGetBound(hiMap, vc, a, z));
          hiMap[dst] = ivFneg(bld, ivGetBound(loMap, vc, a, z));
        } else if (op == MIR_OP_FADD && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          loMap[dst] = ivFaddR(bld, ivGetBound(loMap, vc, a, z), ivGetBound(loMap, vc, b, z), FPR_RTN);
          hiMap[dst] = ivFaddR(bld, ivGetBound(hiMap, vc, a, z), ivGetBound(hiMap, vc, b, z), FPR_RTP);
        } else if (op == MIR_OP_FSUB && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          loMap[dst] = ivFsubR(bld, ivGetBound(loMap, vc, a, z), ivGetBound(hiMap, vc, b, z), FPR_RTN);
          hiMap[dst] = ivFsubR(bld, ivGetBound(hiMap, vc, a, z), ivGetBound(loMap, vc, b, z), FPR_RTP);
        } else if (op == MIR_OP_FMUL && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          emitIvMul(
            bld,
            ivGetBound(loMap, vc, a, z),
            ivGetBound(hiMap, vc, a, z),
            ivGetBound(loMap, vc, b, z),
            ivGetBound(hiMap, vc, b, z),
            pair
          );
          loMap[dst] = pair[0];
          hiMap[dst] = pair[1];
        } else if (op == MIR_OP_FDIV && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          emitIvDiv(
            bld,
            ivGetBound(loMap, vc, a, z),
            ivGetBound(hiMap, vc, a, z),
            ivGetBound(loMap, vc, b, z),
            ivGetBound(hiMap, vc, b, z),
            errSlot,
            pair
          );
          loMap[dst] = pair[0];
          hiMap[dst] = pair[1];
        } else if (op == MIR_OP_FMA && ac >= 3) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          let c = primalFn.argPool[as0 + 2];
          emitIvMul(
            bld,
            ivGetBound(loMap, vc, a, z),
            ivGetBound(hiMap, vc, a, z),
            ivGetBound(loMap, vc, b, z),
            ivGetBound(hiMap, vc, b, z),
            pair
          );
          loMap[dst] = ivFaddR(bld, pair[0], ivGetBound(loMap, vc, c, z), FPR_RTN);
          hiMap[dst] = ivFaddR(bld, pair[1], ivGetBound(hiMap, vc, c, z), FPR_RTP);
        } else if (op == MIR_OP_BUILTIN && ex == BUILTIN_F64_SQRT && ac >= 1) {
          let a = primalFn.argPool[as0];
          let aLo = ivGetBound(loMap, vc, a, z);
          let aHi = ivGetBound(hiMap, vc, a, z);
          let neg = ivFcmp(bld, MIR_CC_SLT, aLo, z);
          ivSetErrFlag(bld, errSlot, neg);
          let cLo = ivMax(bld, aLo, z);
          let cHi = ivMax(bld, aHi, z);
          let sLo = ivSqrt(bld, cLo);
          let sHi = ivSqrt(bld, cHi);
          let eps = ivConstF64(bld, F64_OUTWARD_EPS);
          let minP = ivConstF64(bld, F64_MIN_POS);
          loMap[dst] = ivMax(bld, z, ivFsubR(bld, sLo, ivFaddR(bld, ivFmulR(bld, sLo, eps, FPR_RTP), minP, FPR_RTP), FPR_RTN));
          hiMap[dst] = ivFaddR(bld, sHi, ivFaddR(bld, ivFmulR(bld, sHi, eps, FPR_RTP), minP, FPR_RTP), FPR_RTP);
        } else if (op == MIR_OP_BUILTIN && ex == BUILTIN_F64_ABS && ac >= 1) {
          let a = primalFn.argPool[as0];
          let aLo = ivGetBound(loMap, vc, a, z);
          let aHi = ivGetBound(hiMap, vc, a, z);
          let pos = ivFcmp(bld, MIR_CC_SGE, aLo, z);
          let neg = ivFcmp(bld, MIR_CC_SLE, aHi, z);
          let maxMag = ivMax(bld, ivFneg(bld, aLo), aHi);
          loMap[dst] = ivSelF64(bld, pos, aLo, ivSelF64(bld, neg, ivFneg(bld, aHi), z));
          hiMap[dst] = ivSelF64(bld, pos, aHi, ivSelF64(bld, neg, ivFneg(bld, aLo), maxMag));
        } else if (op == MIR_OP_BUILTIN && ex == BUILTIN_F64_MIN && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          loMap[dst] = ivMin(bld, ivGetBound(loMap, vc, a, z), ivGetBound(loMap, vc, b, z));
          hiMap[dst] = ivMin(bld, ivGetBound(hiMap, vc, a, z), ivGetBound(hiMap, vc, b, z));
        } else if (op == MIR_OP_BUILTIN && ex == BUILTIN_F64_MAX && ac >= 2) {
          let a = primalFn.argPool[as0];
          let b = primalFn.argPool[as0 + 1];
          loMap[dst] = ivMax(bld, ivGetBound(loMap, vc, a, z), ivGetBound(loMap, vc, b, z));
          hiMap[dst] = ivMax(bld, ivGetBound(hiMap, vc, a, z), ivGetBound(hiMap, vc, b, z));
        } else if (op == MIR_OP_SELECT && ac >= 3) {
          let cond = primalFn.argPool[as0];
          let tv = primalFn.argPool[as0 + 1];
          let fv = primalFn.argPool[as0 + 2];
          let tLo = ivGetBound(loMap, vc, tv, z);
          let tHi = ivGetBound(hiMap, vc, tv, z);
          let fLo = ivGetBound(loMap, vc, fv, z);
          let fHi = ivGetBound(hiMap, vc, fv, z);
          let hullLo = ivMin(bld, tLo, fLo);
          let hullHi = ivMax(bld, tHi, fHi);
          if (cond >= 0 && cond < vc && isFcmpMap[cond] != 0) {
            let defT = fcmpDefOk[cond];
            let defF = fcmpDefBad[cond];
            loMap[dst] = ivSelF64(bld, defT, tLo, ivSelF64(bld, defF, fLo, hullLo));
            hiMap[dst] = ivSelF64(bld, defT, tHi, ivSelF64(bld, defF, fHi, hullHi));
          } else {
            loMap[dst] = hullLo;
            hiMap[dst] = hullHi;
          }
        } else {
          loMap[dst] = ivConstF64(bld, -F64_HUGE);
          hiMap[dst] = ivConstF64(bld, F64_HUGE);
        }
      } else if (op == MIR_OP_FCMP && ac >= 2 && dst >= 0 && dst < vc) {
        let a = primalFn.argPool[as0];
        let b = primalFn.argPool[as0 + 1];
        let aLo = ivGetBound(loMap, vc, a, z); let aHi = ivGetBound(hiMap, vc, a, z);
        let bLo = ivGetBound(loMap, vc, b, z); let bHi = ivGetBound(hiMap, vc, b, z);
        let defT = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, 0);
        let defF = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, 0);
        if (ex == MIR_CC_SLT) {
          defT = ivFcmp(bld, MIR_CC_SLT, aHi, bLo);
          defF = ivFcmp(bld, MIR_CC_SGE, aLo, bHi);
        } else if (ex == MIR_CC_SLE) {
          defT = ivFcmp(bld, MIR_CC_SLE, aHi, bLo);
          defF = ivFcmp(bld, MIR_CC_SGT, aLo, bHi);
        } else if (ex == MIR_CC_SGT) {
          defT = ivFcmp(bld, MIR_CC_SGT, aLo, bHi);
          defF = ivFcmp(bld, MIR_CC_SLE, aHi, bLo);
        } else if (ex == MIR_CC_SGE) {
          defT = ivFcmp(bld, MIR_CC_SGE, aLo, bHi);
          defF = ivFcmp(bld, MIR_CC_SLT, aHi, bLo);
        } else if (ex == MIR_CC_EQ) {
          let c1 = ivFcmp(bld, MIR_CC_EQ, aLo, aHi);
          let c2 = ivFcmp(bld, MIR_CC_EQ, bLo, bHi);
          let c3 = ivFcmp(bld, MIR_CC_EQ, aLo, bLo);
          let zB = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 0 as i64, 0);
          defT = bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, c1, bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, c2, c3, zB), zB);
          let d1 = ivFcmp(bld, MIR_CC_SLT, aHi, bLo);
          let d2 = ivFcmp(bld, MIR_CC_SGT, aLo, bHi);
          let tB = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
          defF = bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, d1, tB, d2);
        } else if (ex == MIR_CC_NE) {
          let d1 = ivFcmp(bld, MIR_CC_SLT, aHi, bLo);
          let d2 = ivFcmp(bld, MIR_CC_SGT, aLo, bHi);
          let tB = bld.appendInst0(MIR_OP_CONST_BOOL, TY_MIR_BOOL, 0, 0, 1 as i64, 0);
          defT = bld.appendInst3(MIR_OP_SELECT, TY_MIR_BOOL, 0, 0, 0 as i64, 0, d1, tB, d2);
        }
        isFcmpMap[dst] = 1;
        fcmpDefOk[dst] = defT;
        fcmpDefBad[dst] = defF;
        scalarMap[dst] = defT;
      }
      ii = primalFn.instNext[ii];
    }

    if (primalFn.blkTermOp[bi] == TERM_RET) {
      let rv = primalFn.blkRetVal[bi];
      if (rv >= 0 && rv < vc && loMap[rv] >= 0) {
        retLo = loMap[rv];
        retHi = hiMap[rv];
      }
    } }
  }

  ivStorePtrOffsetF64(bld, outPtr, 0, retLo);
  ivStorePtrOffsetF64(bld, outPtr, 8, retHi);
  let errVal = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, errSlot);
  bld.setTermRet(entryBlk, errVal);

  mirLowerFpRounding(mod, ivFn);
  mirAnalyzeFunc(ivFn);
  computeFuncCanonicalHash(mod, ivFn);
  mod.addFunc(ivFn);
  return ivFn;
}

export function mirBuildIntervalFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32,
  joinMode: i32,
  maxSplits: i32
): MirFunc {
  let fCount = ivCountF64Params(primalFn);
  if (joinMode != IV_JOIN_SPLIT || maxSplits <= 1 || fCount <= 0) {
    return buildIntervalKernel(mod, primalFn, outNamePtr, outNameLen, LINK_EXPORT);
  }

  // Emit internal single-box kernel, then wrap in longest-axis subdivision loop.
  let innerFn = buildIntervalKernel(mod, primalFn, outNamePtr, outNameLen, LINK_INTERNAL);
  let pCount = primalFn.paramCount;
  let totalParams = (pCount - fCount) + fCount * 2 + 1;

  let paramTys = ivIntArr(totalParams, TY_MIR_F64);
  let pi = 0;
  for (let i = 0; i < pCount; i += 1) {
    unsafe { let pt = primalFn.valTy[primalFn.paramValStart + i];
    if (pt == TY_MIR_F64) {
      paramTys[pi] = TY_MIR_F64;
      paramTys[pi + 1] = TY_MIR_F64;
      pi += 2;
    } else {
      paramTys[pi] = pt;
      pi += 1;
    } }
  }
  unsafe { paramTys[pi] = TY_MIR_PTR_U8; }

  let sigTy = ivMakeFnSig(mod, paramTys, totalParams, TY_MIR_I32, primalFn.cc, EFF_ALL);
  let wrapFn = new MirFunc(-1, outNamePtr, outNameLen, sigTy, TY_MIR_I32, LINK_EXPORT, primalFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, wrapFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  let loParams = ivIntArr(fCount, -1);
  let hiParams = ivIntArr(fCount, -1);
  let callArgs = ivIntArr(totalParams, -1);
  let fk = 0;
  let ci = 0;
  for (let i = 0; i < pCount; i += 1) {
    unsafe { let pt = primalFn.valTy[primalFn.paramValStart + i];
    if (pt == TY_MIR_F64) {
      let lv = bld.addFuncParam(TY_MIR_F64);
      let hv = bld.addFuncParam(TY_MIR_F64);
      loParams[fk] = lv;
      hiParams[fk] = hv;
      callArgs[ci] = lv;
      callArgs[ci + 1] = hv;
      fk += 1;
      ci += 2;
    } else {
      callArgs[ci] = bld.addFuncParam(pt);
      ci += 1;
    } }
  }
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  // Pick widest input axis (static selection via runtime width comparisons).
  let bestIdx = ivConstI32(bld, 0);
  unsafe { let bestW = ivFsubR(bld, hiParams[0], loParams[0], FPR_RTP);
  for (let k = 1; k < fCount; k += 1) {
    let wk = ivFsubR(bld, hiParams[k], loParams[k], FPR_RTP);
    let gt = ivFcmp(bld, MIR_CC_SGT, wk, bestW);
    bestW = ivSelF64(bld, gt, wk, bestW);
    bestIdx = bld.appendInst3(MIR_OP_SELECT, TY_MIR_I32, 0, 0, 0 as i64, 0, gt, ivConstI32(bld, k), bestIdx);
  } }

  unsafe { let bestLo = loParams[0];
  let bestHi = hiParams[0];
  for (let k = 1; k < fCount; k += 1) {
    let isK = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, bestIdx, ivConstI32(bld, k));
    bestLo = ivSelF64(bld, isK, loParams[k], bestLo);
    bestHi = ivSelF64(bld, isK, hiParams[k], bestHi);
  }

  let loAcc = ivAllocF64Slot(mod, bld);
  let hiAcc = ivAllocF64Slot(mod, bld);
  let errSlot = ivAllocI32Slot(mod, bld);
  let iSlot = ivAllocI32Slot(mod, bld);
  let subPtr = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, 16, 0 as i64, 0);

  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, loAcc, ivConstF64(bld, F64_HUGE));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, hiAcc, ivConstF64(bld, -F64_HUGE));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, errSlot, ivConstI32(bld, 0));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, ivConstI32(bld, 0));

  let hdrBlk = bld.addBlock(rootReg);
  let bodyBlk = bld.addBlock(rootReg);
  let exitBlk = bld.addBlock(rootReg);

  bld.setTermJmp(entryBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(hdrBlk);
  let iv = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let nSplitsV = ivConstI32(bld, maxSplits);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iv, nSplitsV);
  bld.setTermBr(hdrBlk, cond, bodyBlk, 0, 0, exitBlk, 0, 0);

  bld.positionAtBlock(bodyBlk);
  let iCur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let iNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, iCur, ivConstI32(bld, 1));
  let iF = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, iCur);
  let iNextF = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, iNext);
  let nF = ivConstF64(bld, maxSplits as f64);
  let t0 = ivFdivR(bld, iF, nF, FPR_RTN);
  let t1 = ivFdivR(bld, iNextF, nF, FPR_RTP);
  let span = ivFsubR(bld, bestHi, bestLo, FPR_RTP);
  let subLo = ivFaddR(bld, bestLo, ivFmulR(bld, span, t0, FPR_RTN), FPR_RTN);
  let subHi = ivMin(bld, bestHi, ivFaddR(bld, bestLo, ivFmulR(bld, span, t1, FPR_RTP), FPR_RTP));

  let sArgs = ivIntArr(totalParams, -1);
  let sk = 0;
  let sci = 0;
  for (let i = 0; i < pCount; i += 1) {
    let pt = primalFn.valTy[primalFn.paramValStart + i];
    if (pt == TY_MIR_F64) {
      let isBest = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_EQ, 0 as i64, 0, bestIdx, ivConstI32(bld, sk));
      sArgs[sci] = ivSelF64(bld, isBest, subLo, loParams[sk]);
      sArgs[sci + 1] = ivSelF64(bld, isBest, subHi, hiParams[sk]);
      sk += 1;
      sci += 2;
    } else {
      sArgs[sci] = callArgs[sci];
      sci += 1;
    }
  }
  sArgs[sci] = subPtr;

  let rc = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, innerFn.id, 0 as i64, 0, sArgs, totalParams);
  let prevErr = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, errSlot);
  let newErr = bld.appendInst2(MIR_OP_OR, TY_MIR_I32, 0, 0, 0 as i64, 0, prevErr, rc);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, errSlot, newErr);

  let rLo = ivLoadPtrOffsetF64(bld, subPtr, 0);
  let rHi = ivLoadPtrOffsetF64(bld, subPtr, 8);
  let curLo = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, loAcc);
  let curHi = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, hiAcc);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, loAcc, ivMin(bld, curLo, rLo));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, hiAcc, ivMax(bld, curHi, rHi));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, iNext);
  bld.setTermJmp(bodyBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(exitBlk);
  let finalLo = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, loAcc);
  let finalHi = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, hiAcc);
  let finalErr = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, errSlot);
  ivStorePtrOffsetF64(bld, outPtr, 0, finalLo);
  ivStorePtrOffsetF64(bld, outPtr, 8, finalHi);
  bld.setTermRet(exitBlk, finalErr); }

  mirLowerFpRounding(mod, wrapFn);
  mirAnalyzeFunc(wrapFn);
  computeFuncCanonicalHash(mod, wrapFn);
  mod.addFunc(wrapFn);
  return wrapFn;
}
