// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 2: First-Class `REG_OPT` Optimization Lowerer on MIR.
// Zero generics; Stage-0 compatible; no Class* pointer arrays.
// Provides:
//   - `OptLpProblem` + `solveOptLp`: exact rational LP solver backed by ExactLraSimplex
//   - `mirLowerOptNlpFunc`: lowers smooth objective MirFunc into verified REG_OPT MIR
//     gradient-descent solver backed by `mirBuildVjpFunc`
//   - `mirBuildOcpDoubleIntegratorObj`: discretized direct-collocation OCP objective builder
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../../ir/mir-builder";
import { mirAnalyzeFunc } from "../../ir/mir-cfg";
import {
  AS_STACK,
  EFF_ALL,
  LINK_EXPORT,
  LINK_INTERNAL,
  MIR_CC_SLT,
  MIR_OP_ADD,
  MIR_OP_CALL,
  MIR_OP_CONST_FLOAT,
  MIR_OP_CONST_INT,
  MIR_OP_FADD,
  MIR_OP_FIELD_ADDR,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_ICMP,
  MIR_OP_LOAD,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_STORE,
  REG_OPT,
  REG_SEQ,
  TY_MIR_BOOL,
  TY_MIR_F64,
  TY_MIR_I32,
  TY_MIR_PTR_U8,
  TY_MIR_VOID,
  UNIF_WORKGROUP,
} from "../../ir/mir-types";
import { EXACT_LRA_SAT, EXACT_MAX_USER_VARS, ExactLraSimplex } from "../../verify/exact-lra";
import { LRA_OP_GE, LRA_OP_LE } from "../../verify/lra";
import { mirBuildVjpFunc } from "./mir-ad";

export const OPT_KIND_LP: i32 = 0;
export const OPT_KIND_NLP: i32 = 1;
export const OPT_KIND_OCP: i32 = 2;

function optIntArr(n: i32, initVal: i32): i32* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 4) as i32*;
  for (let i = 0; i < sz; i += 1) arr[i] = initVal;
  return arr; }
}

function optI64Arr(n: i32): i64* {
  let sz = (n + 1) if n >= 0 else 1;
  unsafe { let arr = alloc((sz as usize) * 8) as i64*;
  for (let i = 0; i < sz; i += 1) arr[i] = 0 as i64;
  return arr; }
}

function optConstF64(bld: MirBuilder, v: f64): i32 {
  return bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(v), 0);
}

function optConstI32(bld: MirBuilder, v: i32): i32 {
  return bld.appendInst0(MIR_OP_CONST_INT, TY_MIR_I32, 0, 0, v as i64, 0);
}

function optLoadPtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32): i32 {
  if (byteOff == 0) return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, basePtr);
  let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
  return bld.appendInst1(MIR_OP_LOAD, TY_MIR_F64, 0, 0, 0 as i64, 0, addr);
}

function optStorePtrF64(bld: MirBuilder, basePtr: i32, byteOff: i32, v: i32): void {
  if (byteOff == 0) {
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, basePtr, v);
  } else {
    let addr = bld.appendInst1(MIR_OP_FIELD_ADDR, TY_MIR_PTR_U8, 0, byteOff, 0 as i64, 0, basePtr);
    bld.appendInst2(MIR_OP_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, addr, v);
  }
}

function optAllocF64Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_F64, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 8, 0 as i64, 0);
}

function optAllocI32Slot(mod: MirModule, bld: MirBuilder): i32 {
  let ptrTy = mod.internPtrType(TY_MIR_I32, AS_STACK);
  return bld.appendInst0(MIR_OP_STACK_SLOT, ptrTy, 0, 4, 0 as i64, 0);
}

function optMakeFnSig(mod: MirModule, paramTys: i32*, paramCount: i32, retTy: i32, cc: i32, eff: i32): i32 {
  let s = mod.tyExtraUsed;
  for (let i = 0; i < paramCount; i += 1) unsafe { mod.pushTypeExtra(paramTys[i]); }
  return mod.internFnType(retTy, s, paramCount, cc, eff);
}

// ─── 1. Exact Rational LP Solver via ExactLraSimplex ─────────────────────────

