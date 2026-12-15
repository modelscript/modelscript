// SPDX-License-Identifier: AGPL-3.0-or-later
// CasADi-style Declarative Optimization (`OptiProblem`) & Direct Collocation (`ocpTrapzSolve`)
// built on TensorGraph AD (`tfGrad`), Augmented Lagrangian (`std/sci/nlp`), & L-BFGS (`std/sci/optim`).

import { stdAlloc } from "../alloc/arena";
import { tgAdd, tgConst, tgEvalTape, tgInput, tgMul, tgNew, tgSetOutput, tgSub } from "../tensor/tensor-graph";
import { tfGrad } from "../tensor/transform";
import { almEvalAugGrad, almInit, AlmState, almUpdateDuals, projectBoxF64 } from "./nlp";
import { lbfgsInit, LbfgsState, lbfgsStep } from "./optim";

export struct OptiProblem {
  n: i32;
  objTg: usize;
  eqCap: i32;
  eqCount: i32;
  eqTgs: ptr<i64>;   // array of usize TensorGraph pointers
  ineqCap: i32;
  ineqCount: i32;
  ineqTgs: ptr<i64>; // array of usize TensorGraph pointers
  lb: ptr<f64>;
  ub: ptr<f64>;
}

export fn optiNew(nVars: i32, maxEq: i32, maxIneq: i32): usize {
  let op: usize = stdAlloc(sizeof(OptiProblem));
  let p: OptiProblem = changetype<OptiProblem>(op);
  p.n = nVars;
  p.objTg = 0;
  p.eqCap = maxEq > 0 ? maxEq : 8;
  p.eqCount = 0;
  p.eqTgs = stdAlloc(p.eqCap * 8) as ptr<i64>;
  p.ineqCap = maxIneq > 0 ? maxIneq : 8;
  p.ineqCount = 0;
  p.ineqTgs = stdAlloc(p.ineqCap * 8) as ptr<i64>;
  p.lb = stdAlloc(nVars * 8) as ptr<f64>;
  p.ub = stdAlloc(nVars * 8) as ptr<f64>;
  for (let i: i32 = 0; i < nVars; i += 1) {
    p.lb[i] = -1.0e30;
    p.ub[i] = 1.0e30;
  }
  return op;
}

export fn optiSetBounds(op: usize, idx: i32, lo: f64, hi: f64): void {
  let p: OptiProblem = changetype<OptiProblem>(op);
  if (idx >= 0 && idx < p.n) {
    p.lb[idx] = lo;
    p.ub[idx] = hi;
  }
}

export fn optiMinimize(op: usize, objTg: usize): void {
  changetype<OptiProblem>(op).objTg = objTg;
}

export fn optiSubjectToEq(op: usize, eqTg: usize): i32 {
  let p: OptiProblem = changetype<OptiProblem>(op);
  if (p.eqCount >= p.eqCap) return -1;
  let id: i32 = p.eqCount;
  p.eqTgs[id] = eqTg as i64;
  p.eqCount += 1;
  return id;
}

export fn optiSubjectToIneq(op: usize, ineqTg: usize): i32 {
  let p: OptiProblem = changetype<OptiProblem>(op);
  if (p.ineqCount >= p.ineqCap) return -1;
  let id: i32 = p.ineqCount;
  p.ineqTgs[id] = ineqTg as i64;
  p.ineqCount += 1;
  return id;
}

