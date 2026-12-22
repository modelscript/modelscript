// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 6 — Round 2 Unit Tests:
//   - @modelscript/std/math/uq: Philox4x32-10, Sobol QMC, Welford/Jansen Sobol,
//     Unscented Transform, Hermite/Legendre PCE + Sudret Sobol, Kushner-Dynkin barrier
//   - MIR Stochastic Lifting (all 4 modes: MC_PAR, MOMENT, REPARAM_AD, PBOX)
//   - REG_SYMBOLIC DAE lowerer (connectPorts, eliminateAliases, causalizeBlt,
//     homotopyInit, mirLowerSymbolicRhs, mirLowerSymbolicRk4Stepper + when/reinit)
//   - REG_OPT lowerer (solveOptLp via ExactLraSimplex, mirLowerOptNlpFunc, OCP objective)
import { abs, sqrt } from "@modelscript/std/core/math";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import {
  kushnerDynkinFailureBound,
  PCE_HERMITE,
  PceSurrogate,
  philox4x32_10,
  philoxBoxMuller,
  PhiloxKey,
  philoxSplit,
  philoxUniformF64,
  sobolSample1D,
  sobolSampleND,
  uqMeanVar,
  uqSobolFirstOrder,
  uqSobolTotalEffect,
  utPropagate,
} from "@modelscript/std/math/uq";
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
  LINK_EXPORT,
  MIR_OP_CONST_FLOAT,
  MIR_OP_FADD,
  MIR_OP_FMUL,
  MIR_OP_FSUB,
  REG_SEQ,
  TY_MIR_F64,
  UNIF_WORKGROUP,
} from "../src/ir/mir-types";
import {
  mirBuildStochasticFunc,
  STOCH_MODE_MC_PAR,
  STOCH_MODE_MOMENT,
  STOCH_MODE_PBOX,
  STOCH_MODE_REPARAM_AD,
} from "../src/passes/mir-opt/mir-stochastic-lift";
import {
  homotopyInit,
  mirLowerSymbolicRhs,
  mirLowerSymbolicRk4Stepper,
  SYM_EXPR_ADD,
  SYM_EXPR_MUL,
  SYM_EXPR_NEG,
  SYM_EXPR_SUB,
  SYM_VAR_ALG,
  SYM_VAR_PARAM,
  SYM_VAR_STATE,
  SymbolicDaeSystem,
} from "../src/passes/mir-opt/mir-symbolic";
import {
  mirBuildOcpDoubleIntegratorObj,
  mirLowerOptNlpFunc,
  OptLpProblem,
  solveOptLp,
} from "../src/passes/mir-opt/mir-opt-region";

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

function makeSig2F64(mod: MirModule): i32 {
  let s = mod.tyExtraUsed;
  mod.pushTypeExtra(TY_MIR_F64);
  mod.pushTypeExtra(TY_MIR_F64);
  return mod.internFnType(TY_MIR_F64, s, 2, CC_DEFAULT, EFF_ALL);
}

// f(x, y) = 2*x + 3*y
function buildLin2(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "lin2" as usize, 4, makeSig2F64(mod), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let c3 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(3.0), 0);
  let t1 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c2, x);
  let t2 = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c3, y);
  let res = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, t1, t2);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

// obj(x, y) = (x - 3)^2 + 2*(y + 1)^2
function buildQuadObj(mod: MirModule): MirFunc {
  let fn = new MirFunc(-1, "quad_obj" as usize, 8, makeSig2F64(mod), TY_MIR_F64, LINK_EXPORT, CC_DEFAULT, EFF_ALL);
  let bld = new MirBuilder(mod, fn);
  let r = bld.addRegion(REG_SEQ, -1, EFF_ALL, UNIF_WORKGROUP, 0);
  let bb = bld.addBlock(r);
  let x = bld.addFuncParam(TY_MIR_F64);
  let y = bld.addFuncParam(TY_MIR_F64);
  let c3 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(3.0), 0);
  let cm1 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(-1.0), 0);
  let c2 = bld.appendInst0(MIR_OP_CONST_FLOAT, TY_MIR_F64, 0, 0, f64ToBits(2.0), 0);
  let dx = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, x, c3);
  let dy = bld.appendInst2(MIR_OP_FSUB, TY_MIR_F64, 0, 0, 0 as i64, 0, y, cm1);
  let tx = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dx, dx);
  let ty = bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, c2, bld.appendInst2(MIR_OP_FMUL, TY_MIR_F64, 0, 0, 0 as i64, 0, dy, dy));
  let res = bld.appendInst2(MIR_OP_FADD, TY_MIR_F64, 0, 0, 0 as i64, 0, tx, ty);
  bld.setTermRet(bb, res);
  mirAnalyzeFunc(fn);
  computeFuncCanonicalHash(mod, fn);
  mod.addFunc(fn);
  return fn;
}