export class OptLpProblem {
  nVars: i32;
  nIneq: i32;
  maxIneq: i32;
  c: i64*;         // objective coefficients: minimize c^T x
  aMat: i64*;      // nIneq * nVars row-major (A x <= b)
  bVec: i64*;      // nIneq
  lo: i64*;        // lower bounds
  hi: i64*;        // upper bounds

  constructor(nVars: i32, maxIneq: i32) {
    this.nVars = nVars if nVars <= EXACT_MAX_USER_VARS else EXACT_MAX_USER_VARS;
    this.nIneq = 0;
    this.maxIneq = maxIneq if maxIneq > 0 else 1;
    this.c = optI64Arr(this.nVars);
    this.aMat = optI64Arr(this.nVars * this.maxIneq);
    this.bVec = optI64Arr(this.maxIneq);
    this.lo = optI64Arr(this.nVars);
    this.hi = optI64Arr(this.nVars);
    for (let i = 0; i < this.nVars; i += 1) {
      unsafe { this.lo[i] = 0 as i64; }
      unsafe { this.hi[i] = 1000 as i64; }
    }
  }

  setObj(varIdx: i32, coeff: i64): void {
    if (varIdx >= 0 && varIdx < this.nVars) unsafe { this.c[varIdx] = coeff; }
  }

  setBounds(varIdx: i32, loVal: i64, hiVal: i64): void {
    if (varIdx >= 0 && varIdx < this.nVars) {
      unsafe { this.lo[varIdx] = loVal; }
      unsafe { this.hi[varIdx] = hiVal; }
    }
  }

  addIneqLe(rowCoeffs: i64*, rhs: i64): i32 {
    if (this.nIneq >= this.maxIneq) return -1;
    let r = this.nIneq;
    for (let v = 0; v < this.nVars; v += 1) {
      unsafe { this.aMat[r * this.nVars + v] = rowCoeffs[v]; }
    }
    unsafe { this.bVec[r] = rhs; }
    this.nIneq = r + 1;
    return r;
  }
}

function buildAndCheckLp(prob: OptLpProblem, scale: i64, hasObjBound: bool, objBound: i64, outSol: f64*): bool {
  let tab = new ExactLraSimplex();
  unsafe { let names = alloc((prob.nVars as usize) * sizeof(usize)) as usize*;
  let single = optI64Arr(prob.nVars);
  for (let v = 0; v < prob.nVars; v += 1) {
    let nm: String = "x";
    if (v == 1) nm = "y";
    else if (v == 2) nm = "z";
    else if (v == 3) nm = "w";
    else if (v >= 4) nm = "v";
    let vId = tab.internVar(nm);
    if (vId != v) {
      // Ensure distinct variable slot even for v >= 5
      tab.userCount = v + 1;
    }
    let _ignore = names;
    for (let j = 0; j < prob.nVars; j += 1) single[j] = 0 as i64;
    single[v] = 1 as i64;
    if (!tab.addConstraintInt(single, prob.nVars, LRA_OP_GE, prob.lo[v] * scale)) return false;
    if (!tab.addConstraintInt(single, prob.nVars, LRA_OP_LE, prob.hi[v] * scale)) return false;
  } }
  let row = optI64Arr(prob.nVars);
  for (let r = 0; r < prob.nIneq; r += 1) {
    for (let v = 0; v < prob.nVars; v += 1) unsafe { row[v] = prob.aMat[r * prob.nVars + v]; }
    unsafe { if (!tab.addConstraintInt(row, prob.nVars, LRA_OP_LE, prob.bVec[r] * scale)) return false; }
  }
  if (hasObjBound) {
    if (!tab.addConstraintInt(prob.c, prob.nVars, LRA_OP_LE, objBound)) return false;
  }
  if (tab.check(512) != EXACT_LRA_SAT) return false;
  if ((outSol as usize) != 0) {
    let sF = scale as f64;
    for (let v = 0; v < prob.nVars; v += 1) {
      unsafe { let rd = tab.valRD[v];
      let val = ((tab.valRN[v] as f64) / ((rd if rd != (0 as i64) else (1 as i64)) as f64)) / sF;
      outSol[v] = val; }
    }
  }
  return true;
}

