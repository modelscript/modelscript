// SPDX-License-Identifier: AGPL-3.0-or-later
// Homotopy Continuation Solver for nonlinear DAE initialization.
// Smoothly tracks `homotopy(actual, simplified)` from lambda = 0 to lambda = 1.
import { allocUninit } from "../mem/arena";
import { abs } from "../core/math";
import { DaeModel, daeEvalExprWithLambda, daeVecAllFinite, daeVecNormL2 } from "./dae-model";
import { daeInitLinearSolve } from "./init";

export class HomotopyResult {
  converged: bool;
  lambda: f64;
  steps: i32;
  totalNewtonIters: i32;
  finalNorm: f64;
}

export function daeHomotopyBlend(actual: f64, simplified: f64, lambda: f64): f64 {
  return lambda * actual + (1.0 - lambda) * simplified;
}

export function daeHomotopyLinearInterp(n: i32, xStart: f64*, xEnd: f64*, lambda: f64, xOut: f64*): void {
  let oneMinus: f64 = 1.0 - lambda;
  unsafe {
    for (let i: i32 = 0; i < n; i += 1) {
      xOut[i] = oneMinus * xStart[i] + lambda * xEnd[i];
    }
  }
}

export function daeHomotopyEvalResiduals(
  m: DaeModel,
  eqIdx: i32*,
  n: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  lambda: f64,
  resOut: f64*
): void {
  for (let i: i32 = 0; i < n; i += 1) {
    let lhs: i32 = -1;
    let rhs: i32 = -1;
    unsafe {
      let ei: i32 = eqIdx[i];
      lhs = m.eqLhs[ei];
      rhs = m.eqRhs[ei];
    }
    let lv: f64 = daeEvalExprWithLambda(m, lhs, x, dx, t, prevX, lambda);
    let rv: f64 = daeEvalExprWithLambda(m, rhs, x, dx, t, prevX, lambda);
    unsafe { resOut[i] = lv - rv; }
  }
}

function homEvalFdJac(
  m: DaeModel,
  unknownVars: i32*,
  eqIdx: i32*,
  n: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  lambda: f64,
  fBase: f64*,
  fPert: f64*,
  jOut: f64*
): void {
  for (let c: i32 = 0; c < n; c += 1) {
    let vid: i32 = 0;
    let xc: f64 = 0.0;
    unsafe {
      vid = unknownVars[c];
      xc = x[vid];
    }
    let h: f64 = 1.0e-7 * (1.0 + abs(xc));
    unsafe { x[vid] = xc + h; }
    daeHomotopyEvalResiduals(m, eqIdx, n, x, dx, t, prevX, lambda, fPert);
    unsafe {
      x[vid] = xc;
      let invH: f64 = 1.0 / h;
      for (let r: i32 = 0; r < n; r += 1) {
        jOut[r * n + c] = (fPert[r] - fBase[r]) * invH;
      }
    }
  }
}

// Adaptive homotopy continuation: marches lambda from 0 -> 1 with step halving/doubling.
export function daeHomotopySolve(
  m: DaeModel,
  unknownVars: i32*,
  eqIdx: i32*,
  n: i32,
  x: f64*,
  dx: f64*,
  t: f64,
  prevX: f64*,
  tol: f64,
  maxSteps: i32,
  maxNewtonIters: i32
): HomotopyResult {
  let out: HomotopyResult = new HomotopyResult();
  out.converged = false;
  out.lambda = 0.0;
  out.steps = 0;
  out.totalNewtonIters = 0;
  out.finalNorm = 0.0;
  if (n <= 0) {
    out.converged = true;
    out.lambda = 1.0;
    return out;
  }

  let res: f64* = 0 as f64*;
  let fPert: f64* = 0 as f64*;
  let jMat: f64* = 0 as f64*;
  let delta: f64* = 0 as f64*;
  let xSnap: f64* = 0 as f64*;
  unsafe {
    res = allocUninit((n as usize) * 8usize) as f64*;
    fPert = allocUninit((n as usize) * 8usize) as f64*;
    jMat = allocUninit(((n * n) as usize) * 8usize) as f64*;
    delta = allocUninit((n as usize) * 8usize) as f64*;
    xSnap = allocUninit((n as usize) * 8usize) as f64*;
  }

  let effTol: f64 = tol if tol > 0.0 else 1.0e-9;
  let stepLimit: i32 = maxSteps if maxSteps > 0 else 64;
  let newtLimit: i32 = maxNewtonIters if maxNewtonIters > 0 else 15;

  let lam: f64 = 0.0;
  let dLam: f64 = 0.25;
  let minStep: f64 = 1.0e-5;

  for (let step: i32 = 0; step < stepLimit; step += 1) {
    let lamTry: f64 = lam + dLam;
    if (lam == 0.0 && step == 0) lamTry = 0.0;
    if (lamTry > 1.0) lamTry = 1.0;

    unsafe {
      for (let i: i32 = 0; i < n; i += 1) xSnap[i] = x[unknownVars[i]];
    }

    let ok: bool = false;
    let norm: f64 = 0.0;
    for (let it: i32 = 0; it < newtLimit; it += 1) {
      out.totalNewtonIters += 1;
      daeHomotopyEvalResiduals(m, eqIdx, n, x, dx, t, prevX, lamTry, res);
      if (!daeVecAllFinite(res, n)) break;
      norm = daeVecNormL2(res, n);
      if (norm <= effTol) {
        ok = true;
        break;
      }
      homEvalFdJac(m, unknownVars, eqIdx, n, x, dx, t, prevX, lamTry, res, fPert, jMat);
      if (!daeInitLinearSolve(n, jMat, res, delta)) break;
      if (!daeVecAllFinite(delta, n)) break;
      unsafe {
        for (let i: i32 = 0; i < n; i += 1) {
          x[unknownVars[i]] = x[unknownVars[i]] + delta[i];
        }
      }
    }

    if (ok) {
      lam = lamTry;
      out.lambda = lam;
      out.steps += 1;
      out.finalNorm = norm;
      if (lam >= 1.0 - 1.0e-12) {
        out.lambda = 1.0;
        out.converged = true;
        return out;
      }
      if (dLam < 0.5) dLam = dLam * 1.5;
    } else {
      unsafe {
        for (let i: i32 = 0; i < n; i += 1) x[unknownVars[i]] = xSnap[i];
      }
      dLam = dLam * 0.5;
      if (dLam < minStep) break;
    }
  }
  return out;
}
