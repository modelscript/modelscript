// SPDX-License-Identifier: AGPL-3.0-or-later
// Constrained Nonlinear Programming (NLP) & Box-Constrained QP Solvers:
// - Box-constrained Projected Gradient / L-BFGS-B inner solver
// - Augmented Lagrangian Method (ALM) for equality h(x)=0 & inequality g(x)<=0 constraints
// - Box-constrained Quadratic Programming (QP) solver via projected gradient

import { stdAlloc } from "../alloc/arena";
import { dotF64, gemvF64 } from "../linalg/linalg";
import { clampF64, fabs, fmax } from "../math/elementary";

export enum NlpStatus {
  Running = 0,
  Converged = 1,
  MaxIterations = 2,
  InvalidInput = 3
}

export fn projectBoxF64(n: i32, x: ptr<f64>, lb: ptr<f64>, ub: ptr<f64>): void {
  let hasLb: bool = (lb as usize) != 0;
  let hasUb: bool = (ub as usize) != 0;
  for (let i: i32 = 0; i < n; i += 1) {
    let v: f64 = x[i];
    if (hasLb && v < lb[i]) v = lb[i];
    if (hasUb && v > ub[i]) v = ub[i];
    x[i] = v;
  }
}

export struct BoxQpSolver {
  n: i32;
  lastIter: i32;
  lastStatus: NlpStatus;
  work: ptr<f64>;

  fn create(n: i32): ptr<BoxQpSolver> {
    let dim: i32 = n > 0 ? n : 1;
    let s: ptr<BoxQpSolver> = stdAlloc(sizeof(BoxQpSolver) as i32) as ptr<BoxQpSolver>;
    s.n = n;
    s.lastIter = 0;
    s.lastStatus = NlpStatus.Running;
    s.work = stdAlloc(3 * dim * 8) as ptr<f64>;
    return s;
  }

  fn reset(self: ptr<BoxQpSolver>): void {
    self.lastIter = 0;
    self.lastStatus = NlpStatus.Running;
  }

  fn solve(
    self: ptr<BoxQpSolver>,
    hMat: ptr<f64>,
    cVec: ptr<f64>,
    lb: ptr<f64>,
    ub: ptr<f64>,
    x: ptr<f64>,
    maxIter: i32,
    tol: f64
  ): NlpStatus {
    if (self.n <= 0 || maxIter <= 0) {
      self.lastStatus = NlpStatus.InvalidInput;
      return self.lastStatus;
    }
    let convergedOut: ptr<i32> = stdAlloc(4) as ptr<i32>;
    let iters: i32 = qpSolveBoxKernel(self.n, hMat, cVec, lb, ub, x, self.work, maxIter, tol, convergedOut);
    self.lastIter = iters;
    self.lastStatus = convergedOut[0] != 0 ? NlpStatus.Converged : NlpStatus.MaxIterations;
    return self.lastStatus;
  }

  fn iterations(self: ptr<BoxQpSolver>): i32 {
    return self.lastIter;
  }

  fn status(self: ptr<BoxQpSolver>): NlpStatus {
    return self.lastStatus;
  }
}

@no_gc
export fn qpSolveBoxKernel(
  n: i32,
  hMat: ptr<f64>,
  cVec: ptr<f64>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  x: ptr<f64>,
  work: ptr<f64>,
  maxIter: i32,
  tol: f64,
  outConverged: ptr<i32>
): i32 {
  let g: ptr<f64> = work;
  let xPrev: ptr<f64> = ((work as usize) + ((n * 8) as usize)) as ptr<f64>;
  let gPrev: ptr<f64> = ((work as usize) + ((2 * n * 8) as usize)) as ptr<f64>;

  projectBoxF64(n, x, lb, ub);
  let alpha: f64 = 0.1;

  for (let iter: i32 = 1; iter <= maxIter; iter += 1) {
    gemvF64(n, n, 1.0, hMat, x, 0.0, g);
    for (let i: i32 = 0; i < n; i += 1) g[i] += cVec[i];

    if (iter > 1) {
      let ss: f64 = 0.0;
      let sy: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let s: f64 = x[i] - xPrev[i];
        let y: f64 = g[i] - gPrev[i];
        ss += s * s;
        sy += s * y;
      }
      if (sy > 1.0e-14) {
        alpha = clampF64(ss / sy, 1.0e-6, 1.0e4);
      }
    }

    let maxStep: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      xPrev[i] = x[i];
      gPrev[i] = g[i];
      x[i] -= alpha * g[i];
    }
    projectBoxF64(n, x, lb, ub);
    for (let i: i32 = 0; i < n; i += 1) {
      let d: f64 = fabs(x[i] - xPrev[i]);
      if (d > maxStep) maxStep = d;
    }
    if (maxStep <= tol) {
      if ((outConverged as usize) != 0) outConverged[0] = 1;
      return iter;
    }
  }
  if ((outConverged as usize) != 0) outConverged[0] = 0;
  return maxIter;
}

