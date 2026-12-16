// SPDX-License-Identifier: AGPL-3.0-or-later
// CasADi-style Declarative Optimization (`OptiProblem`) & Direct Collocation (`ocpTrapzSolve`)
// built on TensorGraph AD (`tfGrad`), Augmented Lagrangian (`std/sci/nlp`), & L-BFGS (`std/sci/optim`).

import { stdAlloc } from "../alloc/arena";
import { tgAdd, tgConst, tgEvalTape, tgInput, tgMul, tgNew, tgSetOutput, tgSub } from "../tensor/tensor-graph";
import { tfGrad } from "../tensor/transform";
import { almEvalAugGradKernel, almInit, AlmState, almUpdateDualsKernel, projectBoxF64 } from "./nlp";
import { lbfgsInit, LbfgsState, lbfgsStepKernel } from "./optim";

export newtype ConstraintId = i32;

export enum OcpStatus {
  Unsolved = 0,
  Optimal = 1,
  MaxIterations = 2,
  CapacityExceeded = 3
}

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

  fn create(nVars: i32, maxEq: i32, maxIneq: i32): ptr<OptiProblem> {
    let p: ptr<OptiProblem> = stdAlloc(sizeof(OptiProblem) as i32) as ptr<OptiProblem>;
    p.n = nVars;
    p.objTg = 0;
    p.eqCap = maxEq > 0 ? maxEq : 8;
    p.eqCount = 0;
    p.eqTgs = stdAlloc(p.eqCap * 8) as ptr<i64>;
    p.ineqCap = maxIneq > 0 ? maxIneq : 8;
    p.ineqCount = 0;
    p.ineqTgs = stdAlloc(p.ineqCap * 8) as ptr<i64>;
    p.lb = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
    p.ub = stdAlloc((nVars > 0 ? nVars : 1) * 8) as ptr<f64>;
    for (let i: i32 = 0; i < nVars; i += 1) {
      p.lb[i] = -1.0e30;
      p.ub[i] = 1.0e30;
    }
    return p;
  }

  fn buildTrapz1D(
    nSteps: i32,
    dt: f64,
    xInit: f64,
    xTarget: f64,
    uWeight: f64
  ): ptr<OptiProblem> {
    return ocpBuildTrapz1D(nSteps, dt, xInit, xTarget, uWeight) as ptr<OptiProblem>;
  }

  fn reset(self: ptr<OptiProblem>): void {
    self.objTg = 0;
    self.eqCount = 0;
    self.ineqCount = 0;
    for (let i: i32 = 0; i < self.n; i += 1) {
      self.lb[i] = -1.0e30;
      self.ub[i] = 1.0e30;
    }
  }

  fn setBounds(self: ptr<OptiProblem>, idx: i32, lo: f64, hi: f64): void {
    if (idx >= 0 && idx < self.n) {
      self.lb[idx] = lo;
      self.ub[idx] = hi;
    }
  }

  fn minimize(self: ptr<OptiProblem>, objTg: usize): void {
    self.objTg = objTg;
  }

  fn subjectToEq(self: ptr<OptiProblem>, eqTg: usize): i32 {
    if (self.eqCount >= self.eqCap) return -1;
    let id: i32 = self.eqCount;
    self.eqTgs[id] = eqTg as i64;
    self.eqCount += 1;
    return id;
  }

  fn subjectToIneq(self: ptr<OptiProblem>, ineqTg: usize): i32 {
    if (self.ineqCount >= self.ineqCap) return -1;
    let id: i32 = self.ineqCount;
    self.ineqTgs[id] = ineqTg as i64;
    self.ineqCount += 1;
    return id;
  }

  fn solveWithViol(
    self: ptr<OptiProblem>,
    x: ptr<f64>,
    outerIters: i32,
    innerIters: i32,
    stepSize: f64,
    tol: f64,
    outMaxViol: ptr<f64>
  ): OcpStatus {
    let viol: f64 = optiSolveKernel(self, x, outerIters, innerIters, stepSize, tol);
    if ((outMaxViol as usize) != 0) outMaxViol[0] = viol;
    return viol <= tol ? OcpStatus.Optimal : OcpStatus.MaxIterations;
  }

  fn solve(
    self: ptr<OptiProblem>,
    x: ptr<f64>,
    outerIters: i32,
    innerIters: i32,
    stepSize: f64,
    tol: f64
  ): OcpStatus {
    let viol: f64 = optiSolveKernel(self, x, outerIters, innerIters, stepSize, tol);
    return viol <= tol ? OcpStatus.Optimal : OcpStatus.MaxIterations;
  }
}

