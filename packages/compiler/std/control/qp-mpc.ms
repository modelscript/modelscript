// SPDX-License-Identifier: AGPL-3.0-or-later
// Box-Constrained Quadratic Programming, CBF-CLF Safety Filter, & Direct Collocation MPC:
// - Nesterov/FISTA Projected-Gradient Box-QP Solver with Adaptive Restart (solveBoxQp)
// - Closed-Form Control Barrier Function Safety Filter (cbfClfFilter)
// - Scalar Trajectory Optimization via Direct Collocation + Box-QP (directCollocate)

import { stdScratchAlloc as scratchAlloc, stdScratchMark as scratchMark, stdScratchReset as scratchReset } from "../alloc/arena";
import { clampF64, fabs, fmax, fmin, isFiniteF64, sqrtF64 } from "../math/elementary";

@inline
function zeroVecF64(v: ptr<f64>, n: i32): void {
  for (let i: i32 = 0; i < n; i += 1) {
    v[i] = 0.0;
  }
}

// Solves min 0.5 * x^T H x + g^T x  s.t.  lb <= x <= ub
// using Nesterov accelerated projected gradient with O'Donoghue-Candes adaptive restart.
// Returns iteration count (>= 0) on convergence, or -1 on invalid input / maxIters reached.
export function solveBoxQp(
  n: i32,
  hMat: ptr<f64>,
  gVec: ptr<f64>,
  lb: ptr<f64>,
  ub: ptr<f64>,
  outX: ptr<f64>,
  maxIters: i32,
  tol: f64
): i32 {
  if (
    n <= 0 ||
    maxIters <= 0 ||
    (hMat as usize) == (0usize) ||
    (gVec as usize) == (0usize) ||
    (lb as usize) == (0usize) ||
    (ub as usize) == (0usize) ||
    (outX as usize) == (0usize)
  ) {
    return -1;
  }

  for (let i: i32 = 0; i < n; i += 1) {
    if (lb[i] > ub[i]) return -1;
  }

  let mark: usize = scratchMark();
  let hSym: ptr<f64> = scratchAlloc(n * n * 8) as ptr<f64>;
  let x: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let y: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let xNext: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;
  let grad: ptr<f64> = scratchAlloc(n * 8) as ptr<f64>;

  // Symmetrize H and compute Gershgorin upper bound L >= lambda_max(H)
  let lip: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let rowAbs: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      let val: f64 = 0.5 * (hMat[i * n + j] + hMat[j * n + i]);
      hSym[i * n + j] = val;
      rowAbs += fabs(val);
    }
    if (rowAbs > lip) lip = rowAbs;
  }
  if (lip < 1.0e-12) lip = 1.0;
  let alpha: f64 = 1.0 / lip;
  let effTol: f64 = tol if tol > 0.0 else 1.0e-8;

  for (let i: i32 = 0; i < n; i += 1) {
    let xi: f64 = clampF64(outX[i], lb[i], ub[i]);
    x[i] = xi;
    y[i] = xi;
  }

  // Fast check if initial point already satisfies box KKT conditions
  let initKkt: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let gi: f64 = gVec[i];
    let rowOff: i32 = i * n;
    for (let j: i32 = 0; j < n; j += 1) {
      gi += hSym[rowOff + j] * x[j];
    }
    let viol: f64 = 0.0;
    if (x[i] <= lb[i] + 1.0e-12 && ub[i] - lb[i] > 1.0e-12) {
      viol = -gi if gi < 0.0 else 0.0;
    } else if (x[i] >= ub[i] - 1.0e-12 && ub[i] - lb[i] > 1.0e-12) {
      viol = gi if gi > 0.0 else 0.0;
    } else if (ub[i] - lb[i] > 1.0e-12) {
      viol = fabs(gi);
    }
    if (viol > initKkt) initKkt = viol;
  }
  if (initKkt <= effTol) {
    for (let i: i32 = 0; i < n; i += 1) outX[i] = x[i];
    scratchReset(mark);
    return 0;
  }

  let tMom: f64 = 1.0;
  for (let iter: i32 = 0; iter < maxIters; iter += 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      let gi: f64 = gVec[i];
      let rowOff: i32 = i * n;
      for (let j: i32 = 0; j < n; j += 1) {
        gi += hSym[rowOff + j] * y[j];
      }
      grad[i] = gi;
    }

    let stepDiff: f64 = 0.0;
    let restartDot: f64 = 0.0;
    for (let i: i32 = 0; i < n; i += 1) {
      let xn: f64 = clampF64(y[i] - alpha * grad[i], lb[i], ub[i]);
      xNext[i] = xn;
      let d: f64 = fabs(xn - x[i]);
      if (d > stepDiff) stepDiff = d;
      restartDot += (y[i] - xn) * (xn - x[i]);
    }

    // Check KKT residual at xNext every iteration when step is small (or every 8 steps)
    if (stepDiff <= effTol * fmax(alpha, 1.0) || (iter & 7) == 7) {
      let kktMax: f64 = 0.0;
      for (let i: i32 = 0; i < n; i += 1) {
        let gi: f64 = gVec[i];
        let rowOff: i32 = i * n;
        for (let j: i32 = 0; j < n; j += 1) {
          gi += hSym[rowOff + j] * xNext[j];
        }
        let viol: f64 = 0.0;
        if (ub[i] - lb[i] <= 1.0e-12) {
          viol = 0.0;
        } else if (xNext[i] <= lb[i] + 1.0e-12) {
          viol = -gi if gi < 0.0 else 0.0;
        } else if (xNext[i] >= ub[i] - 1.0e-12) {
          viol = gi if gi > 0.0 else 0.0;
        } else {
          viol = fabs(gi);
        }
        if (viol > kktMax) kktMax = viol;
      }
      if (kktMax <= effTol) {
        for (let i: i32 = 0; i < n; i += 1) {
          outX[i] = xNext[i];
        }
        scratchReset(mark);
        return iter + 1;
      }
    }

    if (restartDot > 0.0) {
      tMom = 1.0;
      for (let i: i32 = 0; i < n; i += 1) {
        y[i] = xNext[i];
        x[i] = xNext[i];
      }
    } else {
      let tNext: f64 = 0.5 * (1.0 + sqrtF64(1.0 + 4.0 * tMom * tMom));
      let beta: f64 = (tMom - 1.0) / tNext;
      for (let i: i32 = 0; i < n; i += 1) {
        y[i] = xNext[i] + beta * (xNext[i] - x[i]);
        x[i] = xNext[i];
      }
      tMom = tNext;
    }
  }

  for (let i: i32 = 0; i < n; i += 1) {
    outX[i] = x[i];
  }
  scratchReset(mark);
  return -1;
}

