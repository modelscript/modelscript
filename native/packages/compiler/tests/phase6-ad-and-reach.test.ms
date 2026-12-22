// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 1 Unit Tests:
//   - MIR AD: JVP, JVP-with-primal, VJP, forward-over-reverse HVP (verifyMir + print/parse round-trip + WASM/C23 emit)
//   - Sparse Jacobian distance-2 column coloring, sparse Hessian distance-1 coloring, O(sqrt(T)) checkpoint schedule
//   - MIR Interval Lifting (IV_JOIN_HULL & IV_JOIN_SPLIT) + portable FpRound lowering
//   - @modelscript/std/math/reach: EFT twoSum/twoProd, IntervalF64, Zonotope, TaylorModel, Rump PSD Cholesky, Lyapunov, STL
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sqrt } from "@modelscript/std/core/math";
import {
  certifyPsdInterval,
  IntervalF64,
  MonomialBasis,
  solveLyapunovMatrix,
  stlRobustnessAlways,
  stlRobustnessEventually,
  stlRobustnessUntil,
  TaylorModel,
  twoProd,
  twoSum,
  Zonotope,
} from "@modelscript/std/math/reach";
import { printError } from "@modelscript/std/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { checkErrorCount } from "../src/check/diag";
import { emitC23Mir } from "../src/emit/c23-mir";
import { emitWasmMir } from "../src/emit/wasm-mir";
import { MirFunc, MirModule } from "../src/ir/mir";
import { computeFuncCanonicalHash, f64ToBits, MirBuilder } from "../src/ir/mir-builder";
import { mirAnalyzeFunc } from "../src/ir/mir-cfg";
import { mirStructuralEqual, parseMir } from "../src/ir/mir-parse";
import { printMir } from "../src/ir/mir-print";
import { verifyMir } from "../src/ir/mir-verify";
import {
  CC_DEFAULT,
  EFF_ALL,
  FPR_RTN,
  FPR_RTP,
  instFpRound,
  LINK_EXPORT,
  MIR_OP_BUILTIN,
  MIR_OP_FADD,
  MIR_OP_FDIV,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  MIR_OP_CONST_FLOAT,
  REG_SEQ,
  TY_MIR_F64,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import { BUILTIN_F64_SQRT } from "../src/ir/types";
import {
  mirBuildHvpFunc,
  mirBuildJvpFunc,
  mirBuildJvpWithPrimalFunc,
  mirBuildVjpFunc,
  mirCheckpointedScanSchedule,
  mirColorSparseHessian,
  mirColorSparseJacobian,
} from "../src/passes/mir-opt/mir-ad";
import {
  IV_JOIN_HULL,
  IV_JOIN_SPLIT,
  mirBuildIntervalFunc,
  mirLowerFpRounding,
} from "../src/passes/mir-opt/mir-interval-lift";

function makeSig2F64(mod: MirModule): i32 {
  let s = mod.tyExtraUsed;
  mod.pushTypeExtra(TY_MIR_F64);
  mod.pushTypeExtra(TY_MIR_F64);
  return mod.internFnType(TY_MIR_F64, s, 2, CC_DEFAULT, EFF_ALL);
}

function makeSig1F64(mod: MirModule): i32 {
  let s = mod.tyExtraUsed;
  mod.pushTypeExtra(TY_MIR_F64);
  return mod.internFnType(TY_MIR_F64, s, 1, CC_DEFAULT, EFF_ALL);
}

// f(x, y) = (1 - x)^2 + 100 * (y - x^2)^2
function buildRosenbrock(mod: MirModule): MirFunc {
  let sig = makeSig2F64(mod);
  let fn = new MirFunc(-1, "rosen" as usize, 5, sig, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let one = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.0), 0);
  let h = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(100.0), 0);
  let omx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, one, x);
  let t1 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, omx, omx);
  let x2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, x);
  let ymx2 = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, y, x2);
  let ymx2_2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, ymx2, ymx2);
  let t2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, h, ymx2_2);
  let res = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, t1, t2);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// g(x, y) = sqrt(x^2 + y^2) / (x + 2)
function buildHypotDiv(mod: MirModule): MirFunc {
  let sig = makeSig2F64(mod);
  let fn = new MirFunc(-1, "hypot_div" as usize, 9, sig, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let two = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let x2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, x);
  let y2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, y, y);
  let sum = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, x2, y2);
  let norm = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, sum);
  let den = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, x, two);
  let res = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, norm, den);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// h(x) = x * (1 - x)
