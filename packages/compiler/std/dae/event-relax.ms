// SPDX-License-Identifier: AGPL-3.0-or-later
// Smooth Hybrid Event Relaxation & Damped Newton Homotopy Continuation:
// - C^\infty smooth approximations: smoothStep, smoothAbs, smoothMin, smoothMax, relaxSwitch
// - Damped Newton Homotopy Continuation Solver (daeHomotopySolve)

import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, isFiniteF64, sinF64, sqrtF64, tanhF64 } from "../math/elementary";

// ============================================================================
// 1. Smooth Event-Relaxation Primitives (@no_gc, zero allocations)
// ============================================================================

@no_gc
@inline
export function smoothStep(x: f64, eps: f64): f64 {
  let e: f64 = eps if eps > 1.0e-15 else 1.0e-15;
  return 0.5 * (1.0 + tanhF64(x / e));
}

@no_gc
@inline
export function smoothAbs(x: f64, eps: f64): f64 {
  let e: f64 = eps if eps > 0.0 else 0.0;
  return sqrtF64(x * x + e * e);
}

@no_gc
@inline
export function smoothMin(a: f64, b: f64, eps: f64): f64 {
  return 0.5 * (a + b - smoothAbs(a - b, eps));
}

@no_gc
@inline
export function smoothMax(a: f64, b: f64, eps: f64): f64 {
  return 0.5 * (a + b + smoothAbs(a - b, eps));
}

@no_gc
@inline
export function relaxSwitch(cond: f64, valTrue: f64, valFalse: f64, eps: f64): f64 {
  let w: f64 = smoothStep(cond, eps);
  return w * valTrue + (1.0 - w) * valFalse;
}

// ============================================================================
// 2. Damped Newton Homotopy Continuation (daeHomotopySolve)
// ============================================================================

export enum DaeHomotopyKind {
  CoupledCubic = 0,
  SmoothDiode = 1,
  TrigSaturate = 2
}

function evalTargetSystem(
  n: i32,
  fKind: i32,
  targetParam: f64,
  x: ptr<f64>,
  outF: ptr<f64>
): void {
  let kind: DaeHomotopyKind = DaeHomotopyKind.SmoothDiode if (fKind == 1) else (DaeHomotopyKind.TrigSaturate if fKind == 2 else DaeHomotopyKind.CoupledCubic);

  switch (kind) {
    CoupledCubic => {
      for (let i: i32 = 0; i < n; i += 1) {
        let xi: f64 = x[i];
        let coupling: f64 = 0.5 * x[i - 1] if i > 0 else 0.0;
        outF[i] = xi * xi * xi + xi - coupling - targetParam;
      }
    },
    SmoothDiode => {
      for (let i: i32 = 0; i < n; i += 1) {
        let xi: f64 = x[i];
        let diode: f64 = relaxSwitch(xi - 0.7, 10.0 * (xi - 0.7), 0.0, 0.05);
        let coupling: f64 = 0.2 * x[i - 1] if i > 0 else 0.0;
        outF[i] = xi + diode - coupling - targetParam;
      }
    },
    TrigSaturate => {
      for (let i: i32 = 0; i < n; i += 1) {
        let xi: f64 = x[i];
        let coupling: f64 = 0.25 * smoothAbs(x[i - 1], 0.05) if i > 0 else 0.0;
        outF[i] = xi + 0.5 * sinF64(xi) + 0.1 * xi * xi * xi - coupling - targetParam;
      }
    },
    _ => {
      for (let i: i32 = 0; i < n; i += 1) {
        outF[i] = x[i] - targetParam;
      }
    }
  }
}

function evalHomotopyResidual(
  n: i32,
  fKind: i32,
  targetParam: f64,
  lam: f64,
  x: ptr<f64>,
  xAnchor: ptr<f64>,
  fBuf: ptr<f64>,
  outH: ptr<f64>
): f64 {
  evalTargetSystem(n, fKind, targetParam, x, fBuf);
  let normSq: f64 = 0.0;
  let oneMinusLam: f64 = 1.0 - lam;
  for (let i: i32 = 0; i < n; i += 1) {
    let hi: f64 = lam * fBuf[i] + oneMinusLam * (x[i] - xAnchor[i]);
    if (!isFiniteF64(hi)) return 1.0e300;
    outH[i] = hi;
    normSq += hi * hi;
  }
  return sqrtF64(normSq);
}

