// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 2: Stochastic / Uncertainty Quantification (UQ) Lifting on MIR.
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
// Provides 4 composable lifting modes over typed f64 MirFuncs:
//   - STOCH_MODE_MC_PAR     (0): REG_PAR_FOR antithetic Monte Carlo (mean + variance)
//   - STOCH_MODE_MOMENT     (1): First-order delta-method moment propagation via MIR VJP
//   - STOCH_MODE_REPARAM_AD (2): Pathwise reparameterized gradients (AD x Stochastic)
//   - STOCH_MODE_PBOX       (3): Confidence-box outer enclosure (Interval x Stochastic)
import { alloc } from "@modelscript/std/mem/arena";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  CAST_SITOFP,
  EFF_ALL,
  EFF_STOCHASTIC,
  LINK_EXPORT,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_AND,
  MIR_OP_CALL,
  MIR_OP_CAST,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_LSHR,
  MIR_OP_MUL,
  MIR_OP_SHL,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  MIR_OP_XOR,
  REG_PAR_FOR,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";
import { mirBuildVjpFunc } from "./mir-ad";
import { IV_JOIN_SPLIT, mirBuildIntervalFunc } from "./mir-interval-lift";

export const STOCH_MODE_MC_PAR: i32 = 0;
export const STOCH_MODE_MOMENT: i32 = 1;
export const STOCH_MODE_REPARAM_AD: i32 = 2;
export const STOCH_MODE_PBOX: i32 = 3;

const STOCH_EFF: i32 = EFF_ALL | EFF_STOCHASTIC;

function stIntArr(n: i32, initVal: i32): i32* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) arr[i] = initVal;
  return arr; }
}

function stConstF64(bld: MirBuilder, v: f64): i32 {
  return bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(v), 0);
}

function stConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function stFadd(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function stFsub(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function stFmul(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function stFdiv(bld: MirBuilder, a: i32, b: i32): i32 {
  return bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, a, b);
}

function stLoadPtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32): i32 {
  if (byteOff == 0) {
    return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, basePtr);
  }
  let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, addr);
}

function stStorePtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32, v: i32): void {
  if (byteOff == 0) {
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, basePtr, v);
  } else {
    let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, v);
  }
}

function stAllocF64Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_F64, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 8, 0 as i64, 0);
}

function stAllocI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function stLoadF64Slot(bld: MirBuilder, slot: i32): i32 {
  return bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, slot);
}

function stStoreF64Slot(bld: MirBuilder, slot: i32, v: i32): void {
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, slot, v);
}

function stMakeFnSig(mod: MirModule, paramTys: i32*, paramCount: i32, retTy: i32, cc: i32, eff: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < paramCount; i += 1) unsafe { mod.pushTypeExtra(paramTys[i]); }
  return mod.internFnType(retTy, s, paramCount, cc, eff);
}

// Deterministic pure-MIR counter-based hash -> uniform [0, 1).
function stEmitHashUniform(bld: MirBuilder, stateIn: i32, salt: i32): i32 {
  let h = bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, stateIn, stConstI32(bld, salt));
  let s1 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, h, stConstI32(bld, 16));
  h = bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, h, s1);
  h = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, h, stConstI32(bld, 0x45d9f3b));
  let s2 = bld.appendInst2(MIR_OP_LSHR, TY_MIR_I32, 0, 0, 0 as i64, 0, h, stConstI32(bld, 16));
  h = bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, h, s2);
  let masked = bld.appendInst2(MIR_OP_AND, TY_MIR_I32, 0, 0, 0 as i64, 0, h, stConstI32(bld, 0x7fffffff));
  let f = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, masked);
  return stFdiv(bld, f, stConstF64(bld, 2147483648.0));
}

