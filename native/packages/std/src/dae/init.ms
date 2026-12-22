// SPDX-License-Identifier: AGPL-3.0-or-later
// Consistent DAE Initialization via Damped Newton-Raphson with symbolic Jacobians.
import { allocUninit } from "../mem/arena";
import { luSolveInPlace } from "../math/numeric";
import { DaeModel, daeEvalResiduals, daeVecAllFinite, daeVecNormL2 } from "./dae-model";
import { DaeCsrJac, daeBuildSymbolicJac, daeCsrToDense, daeEvalSymbolicJac } from "./sparse-jac";

export class DaeInitResult {
  converged: bool;
  iters: i32;
  residualNorm: f64;
}

// Solves J * delta = -res using dense LU with partial pivoting.
export function daeInitLinearSolve(n: i32, jMat: f64*, res: f64*, deltaOut: f64*): bool {
  if (n <= 0) return false;
  let aWork: f64* = 0 as f64*;
  let bWork: f64* = 0 as f64*;
  unsafe {
    aWork = allocUninit(((n * n) as usize) * 8usize) as f64*;
    bWork = allocUninit((n as usize) * 8usize) as f64*;
    for (let i: i32 = 0; i < n * n; i += 1) aWork[i] = jMat[i];
    for (let i: i32 = 0; i < n; i += 1) bWork[i] = -res[i];
  }
  return luSolveInPlace(aWork, bWork, deltaOut, n as isize);
}

// Solves algebraic/initialization system r_i(x) = 0 for `unknownVars[0..n)` using damped Newton-Raphson.
// Updates `x[unknownVars[c]]` in-place.
export function daeConsistentInit(
  m: DaeModel,
  unknownVars: i32*,
  eqIdx: i32*,
  n: i32,
  x: f64*,
  dx: f64*,
  t0: f64,
  prevX: f64*,
  tol: f64,
  maxIters: i32
): DaeInitResult {
  let result: DaeInitResult = new DaeInitResult();
  result.converged = false;
  result.iters = 0;
  result.residualNorm = 0.0;
  if (n <= 0) {
    result.converged = true;
    return result;
  }

  let jac: DaeCsrJac = daeBuildSymbolicJac(m, eqIdx, n, unknownVars, n);
  let res: f64* = 0 as f64*;
  let resTry: f64* = 0 as f64*;
  let jDense: f64* = 0 as f64*;
  let delta: f64* = 0 as f64*;
  let xSave: f64* = 0 as f64*;
  unsafe {
    res = allocUninit((n as usize) * 8usize) as f64*;
    resTry = allocUninit((n as usize) * 8usize) as f64*;
    jDense = allocUninit(((n * n) as usize) * 8usize) as f64*;
    delta = allocUninit((n as usize) * 8usize) as f64*;
    xSave = allocUninit((n as usize) * 8usize) as f64*;
  }

  let effTol: f64 = tol if tol > 0.0 else 1.0e-10;
  let lim: i32 = maxIters if maxIters > 0 else 50;

  daeEvalResiduals(m, eqIdx, n, x, dx, t0, prevX, res);
  let normCur: f64 = daeVecNormL2(res, n);
  result.residualNorm = normCur;
  if (normCur <= effTol) {
    result.converged = true;
    return result;
  }

  for (let iter: i32 = 1; iter <= lim; iter += 1) {
    result.iters = iter;
    daeEvalSymbolicJac(m, jac, x, dx, t0, prevX);
    daeCsrToDense(jac, jDense);
    if (!daeInitLinearSolve(n, jDense, res, delta)) {
      break;
    }
    if (!daeVecAllFinite(delta, n)) break;

    unsafe {
      for (let i: i32 = 0; i < n; i += 1) {
        xSave[i] = x[unknownVars[i]];
      }
    }

    // Armijo backtracking line search
    let alpha: f64 = 1.0;
    let accepted: bool = false;
    for (let ls: i32 = 0; ls < 12; ls += 1) {
      unsafe {
        for (let i: i32 = 0; i < n; i += 1) {
          x[unknownVars[i]] = xSave[i] + alpha * delta[i];
        }
      }
      daeEvalResiduals(m, eqIdx, n, x, dx, t0, prevX, resTry);
      if (daeVecAllFinite(resTry, n)) {
        let normTry: f64 = daeVecNormL2(resTry, n);
        if (normTry < normCur * (1.0 - 1.0e-4 * alpha) || normTry <= effTol) {
          normCur = normTry;
          unsafe {
            for (let i: i32 = 0; i < n; i += 1) res[i] = resTry[i];
          }
          accepted = true;
          break;
        }
      }
      alpha = alpha * 0.5;
    }

    if (!accepted) {
      // Restore saved state and stop
      unsafe {
        for (let i: i32 = 0; i < n; i += 1) {
          x[unknownVars[i]] = xSave[i];
        }
      }
      break;
    }

    result.residualNorm = normCur;
    if (normCur <= effTol) {
      result.converged = true;
      return result;
    }
  }
  return result;
}