function dampedNewtonAtLambda(
  n: i32,
  fKind: i32,
  targetParam: f64,
  lam: f64,
  x: ptr<f64>,
  xAnchor: ptr<f64>,
  hVec: ptr<f64>,
  hTmp: ptr<f64>,
  fBuf: ptr<f64>,
  jMat: ptr<f64>,
  dx: ptr<f64>,
  xTrial: ptr<f64>,
  piv: ptr<i32>,
  tol: f64,
  maxNewton: i32,
  outIters: ptr<i32>
): bool {
  let epsFd: f64 = 1.0e-7;
  let normH: f64 = evalHomotopyResidual(n, fKind, targetParam, lam, x, xAnchor, fBuf, hVec);
  if (normH <= tol) return true;

  for (let it: i32 = 0; it < maxNewton; it += 1) {
    outIters[0] = outIters[0] + 1;

    // Central finite-difference Jacobian J_{i,j} = dH_i / dx_j
    for (let j: i32 = 0; j < n; j += 1) {
      let xSave: f64 = x[j];
      let hStep: f64 = epsFd * (1.0 + fabs(xSave));
      x[j] = xSave + hStep;
      evalHomotopyResidual(n, fKind, targetParam, lam, x, xAnchor, fBuf, hTmp);
      for (let i: i32 = 0; i < n; i += 1) {
        jMat[i * n + j] = hTmp[i];
      }
      x[j] = xSave - hStep;
      evalHomotopyResidual(n, fKind, targetParam, lam, x, xAnchor, fBuf, hTmp);
      let inv2h: f64 = 0.5 / hStep;
      for (let i: i32 = 0; i < n; i += 1) {
        jMat[i * n + j] = (jMat[i * n + j] - hTmp[i]) * inv2h;
      }
      x[j] = xSave;
    }

    if (!luFactorF64(n, jMat, piv)) return false;
    for (let i: i32 = 0; i < n; i += 1) hTmp[i] = -hVec[i];
    luSolveF64(n, jMat, piv, hTmp, dx);

    // Armijo backtracking line search
    let alpha: f64 = 1.0;
    let accepted: bool = false;
    let nextNorm: f64 = normH;
    for (let ls: i32 = 0; ls < 12; ls += 1) {
      for (let i: i32 = 0; i < n; i += 1) {
        xTrial[i] = x[i] + alpha * dx[i];
      }
      let candNorm: f64 = evalHomotopyResidual(n, fKind, targetParam, lam, xTrial, xAnchor, fBuf, hTmp);
      if (candNorm < normH * (1.0 - 1.0e-4 * alpha) || candNorm <= tol) {
        for (let i: i32 = 0; i < n; i += 1) {
          x[i] = xTrial[i];
          hVec[i] = hTmp[i];
        }
        nextNorm = candNorm;
        accepted = true;
        break;
      }
      alpha *= 0.5;
    }
    if (!accepted) return false;
    normH = nextNorm;
    if (normH <= tol) return true;
  }
  return normH <= tol;
}

// Solves nonlinear DAE algebraic equilibrium F(x) = 0 via damped-Newton homotopy
// continuation from lambda = 0 to lambda = 1 with adaptive step halving.
// Returns total Newton iterations (>= 0) on success, or -1 on failure.
export function daeHomotopySolve(
  n: i32,
  fKind: i32,
  targetParam: f64,
  xInOut: ptr<f64>,
  lambdaSteps: i32
): i32 {
  if (n <= 0 || lambdaSteps <= 0 || (xInOut as usize) == (0usize)) return -1;

  let mark: usize = scratchMark();
  let xWork: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let xSaved: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let xAnchor: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let hVec: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let hTmp: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let fBuf: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let jMat: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let dx: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let xTrial: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let piv: ptr<i32> = scratchAlloc(n * 4) as ptr<i32>;
  let iterCount: ptr<i32> = scratchAlloc(4) as ptr<i32>;
  iterCount[0] = 0;

  for (let i: i32 = 0; i < n; i += 1) {
    xWork[i] = xInOut[i];
    xSaved[i] = xInOut[i];
    xAnchor[i] = xInOut[i];
  }

  let lam: f64 = 0.0;
  let dLam: f64 = 1.0 / (lambdaSteps as f64);
  let minStep: f64 = 1.0e-4;
  let guard: i32 = 0;

  while (lam < 1.0 - 1.0e-12 && guard < lambdaSteps * 32) {
    guard += 1;
    let nextLam: f64 = lam + dLam;
    if (nextLam > 1.0) nextLam = 1.0;
    let tol: f64 = 1.0e-10 if nextLam >= 1.0 - 1.0e-12 else 1.0e-6;

    if (dampedNewtonAtLambda(n, fKind, targetParam, nextLam, xWork, xAnchor, hVec, hTmp, fBuf, jMat, dx, xTrial, piv, tol, 25, iterCount)) {
      lam = nextLam;
      for (let i: i32 = 0; i < n; i += 1) xSaved[i] = xWork[i];
      if (dLam < 1.0 / (lambdaSteps as f64)) dLam *= 1.5;
    } else {
      for (let i: i32 = 0; i < n; i += 1) xWork[i] = xSaved[i];
      dLam *= 0.5;
      if (dLam < minStep) {
        scratchReset(mark);
        return -1;
      }
    }
  }

  // Final polish at lambda = 1.0
  let okFinal: bool = dampedNewtonAtLambda(n, fKind, targetParam, 1.0, xWork, xAnchor, hVec, hTmp, fBuf, jMat, dx, xTrial, piv, 1.0e-10, 30, iterCount);
  if (!okFinal) {
    scratchReset(mark);
    return -1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    xInOut[i] = xWork[i];
  }
  let totalIters: i32 = iterCount[0];
  scratchReset(mark);
  return totalIters;
}