function sqrCallback(x: f64*, y: f64*, _ctx: usize): void {
  unsafe { y[0] = x[0] * x[0]; }
}

function nonlinResCallback(x: f64*, f: f64*, _ctx: usize): void {
  unsafe {
    f[0] = x[0] * x[0] - 4.0;
    f[1] = x[1] - x[0] - 1.0;
  }
}

export function test_std_uq_philox_sobol_ut_pce_pbox(): i32 {
  arenaInit(16);

  // 1. Philox4x32-10 determinism, splitting & Box-Muller
  let k0 = PhiloxKey { k0: 12345u32, k1: 67890u32 };
  let o1 = philox4x32_10(1u32, 2u32, 3u32, 4u32, k0);
  let o2 = philox4x32_10(1u32, 2u32, 3u32, 4u32, k0);
  if (o1.r0 != o2.r0 || o1.r1 != o2.r1) return 1;
  let k1 = philoxSplit(k0, 7u32);
  let o3 = philox4x32_10(1u32, 2u32, 3u32, 4u32, k1);
  if (o3.r0 == o1.r0 && o3.r1 == o1.r1) return 2;
  let u = philoxUniformF64(o1.r0);
  if (!(u > 0.0 && u < 1.0)) return 3;
  unsafe {
    let zPair = alloc(2 * 8) as f64*;
    philoxBoxMuller(o1.r0, o1.r1, zPair);
    if (zPair[0] != zPair[0] || zPair[1] != zPair[1]) return 4;

    // 2. Sobol QMC 1D integral of x^2 over [0, 1] -> 1/3
    let nQmc = 256;
    let qVals = alloc((nQmc as usize) * 8) as f64*;
    for (let i = 0; i < nQmc; i += 1) {
      let x = sobolSample1D(i as u32);
      qVals[i] = x * x;
    }
    let qs = uqMeanVar(qVals, nQmc);
    if (abs(qs.mean - (1.0 / 3.0)) > 0.01) return 5;
    let pt4 = alloc(4 * 8) as f64*;
    sobolSampleND(15u32, 4, pt4);
    for (let d = 0; d < 4; d += 1) {
      if (pt4[d] < 0.0 || pt4[d] >= 1.0) return 6;
    }

    // 3. Jansen Sobol sensitivity indices on y = 2*x1 + x2 (S1 = 4/5 = 0.8, S2 = 1/5 = 0.2)
    let nSob = 200;
    let yA = alloc((nSob as usize) * 8) as f64*;
    let yB = alloc((nSob as usize) * 8) as f64*;
    let yAB0 = alloc((nSob as usize) * 8) as f64*;
    let yAB1 = alloc((nSob as usize) * 8) as f64*;
    let pA = alloc(4 * 8) as f64*;
    for (let i = 0; i < nSob; i += 1) {
      sobolSampleND((i + 1) as u32, 4, pA);
      let a0 = pA[0]; let a1 = pA[1];
      let b0 = pA[2]; let b1 = pA[3];
      yA[i] = 2.0 * a0 + a1;
      yB[i] = 2.0 * b0 + b1;
      yAB0[i] = 2.0 * b0 + a1;
      yAB1[i] = 2.0 * a0 + b1;
    }
    let s1 = uqSobolFirstOrder(yA, yB, yAB0, nSob);
    let sT1 = uqSobolTotalEffect(yA, yAB0, nSob);
    if (abs(s1 - 0.8) > 0.15 || abs(sT1 - 0.8) > 0.15) return 7;

    // 4. Unscented Transform on y = x^2, x ~ N(2, 0.25): E[y] = 4.25, Var[y] = 4.125
    let muX = alloc(8) as f64*;
    let covX = alloc(8) as f64*;
    let muY = alloc(8) as f64*;
    let covY = alloc(8) as f64*;
    muX[0] = 2.0;
    covX[0] = 0.25;
    if (!utPropagate(sqrCallback, 0 as usize, muX, covX, 1, 1, 1.0, 2.0, 0.0, muY, covY)) return 8;
    if (abs(muY[0] - 4.25) > 1e-6 || abs(covY[0] - 4.125) > 1e-6) return 9;

    // 5. Hermite PCE deg 2 on y = 3 + 2*xi0 + xi1^2 = 4 + 2*He1(xi0) + sqrt(2)*He2(xi1)
    // Exact mean = 4.0, variance = 4 + 2 = 6.0, Sudret S1(0) = 4/6, S1(1) = 2/6
    let nFit = 64;
    let samp = alloc(((nFit * 2) as usize) * 8) as f64*;
    let ys = alloc((nFit as usize) * 8) as f64*;
    for (let i = 0; i < nFit; i += 1) {
      let o = philox4x32_10(i as u32, 0u32, 0u32, 0u32, k0);
      let zp = alloc(2 * 8) as f64*;
      philoxBoxMuller(o.r0, o.r1, zp);
      samp[i * 2] = zp[0];
      samp[i * 2 + 1] = zp[1];
      ys[i] = 3.0 + 2.0 * zp[0] + zp[1] * zp[1];
    }
    let pce = new PceSurrogate(2, 2, PCE_HERMITE);
    if (!pce.fit(samp, ys, nFit, 0.0)) return 10;
    if (abs(pce.mean() - 4.0) > 1e-6) return 11;
    if (abs(pce.variance() - 6.0) > 1e-6) return 12;
    if (abs(pce.sobolFirstOrder(0) - (4.0 / 6.0)) > 1e-6) return 13;
    if (abs(pce.sobolTotalOrder(1) - (2.0 / 6.0)) > 1e-6) return 14;
    let testPt = alloc(2 * 8) as f64*;
    testPt[0] = 0.5; testPt[1] = -1.2;
    let expectedPt = 3.0 + 2.0 * 0.5 + 1.44;
    if (abs(pce.eval(testPt) - expectedPt) > 1e-6) return 15;
  }

  // 6. Kushner-Dynkin stochastic barrier bound
  let pFail = kushnerDynkinFailureBound(0.1, 0.02, 5.0, 1.0);
  if (abs(pFail - 0.2) > 1e-12) return 16;

  return 0;
}