// Solves exact rational LP via ExactLraSimplex + binary search on objective bound.
// Returns true iff feasible & optimal solution found.
export function solveOptLp(prob: OptLpProblem, outX: f64*, outObj: f64*): bool {
  let n = prob.nVars;
  if (n <= 0) return false;
  let scale: i64 = 1024 as i64;

  // Baseline feasibility check.
  if (!buildAndCheckLp(prob, scale, false, 0 as i64, outX)) return false;

  // Compute safe rational objective bounds from variable box [lo, hi].
  let objLo: i64 = 0 as i64;
  let objHi: i64 = 0 as i64;
  for (let v = 0; v < n; v += 1) {
    unsafe { let cv = prob.c[v];
    if (cv > (0 as i64)) {
      objLo += cv * prob.lo[v] * scale;
      objHi += cv * prob.hi[v] * scale;
    } else if (cv < (0 as i64)) {
      objLo += cv * prob.hi[v] * scale;
      objHi += cv * prob.lo[v] * scale;
    } }
  }

  unsafe { let bestX = alloc((n as usize) * 8) as f64*;
  for (let v = 0; v < n; v += 1) bestX[v] = outX[v];

  let lo = objLo;
  let hi = objHi;
  let iters = 0;
  while (lo < hi && iters < 40) {
    iters += 1;
    let mid = lo + ((hi - lo) / (2 as i64));
    if (buildAndCheckLp(prob, scale, true, mid, outX)) {
      for (let v = 0; v < n; v += 1) bestX[v] = outX[v];
      hi = mid;
    } else {
      lo = mid + (1 as i64);
    }
  }

  let objVal = 0.0;
  for (let v = 0; v < n; v += 1) {
    outX[v] = bestX[v];
    objVal += (prob.c[v] as f64) * bestX[v];
  }
  if ((outObj as usize) != 0) outObj[0] = objVal; }
  return true;
}