// Closed-form 1D CBF-CLF safety filter:
//   min_u (u - uNom)^2
//   s.t.  Lfh + Lgh * u + alpha * h >= 0  and  uMin <= u <= uMax
// Returns 0 if uNom unchanged & feasible, 1 if modified & feasible, -1 if infeasible (safest fallback).
export function cbfClfFilter(
  uNom: f64,
  h: f64,
  lfh: f64,
  lgh: f64,
  alpha: f64,
  uMin: f64,
  uMax: f64,
  outSafeU: ptr<f64>
): i32 {
  if ((outSafeU as usize) == (0usize)) return -1;
  if (uMin > uMax || !isFiniteF64(uNom) || !isFiniteF64(h) || !isFiniteF64(lfh) || !isFiniteF64(lgh)) {
    outSafeU[0] = uNom;
    return -1;
  }

  let rhs: f64 = -(lfh + alpha * h);
  let uSafe: f64 = clampF64(uNom, uMin, uMax);

  if (fabs(lgh) <= 1.0e-15) {
    outSafeU[0] = uSafe;
    if (lfh + alpha * h < -1.0e-12) return -1;
    return 0 if fabs(uSafe - uNom) <= 1.0e-12 else 1;
  }

  if (lgh > 0.0) {
    let bound: f64 = rhs / lgh;
    let effLo: f64 = fmax(uMin, bound);
    if (effLo > uMax + 1.0e-12) {
      outSafeU[0] = uMax;
      return -1;
    }
    if (effLo > uMax) effLo = uMax;
    uSafe = clampF64(uNom, effLo, uMax);
  } else {
    let bound: f64 = rhs / lgh;
    let effHi: f64 = fmin(uMax, bound);
    if (uMin > effHi + 1.0e-12) {
      outSafeU[0] = uMin;
      return -1;
    }
    if (effHi < uMin) effHi = uMin;
    uSafe = clampF64(uNom, uMin, effHi);
  }

  outSafeU[0] = uSafe;
  return 0 if fabs(uSafe - uNom) <= 1.0e-12 else 1;
}