export fn optiSolveKernel(
  p: ptr<OptiProblem>,
  x: ptr<f64>,
  outerIters: i32,
  innerIters: i32,
  stepSize: f64,
  tol: f64
): f64 {
  let n: i32 = p.n;
  let nEq: i32 = p.eqCount;
  let nIneq: i32 = p.ineqCount;

  let alm: ptr<AlmState> = AlmState.create(n, nEq, nIneq, 2.0);
  let lb: ptr<LbfgsState> = LbfgsState.create(n, 6);

  let fOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let outS: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let fGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let hVal: ptr<f64> = stdAlloc((nEq > 0 ? nEq : 1) * 8) as ptr<f64>;
  let hJac: ptr<f64> = stdAlloc((nEq > 0 ? nEq * n : 1) * 8) as ptr<f64>;
  let gVal: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq : 1) * 8) as ptr<f64>;
  let gJac: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq * n : 1) * 8) as ptr<f64>;
  let augGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  let rowGrad: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;

  let maxViol: f64 = 1.0e30;
  for (let outer: i32 = 0; outer < outerIters; outer += 1) {
    lb.reset();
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
        tgEvalTape(eqTg, x, outS);
        hVal[k] = outS[0];
        tfGrad(eqTg, x, rowGrad);
        for (let i: i32 = 0; i < n; i += 1) hJac[k * n + i] = rowGrad[i];
      }
      for (let k: i32 = 0; k < nIneq; k += 1) {
        let ineqTg: usize = p.ineqTgs[k] as usize;
        tgEvalTape(ineqTg, x, outS);
        gVal[k] = outS[0];
        tfGrad(ineqTg, x, rowGrad);
        for (let i: i32 = 0; i < n; i += 1) gJac[k * n + i] = rowGrad[i];
      }
      almEvalAugGradKernel(alm, fOut[0], fGrad, hVal, hJac, gVal, gJac, augGrad);
      if (lbfgsStepKernel(lb, x, augGrad, stepSize, tol)) break;
      projectBoxF64(n, x, p.lb, p.ub);
    }

    for (let k: i32 = 0; k < nEq; k += 1) {
      tgEvalTape(p.eqTgs[k] as usize, x, outS);
      hVal[k] = outS[0];
    }
    for (let k: i32 = 0; k < nIneq; k += 1) {
      tgEvalTape(p.ineqTgs[k] as usize, x, outS);
      gVal[k] = outS[0];
    }
    maxViol = almUpdateDualsKernel(alm, hVal, gVal);
    if (maxViol <= tol) break;
  }
  return maxViol;
}

export fn optiNew(nVars: i32, maxEq: i32, maxIneq: i32): usize {
  return OptiProblem.create(nVars, maxEq, maxIneq) as usize;
}

export fn optiSetBounds(op: usize, idx: i32, lo: f64, hi: f64): void {
  let p: ptr<OptiProblem> = op as ptr<OptiProblem>;
  p.setBounds(idx, lo, hi);
}

export fn optiMinimize(op: usize, objTg: usize): void {
  let p: ptr<OptiProblem> = op as ptr<OptiProblem>;
  p.minimize(objTg);
}

export fn optiSubjectToEq(op: usize, eqTg: usize): i32 {
  let p: ptr<OptiProblem> = op as ptr<OptiProblem>;
  return p.subjectToEq(eqTg);
}

export fn optiSubjectToIneq(op: usize, ineqTg: usize): i32 {
  let p: ptr<OptiProblem> = op as ptr<OptiProblem>;
  return p.subjectToIneq(ineqTg);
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
  let p: ptr<OptiProblem> = op as ptr<OptiProblem>;
  return optiSolveKernel(p, x, outerIters, innerIters, stepSize, tol);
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