// ─── 2. Smooth NLP Lowering to REG_OPT MIR (via MIR VJP) ─────────────────────
// Signature: (xInOutPtr: ptr<u8>, stepSize: f64, maxIters: i32) -> f64
// Runs `maxIters` iterations of exact reverse-mode gradient descent on `objFn`,
// updating `xInOutPtr[0..N-1]` in-place and returning final objective value.
export function mirLowerOptNlpFunc(
  mod: MirModule,
  objFn: MirFunc,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let vjpFn = mirBuildVjpFunc(mod, objFn, outNamePtr, outNameLen);
  vjpFn.linkage = LINK_INTERNAL;
  let nVars = objFn.paramCount;

  let paramTys = optIntArr(3, TY_MIR_F64);
  unsafe { paramTys[0] = TY_MIR_PTR_U8; }
  unsafe { paramTys[1] = TY_MIR_F64; }
  unsafe { paramTys[2] = TY_MIR_I32; }
  let sig = optMakeFnSig(mod, paramTys, 3, TY_MIR_F64, objFn.cc, EFF_ALL);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_F64, LINK_EXPORT, objFn.cc, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let optReg = bld.addRegion(REG_OPT, rootReg, EFF_ALL, UNIF_WORKGROUP, 0);
  let entryBlk = bld.addBlock(rootReg);

  // Add all params contiguously before allocating stack slots!
  let xPtr = bld.addFuncParam(TY_MIR_PTR_U8);
  let stepSize = bld.addFuncParam(TY_MIR_F64);
  let maxIters = bld.addFuncParam(TY_MIR_I32);

  let gradSz = (nVars * 8) if nVars > 0 else 8;
  let gradBuf = bld.appendInst0(MIR_OP_STACK_SLOT, TY_MIR_PTR_U8, 0, gradSz, 0 as i64, 0);
  let iSlot = optAllocI32Slot(mod, bld);
  let objSlot = optAllocF64Slot(mod, bld);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, optConstI32(bld, 0));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, objSlot, optConstF64(bld, 0.0));

  let hdrBlk = bld.addBlock(optReg);
  let bodyBlk = bld.addBlock(optReg);
  let exitBlk = bld.addBlock(rootReg);

  bld.setTermJmp(entryBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(hdrBlk);
  let iCur = bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot);
  let cond = bld.appendInst2(MIR_OP_ICMP, TY_MIR_BOOL, 0, MIR_CC_SLT, 0 as i64, 0, iCur, maxIters);
  bld.setTermBr(hdrBlk, cond, bodyBlk, 0, 0, exitBlk, 0, 0);

  bld.positionAtBlock(bodyBlk);
  let args = optIntArr(nVars + 2, 0);
  for (let k = 0; k < nVars; k += 1) {
    unsafe { args[k] = optLoadPtrF64(bld, xPtr, k * 8); }
  }
  unsafe { args[nVars] = optConstF64(bld, 1.0); }
  unsafe { args[nVars + 1] = gradBuf; }
  let curObj = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, vjpFn.id, 0 as i64, 0, args, nVars + 2);
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, objSlot, curObj);

  for (let k = 0; k < nVars; k += 1) {
    let xk = optLoadPtrF64(bld, xPtr, k * 8);
    let gk = optLoadPtrF64(bld, gradBuf, k * 8);
    let upd = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, xk, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, stepSize, gk));
    optStorePtrF64(bld, xPtr, k * 8, upd);
  }

  let iNext = bld.appendInst2(MIR_OP_ADD, TY_MIR_I32, 0, 0, 0 as i64, 0, bld.appendInst1(MIR_OP_STACK_LOAD, TY_MIR_I32, 0, 0, 0 as i64, 0, iSlot), optConstI32(bld, 1));
  bld.appendInst2(MIR_OP_STACK_STORE, TY_MIR_VOID, 0, 0, 0 as i64, 0, iSlot, iNext);
  bld.setTermJmp(bodyBlk, hdrBlk, 0, 0);

  bld.positionAtBlock(exitBlk);
  let fArgs = optIntArr(nVars, 0);
  for (let k = 0; k < nVars; k += 1) unsafe { fArgs[k] = optLoadPtrF64(bld, xPtr, k * 8); }
  let finalObj = bld.appendInstN(MIR_OP_CALL, TY_MIR_F64, 0, objFn.id, 0 as i64, 0, fArgs, nVars);
  bld.setTermRet(exitBlk, finalObj);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// ─── 3. Direct-Collocation OCP Double-Integrator Objective Builder ───────────
// Minimizes sum(u_k^2) + penalty * ((p_T - 1)^2 + v_T^2) over `horizon` steps of dt.
export function mirBuildOcpDoubleIntegratorObj(
  mod: MirModule,
  horizon: i32,
  dt: f64,
  terminalPenalty: f64,
  outNamePtr: usize,
  outNameLen: i32
): MirFunc {
  let m = horizon if horizon > 0 else 1;
  let paramTys = optIntArr(m, TY_MIR_F64);
  let sig = optMakeFnSig(mod, paramTys, m, TY_MIR_F64, 0, EFF_ALL);
  let fn = new MirFunc(-1, outNamePtr, outNameLen, sig, TY_MIR_F64, LINK_INTERNAL, 0, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let rootReg = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(rootReg);

  let uVals = optIntArr(m, 0);
  for (let k = 0; k < m; k += 1) unsafe { uVals[k] = bld.addFuncParam(TY_MIR_F64); }

  let p = optConstF64(bld, 0.0);
  let v = optConstF64(bld, 0.0);
  let cost = optConstF64(bld, 0.0);
  let dtV = optConstF64(bld, dt);
  let halfDtSq = optConstF64(bld, 0.5 * dt * dt);

  for (let k = 0; k < m; k += 1) {
    unsafe { let uk = uVals[k];
    let pNext = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, p, bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, v, dtV), bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, halfDtSq, uk)));
    let vNext = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, v, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dtV, uk));
    cost = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, cost, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, uk, uk));
    p = pNext;
    v = vNext; }
  }

  let pErr = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, p, optConstF64(bld, 1.0));
  let termCost = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, optConstF64(bld, terminalPenalty), bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, pErr, pErr), bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, v, v)));
  let total = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, cost, termCost);
  bld.setTermRet(bb, total);

  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}
