// SPDX-License-Identifier: AGPL-3.0-or-later
// Damped/Dense Newton-Raphson Nonlinear System Solver over f64.
import { stdAlloc } from "../alloc/arena";
import { fabs } from "./elementary";
import { denseSolveGaussian } from "./sparse-matrix";

// Single general n x n Newton-Raphson step: x <- x - J^{-1} f(x).
// Returns infinity-norm step size ||dx||_inf, or -1.0 if Jacobian is singular.
export function newtonStepDense(n: i32, xVec: ptr<f64>, fVec: ptr<f64>, jacMat: ptr<f64>): f64 {
  if (n <= 0) return -1.0;
  let dx: ptr<f64> = stdAlloc(n * 8) as ptr<f64>;
  if (!denseSolveGaussian(n, jacMat, fVec, dx)) return -1.0;
  let maxStep: f64 = 0.0;
  for (let i: i32 = 0; i < n; i++) {
    let s: f64 = fabs(dx[i]);
    if (s > maxStep) maxStep = s;
    xVec[i] = xVec[i] - dx[i];
  }
  return maxStep;
}

// Solve 2x2 nonlinear system:
//   f0(x, y) = x + y - targetSum = 0
//   f1(x, y) = x^2 + y^2 - targetSqSum = 0
// Writes solution to outXY[0..1] and returns iteration count (> 0) or -1 on failure.
export function newtonSolve2x2(
  x0: f64,
  y0: f64,
  targetSum: f64,
  targetSqSum: f64,
  outXY: ptr<f64>,
  maxIter: i32,
  tol: f64
): i32 {
  outXY[0] = x0;
  outXY[1] = y0;
  let f: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let j: ptr<f64> = stdAlloc(32) as ptr<f64>;

  for (let iter: i32 = 1; iter <= maxIter; iter++) {
    let x: f64 = outXY[0];
    let y: f64 = outXY[1];
    f[0] = x + y - targetSum;
    f[1] = x * x + y * y - targetSqSum;
    let resNorm: f64 = fabs(f[0]) + fabs(f[1]);
    if (resNorm <= tol) return iter;

    j[0] = 1.0;
    j[1] = 1.0;
    j[2] = 2.0 * x;
    j[3] = 2.0 * y;

    let step: f64 = newtonStepDense(2, outXY, f, j);
    if (step < 0.0) return -1;
    if (step <= tol) return iter;
  }
  return -1;
}
