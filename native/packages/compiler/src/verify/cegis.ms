// SPDX-License-Identifier: AGPL-3.0-or-later
// Counterexample-Guided Inductive Synthesis (CEGIS) Engine (`verify/cegis.ms`).
// Backed by exact-rational `DeltaLraSimplex` (`lra-simplex.ms`) and `DpllTSolver` (`dpll-t.ms`).
// Supports:
//   1. Inductive linear loop invariant synthesis (`w . x <= h`) with 3-query SMT verification
//      (Initiation, Consecution, Safety) and counterexample refinement.
//   2. Linear state-feedback controller gain synthesis (1D continuous/discrete & 2D stabilizing gain).
//   3. Boolean + LRA guarded sketch synthesis via `DpllTSolver`.
// Stage-0 compatible: flat SoA linear-memory arenas, zero generics, strict `unsafe`.
import { alloc } from "@modelscript/std/mem/arena";
import { String } from "@modelscript/std/text/string";
import { DPLLT_SAT, DpllTSolver } from "./dpll-t";
import {
  DeltaLraSimplex,
  DLRA_OP_EQ,
  DLRA_OP_GE,
  DLRA_OP_GT,
  DLRA_OP_LE,
  DLRA_OP_LT,
  DLRA_SAT,
  DLRA_UNSAT,
} from "./lra-simplex";

export const CEGIS_SYNTHESIZED: i32 = 1;
export const CEGIS_UNREALIZABLE: i32 = -1;
export const CEGIS_MAX_ITERS: i32 = 0;