// ============================================================================
// Box-Constrained QP: min 0.5 * x^T H x + c^T x  s.t.  lb <= x <= ub
// Uses Barzilai-Borwein projected gradient. `work` has size >= 3*n f64s.
// ============================================================================

export fn qpSolveBoxF64(
  n: i32,
  hMat: ptr<f64>,
  cVec: ptr<f64>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  x: ptr<f64>,
  work: ptr<f64>,
  maxIter: i32,
  tol: f64
): i32 {
  return qpSolveBoxKernel(n, hMat, cVec, lb, ub, x, work, maxIter, tol, 0 as ptr<i32>);
}

// ============================================================================
// Augmented Lagrangian Method (ALM) State for Reverse-Communication NLP:
// min f(x)  s.t.  h(x) = 0 (nEq), g(x) <= 0 (nIneq), lb <= x <= ub
// L_rho(x, lam, mu) = f(x) + lam^T h(x) + 0.5*rho*||h(x)||^2
//                          + (0.5/rho) * sum_j (max(0, mu_j + rho*g_j(x))^2 - mu_j^2)
// ============================================================================

export struct AlmState {
  n: i32;
  nEq: i32;
  nIneq: i32;
  rho: f64;
  rhoMax: f64;
  lam: ptr<f64>; // nEq
  mu: ptr<f64>;  // nIneq

  fn create(n: i32, nEq: i32, nIneq: i32, rhoInit: f64): ptr<AlmState> {
    let st: ptr<AlmState> = stdAlloc(sizeof(AlmState) as i32) as ptr<AlmState>;
    let lamBuf: ptr<f64> = stdAlloc((nEq > 0 ? nEq : 1) * 8) as ptr<f64>;
    let muBuf: ptr<f64> = stdAlloc((nIneq > 0 ? nIneq : 1) * 8) as ptr<f64>;
    st.n = n;
    st.nEq = nEq;
    st.nIneq = nIneq;
    st.lam = lamBuf;
    st.mu = muBuf;
    st.rhoMax = 1.0e6;
    almResetKernel(st, rhoInit);
    return st;
  }

  fn reset(self: ptr<AlmState>, rhoInit: f64): void {
    almResetKernel(self, rhoInit);
  }

  fn evalAugGrad(
    self: ptr<AlmState>,
    fVal: f64,
    fGrad: ptr<f64>,
    hVal: ptr<f64>,
    hJac: ptr<f64>,
    gVal: ptr<f64>,
    gJac: ptr<f64>,
    outGrad: ptr<f64>
  ): f64 {
    return almEvalAugGradKernel(self, fVal, fGrad, hVal, hJac, gVal, gJac, outGrad);
  }

  fn updateDuals(self: ptr<AlmState>, hVal: ptr<f64>, gVal: ptr<f64>): f64 {
    return almUpdateDualsKernel(self, hVal, gVal);
  }

  fn checkConvergence(self: ptr<AlmState>, maxViol: f64, tol: f64): NlpStatus {
    if (self.n <= 0) return NlpStatus.InvalidInput;
    return maxViol <= tol ? NlpStatus.Converged : NlpStatus.Running;
  }
}

@no_gc
export fn almResetKernel(st: ptr<AlmState>, rhoInit: f64): void {
  st.rho = rhoInit > 0.0 ? rhoInit : 1.0;
  for (let i: i32 = 0; i < st.nEq; i += 1) st.lam[i] = 0.0;
  for (let i: i32 = 0; i < st.nIneq; i += 1) st.mu[i] = 0.0;
}

@no_gc
export fn almEvalAugGradKernel(
  st: ptr<AlmState>,
  fVal: f64,
  fGrad: ptr<f64>,
  hVal: ptr<f64>,
  hJac: ptr<f64>,
  gVal: ptr<f64>,
  gJac: ptr<f64>,
  outGrad: ptr<f64>
): f64 {
  let n: i32 = st.n;
  let rho: f64 = st.rho;
  let aug: f64 = fVal;
  for (let i: i32 = 0; i < n; i += 1) outGrad[i] = fGrad[i];

  for (let k: i32 = 0; k < st.nEq; k += 1) {
    let hk: f64 = hVal[k];
    let mult: f64 = st.lam[k] + rho * hk;
    aug += st.lam[k] * hk + 0.5 * rho * hk * hk;
    let rowOff: i32 = k * n;
    for (let i: i32 = 0; i < n; i += 1) {
      outGrad[i] += mult * hJac[rowOff + i];
    }
  }

  for (let k: i32 = 0; k < st.nIneq; k += 1) {
    let gk: f64 = gVal[k];
    let shifted: f64 = st.mu[k] + rho * gk;
    if (shifted > 0.0) {
      aug += (shifted * shifted - st.mu[k] * st.mu[k]) / (2.0 * rho);
      let rowOff: i32 = k * n;
      for (let i: i32 = 0; i < n; i += 1) {
        outGrad[i] += shifted * gJac[rowOff + i];
      }
    } else {
      aug -= (st.mu[k] * st.mu[k]) / (2.0 * rho);
    }
  }
  return aug;
}