// Solve OptiProblem via Augmented Lagrangian + Projected L-BFGS.
// Returns max constraint violation (< tol on convergence).
export fn optiSolve(
  op: usize,
  x: ptr<f64>,
  outerIters: i32,
  innerIters: i32,
  stepSize: f64,
  tol: f64
): f64 {
  let p: OptiProblem = changetype<OptiProblem>(op);
  let n: i32 = p.n;
  let nEq: i32 = p.eqCount;
  let nIneq: i32 = p.ineqCount;

  let almPtr: usize = stdAlloc(sizeof(AlmState));
  let alm: AlmState = changetype<AlmState>(almPtr);
  let lamBuf: ptr<f64> = stdAlloc((nEq > 0 ? nEq : 1) * 8) as ptr<f64>;
  let muBuf: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq : 1) * 8) as ptr<f64>;
  almInit(alm, n, nEq, nIneq, 2.0, lamBuf, muBuf);

  let lbPtr: usize = stdAlloc(sizeof(LbfgsState));
  let lb: LbfgsState = changetype<LbfgsState>(lbPtr);
  let mHist: i32 = 6;
  let lbWork: ptr<f64> = stdAlloc((2 * mHist * n + 4 * n + 3 * mHist) * 8) as ptr<f64>;

  let fOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let fGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let hVal: ptr<f64> = stdAlloc((nEq > 0 ? nEq : 1) * 8) as ptr<f64>;
  let hJac: ptr<f64> = stdAlloc((nEq > 0 ? nEq * n : 1) * 8) as ptr<f64>;
  let gVal: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq : 1) * 8) as ptr<f64>;
  let gJac: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq * n : 1) * 8) as ptr<f64>;
  let augGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rowGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  let maxViol: f64 = 1.0e30;
  for (let outer: i32 = 0; outer < outerIters; outer += 1) {
    lbfgsInit(lb, n, mHist, lbWork);
    for (let inner: i32 = 0; inner < innerIters; inner += 1) {
      projectBoxF64(n, x, p.lb, p.ub);
      fOut[0] = 0.0;
      for (let i: i32 = 0; i < n; i += 1) fGrad[i] = 0.0;
      if (p.objTg != 0) {
        tgEvalTape(p.objTg, x, fOut);
        tfGrad(p.objTg, x, fGrad);
      }
      for (let k: i32 = 0; k < nEq; k += 1) {
        let eqTg: usize = p.eqTgs[k] as usize;
        let outS: ptr<f64> = stdAlloc(8) as ptr<f64>;
        tgEvalTape(eqTg, x, outS);
        hVal[k] = outS[0];
        tfGrad(eqTg, x, rowGrad);
        for (let i: i32 = 0; i < n; i += 1) hJac[k * n + i] = rowGrad[i];
      }
      for (let k: i32 = 0; k < nIneq; k += 1) {
        let ineqTg: usize = p.ineqTgs[k] as usize;
        let outS: ptr<f64> = stdAlloc(8) as ptr<f64>;
        tgEvalTape(ineqTg, x, outS);
        gVal[k] = outS[0];
        tfGrad(ineqTg, x, rowGrad);
        for (let i: i32 = 0; i < n; i += 1) gJac[k * n + i] = rowGrad[i];
      }
      almEvalAugGrad(alm, fOut[0], fGrad, hVal, hJac, gVal, gJac, augGrad);
      if (lbfgsStep(lb, x, augGrad, stepSize, tol)) break;
      projectBoxF64(n, x, p.lb, p.ub);
    }

    // Evaluate final constraint violation and update dual multipliers
    for (let k: i32 = 0; k < nEq; k += 1) {
      let outS: ptr<f64> = stdAlloc(8) as ptr<f64>;
      tgEvalTape(p.eqTgs[k] as usize, x, outS);
      hVal[k] = outS[0];
    }
    for (let k: i32 = 0; k < nIneq; k += 1) {
      let outS: ptr<f64> = stdAlloc(8) as ptr<f64>;
      tgEvalTape(p.ineqTgs[k] as usize, x, outS);
      gVal[k] = outS[0];
    }
    maxViol = almUpdateDuals(alm, hVal, gVal);
    if (maxViol <= tol) break;
  }
  return maxViol;
}

// ============================================================================
// Trapezoidal Direct Collocation Builder for 1D Control: dx/dt = u
// Variables z = [x_0..x_N, u_0..u_N] (size 2*(N+1)).
// Minimizes sum_k uWeight * u_k^2 + 10 * (x_N - xTarget)^2
// Subject to x_0 - xInit = 0 and trapezoidal defects x_{k+1} - x_k - 0.5*dt*(u_k + u_{k+1}) = 0.
// ============================================================================

export fn ocpBuildTrapz1D(
  nSteps: i32,
  dt: f64,
  xInit: f64,
  xTarget: f64,
  uWeight: f64
): usize {
  let nPts: i32 = nSteps + 1;
  let nVars: i32 = 2 * nPts;
  let op: usize = optiNew(nVars, nSteps + 2, 0);

  // Objective
  let tgObj: usize = tgNew(64);
  let wC: i32 = tgConst(tgObj, uWeight);
  let acc: i32 = tgConst(tgObj, 0.0);
  for (let k: i32 = 0; k < nPts; k += 1) {
    let uk: i32 = tgInput(tgObj, nPts + k);
    let u2: i32 = tgMul(tgObj, wC, tgMul(tgObj, uk, uk));
    acc = tgAdd(tgObj, acc, u2);
  }
  let xN: i32 = tgInput(tgObj, nSteps);
  let xT: i32 = tgConst(tgObj, xTarget);
  let diffN: i32 = tgSub(tgObj, xN, xT);
  let termCost: i32 = tgMul(tgObj, tgConst(tgObj, 10.0), tgMul(tgObj, diffN, diffN));
  tgSetOutput(tgObj, tgAdd(tgObj, acc, termCost));
  optiMinimize(op, tgObj);

  // Initial state constraint: x_0 - xInit = 0
  let tgInit: usize = tgNew(8);
  let x0Node: i32 = tgInput(tgInit, 0);
  tgSetOutput(tgInit, tgSub(tgInit, x0Node, tgConst(tgInit, xInit)));
  optiSubjectToEq(op, tgInit);

  // Trapezoidal collocation defects
  let halfDt: f64 = 0.5 * dt;
  for (let k: i32 = 0; k < nSteps; k += 1) {
    let tgD: usize = tgNew(16);
    let xk: i32 = tgInput(tgD, k);
    let xk1: i32 = tgInput(tgD, k + 1);
    let uk: i32 = tgInput(tgD, nPts + k);
    let uk1: i32 = tgInput(tgD, nPts + k + 1);
    let hC: i32 = tgConst(tgD, halfDt);
    let rhs: i32 = tgMul(tgD, hC, tgAdd(tgD, uk, uk1));
    let defect: i32 = tgSub(tgD, tgSub(tgD, xk1, xk), rhs);
    tgSetOutput(tgD, defect);
    optiSubjectToEq(op, tgD);
  }

  return op;
}