export function test_mir_stochastic_lift_all_4_modes(): i32 {
  arenaInit(32);
  let mod = new MirModule();
  let lin = buildLin2(mod);

  let _fMc = mirBuildStochasticFunc(mod, lin, STOCH_MODE_MC_PAR, "lin_mc" as usize, 6);
  let _fMom = mirBuildStochasticFunc(mod, lin, STOCH_MODE_MOMENT, "lin_mom" as usize, 7);
  let _fRep = mirBuildStochasticFunc(mod, lin, STOCH_MODE_REPARAM_AD, "lin_rep" as usize, 7);
  let _fPbox = mirBuildStochasticFunc(mod, lin, STOCH_MODE_PBOX, "lin_pbox" as usize, 8);

  let rc = checkVerifyAndRoundtrip(mod);
  if (rc != 0) return rc;

  let wasmBuf = emitWasmMir(mod);
  if (wasmBuf.len < 64) return 10;
  let c23Buf = emitC23Mir(mod);
  if (c23Buf.len < 256) return 11;
  return 0;
}

export function test_mir_symbolic_dae_connect_blt_homotopy_and_lower(): i32 {
  arenaInit(32);

  // 1. Acausal port connection + alias elimination test
  let sysConn = new SymbolicDaeSystem();
  let v1 = sysConn.addVar(SYM_VAR_ALG, 0.0);
  let i1 = sysConn.addVar(SYM_VAR_ALG, 0.0);
  let v2 = sysConn.addVar(SYM_VAR_ALG, 0.0);
  let i2 = sysConn.addVar(SYM_VAR_ALG, 0.0);
  let p1 = sysConn.addPort(v1, i1);
  let p2 = sysConn.addPort(v2, i2);
  sysConn.connectPorts(p1, p2);
  let genEqs = sysConn.expandConnections();
  if (genEqs != 2) return 1; // v2 = v1, i1 + i2 = 0
  let elim = sysConn.eliminateAliases();
  if (elim != 1) return 2;

  // 2. Homotopy continuation on x^2 - 4 = 0, y - x - 1 = 0 -> (2, 3)
  unsafe {
    let x0 = alloc(2 * 8) as f64*;
    let xSol = alloc(2 * 8) as f64*;
    x0[0] = 1.0; x0[1] = 1.5;
    if (!homotopyInit(x0, 2, nonlinResCallback, 0 as usize, xSol)) return 3;
    if (abs(xSol[0] - 2.0) > 1e-8 || abs(xSol[1] - 3.0) > 1e-8) return 4;
  }

  // 3. Harmonic oscillator + bouncing-ball `when`/`reinit` lowering & round-trip
  let sys = new SymbolicDaeSystem();
  let h = sys.addVar(SYM_VAR_STATE, 1.0);
  let v = sys.addVar(SYM_VAR_STATE, 0.0);
  let g = sys.addVar(SYM_VAR_PARAM, 9.81);
  let e = sys.addVar(SYM_VAR_PARAM, 0.8);
  // der(h) = v
  sys.addEq(sys.addExprDer(h), sys.addExprVar(v));
  // der(v) = -g
  sys.addEq(sys.addExprDer(v), sys.addExprUnary(SYM_EXPR_NEG, sys.addExprVar(g)));
  // when (h <= 0 && v < 0) reinit(v, -e * v)
  let negEv = sys.addExprUnary(SYM_EXPR_NEG, sys.addExprBin(SYM_EXPR_MUL, sys.addExprVar(e), sys.addExprVar(v)));
  sys.addWhenEvent(h, 0.0, -1, v, negEv);
  if (!sys.causalizeBlt()) return 5;
  if (sys.bltBlockCount != 2) return 6;

  let mod = new MirModule();
  let rhsFn = mirLowerSymbolicRhs(mod, sys, "ball_rhs" as usize, 8);
  let _rk4Fn = mirLowerSymbolicRk4Stepper(mod, sys, rhsFn, "ball_rk4" as usize, 8);

  let rc = checkVerifyAndRoundtrip(mod);
  if (rc != 0) return 10 + rc;

  let wasmBuf = emitWasmMir(mod);
  if (wasmBuf.len < 64) return 20;
  let c23Buf = emitC23Mir(mod);
  if (c23Buf.len < 256) return 21;
  return 0;
}