// Optimizes 1D scalar trajectory dx/dt = u over nSteps intervals of size dt:
//   min  0.5 * sum_{k=1..nSteps} qWeight * (x_k - xTarget)^2 + 0.5 * sum_{k=0..nSteps-1} rWeight * u_k^2
//   s.t. x_0 = x0,  x_{k+1} = x_k + dt * u_k,  uMin <= u_k <= uMax
// Writes outX[0..nSteps] and outU[0..nSteps-1]; returns optimal objective cost (or -1.0 on error).
export function directCollocate(
  nSteps: i32,
  dt: f64,
  x0: f64,
  xTarget: f64,
  uMin: f64,
  uMax: f64,
  qWeight: f64,
  rWeight: f64,
  outX: ptr<f64>,
  outU: ptr<f64>
): f64 {
  if (
    nSteps <= 0 ||
    dt <= 0.0 ||
    uMin > uMax ||
    (outX as usize) == (0usize) ||
    (outU as usize) == (0usize)
  ) {
    return -1.0;
  }

  let mark: usize = scratchMark();
  let hMat: ptr<f64> = scratchAlloc(nSteps * nSteps * 8) as ptr<f64>;
  let gVec: ptr<f64> = scratchAlloc(nSteps * 8) as ptr<f64>;
  let lb: ptr<f64> = scratchAlloc(nSteps * 8) as ptr<f64>;
  let ub: ptr<f64> = scratchAlloc(nSteps * 8) as ptr<f64>;

  zeroVecF64(hMat, nSteps * nSteps);
  let dx0: f64 = x0 - xTarget;
  let qDt: f64 = qWeight * dt;
  let qDt2: f64 = qDt * dt;

  // Assemble exact condensed Hessian H = L^T Q L + R and gradient g = L^T Q (x0 - xTarget)
  for (let i: i32 = 0; i < nSteps; i += 1) {
    lb[i] = uMin;
    ub[i] = uMax;
    outU[i] = clampF64(0.0, uMin, uMax);
    gVec[i] = qDt * dx0 * ((nSteps - i) as f64);
    for (let j: i32 = 0; j <= i; j += 1) {
      let overlap: i32 = nSteps - i; // since i >= j, max(i, j) = i
      let val: f64 = qDt2 * (overlap as f64);
      if (i == j) val += rWeight;
      hMat[i * nSteps + j] = val;
      hMat[j * nSteps + i] = val;
    }
  }

  solveBoxQp(nSteps, hMat, gVec, lb, ub, outU, 2000, 1.0e-8);

  outX[0] = x0;
  let cost: f64 = 0.0;
  for (let k: i32 = 0; k < nSteps; k += 1) {
    let uk: f64 = outU[k];
    let xNext: f64 = outX[k] + dt * uk;
    outX[k + 1] = xNext;
    let err: f64 = xNext - xTarget;
    cost += 0.5 * qWeight * err * err + 0.5 * rWeight * uk * uk;
  }

  scratchReset(mark);
  return cost;
}