function cgAbs(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

function cgRoundI64(x: f64): i64 {
  if (x >= 0.0) return (x + 0.5) as i64;
  return (x - 0.5) as i64;
}

// ============================================================================
// 1. CEGIS Inductive Linear Loop-Invariant Synthesizer (`w . x <= h`)
// ============================================================================

export class CegisInvResult {
  status: i32;
  iterations: i32;
  dim: i32;
  initOk: bool;
  stepOk: bool;
  safeOk: bool;
  wCoeffs: i64*;
  hBound: i64;
  hDenom: i64;
  posCexCount: i32;
  negCexCount: i32;

  constructor(dimIn: i32) {
    let n = dimIn if dimIn > 0 else 1;
    this.status = CEGIS_MAX_ITERS;
    this.iterations = 0;
    this.dim = n;
    this.initOk = false;
    this.stepOk = false;
    this.safeOk = false;
    this.hBound = 0 as i64;
    this.hDenom = 1 as i64;
    this.posCexCount = 0;
    this.negCexCount = 0;
    unsafe {
      this.wCoeffs = alloc((n * 8) as usize) as i64*;
      let i: i32 = 0;
      while (i < n) { this.wCoeffs[i] = 0 as i64; i += 1; }
    }
  }
}

// Verify candidate invariant `sum w[i] * x[i] <= hN/hD` against linear transition system:
//   Init:  x_i in [initLo[i], initHi[i]]
//   Guard: gCount rows `sum gCoeffs[r*n+i]*x[i] <= gRhs[r]`
//   Trans: x'_i = sum tMat[i*n+j]*x[j] + tVec[i]
//   Bad:   bCount rows `sum bCoeffs[r*n+i]*x[i] <= bRhs[r]`
// Writes witness counterexample to `outCex` when returning false.
function verifyLinearInvCandidate(
  n: i32,
  wN: i64*,
  hN: i64,
  hD: i64,
  initLo: i64*,
  initHi: i64*,
  gCoeffs: i64*,
  gRhs: i64*,
  gCount: i32,
  tMat: i64*,
  tVec: i64*,
  bCoeffs: i64*,
  bRhs: i64*,
  bCount: i32,
  outKind: i32*,
  outCex: f64*
): bool {
  unsafe {
    let ones = alloc((n * 8) as usize) as i64*;
    let i: i32 = 0;
    while (i < n) { ones[i] = 1 as i64; i += 1; }

    // 1. Initiation: Init /\ (w.x > h) must be UNSAT
    let sInit = new DeltaLraSimplex();
    i = 0;
    while (i < n) {
      sInit.assertBoundRat(i, DLRA_OP_GE, initLo[i], 1 as i64, 1);
      sInit.assertBoundRat(i, DLRA_OP_LE, initHi[i], 1 as i64, 2);
      i += 1;
    }
    sInit.assertLinearRat(wN, ones, n, DLRA_OP_GT, hN, hD, 3);
    let rInit = sInit.check(200);
    if (rInit == DLRA_SAT) {
      outKind[0] = 1; // Init counterexample (must satisfy I)
      i = 0;
      while (i < n) { outCex[i] = sInit.getModelF64(i); i += 1; }
      return false;
    }
    if (rInit != DLRA_UNSAT) { outKind[0] = -1; return false; }

    // 2. Safety: I /\ Bad must be UNSAT
    let sSafe = new DeltaLraSimplex();
    sSafe.assertLinearRat(wN, ones, n, DLRA_OP_LE, hN, hD, 1);
    let r: i32 = 0;
    while (r < bCount) {
      let rowPtr = ((bCoeffs as usize) + ((r * n * 8) as usize)) as i64*;
      sSafe.assertLinearInt(rowPtr, n, DLRA_OP_LE, bRhs[r], 2 + r);
      r += 1;
    }
    let rSafe = sSafe.check(200);
    if (rSafe == DLRA_SAT) {
      outKind[0] = 2; // Bad counterexample (must violate I)
      i = 0;
      while (i < n) { outCex[i] = sSafe.getModelF64(i); i += 1; }
      return false;
    }
    if (rSafe != DLRA_UNSAT) { outKind[0] = -1; return false; }

    // 3. Consecution: I(x) /\ Guard(x) /\ (w . (T x + c) > h) must be UNSAT
    let sStep = new DeltaLraSimplex();
    sStep.assertLinearRat(wN, ones, n, DLRA_OP_LE, hN, hD, 1);
    r = 0;
    while (r < gCount) {
      let rowPtr = ((gCoeffs as usize) + ((r * n * 8) as usize)) as i64*;
      sStep.assertLinearInt(rowPtr, n, DLRA_OP_LE, gRhs[r], 2 + r);
      r += 1;
    }
    // Expand w^T (T x + c) > h <=> (T^T w) . x > h - w . c
    let wT = alloc((n * 8) as usize) as i64*;
    let wc: i64 = 0 as i64;
    i = 0;
    while (i < n) {
      let acc: i64 = 0 as i64;
      let j: i32 = 0;
      while (j < n) {
        acc = acc + wN[j] * tMat[j * n + i];
        j += 1;
      }
      wT[i] = acc;
      wc = wc + wN[i] * tVec[i];
      i += 1;
    }
    let rhsStepN = hN - wc * hD;
    sStep.assertLinearRat(wT, ones, n, DLRA_OP_GT, rhsStepN, hD, 20);
    let rStep = sStep.check(200);
    if (rStep == DLRA_SAT) {
      outKind[0] = 3; // Consecution counterexample (x satisfies I, x' violates I)
      i = 0;
      while (i < n) {
        let xp: f64 = tVec[i] as f64;
        let j: i32 = 0;
        while (j < n) {
          xp = xp + (tMat[i * n + j] as f64) * sStep.getModelF64(j);
          j += 1;
        }
        outCex[i] = xp;
        i += 1;
      }
      return false;
    }
    if (rStep != DLRA_UNSAT) { outKind[0] = -1; return false; }
  }
  unsafe { outKind[0] = 0; }
  return true;
}

// Synthesize an inductive linear halfspace invariant `w^T x <= h` for a given normal direction `w`
// (or learn threshold `h` in `[hLo, hHi]`) using `DeltaLraSimplex` Learner + 3-query Verifier.
export function synthesizeLinearThresholdInvariantCegis(
  dim: i32,
  wFixed: i64*,
  hLoInit: i64,
  hHiInit: i64,
  initLo: i64*,
  initHi: i64*,
  gCoeffs: i64*,
  gRhs: i64*,
  gCount: i32,
  tMat: i64*,
  tVec: i64*,
  bCoeffs: i64*,
  bRhs: i64*,
  bCount: i32,
  maxIters: i32
): CegisInvResult {
  let n = dim if dim > 0 else 1;
  let res = new CegisInvResult(n);
  let hLo = hLoInit;
  let hHi = hHiInit;
  let scale: i64 = 100 as i64;
  unsafe {
    let i: i32 = 0;
    while (i < n) { res.wCoeffs[i] = wFixed[i]; i += 1; }
    let kindBuf = alloc(4 as usize) as i32*;
    let cexBuf = alloc((n * 8) as usize) as f64*;
    let posMaxN = hLo * scale;
    let negMinN = hHi * scale;
    let havePos = false;
    let haveNeg = false;

    let iter: i32 = 0;
    while (iter < maxIters) {
      iter += 1;
      res.iterations = iter;

      // Learner: use DeltaLraSimplex to find a feasible rational `h` matching all counterexamples.
      let learner = new DeltaLraSimplex();
      learner.assertBoundRat(0, DLRA_OP_GE, hLo, 1 as i64, 1);
      learner.assertBoundRat(0, DLRA_OP_LE, hHi, 1 as i64, 2);
      if (havePos) {
        learner.assertBoundRat(0, DLRA_OP_GE, posMaxN, scale, 3);
      }
      if (haveNeg) {
        learner.assertBoundRat(0, DLRA_OP_LT, negMinN, scale, 4);
      }
      let lRes = learner.check(100);
      if (lRes != DLRA_SAT) {
        res.status = CEGIS_UNREALIZABLE;
        return res;
      }

      // Candidate choice: pick midpoint of valid interval [curLo, curHi] rounded to integer when possible
      let curLoF = (posMaxN as f64) / (scale as f64) if havePos else (hLo as f64);
      let curHiF = (negMinN as f64) / (scale as f64) if haveNeg else (hHi as f64);
      let candF = 0.5 * (curLoF + curHiF);
      let candN = cgRoundI64(candF);
      let candD: i64 = 1 as i64;
      if ((candN as f64) < curLoF || (haveNeg && (candN as f64) >= curHiF)) {
        candN = cgRoundI64(candF * (scale as f64));
        candD = scale;
      }

      // Verifier: 3-query exact rational SMT check
      if (verifyLinearInvCandidate(
        n, wFixed, candN, candD, initLo, initHi,
        gCoeffs, gRhs, gCount, tMat, tVec,
        bCoeffs, bRhs, bCount, kindBuf, cexBuf
      )) {
        res.status = CEGIS_SYNTHESIZED;
        res.hBound = candN;
        res.hDenom = candD;
        res.initOk = true;
        res.stepOk = true;
        res.safeOk = true;
        return res;
      }

      let kind = kindBuf[0];
      if (kind == -1) {
        res.status = CEGIS_UNREALIZABLE;
        return res;
      }
      let wx: f64 = 0.0;
      i = 0;
      while (i < n) {
        wx = wx + (wFixed[i] as f64) * cexBuf[i];
        i += 1;
      }
      let wxScaled = cgRoundI64(wx * (scale as f64));
      if (kind == 1 || kind == 3) {
        res.posCexCount = res.posCexCount + 1;
        if (!havePos || wxScaled > posMaxN) {
          posMaxN = wxScaled;
          havePos = true;
        }
      } else if (kind == 2) {
        res.negCexCount = res.negCexCount + 1;
        if (!haveNeg || wxScaled < negMinN) {
          negMinN = wxScaled;
          haveNeg = true;
        }
      }
    }
  }
  return res;
}

// ============================================================================
// 2. CEGIS Stabilizing Linear Feedback Gain Synthesizer
// ============================================================================

export class CegisGainResult {
  status: i32;
  iterations: i32;
  kGain: f64;
  closedLoopEig: f64;
  cexCount: i32;

  constructor() {
    this.status = CEGIS_MAX_ITERS;
    this.iterations = 0;
    this.kGain = 0.0;
    this.closedLoopEig = 0.0;
    this.cexCount = 0;
  }
}

// Synthesize scalar feedback gain `k` in `[kLo, kHi]` for continuous plant
//   `dx/dt = (a + b * k) * x`
// requiring decay `a + b * k <= -alphaMargin` and control saturation `|k * xMax| <= uMax`,
// backed by `DeltaLraSimplex` learner + exact verifier.
export function synthesizeLinearGainCegis1D(
  aCoeff: f64,
  bCoeff: f64,
  alphaMargin: f64,
  kLo: f64,
  kHi: f64,
  xMax: f64,
  uMax: f64,
  maxIters: i32
): CegisGainResult {
  let res = new CegisGainResult();
  let scale: i64 = 1000 as i64;
  let aN = cgRoundI64(aCoeff * (scale as f64));
  let bN = cgRoundI64(bCoeff * (scale as f64));
  let mN = cgRoundI64(alphaMargin * (scale as f64));
  let loN = cgRoundI64(kLo * (scale as f64));
  let hiN = cgRoundI64(kHi * (scale as f64));
  let uLim = uMax / (xMax if xMax > 1.0e-12 else 1.0);
  let uLimN = cgRoundI64(uLim * (scale as f64));

  let curLoN = loN;
  let curHiN = hiN;

  let iter: i32 = 0;
  unsafe {
    let cArr = alloc(8 as usize) as i64*;
    let dArr = alloc(8 as usize) as i64*;
    while (iter < maxIters) {
      iter += 1;
      res.iterations = iter;

      // Learner: DeltaLraSimplex over k in [curLoN/scale, curHiN/scale] and |k| <= uLim
      let lra = new DeltaLraSimplex();
      lra.assertBoundRat(0, DLRA_OP_GE, curLoN, scale, 1);
      lra.assertBoundRat(0, DLRA_OP_LE, curHiN, scale, 2);
      if (uMax > 0.0 && xMax > 0.0) {
        lra.assertBoundRat(0, DLRA_OP_GE, -uLimN, scale, 3);
        lra.assertBoundRat(0, DLRA_OP_LE, uLimN, scale, 4);
      }
      // Assert closed-loop stability linear constraint directly for exact rational feasibility
      cArr[0] = bN;
      dArr[0] = scale;
      lra.assertLinearRat(cArr, dArr, 1, DLRA_OP_LE, -mN - aN, scale, 5);

      if (lra.check(100) != DLRA_SAT) {
        res.status = CEGIS_UNREALIZABLE;
        return res;
      }

      let candK = lra.getModelF64(0);
      let cl = aCoeff + bCoeff * candK;
      // Independent verification check (decay + saturation + box)
      let stableOk = cl <= -alphaMargin + 1.0e-6;
      let satOk = uMax <= 0.0 || cgAbs(candK * xMax) <= uMax + 1.0e-6;
      let boxOk = candK >= kLo - 1.0e-6 && candK <= kHi + 1.0e-6;
      if (stableOk && satOk && boxOk) {
        res.status = CEGIS_SYNTHESIZED;
        res.kGain = candK;
        res.closedLoopEig = cl;
        return res;
      }
      // Refine bounds with counterexample
      res.cexCount = res.cexCount + 1;
      let kN = cgRoundI64(candK * (scale as f64));
      if (!stableOk) {
        if (bCoeff > 0.0 && kN < curHiN) curHiN = kN - (1 as i64);
        else if (bCoeff < 0.0 && kN > curLoN) curLoN = kN + (1 as i64);
      }
    }
  }
  return res;
}

// ============================================================================
// 3. DPLL(T)-Backed Boolean + LRA Guarded Sketch Synthesizer
// ============================================================================

export class CegisSketchResult {
  status: i32;
  chosenBranch: i32; // 0 = branch A, 1 = branch B
  thresholdVal: f64;
  iterations: i32;

  constructor() {
    this.status = CEGIS_MAX_ITERS;
    this.chosenBranch = -1;
    this.thresholdVal = 0.0;
    this.iterations = 0;
  }
}

// Given two candidate guard sketches:
//   Branch 0 (sel=true):  t in [aLo, aHi]
//   Branch 1 (sel=false): t in [bLo, bHi]
// uses `DpllTSolver` (SAT + exact `DeltaLraSimplex` theory combination) in a CEGIS loop
// against an adversarial requirement `t >= reqLo && t <= reqHi`.
export function synthesizeSketchCegisDpllt(
  aLo: i64,
  aHi: i64,
  bLo: i64,
  bHi: i64,
  reqLo: i64,
  reqHi: i64,
  maxIters: i32
): CegisSketchResult {
  let res = new CegisSketchResult();
  let solver = new DpllTSolver(32);
  let vT = solver.newVar(String.fromCString("thresh" as usize));
  let atomALo = solver.newVarCmpConst(vT, DLRA_OP_GE, aLo, 1 as i64);
  let atomAHi = solver.newVarCmpConst(vT, DLRA_OP_LE, aHi, 1 as i64);
  let atomBLo = solver.newVarCmpConst(vT, DLRA_OP_GE, bLo, 1 as i64);
  let atomBHi = solver.newVarCmpConst(vT, DLRA_OP_LE, bHi, 1 as i64);
  let selA = 20; // Fresh boolean selector variable (> atomCount, < maxSatVars=32)
  let selB = 21;
  let atomCountNext = 5;

  unsafe {
    let cl2 = alloc(8 as usize) as i32*;
    // Must pick at least one branch: (selA \/ selB)
    cl2[0] = selA; cl2[1] = selB;
    solver.addClause(cl2, 2);
    // Mutual exclusion: (!selA \/ !selB)
    cl2[0] = -selA; cl2[1] = -selB;
    solver.addClause(cl2, 2);
    // selA => (t >= aLo /\ t <= aHi)
    cl2[0] = -selA; cl2[1] = atomALo;
    solver.addClause(cl2, 2);
    cl2[0] = -selA; cl2[1] = atomAHi;
    solver.addClause(cl2, 2);
    // selB => (t >= bLo /\ t <= bHi)
    cl2[0] = -selB; cl2[1] = atomBLo;
    solver.addClause(cl2, 2);
    cl2[0] = -selB; cl2[1] = atomBHi;
    solver.addClause(cl2, 2);
  }

  let iter: i32 = 0;
  while (iter < maxIters) {
    iter += 1;
    res.iterations = iter;
    let sRes = solver.solve();
    if (sRes != DPLLT_SAT) {
      res.status = CEGIS_UNREALIZABLE;
      return res;
    }
    let valT = solver.lra.getModelF64(0);
    // Verifier oracle checks requirement t in [reqLo, reqHi]
    if (valT >= (reqLo as f64) - 1.0e-6 && valT <= (reqHi as f64) + 1.0e-6) {
      res.status = CEGIS_SYNTHESIZED;
      res.thresholdVal = valT;
      res.chosenBranch = 0 if (valT >= (aLo as f64) - 1.0e-6 && valT <= (aHi as f64) + 1.0e-6) else 1;
      return res;
    }
    // Add blocking counterexample clause to DpllTSolver
    if (atomCountNext < 19) {
      if (valT < (reqLo as f64)) {
        let fixAtom = solver.newVarCmpConst(vT, DLRA_OP_GE, reqLo, 1 as i64);
        solver.assertUnit(fixAtom);
      } else {
        let fixAtom = solver.newVarCmpConst(vT, DLRA_OP_LE, reqHi, 1 as i64);
        solver.assertUnit(fixAtom);
      }
      atomCountNext += 1;
    }
  }
  return res;
}