export function test_mir_opt_region_lp_nlp_ocp(): i32 {
  arenaInit(32);

  // 1. Exact Rational LP: min -3x - 2y s.t. x + y <= 4, x <= 3, y <= 2, x >= 0, y >= 0
  // Optimum: x = 3, y = 1, obj = -11
  let lp = new OptLpProblem(2, 4);
  lp.setObj(0, -3 as i64);
  lp.setObj(1, -2 as i64);
  lp.setBounds(0, 0 as i64, 3 as i64);
  lp.setBounds(1, 0 as i64, 2 as i64);
  unsafe {
    let row = alloc(2 * 8) as i64*;
    row[0] = 1 as i64; row[1] = 1 as i64;
    lp.addIneqLe(row, 4 as i64);
    let xOpt = alloc(2 * 8) as f64*;
    let objOut = alloc(8) as f64*;
    if (!solveOptLp(lp, xOpt, objOut)) return 1;
    if (abs(objOut[0] - (-11.0)) > 0.01) return 2;
    if (abs(xOpt[0] - 3.0) > 0.01 || abs(xOpt[1] - 1.0) > 0.01) return 3;
  }

  // 2. Smooth NLP + Double-Integrator OCP lowering in REG_OPT
  let mod = new MirModule();
  let quadObj = buildQuadObj(mod);
  let _nlpSolver = mirLowerOptNlpFunc(mod, quadObj, "quad_solve" as usize, 10);

  let ocpObj = mirBuildOcpDoubleIntegratorObj(mod, 4, 0.25, 10.0, "ocp_obj" as usize, 7);
  let _ocpSolver = mirLowerOptNlpFunc(mod, ocpObj, "ocp_solve" as usize, 9);

  let rc = checkVerifyAndRoundtrip(mod);
  if (rc != 0) return 10 + rc;

  let wasmBuf = emitWasmMir(mod);
  if (wasmBuf.len < 64) return 20;
  let c23Buf = emitC23Mir(mod);
  if (c23Buf.len < 256) return 21;
  return 0;
}