// Erwin-Hall / CLT sum-of-12 uniforms minus 6.0: exact mean = 0, exact variance = 1.
function stEmitCltNormal(bld: MirBuilder, seed: i32, iter: i32, dim: i32): i32 {
  let mix = bld.appendInst2(MIR_OP_MUL, TY_MIR_I32, 0, 0, 0 as i64, 0, iter, stConstI32(bld, 0x9e3779b1));
  let dMix = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, stConstI32(bld, dim + 1), stConstI32(bld, 12));
  let base = bld.appendInst2(MIR_OP_XOR, TY_MIR_I32, 0, 0, 0 as i64, 0, seed, bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, mix, dMix));
  let acc = stConstF64(bld, -6.0);
  for (let m = 0; m < 12; m += 1) {
    let salt = (m + 1) * 0x27d4eb2d;
    let u = stEmitHashUniform(bld, base, salt);
    acc = stFadd(bld, acc, u);
  }
  return acc;
}

// ─── 1. Antithetic Monte Carlo in REG_PAR_FOR ────────────────────────────────
// Signature: (meanPtr: ptr<u8>, stdPtr: ptr<u8>, seed: i32, nPairs: i32, outMeanVarPtr: ptr<u8>) -> i32
export function mirBuildStochMcFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let pCount = primalFn.paramCount;
  let paramTys = stIntArr(5, TY_MIR_PTR_U8);
  unsafe { paramTys[0] = TY_MIR_PTR_U8; }
  unsafe { paramTys[1] = TY_MIR_PTR_U8; }
  unsafe { paramTys[2] = TY_MIR_I32; }
  unsafe { paramTys[3] = TY_MIR_I32; }
  unsafe { paramTys[4] = TY_MIR_PTR_U8; }
  let sig = stMakeFnSig(mod, paramTys, 5, TY_MIR_I32, primalFn.cc, STOCH_EFF);
  let mcFn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_I32, LINK_EXPORT, primalFn.cc, STOCH_EFF);
  let bld = new MirBuilder(mod, mcFn);
  let rootReg = bld.addRegion(REG_SEQ, -1, STOCH_EFF, UNIF_WORKGROUP, 0);
  let parReg = bld.addRegion(REG_PAR_FOR, rootReg, STOCH_EFF, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  // Add all function params contiguously before allocating stack slots!
  let meanPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let stdPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let seed = bld.addFuncParam(TY_MIR_I32);
  let nPairs = bld.addFuncParam(TY_MIR_I32);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let sumSlot = stAllocF64Slot(mod, bld);
  let sumSqSlot = stAllocF64Slot(mod, bld);
  let iSlot = stAllocI32Slot(mod, bld);
  let z0 = stConstF64(bld, 0.0);
  stStoreF64Slot(bld, sumSlot, z0);
  stStoreF64Slot(bld, sumSqSlot, z0);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, stConstI32(bld, 0));

  let hdrBlk = bld.addBlock(parReg);
  let bodyBlk = bld.addBlock(parReg);
  let exitBlk = bld.addBlock(rootReg);

  bld.setTermJmp(entryBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(hdrBlk);
  let iCur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iCur, nPairs);
  bld.setTermBr(hdrBlk, cond, bodyBlk, 0, 0, exitBlk, 0, 0);

  bld.positionAtBlock(bodyBlk);
  let idx = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let posArgs = stIntArr(pCount, 0);
  let negArgs = stIntArr(pCount, 0);
  for (let k = 0; k < pCount; k += 1) {
    let mu = stLoadPtrF64(bld, meanPtr, k * 8);
    let sd = stLoadPtrF64(bld, stdPtr, k * 8);
    let z = stEmitCltNormal(bld, seed, idx, k);
    let dz = stFmul(bld, sd, z);
    unsafe { posArgs[k] = stFadd(bld, mu, dz); }
    unsafe { negArgs[k] = stFsub(bld, mu, dz); }
  }
  let yPos = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, primalFn.id, 0 as i64, 0, posArgs, pCount);
  let yNeg = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, primalFn.id, 0 as i64, 0, negArgs, pCount);
  let curSum = stLoadF64Slot(bld, sumSlot);
  let curSumSq = stLoadF64Slot(bld, sumSqSlot);
  stStoreF64Slot(bld, sumSlot, stFadd(bld, stFadd(bld, curSum, yPos), yNeg));
  stStoreF64Slot(bld, sumSqSlot, stFadd(bld, stFadd(bld, curSumSq, stFmul(bld, yPos, yPos)), stFmul(bld, yNeg, yNeg)));
  let iNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, idx, stConstI32(bld, 1));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, iNext);
  bld.setTermJmp(bodyBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(exitBlk);
  let nTot = bld.appendInst2(MIR_OP_SHL, TY_MIR_I32, 0, 0, 0 as i64, 0, nPairs, stConstI32(bld, 1));
  let nTotF = bld.appendInst1(MIR_OP_CAST, TY_MIR_F64, 0, CAST_SITOFP, 0 as i64, 0, nTot);
  let sTot = stLoadF64Slot(bld, sumSlot);
  let sSqTot = stLoadF64Slot(bld, sumSqSlot);
  let mean = stFdiv(bld, sTot, nTotF);
  let eX2 = stFdiv(bld, sSqTot, nTotF);
  let variance = stFsub(bld, eX2, stFmul(bld, mean, mean));
  stStorePtrF64(bld, outPtr, 0, mean);
  stStorePtrF64(bld, outPtr, 8, variance);
  bld.setTermRet(exitBlk, nTot);

  mirAnalyzeFunc(mcFn);
  computeFuncCanonicalHash(mod, mcFn);
  mod.addFunc(mcFn);
  return mcFn;
}