@no_gc
export fn almUpdateDualsKernel(st: ptr<AlmState>, hVal: ptr<f64>, gVal: ptr<f64>): f64 {
  let rho: f64 = st.rho;
  let maxViol: f64 = 0.0;
  for (let k: i32 = 0; k < st.nEq; k += 1) {
    let hk: f64 = hVal[k];
    st.lam[k] += rho * hk;
    let av: f64 = fabs(hk);
    if (av > maxViol) maxViol = av;
  }
  for (let k: i32 = 0; k < st.nIneq; k += 1) {
    let gk: f64 = gVal[k];
    st.mu[k] = fmax(0.0, st.mu[k] + rho * gk);
    let viol: f64 = fmax(0.0, gk);
    if (viol > maxViol) maxViol = viol;
  }
  let nextRho: f64 = rho * 2.0;
  st.rho = nextRho < st.rhoMax ? nextRho : st.rhoMax;
  return maxViol;
}

export fn almInit(
  st: AlmState,
  n: i32,
  nEq: i32,
  nIneq: i32,
  rhoInit: f64,
  lamBuf: ptr<f64>,
  muBuf: ptr<f64>
): void {
  st.n = n;
  st.nEq = nEq;
  st.nIneq = nIneq;
  st.rho = rhoInit > 0.0 ? rhoInit : 1.0;
  st.rhoMax = 1.0e6;
  st.lam = lamBuf;
  st.mu = muBuf;
  for (let i: i32 = 0; i < nEq; i += 1) st.lam[i] = 0.0;
  for (let i: i32 = 0; i < nIneq; i += 1) st.mu[i] = 0.0;
}

// Compute augmented Lagrangian value & gradient `outGrad[0..n-1]` given fGrad, hVal, hJac, gVal, gJac.
export fn almEvalAugGrad(
  st: AlmState,
  fVal: f64,
  fGrad: ptr<f64>,
  hVal: ptr<f64>,
  hJac: ptr<f64>, // nEq x n
  gVal: ptr<f64>,
  gJac: ptr<f64>, // nIneq x n
  outGrad: ptr<f64>
): f64 {
  let n: i32 = st.n;
  let rho: f64 = st.rho;
  let aug: f64 = fVal;
  for (let i: i32 = 0; i < n; i += 1) outGrad[i] = fGrad[i];

  for (let k: i32 = 0; k < st.nEq; k += 1) {
    let hk: f64 = hVal[k];
    let mult: f64 = st.lam[k] + rho * hk;
    aug += st.lam[k] * hk + 0.5 * rho * hk * hk;
    let rowOff: i32 = k * n;
    for (let i: i32 = 0; i < n; i += 1) {
      outGrad[i] += mult * hJac[rowOff + i];
    }
  }

  for (let k: i32 = 0; k < st.nIneq; k += 1) {
    let gk: f64 = gVal[k];
    let shifted: f64 = st.mu[k] + rho * gk;
    if (shifted > 0.0) {
      aug += (shifted * shifted - st.mu[k] * st.mu[k]) / (2.0 * rho);
      let rowOff: i32 = k * n;
      for (let i: i32 = 0; i < n; i += 1) {
        outGrad[i] += shifted * gJac[rowOff + i];
      }
    } else {
      aug -= (st.mu[k] * st.mu[k]) / (2.0 * rho);
    }
  }
  return aug;
}

// Outer ALM dual update: updates multipliers lam, mu and increases rho. Returns max constraint violation.
export fn almUpdateDuals(st: AlmState, hVal: ptr<f64>, gVal: ptr<f64>): f64 {
  let rho: f64 = st.rho;
  let maxViol: f64 = 0.0;
  for (let k: i32 = 0; k < st.nEq; k += 1) {
    let hk: f64 = hVal[k];
    st.lam[k] += rho * hk;
    let av: f64 = fabs(hk);
    if (av > maxViol) maxViol = av;
  }
  for (let k: i32 = 0; k < st.nIneq; k += 1) {
    let gk: f64 = gVal[k];
    st.mu[k] = fmax(0.0, st.mu[k] + rho * gk);
    let viol: f64 = fmax(0.0, gk);
    if (viol > maxViol) maxViol = viol;
  }
  let nextRho: f64 = rho * 2.0;
  st.rho = nextRho < st.rhoMax ? nextRho : st.rhoMax;
  return maxViol;
}
