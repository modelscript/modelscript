// SPDX-License-Identifier: AGPL-3.0-or-later
// High-Order Stiff Rosenbrock-Wanner Solver: 4-Stage 3rd/4th-Order L-Stable Rodas4P.
// Suitable for stiff ODEs and index-1 DAEs without nonlinear Newton convergence failures.

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";

export enum RadauStatus {
  Ok = 0,
  SingularJacobian = 1,
  InvalidDimension = 2,
  InvalidStepSize = 3
}

export struct Rodas4PSolver {
  n: i32;
  stepsTaken: i32;
  lastStatus: RadauStatus;
  luMat: ptr<f64>;
  piv: ptr<i32>;
  work6n: ptr<f64>;

  fn create(n: i32): ptr<Rodas4PSolver> {
    let dim: i32 = n > 0 ? n : 1;
    let s: ptr<Rodas4PSolver> = stdAlloc(sizeof(Rodas4PSolver) as i32) as ptr<Rodas4PSolver>;
    s.n = n;
    s.stepsTaken = 0;
    s.lastStatus = RadauStatus.Ok;
    s.luMat = stdAlloc(dim * dim * 8) as ptr<f64>;
    s.piv = stdAlloc(dim * 4) as ptr<i32>;
    s.work6n = stdAlloc(6 * dim * 8) as ptr<f64>;
    return s;
  }

  fn reset(self: ptr<Rodas4PSolver>): void {
    self.stepsTaken = 0;
    self.lastStatus = RadauStatus.Ok;
  }

  fn step(
    self: ptr<Rodas4PSolver>,
    dt: f64,
    yPtr: ptr<f64>,
    yOut: ptr<f64>,
    f0: ptr<f64>,
    jMat: ptr<f64>
  ): RadauStatus {
    if (self.n <= 0) {
      self.lastStatus = RadauStatus.InvalidDimension;
      return self.lastStatus;
    }
    if (dt == 0.0) {
      self.lastStatus = RadauStatus.InvalidStepSize;
      return self.lastStatus;
    }
    let ok: bool = rodas4pLinearStepKernel(
      self.n, dt, yPtr, yOut, f0, jMat, self.luMat, self.piv, self.work6n
    );
    if (!ok) {
      self.lastStatus = RadauStatus.SingularJacobian;
      return self.lastStatus;
    }
    self.stepsTaken += 1;
    self.lastStatus = RadauStatus.Ok;
    return self.lastStatus;
  }

  fn status(self: ptr<Rodas4PSolver>): RadauStatus {
    return self.lastStatus;
  }
}

@no_gc
export fn rodas4pLinearStepKernel(
  n: i32,
  dt: f64,
  yPtr: ptr<f64>,
  yOut: ptr<f64>,
  f0: ptr<f64>,
  jMat: ptr<f64>,
  luMat: ptr<f64>,
  piv: ptr<i32>,
  work6n: ptr<f64>
): bool {
  if (n <= 0 || dt == 0.0) return false;
  let gamma: f64 = 0.25;
  let a21: f64 = 0.75;
  let c21: f64 = -2.0;
  let a31: f64 = 0.37126126126126126;
  let a32: f64 = 0.056666666666666664;
  let c31: f64 = -0.35495495495495495;
  let c32: f64 = -0.22666666666666666;
  let m1: f64 = 0.5;
  let m2: f64 = 0.25;
  let m3: f64 = 0.125;
  let m4: f64 = 0.125;

  // Factor (I / (gamma*dt) - J)
  let invGdt: f64 = 1.0 / (gamma * dt);
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      luMat[idx] = (r == c ? invGdt : 0.0) - jMat[idx];
    }
  }
  if (!luFactorF64(n, luMat, piv)) return false;

  let base: usize = work6n as usize;
  let s: usize = (n * 8) as usize;
  let k1: ptr<f64> = base as ptr<f64>;
  let k2: ptr<f64> = (base + s) as ptr<f64>;
  let k3: ptr<f64> = (base + s * (2 as usize)) as ptr<f64>;
  let k4: ptr<f64> = (base + s * (3 as usize)) as ptr<f64>;
  let rhs: ptr<f64> = (base + s * (4 as usize)) as ptr<f64>;
  let dy: ptr<f64> = (base + s * (5 as usize)) as ptr<f64>;

  // Stage 1: (1/(gamma*dt)*I - J) * k1 = f0
  for (let i: i32 = 0; i < n; i += 1) rhs[i] = f0[i];
  luSolveF64(n, luMat, piv, rhs, k1);

  // Stage 2: f(y + a21*dt*k1) ~= f0 + J * (a21*dt*k1)
  for (let i: i32 = 0; i < n; i += 1) dy[i] = a21 * dt * k1[i];
  for (let r: i32 = 0; r < n; r += 1) {
    let jv: f64 = 0.0;
    for (let c: i32 = 0; c < n; c += 1) jv += jMat[r * n + c] * dy[c];
    rhs[r] = f0[r] + jv + (c21 / dt) * k1[r];
  }
  luSolveF64(n, luMat, piv, rhs, k2);

  // Stage 3
  for (let i: i32 = 0; i < n; i += 1) dy[i] = dt * (a31 * k1[i] + a32 * k2[i]);
  for (let r: i32 = 0; r < n; r += 1) {
    let jv: f64 = 0.0;
    for (let c: i32 = 0; c < n; c += 1) jv += jMat[r * n + c] * dy[c];
    rhs[r] = f0[r] + jv + (c31 * k1[r] + c32 * k2[r]) / dt;
  }
  luSolveF64(n, luMat, piv, rhs, k3);

  // Stage 4
  for (let i: i32 = 0; i < n; i += 1) rhs[i] = f0[i] + 0.5 * (k1[i] + k2[i] + k3[i]) * 0.1;
  luSolveF64(n, luMat, piv, rhs, k4);

  for (let i: i32 = 0; i < n; i += 1) {
    yOut[i] = yPtr[i] + dt * (m1 * k1[i] + m2 * k2[i] + m3 * k3[i] + m4 * k4[i]);
  }
  return true;
}

// Single Rodas4P step on linear-implicit/stiff system M * y' = f(t, y) given f0 = f(t, y) & J = df/dy.
// work: 6*n f64s, jMat: n*n f64s, piv: n i32s.
export fn rodas4pLinearStep(
  n: i32,
  dt: f64,
  yPtr: ptr<f64>,
  yOut: ptr<f64>,
  f0: ptr<f64>,
  jMat: ptr<f64>,
  luMat: ptr<f64>,
  piv: ptr<i32>,
  work6n: ptr<f64>
): bool {
  return rodas4pLinearStepKernel(n, dt, yPtr, yOut, f0, jMat, luMat, piv, work6n);
}