// ─── 2. First-Order Moment Propagation via MIR VJP ───────────────────────────
// Signature: (meanPtr: ptr<u8>, stdPtr: ptr<u8>, outMeanVarPtr: ptr<u8>) -> void
export function mirBuildStochMomentFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let vjpFn = mirBuildVjpFunc(mod, primalFn, outNamePtr, outNameLen);
  vjpFn.linkage = 0; // internal helper
  let pCount = primalFn.paramCount;
  let paramTys = stIntArr(3, TY_MIR_PTR_U8);
  let sig = stMakeFnSig(mod, paramTys, 3, TY_MIR_VOID, primalFn.cc, STOCH_EFF);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_VOID, LINK_EXPORT, primalFn.cc, STOCH_EFF);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, STOCH_EFF, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(rootReg);

  let meanPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let stdPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let gradSz = (pCount * 8) if pCount > 0 else 8;
  let gradBuf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, gradSz, 0 as i64, 0);
  let args = stIntArr(pCount + 2, 0);
  for (let k = 0; k < pCount; k += 1) {
    unsafe { args[k] = stLoadPtrF64(bld, meanPtr, k * 8); }
  }
  unsafe { args[pCount] = stConstF64(bld, 1.0); }
  unsafe { args[pCount + 1] = gradBuf; }
  let yMean = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, vjpFn.id, 0 as i64, 0, args, pCount + 2);

  let varAcc = stConstF64(bld, 0.0);
  for (let k = 0; k < pCount; k += 1) {
    let gk = stLoadPtrF64(bld, gradBuf, k * 8);
    let sd = stLoadPtrF64(bld, stdPtr, k * 8);
    let term = stFmul(bld, gk, sd);
    varAcc = stFadd(bld, varAcc, stFmul(bld, term, term));
  }
  stStorePtrF64(bld, outPtr, 0, yMean);
  stStorePtrF64(bld, outPtr, 8, varAcc);
  bld.setTermRet(bb, -1);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// ─── 3. Reparameterized Pathwise Stochastic Gradient (AD x Stochastic) ────────