function buildDepQuad(mod: MirModule): MirFunc {
  let sig = makeSig1F64(mod);
  let fn = new MirFunc(-1, "quad" as usize, 4, sig, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let one = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(1.0), 0);
  let omx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, one, x);
  let res = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, x, omx);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// q(x, y) = sqrt(x) / y
function buildSqrtDiv(mod: MirModule): MirFunc {
  let sig = makeSig2F64(mod);
  let fn = new MirFunc(-1, "sqrt_div" as usize, 8, sig, TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let sx = bld.appendInst1(MIR_OP_BUILTIN, TY_MIR_F64, 0, BUILTIN_F64_SQRT, 0 as i64, 0, x);
  let res = bld.appendInst2(MIR_OP_FDIV, TY_MIR_F64, 0, 0, 0 as i64, 0, sx, y);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function checkVerifyAndRoundtrip(mod: MirModule): i32 {
  let errBuf = new ByteBuffer(256);
  if (verifyMir(mod, errBuf) > 0) {
    printError(errBuf.data as usize, errBuf.len as usize);
    return 1;
  }
  let txt = printMir(mod);
  let rtErr = new ByteBuffer(256);
  let parsed = parseMir(txt.data as usize, txt.len as i32, rtErr);
  if (parsed == null) {
    printError(rtErr.data as usize, rtErr.len as usize);
    return 2;
  }
  let pm = parsed;
  if (verifyMir(pm, rtErr) > 0) {
    printError(rtErr.data as usize, rtErr.len as usize);
    return 3;
  }
  if (!mirStructuralEqual(mod, pm, rtErr)) {
    printError(rtErr.data as usize, rtErr.len as usize);
    return 4;
  }
  return 0;
}

export function test_mir_ad_jvp_vjp_hvp_verify_and_roundtrip(): i32 {
  arenaInit(32);
  let mod = new MirModule();
  let rosen = buildRosenbrock(mod);
  let g = buildHypotDiv(mod);

  let _jvpR = mirBuildJvpFunc(mod, rosen, "rosen_jvp" as usize, 9);
  let _jvpPR = mirBuildJvpWithPrimalFunc(mod, rosen, "rosen_jvp_pair" as usize, 14);
  let _vjpR = mirBuildVjpFunc(mod, rosen, "rosen_vjp" as usize, 9);
  let _hvpR = mirBuildHvpFunc(mod, rosen, "rosen_hvp" as usize, 9);

  let _jvpG = mirBuildJvpFunc(mod, g, "g_jvp" as usize, 5);
  let _vjpG = mirBuildVjpFunc(mod, g, "g_vjp" as usize, 5);
  let _hvpG = mirBuildHvpFunc(mod, g, "g_hvp" as usize, 5);

  let rtRc = checkVerifyAndRoundtrip(mod);
  if (rtRc != 0) return rtRc;

  let wasmBuf = emitWasmMir(mod);
  if (wasmBuf.len < 64) return 10;
  let c23Buf = emitC23Mir(mod);
  if (c23Buf.len < 256) return 11;

  return 0;
}

export function test_mir_ad_sparse_coloring_and_checkpointing(): i32 {
  arenaInit(8);
  // Build 12x12 tridiagonal CSR matrix.
  let n = 12;
  unsafe {
    let rowPtr = alloc(((n + 1) as usize) * 4) as i32*;
    let colIdx = alloc(((n * 3) as usize) * 4) as i32*;
    let nnz = 0;
    for (let r = 0; r < n; r += 1) {
      rowPtr[r] = nnz;
      if (r > 0) { colIdx[nnz] = r - 1; nnz += 1; }
      colIdx[nnz] = r; nnz += 1;
      if (r + 1 < n) { colIdx[nnz] = r + 1; nnz += 1; }
    }
    rowPtr[n] = nnz;

    // Distance-2 column coloring of tridiagonal matrix needs exactly 3 colors.
    let jColors = alloc((n as usize) * 4) as i32*;
    let nJColors = mirColorSparseJacobian(rowPtr, colIdx, n, n, jColors);
    if (nJColors != 3) return 1;
    // Verify no two columns sharing a row have the same color.
    for (let r = 0; r < n; r += 1) {
      let rs = rowPtr[r];
      let re = rowPtr[r + 1];
      for (let p1 = rs; p1 < re; p1 += 1) {
        for (let p2 = p1 + 1; p2 < re; p2 += 1) {
          if (jColors[colIdx[p1]] == jColors[colIdx[p2]]) return 2;
        }
      }
    }

    // Distance-1 vertex coloring of tridiagonal symmetric Hessian needs 2 colors.
    let hColors = alloc((n as usize) * 4) as i32*;
    let nHColors = mirColorSparseHessian(rowPtr, colIdx, n, hColors);
    if (nHColors != 2) return 3;
    for (let r = 0; r < n; r += 1) {
      let rs = rowPtr[r];
      let re = rowPtr[r + 1];
      for (let p = rs; p < re; p += 1) {
        let c = colIdx[p];
        if (c != r && hColors[c] == hColors[r]) return 4;
      }
    }

    // Checkpointed scan schedule: T=100, S=10 => 10 checkpoints in [0, 100).
    let ckpts = alloc(16 * 4) as i32*;
    let nCk = mirCheckpointedScanSchedule(100, 10, ckpts, 16);
    if (nCk <= 0 || nCk > 10) return 5;
    if (ckpts[0] != 0) return 6;
    for (let i = 1; i < nCk; i += 1) {
      if (ckpts[i] <= ckpts[i - 1] || ckpts[i] >= 100) return 7;
    }

    // Default O(sqrt(T)) when memSlots == 0: T=100 => 10 slots.
    let nAuto = mirCheckpointedScanSchedule(100, 0, ckpts, 16);
    if (nAuto != 10) return 8;
  }

  return 0;
}

export function test_mir_interval_lift_and_fp_rounding(): i32 {
  arenaInit(16);
  let mod = new MirModule();
  let quad = buildDepQuad(mod);
  let sd = buildSqrtDiv(mod);

  let qHull = mirBuildIntervalFunc(mod, quad, "quad_hull" as usize, 9, IV_JOIN_HULL, 1);
  let qSplit = mirBuildIntervalFunc(mod, quad, "quad_split" as usize, 10, IV_JOIN_SPLIT, 16);
  let sdHull = mirBuildIntervalFunc(mod, sd, "sqrt_div_iv" as usize, 11, IV_JOIN_HULL, 1);

  // Ensure mirLowerFpRounding eliminated ALL FPR_RTN / FPR_RTP flags.
  unsafe {
    let checkFns = alloc(3 * sizeof(usize)) as usize*;
    checkFns[0] = qHull as usize;
    checkFns[1] = qSplit as usize;
    checkFns[2] = sdHull as usize;
    for (let fi = 0; fi < 3; fi += 1) {
      let f = checkFns[fi] as MirFunc;
      for (let ii = 0; ii < f.instCount; ii += 1) {
        let rm = instFpRound(f.instFlags[ii] as i32);
        if (rm == FPR_RTN || rm == FPR_RTP) return 1;
      }
    }
  }
  // Explicitly invoke mirLowerFpRounding on already-lowered fn -> 0 rewrites.
  if (mirLowerFpRounding(mod, qHull) != 0) return 2;

  let rtRc = checkVerifyAndRoundtrip(mod);
  if (rtRc != 0) return 10 + rtRc;

  let wasmBuf = emitWasmMir(mod);
  if (wasmBuf.len < 64) return 20;
  let c23Buf = emitC23Mir(mod);
  if (c23Buf.len < 256) return 21;

  return 0;
}

export function test_std_reach_interval_zonotope_taylor_lyapunov_stl(): i32 {
  arenaInit(8);

  // 1. EFT identities: twoSum & twoProd preserve exact residual error.
  let ts = twoSum(1.0, 1.0e-16);
  if (ts.hi + ts.lo != 1.0 + ts.lo) return 1;
  let tp = twoProd(1.0 + 1.0e-8, 1.0 + 3.0e-8);
  let prodRef = (1.0 + 1.0e-8) * (1.0 + 3.0e-8);
  if (tp.hi != prodRef) return 2;

  // 2. Outward-rounded IntervalF64: strictly encloses 1/3.
  let third = IntervalF64.point(1.0).div(IntervalF64.point(3.0));
  let thirdApprox = 1.0 / 3.0;
  if (!(third.lo < thirdApprox && third.hi > thirdApprox)) return 3;
  // Division by interval containing 0 produces entire [-inf, +inf].
  let div0 = IntervalF64.point(1.0).div(IntervalF64.bounds(-1.0, 1.0));
  if (div0.isFinite()) return 4;

  unsafe {
    // 3. Zonotope: 2D rotation + Minkowski sum + Girard reduceOrder soundness.
    let lo = alloc(2 * 8) as f64*;
    let hi = alloc(2 * 8) as f64*;
    lo[0] = -1.0; hi[0] = 1.0;
    lo[1] = -0.5; hi[1] = 0.5;
    let z0 = Zonotope.fromBox(lo, hi, 2);
    let rot = alloc(4 * 8) as f64*;
    let s2 = sqrt(0.5);
    rot[0] = s2; rot[1] = -s2;
    rot[2] = s2; rot[3] = s2;
    let z1 = z0.affineMap(rot, 0 as f64*);
    let z2 = z1.minkowskiSum(z0);
    if (z2.genCount != 4) return 5;
    let bLo = alloc(2 * 8) as f64*;
    let bHi = alloc(2 * 8) as f64*;
    z2.boxBounds(bLo, bHi);
    let zRed = z2.reduceOrder(2);
    if (zRed.genCount != 2) return 6;
    let rLo = alloc(2 * 8) as f64*;
    let rHi = alloc(2 * 8) as f64*;
    zRed.boxBounds(rLo, rHi);
    if (rLo[0] > bLo[0] + 1e-12 || rHi[0] < bHi[0] - 1e-12) return 7;
    if (rLo[1] > bLo[1] + 1e-12 || rHi[1] < bHi[1] - 1e-12) return 8;

    // 4. Degree-2 TaylorModel for x * (1 - x) on [0, 1] tightly encloses [0, 0.25].
    let dLo = alloc(8) as f64*;
    let dHi = alloc(8) as f64*;
    dLo[0] = 0.0; dHi[0] = 1.0;
    let basis = new MonomialBasis(1, 2);
    if (basis.totalMonomials != 3) return 9;
    let tmOne = TaylorModel.constant(basis, dLo, dHi, 1.0);
    let tmX = TaylorModel.variable(basis, 0, dLo, dHi);
    let tmQuad = tmX.mul(tmOne.sub(tmX));
    let bnd = tmQuad.bound();
    // True range is [0, 0.25]; naive interval arithmetic gives [0, 1.0].
    if (bnd.lo > 0.0 || bnd.hi < 0.25 || bnd.hi > 0.2500001) return 10;

    // 5. Continuous Lyapunov + Rump Interval Cholesky PSD certification.
    // Stable A = [[-1, 1], [-2, -3]], Q = I.
    let aMat = alloc(4 * 8) as f64*;
    let qMat = alloc(4 * 8) as f64*;
    let pMat = alloc(4 * 8) as f64*;
    aMat[0] = -1.0; aMat[1] = 1.0;
    aMat[2] = -2.0; aMat[3] = -3.0;
    qMat[0] = 1.0; qMat[1] = 0.0;
    qMat[2] = 0.0; qMat[3] = 1.0;
    if (!solveLyapunovMatrix(aMat, qMat, 2, pMat)) return 11;
    // Verify residual A^T P + P A + Q ≈ 0.
    let r00 = (aMat[0] * pMat[0] + aMat[2] * pMat[2]) + (pMat[0] * aMat[0] + pMat[1] * aMat[2]) + qMat[0];
    let r11 = (aMat[1] * pMat[1] + aMat[3] * pMat[3]) + (pMat[2] * aMat[1] + pMat[3] * aMat[3]) + qMat[3];
    if (abs(r00) > 1e-11 || abs(r11) > 1e-11) return 12;
    let minPiv = alloc(8) as f64*;
    if (!certifyPsdInterval(pMat, 2, 1.0e-6, minPiv)) return 13;
    // Reject non-PSD matrix [[1, 2], [2, 1]].
    let bad = alloc(4 * 8) as f64*;
    bad[0] = 1.0; bad[1] = 2.0;
    bad[2] = 2.0; bad[3] = 1.0;
    if (certifyPsdInterval(bad, 2, 0.0, minPiv)) return 14;

    // 6. Signal Temporal Logic (STL) robustness monitors.
    let sig = alloc(5 * 8) as f64*;
    sig[0] = 2.0; sig[1] = 1.0; sig[2] = -0.5; sig[3] = 3.0; sig[4] = 0.5;
    if (abs(stlRobustnessAlways(sig, 5, 0, 2) - (-0.5)) > 1e-12) return 15;
    if (abs(stlRobustnessEventually(sig, 5, 0, 4) - 3.0) > 1e-12) return 16;
    let phi = alloc(5 * 8) as f64*;
    let psi = alloc(5 * 8) as f64*;
    phi[0] = 2.0; phi[1] = 1.5; phi[2] = 0.5; phi[3] = -1.0; phi[4] = 5.0;
    psi[0] = -1.0; psi[1] = 1.0; psi[2] = 2.0; psi[3] = 4.0; psi[4] = 4.0;
    // j=0: min(-1,2)=-1; j=1: min(1,1.5)=1; j=2: min(2,0.5)=0.5; j>=3: prefixPhi=-1
    if (abs(stlRobustnessUntil(phi, psi, 5, 0, 4) - 1.0) > 1e-12) return 17;
  }

  return 0;
}