// Signature: (muPtr, stdPtr, epsPtr, outGradMuPtr, outGradStdPtr) -> f64
export function mirBuildStochReparamAdFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let vjpFn = mirBuildVjpFunc(mod, primalFn, outNamePtr, outNameLen);
  vjpFn.linkage = 0; // internal helper
  let pCount = primalFn.paramCount;
  let paramTys = stIntArr(5, TY_MIR_PTR_U8);
  let sig = stMakeFnSig(mod, paramTys, 5, TY_MIR_F64, primalFn.cc, STOCH_EFF);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_F64, LINK_EXPORT, primalFn.cc, STOCH_EFF);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, STOCH_EFF, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(rootReg);

  let muPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let stdPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let epsPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let outGMu = bld.addFuncParam(TY_MIR_PTR_U8);
  let outGStd = bld.addFuncParam(TY_MIR_PTR_U8);

  let epsVals = stIntArr(pCount, 0);
  let args = stIntArr(pCount + 2, 0);
  for (let k = 0; k < pCount; k += 1) {
    let mu = stLoadPtrF64(bld, muPtr, k * 8);
    let sd = stLoadPtrF64(bld, stdPtr, k * 8);
    let ep = stLoadPtrF64(bld, epsPtr, k * 8);
    unsafe { epsVals[k] = ep; }
    unsafe { args[k] = stFadd(bld, mu, stFmul(bld, sd, ep)); }
  }
  unsafe { args[pCount] = stConstF64(bld, 1.0); }
  unsafe { args[pCount + 1] = outGMu; }
  let yVal = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, vjpFn.id, 0 as i64, 0, args, pCount + 2);

  for (let k = 0; k < pCount; k += 1) {
    let dMu = stLoadPtrF64(bld, outGMu, k * 8);
    unsafe { stStorePtrF64(bld, outGStd, k * 8, stFmul(bld, dMu, epsVals[k])); }
  }
  bld.setTermRet(bb, yVal);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// ─── 4. P-Box Confidence-Box Lifting (Interval x Stochastic) ─────────────────
// Signature: (muLoPtr, muHiPtr, stdPtr, kSigma: f64, outPboxPtr) -> i32
export function mirBuildStochPboxFunc(
  mod: MirModule,
  primalFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let ivFn = mirBuildIntervalFunc(mod, primalFn, outNamePtr, outNameLen, IV_JOIN_SPLIT, 8);
  ivFn.linkage = 0; // internal helper
  let pCount = primalFn.paramCount;
  let paramTys = stIntArr(5, TY_MIR_PTR_U8);
  unsafe { paramTys[3] = TY_MIR_F64; }
  let sig = stMakeFnSig(mod, paramTys, 5, TY_MIR_I32, primalFn.cc, STOCH_EFF);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_I32, LINK_EXPORT, primalFn.cc, STOCH_EFF);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, STOCH_EFF, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(rootReg);

  let muLoPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let muHiPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let stdPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let kSigma = bld.addFuncParam(TY_MIR_F64);
  let outPtr = bld.addFuncParam(TY_MIR_PTR_U8);

  let ivArgs = stIntArr(pCount * 2 + 1, 0);
  for (let k = 0; k < pCount; k += 1) {
    let mLo = stLoadPtrF64(bld, muLoPtr, k * 8);
    let mHi = stLoadPtrF64(bld, muHiPtr, k * 8);
    let sd = stLoadPtrF64(bld, stdPtr, k * 8);
    let rad = stFmul(bld, kSigma, sd);
    unsafe { ivArgs[k * 2] = stFsub(bld, mLo, rad); }
    unsafe { ivArgs[k * 2 + 1] = stFadd(bld, mHi, rad); }
  }
  unsafe { ivArgs[pCount * 2] = outPtr; }
  let rc = bld.appendInstN(MIR_OP_CALL, TY_MIR_I32, 0, ivFn.id, 0 as i64, 0, ivArgs, pCount * 2 + 1);
  bld.setTermRet(bb, rc);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

export function mirBuildStochasticFunc(
  mod: MirModule,
  primalFn: MirFunc,
  mode: i32,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  if (mode == STOCH_MODE_MOMENT) return mirBuildStochMomentFunc(mod, primalFn, outNamePtr, outNameLen);
  if (mode == STOCH_MODE_REPARAM_AD) return mirBuildStochReparamAdFunc(mod, primalFn, outNamePtr, outNameLen);
  if (mode == STOCH_MODE_PBOX) return mirBuildStochPboxFunc(mod, primalFn, outNamePtr, outNameLen);
  return mirBuildStochMcFunc(mod, primalFn, outNamePtr, outNameLen);
}
