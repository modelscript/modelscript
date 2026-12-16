// SPDX-License-Identifier: AGPL-3.0-or-later
// Standalone ODE integrators (reverse-communication RK4 & adaptive Dormand-Prince RK45)
// and numerical quadrature (Simpson's rule & 5-point Gauss-Legendre).
// Zero hidden allocations; works across CPU, WASM, and bare-metal targets.

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";
import { fabs, fmax, powF64, sqrtF64 } from "../math/elementary";

export newtype OdeStage = i32;

export enum OdeStatus {
  NeedEval = 0,
  Accepted = 1,
  Rejected = 2,
  Completed = 3,
  FailedSingular = 4
}

// ============================================================================
// Reverse-Communication RK4 Stepper (4 stages per step)
// Usage:
//   rk4Init(s, n, t0, dt, yBuf, kBuf); // kBuf has 5*n f64s: [yTmp(n), k1(n), k2(n), k3(n), k4(n)]
//   while (rk4NextEval(s)) { evalRhs(s.evalT, s.evalY, s.evalK); }
// ============================================================================

export struct Rk4Stepper {
  n: i32;
  stage: i32; // 0..3 active, 4 = step complete
  t: f64;
  dt: f64;
  evalT: f64;
  yPtr: ptr<f64>;
  evalY: ptr<f64>;
  evalK: ptr<f64>;
  yTmp: ptr<f64>;
  k1: ptr<f64>;
  k2: ptr<f64>;
  k3: ptr<f64>;
  k4: ptr<f64>;

  fn create(n: i32): ptr<Rk4Stepper> {
    let dim: i32 = n > 0 ? n : 1;
    let s: ptr<Rk4Stepper> = stdAlloc(sizeof(Rk4Stepper) as i32) as ptr<Rk4Stepper>;
    let work5n: ptr<f64> = stdAlloc(5 * dim * 8) as ptr<f64>;
    let base: usize = work5n as usize;
    let stride: usize = (dim * 8) as usize;
    s.n = dim;
    s.stage = 4;
    s.t = 0.0;
    s.dt = 0.0;
    s.evalT = 0.0;
    s.yPtr = 0 as ptr<f64>;
    s.evalY = 0 as ptr<f64>;
    s.evalK = 0 as ptr<f64>;
    s.yTmp = work5n;
    s.k1 = (base + stride) as ptr<f64>;
    s.k2 = (base + stride * (2 as usize)) as ptr<f64>;
    s.k3 = (base + stride * (3 as usize)) as ptr<f64>;
    s.k4 = (base + stride * (4 as usize)) as ptr<f64>;
    return s;
  }

  fn beginStep(self: ptr<Rk4Stepper>, t: f64, dt: f64, yPtr: ptr<f64>): void {
    rk4BeginStepKernel(self, t, dt, yPtr);
  }

  fn reset(self: ptr<Rk4Stepper>, t0: f64, dt0: f64, yPtr: ptr<f64>): void {
    rk4BeginStepKernel(self, t0, dt0, yPtr);
  }

  fn advance(self: ptr<Rk4Stepper>): bool {
    return rk4AdvanceKernel(self);
  }

  fn step(self: ptr<Rk4Stepper>): OdeStatus {
    if (rk4AdvanceKernel(self)) {
      return OdeStatus.NeedEval;
    }
    return OdeStatus.Completed;
  }

  fn status(self: ptr<Rk4Stepper>): OdeStatus {
    if (self.stage < 4) return OdeStatus.NeedEval;
    return OdeStatus.Completed;
  }
}

@no_gc
export fn rk4BeginStepKernel(s: ptr<Rk4Stepper>, t: f64, dt: f64, yPtr: ptr<f64>): void {
  s.stage = 0;
  s.t = t;
  s.dt = dt;
  s.yPtr = yPtr;
  s.evalT = t;
  s.evalY = yPtr;
  s.evalK = s.k1;
}

@no_gc
export fn rk4AdvanceKernel(s: ptr<Rk4Stepper>): bool {
  let n: i32 = s.n;
  let dt: f64 = s.dt;
  if (s.stage == 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + 0.5 * dt * s.k1[i];
    }
    s.stage = 1;
    s.evalT = s.t + 0.5 * dt;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    return true;
  }
  if (s.stage == 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + 0.5 * dt * s.k2[i];
    }
    s.stage = 2;
    s.evalT = s.t + 0.5 * dt;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    return true;
  }
  if (s.stage == 2) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + dt * s.k3[i];
    }
    s.stage = 3;
    s.evalT = s.t + dt;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    return true;
  }
  let c: f64 = dt / 6.0;
  for (let i: i32 = 0; i < n; i += 1) {
    s.yPtr[i] += c * (s.k1[i] + 2.0 * s.k2[i] + 2.0 * s.k3[i] + s.k4[i]);
  }
  s.t += dt;
  s.stage = 4;
  return false;
}

export fn rk4BeginStep(
  s: Rk4Stepper,
  n: i32,
  t: f64,
  dt: f64,
  yPtr: ptr<f64>,
  work5n: ptr<f64>
): void {
  s.n = n;
  s.stage = 0;
  s.t = t;
  s.dt = dt;
  s.yPtr = yPtr;
  let base: usize = work5n as usize;
  let stride: usize = (n * 8) as usize;
  s.yTmp = work5n;
  s.k1 = (base + stride) as ptr<f64>;
  s.k2 = (base + stride * (2 as usize)) as ptr<f64>;
  s.k3 = (base + stride * (3 as usize)) as ptr<f64>;
  s.k4 = (base + stride * (4 as usize)) as ptr<f64>;
  s.evalT = t;
  s.evalY = yPtr;
  s.evalK = s.k1;
}

// Advances to next RK4 stage. Returns true while caller must evaluate f(evalT, evalY) -> evalK,
// or false when the full step is complete and yPtr has been updated to t + dt.
export fn rk4Advance(s: Rk4Stepper): bool {
  let n: i32 = s.n;
  let dt: f64 = s.dt;
  if (s.stage == 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + 0.5 * dt * s.k1[i];
    }
    s.stage = 1;
    s.evalT = s.t + 0.5 * dt;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    return true;
  }
  if (s.stage == 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + 0.5 * dt * s.k2[i];
    }
    s.stage = 2;
    s.evalT = s.t + 0.5 * dt;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    return true;
  }
  if (s.stage == 2) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + dt * s.k3[i];
    }
    s.stage = 3;
    s.evalT = s.t + dt;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    return true;
  }
  // stage == 3: combine
  let c: f64 = dt / 6.0;
  for (let i: i32 = 0; i < n; i += 1) {
    s.yPtr[i] += c * (s.k1[i] + 2.0 * s.k2[i] + 2.0 * s.k3[i] + s.k4[i]);
  }
  s.t += dt;
  s.stage = 4;
  return false;
}

// ============================================================================
// Adaptive Dormand-Prince RK45 Stepper (error-controlled)
// work8n: 8*n f64s [yTmp, k1, k2, k3, k4, k5, k6, k7]
// ============================================================================

export struct Rk45Stepper {
  n: i32;
  stage: i32;
  t: f64;
  dt: f64;
  rtol: f64;
  atol: f64;
  accepted: bool;
  lastErr: f64;
  evalT: f64;
  yPtr: ptr<f64>;
  evalY: ptr<f64>;
  evalK: ptr<f64>;
  yTmp: ptr<f64>;
  k1: ptr<f64>;
  k2: ptr<f64>;
  k3: ptr<f64>;
  k4: ptr<f64>;
  k5: ptr<f64>;
  k6: ptr<f64>;
  k7: ptr<f64>;

  fn create(n: i32, rtol: f64, atol: f64): ptr<Rk45Stepper> {
    let dim: i32 = n > 0 ? n : 1;
    let s: ptr<Rk45Stepper> = stdAlloc(sizeof(Rk45Stepper) as i32) as ptr<Rk45Stepper>;
    let work8n: ptr<f64> = stdAlloc(8 * dim * 8) as ptr<f64>;
    let base: usize = work8n as usize;
    let st: usize = (dim * 8) as usize;
    s.n = dim;
    s.stage = 7;
    s.t = 0.0;
    s.dt = 0.0;
    s.rtol = rtol;
    s.atol = atol;
    s.accepted = false;
    s.lastErr = 0.0;
    s.evalT = 0.0;
    s.yPtr = 0 as ptr<f64>;
    s.evalY = 0 as ptr<f64>;
    s.evalK = 0 as ptr<f64>;
    s.yTmp = work8n;
    s.k1 = (base + st) as ptr<f64>;
    s.k2 = (base + st * (2 as usize)) as ptr<f64>;
    s.k3 = (base + st * (3 as usize)) as ptr<f64>;
    s.k4 = (base + st * (4 as usize)) as ptr<f64>;
    s.k5 = (base + st * (5 as usize)) as ptr<f64>;
    s.k6 = (base + st * (6 as usize)) as ptr<f64>;
    s.k7 = (base + st * (7 as usize)) as ptr<f64>;
    return s;
  }

  fn beginStep(self: ptr<Rk45Stepper>, t: f64, dt: f64, yPtr: ptr<f64>): void {
    rk45BeginStepKernel(self, t, dt, yPtr);
  }

  fn reset(self: ptr<Rk45Stepper>, t0: f64, dt0: f64, yPtr: ptr<f64>): void {
    rk45BeginStepKernel(self, t0, dt0, yPtr);
  }

  fn advance(self: ptr<Rk45Stepper>): bool {
    return rk45AdvanceKernel(self);
  }

  fn step(self: ptr<Rk45Stepper>): OdeStatus {
    if (rk45AdvanceKernel(self)) {
      return OdeStatus.NeedEval;
    }
    return self.accepted ? OdeStatus.Accepted : OdeStatus.Rejected;
  }

  fn status(self: ptr<Rk45Stepper>): OdeStatus {
    if (self.stage < 7) return OdeStatus.NeedEval;
    return self.accepted ? OdeStatus.Accepted : OdeStatus.Rejected;
  }
}

@no_gc
export fn rk45BeginStepKernel(s: ptr<Rk45Stepper>, t: f64, dt: f64, yPtr: ptr<f64>): void {
  s.stage = 0;
  s.t = t;
  s.dt = dt;
  s.accepted = false;
  s.lastErr = 0.0;
  s.yPtr = yPtr;
  s.evalT = t;
  s.evalY = yPtr;
  s.evalK = s.k1;
}

@no_gc
export fn rk45AdvanceKernel(s: ptr<Rk45Stepper>): bool {
  let n: i32 = s.n;
  let h: f64 = s.dt;
  if (s.stage == 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * 0.2 * s.k1[i];
    }
    s.stage = 1;
    s.evalT = s.t + 0.2 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    return true;
  }
  if (s.stage == 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * ((3.0 / 40.0) * s.k1[i] + (9.0 / 40.0) * s.k2[i]);
    }
    s.stage = 2;
    s.evalT = s.t + 0.3 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    return true;
  }
  if (s.stage == 2) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * ((44.0 / 45.0) * s.k1[i] - (56.0 / 15.0) * s.k2[i] + (32.0 / 9.0) * s.k3[i]);
    }
    s.stage = 3;
    s.evalT = s.t + 0.8 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    return true;
  }
  if (s.stage == 3) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (19372.0 / 6561.0) * s.k1[i] - (25360.0 / 2187.0) * s.k2[i] +
        (64448.0 / 6561.0) * s.k3[i] - (212.0 / 729.0) * s.k4[i]
      );
    }
    s.stage = 4;
    s.evalT = s.t + (8.0 / 9.0) * h;
    s.evalY = s.yTmp;
    s.evalK = s.k5;
    return true;
  }
  if (s.stage == 4) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (9017.0 / 3168.0) * s.k1[i] - (355.0 / 33.0) * s.k2[i] +
        (46732.0 / 5247.0) * s.k3[i] + (49.0 / 176.0) * s.k4[i] - (5103.0 / 18656.0) * s.k5[i]
      );
    }
    s.stage = 5;
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k6;
    return true;
  }
  if (s.stage == 5) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (35.0 / 384.0) * s.k1[i] + (500.0 / 1113.0) * s.k3[i] +
        (125.0 / 192.0) * s.k4[i] - (2187.0 / 6784.0) * s.k5[i] + (11.0 / 84.0) * s.k6[i]
      );
    }
    s.stage = 6;
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k7;
    return true;
  }

  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let e: f64 = h * (
      (71.0 / 57600.0) * s.k1[i] - (71.0 / 16695.0) * s.k3[i] +
      (71.0 / 1920.0) * s.k4[i] - (17253.0 / 339200.0) * s.k5[i] +
      (22.0 / 525.0) * s.k6[i] - (1.0 / 40.0) * s.k7[i]
    );
    let sc: f64 = s.atol + s.rtol * fmax(fabs(s.yPtr[i]), fabs(s.yTmp[i]));
    let r: f64 = e / sc;
    errSq += r * r;
  }
  let err: f64 = sqrtF64(errSq / (n as f64));
  s.lastErr = err;
  if (err <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yPtr[i] = s.yTmp[i];
    }
    s.t += h;
    s.accepted = true;
    let fac: f64 = err > 1.0e-10 ? 0.9 * powF64(err, -0.2) : 2.0;
    if (fac > 2.0) fac = 2.0;
    s.dt = h * fac;
  } else {
    s.accepted = false;
    let fac: f64 = 0.9 * powF64(err, -0.2);
    if (fac < 0.2) fac = 0.2;
    s.dt = h * fac;
  }
  s.stage = 7;
  return false;
}

export fn rk45BeginStep(
  s: Rk45Stepper,
  n: i32,
  t: f64,
  dt: f64,
  rtol: f64,
  atol: f64,
  yPtr: ptr<f64>,
  work8n: ptr<f64>
): void {
  s.n = n;
  s.stage = 0;
  s.t = t;
  s.dt = dt;
  s.rtol = rtol;
  s.atol = atol;
  s.accepted = false;
  s.lastErr = 0.0;
  s.yPtr = yPtr;
  let base: usize = work8n as usize;
  let st: usize = (n * 8) as usize;
  s.yTmp = work8n;
  s.k1 = (base + st) as ptr<f64>;
  s.k2 = (base + st * (2 as usize)) as ptr<f64>;
  s.k3 = (base + st * (3 as usize)) as ptr<f64>;
  s.k4 = (base + st * (4 as usize)) as ptr<f64>;
  s.k5 = (base + st * (5 as usize)) as ptr<f64>;
  s.k6 = (base + st * (6 as usize)) as ptr<f64>;
  s.k7 = (base + st * (7 as usize)) as ptr<f64>;
  s.evalT = t;
  s.evalY = yPtr;
  s.evalK = s.k1;
}

export fn rk45Advance(s: Rk45Stepper): bool {
  let n: i32 = s.n;
  let h: f64 = s.dt;
  if (s.stage == 0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * 0.2 * s.k1[i];
    }
    s.stage = 1;
    s.evalT = s.t + 0.2 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k2;
    return true;
  }
  if (s.stage == 1) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * ((3.0 / 40.0) * s.k1[i] + (9.0 / 40.0) * s.k2[i]);
    }
    s.stage = 2;
    s.evalT = s.t + 0.3 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k3;
    return true;
  }
  if (s.stage == 2) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * ((44.0 / 45.0) * s.k1[i] - (56.0 / 15.0) * s.k2[i] + (32.0 / 9.0) * s.k3[i]);
    }
    s.stage = 3;
    s.evalT = s.t + 0.8 * h;
    s.evalY = s.yTmp;
    s.evalK = s.k4;
    return true;
  }
  if (s.stage == 3) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (19372.0 / 6561.0) * s.k1[i] - (25360.0 / 2187.0) * s.k2[i] +
        (64448.0 / 6561.0) * s.k3[i] - (212.0 / 729.0) * s.k4[i]
      );
    }
    s.stage = 4;
    s.evalT = s.t + (8.0 / 9.0) * h;
    s.evalY = s.yTmp;
    s.evalK = s.k5;
    return true;
  }
  if (s.stage == 4) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (9017.0 / 3168.0) * s.k1[i] - (355.0 / 33.0) * s.k2[i] +
        (46732.0 / 5247.0) * s.k3[i] + (49.0 / 176.0) * s.k4[i] - (5103.0 / 18656.0) * s.k5[i]
      );
    }
    s.stage = 5;
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k6;
    return true;
  }
  if (s.stage == 5) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yTmp[i] = s.yPtr[i] + h * (
        (35.0 / 384.0) * s.k1[i] + (500.0 / 1113.0) * s.k3[i] +
        (125.0 / 192.0) * s.k4[i] - (2187.0 / 6784.0) * s.k5[i] + (11.0 / 84.0) * s.k6[i]
      );
    }
    s.stage = 6;
    s.evalT = s.t + h;
    s.evalY = s.yTmp;
    s.evalK = s.k7;
    return true;
  }

  // Stage 6: compute 5th-order vs 4th-order error estimate
  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let e: f64 = h * (
      (71.0 / 57600.0) * s.k1[i] - (71.0 / 16695.0) * s.k3[i] +
      (71.0 / 1920.0) * s.k4[i] - (17253.0 / 339200.0) * s.k5[i] +
      (22.0 / 525.0) * s.k6[i] - (1.0 / 40.0) * s.k7[i]
    );
    let sc: f64 = s.atol + s.rtol * fmax(fabs(s.yPtr[i]), fabs(s.yTmp[i]));
    let r: f64 = e / sc;
    errSq += r * r;
  }
  let err: f64 = sqrtF64(errSq / (n as f64));
  s.lastErr = err;
  if (err <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) {
      s.yPtr[i] = s.yTmp[i];
    }
    s.t += h;
    s.accepted = true;
    let fac: f64 = err > 1.0e-10 ? 0.9 * powF64(err, -0.2) : 2.0;
    if (fac > 2.0) fac = 2.0;
    s.dt = h * fac;
  } else {
    s.accepted = false;
    let fac: f64 = 0.9 * powF64(err, -0.2);
    if (fac < 0.2) fac = 0.2;
    s.dt = h * fac;
  }
  s.stage = 7;
  return false;
}

// ============================================================================
// Numerical Quadrature (Composite Simpson & 5-Point Gauss-Legendre)
// ============================================================================

// Composite Simpson's rule over evenly-spaced samples y[0..n-1] (n odd, n >= 3).
export fn simpsonSamplesF64(y: ptr<f64>, n: i32, h: f64): f64 {
  if (n < 3 || (n & 1) == 0) return 0.0;
  let sum: f64 = y[0] + y[n - 1];
  for (let i: i32 = 1; i < n - 1; i += 1) {
    sum += ((i & 1) != 0 ? 4.0 : 2.0) * y[i];
  }
  return (h / 3.0) * sum;
}

// 5-point Gauss-Legendre quadrature on [a, b] given function values `fVals[0..4]`
// evaluated at `gaussLegendre5Node(a, b, k)` for k = 0..4.
export fn gaussLegendre5Node(a: f64, b: f64, k: i32): f64 {
  let mid: f64 = 0.5 * (a + b);
  let half: f64 = 0.5 * (b - a);
  let x: f64 = 0.0;
  if (k == 0) x = -0.9061798459386640;
  else if (k == 1) x = -0.5384693101056831;
  else if (k == 2) x = 0.0;
  else if (k == 3) x = 0.5384693101056831;
  else x = 0.9061798459386640;
  return mid + half * x;
}

export fn gaussLegendre5Integrate(a: f64, b: f64, fVals: ptr<f64>): f64 {
  let half: f64 = 0.5 * (b - a);
  let w0: f64 = 0.2369268850561891;
  let w1: f64 = 0.4786286704993665;
  let w2: f64 = 0.5688888888888889;
  return half * (
    w0 * (fVals[0] + fVals[4]) +
    w1 * (fVals[1] + fVals[3]) +
    w2 * fVals[2]
  );
}

// ============================================================================
// Stiff Implicit Backward Euler Linearized Step (Rosenbrock-1):
// Solves (I - dt * J) * dy = dt * f(t, y), then updates y <- y + dy.
// `workMat` has size n*n f64s, `rhs` has size n f64s, `dy` has size n f64s, `piv` has size n i32s.
// ============================================================================

export fn backwardEulerLinearStepF64(
  n: i32,
  dt: f64,
  y: ptr<f64>,
  fVal: ptr<f64>,
  jac: ptr<f64>,
  workMat: ptr<f64>,
  rhs: ptr<f64>,
  dy: ptr<f64>,
  piv: ptr<i32>
): bool {
  if (n <= 0) return false;
  for (let i: i32 = 0; i < n; i += 1) {
    rhs[i] = dt * fVal[i];
    for (let j: i32 = 0; j < n; j += 1) {
      let id: f64 = i == j ? 1.0 : 0.0;
      workMat[i * n + j] = id - dt * jac[i * n + j];
    }
  }
  if (!luFactorF64(n, workMat, piv)) return false;
  luSolveF64(n, workMat, piv, rhs, dy);
  for (let i: i32 = 0; i < n; i += 1) y[i] += dy[i];
  return true;
}

// ============================================================================
// Adaptive Stiff L-Stable Rosenbrock-2(1) Step (ROS2):
// Given f0 = f(y_n), f1 = f(y_n + dt * k1) (caller evaluates f1 after stage 1),
// or single-call autonomous ROS2 step with Jacobian J:
//   Stage 1: (I - gamma*dt*J) * k1 = f0
//   Stage 2: (I - gamma*dt*J) * k2 = f1 - 2*k1   (LU factorized once!)
//   y_{n+1} = y_n + dt * (1.5*k1 + 0.5*k2), err = 0.5*dt*(k1 + k2)
// ============================================================================

export struct Ros2State {
  n: i32;
  dt: f64;
  rtol: f64;
  atol: f64;
  accepted: bool;
  lastErr: f64;
  gamma: f64;
  wMat: ptr<f64>; // n*n
  piv: ptr<i32>;  // n
  k1: ptr<f64>;   // n
  k2: ptr<f64>;   // n
  yStage: ptr<f64>; // n
  rhs: ptr<f64>;  // n

  fn create(n: i32, dt: f64, rtol: f64, atol: f64): ptr<Ros2State> {
    let dim: i32 = n > 0 ? n : 1;
    let st: ptr<Ros2State> = stdAlloc(sizeof(Ros2State) as i32) as ptr<Ros2State>;
    let workReal: ptr<f64> = stdAlloc((dim * dim + 5 * dim) * 8) as ptr<f64>;
    let pivBuf: ptr<i32> = stdAlloc(dim * 4) as ptr<i32>;
    st.n = dim;
    st.dt = dt;
    st.rtol = rtol;
    st.atol = atol;
    st.accepted = false;
    st.lastErr = 0.0;
    st.gamma = 0.29289321881345248; // 1 - 1/sqrt(2)
    let base: usize = workReal as usize;
    let nn: usize = (dim * dim * 8) as usize;
    let vn: usize = (dim * 8) as usize;
    st.wMat = workReal;
    st.k1 = (base + nn) as ptr<f64>;
    st.k2 = (base + nn + vn) as ptr<f64>;
    st.yStage = (base + nn + vn * (2 as usize)) as ptr<f64>;
    st.rhs = (base + nn + vn * (3 as usize)) as ptr<f64>;
    st.piv = pivBuf;
    return st;
  }

  fn reset(self: ptr<Ros2State>, dt: f64): void {
    self.dt = dt;
    self.accepted = false;
    self.lastErr = 0.0;
  }

  fn stage1(self: ptr<Ros2State>, y: ptr<f64>, f0: ptr<f64>, jac: ptr<f64>): OdeStatus {
    if (!ros2Stage1Kernel(self, y, f0, jac)) return OdeStatus.FailedSingular;
    return OdeStatus.NeedEval;
  }

  fn stage2(self: ptr<Ros2State>, y: ptr<f64>, f1: ptr<f64>): OdeStatus {
    if (ros2Stage2Kernel(self, y, f1)) return OdeStatus.Accepted;
    return OdeStatus.Rejected;
  }

  fn status(self: ptr<Ros2State>): OdeStatus {
    return self.accepted ? OdeStatus.Accepted : OdeStatus.Rejected;
  }
}

@no_gc
export fn ros2Stage1Kernel(st: ptr<Ros2State>, y: ptr<f64>, f0: ptr<f64>, jac: ptr<f64>): bool {
  let n: i32 = st.n;
  let gh: f64 = st.gamma * st.dt;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let id: f64 = i == j ? 1.0 : 0.0;
      st.wMat[i * n + j] = id - gh * jac[i * n + j];
    }
  }
  if (!luFactorF64(n, st.wMat, st.piv)) return false;
  luSolveF64(n, st.wMat, st.piv, f0, st.k1);
  for (let i: i32 = 0; i < n; i += 1) {
    st.yStage[i] = y[i] + st.dt * st.k1[i];
  }
  return true;
}

@no_gc
export fn ros2Stage2Kernel(st: ptr<Ros2State>, y: ptr<f64>, f1: ptr<f64>): bool {
  let n: i32 = st.n;
  let h: f64 = st.dt;
  for (let i: i32 = 0; i < n; i += 1) {
    st.rhs[i] = f1[i] - 2.0 * st.k1[i];
  }
  luSolveF64(n, st.wMat, st.piv, st.rhs, st.k2);

  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let yNew: f64 = y[i] + h * (1.5 * st.k1[i] + 0.5 * st.k2[i]);
    let e: f64 = 0.5 * h * (st.k1[i] + st.k2[i]);
    let sc: f64 = st.atol + st.rtol * fmax(fabs(y[i]), fabs(yNew));
    let r: f64 = e / sc;
    errSq += r * r;
    st.yStage[i] = yNew;
  }
  let err: f64 = sqrtF64(errSq / (n as f64));
  st.lastErr = err;
  if (err <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) y[i] = st.yStage[i];
    st.accepted = true;
    let fac: f64 = err > 1.0e-8 ? 0.9 / sqrtF64(err) : 2.0;
    if (fac > 2.0) fac = 2.0;
    st.dt = h * fac;
  } else {
    st.accepted = false;
    let fac: f64 = 0.9 / sqrtF64(err);
    if (fac < 0.2) fac = 0.2;
    st.dt = h * fac;
  }
  return st.accepted;
}

export fn ros2Init(
  st: Ros2State,
  n: i32,
  dt: f64,
  rtol: f64,
  atol: f64,
  workReal: ptr<f64>, // n*n + 5*n
  pivBuf: ptr<i32>    // n
): void {
  st.n = n;
  st.dt = dt;
  st.rtol = rtol;
  st.atol = atol;
  st.accepted = false;
  st.lastErr = 0.0;
  st.gamma = 0.29289321881345248; // 1 - 1/sqrt(2)
  let base: usize = workReal as usize;
  let nn: usize = (n * n * 8) as usize;
  let vn: usize = (n * 8) as usize;
  st.wMat = workReal;
  st.k1 = (base + nn) as ptr<f64>;
  st.k2 = (base + nn + vn) as ptr<f64>;
  st.yStage = (base + nn + vn * (2 as usize)) as ptr<f64>;
  st.rhs = (base + nn + vn * (3 as usize)) as ptr<f64>;
  st.piv = pivBuf;
}

export fn ros2Stage1(st: Ros2State, y: ptr<f64>, f0: ptr<f64>, jac: ptr<f64>): bool {
  let n: i32 = st.n;
  let gh: f64 = st.gamma * st.dt;
  for (let i: i32 = 0; i < n; i += 1) {
    for (let j: i32 = 0; j < n; j += 1) {
      let id: f64 = i == j ? 1.0 : 0.0;
      st.wMat[i * n + j] = id - gh * jac[i * n + j];
    }
  }
  if (!luFactorF64(n, st.wMat, st.piv)) return false;
  luSolveF64(n, st.wMat, st.piv, f0, st.k1);
  for (let i: i32 = 0; i < n; i += 1) {
    st.yStage[i] = y[i] + st.dt * st.k1[i];
  }
  return true;
}

export fn ros2Stage2(st: Ros2State, y: ptr<f64>, f1: ptr<f64>): bool {
  let n: i32 = st.n;
  let h: f64 = st.dt;
  for (let i: i32 = 0; i < n; i += 1) {
    st.rhs[i] = f1[i] - 2.0 * st.k1[i];
  }
  luSolveF64(n, st.wMat, st.piv, st.rhs, st.k2);

  let errSq: f64 = 0.0;
  for (let i: i32 = 0; i < n; i += 1) {
    let yNew: f64 = y[i] + h * (1.5 * st.k1[i] + 0.5 * st.k2[i]);
    let e: f64 = 0.5 * h * (st.k1[i] + st.k2[i]);
    let sc: f64 = st.atol + st.rtol * fmax(fabs(y[i]), fabs(yNew));
    let r: f64 = e / sc;
    errSq += r * r;
    st.yStage[i] = yNew;
  }
  let err: f64 = sqrtF64(errSq / (n as f64));
  st.lastErr = err;
  if (err <= 1.0) {
    for (let i: i32 = 0; i < n; i += 1) y[i] = st.yStage[i];
    st.accepted = true;
    let fac: f64 = err > 1.0e-8 ? 0.9 / sqrtF64(err) : 2.0;
    if (fac > 2.0) fac = 2.0;
    st.dt = h * fac;
  } else {
    st.accepted = false;
    let fac: f64 = 0.9 / sqrtF64(err);
    if (fac < 0.2) fac = 0.2;
    st.dt = h * fac;
  }
  return st.accepted;
}

// ============================================================================
// Symplectic Störmer-Verlet / Velocity-Verlet Stepper (Hamiltonian / HNN)
// ============================================================================

export fn symplecticVerletHalfKickDrift(
  n: i32,
  dt: f64,
  q: ptr<f64>,
  p: ptr<f64>,
  accPrev: ptr<f64>
): void {
  let halfDt: f64 = 0.5 * dt;
  for (let i: i32 = 0; i < n; i += 1) {
    let pHalf: f64 = p[i] + halfDt * accPrev[i];
    p[i] = pHalf;
    q[i] = q[i] + dt * pHalf;
  }
}

export fn symplecticVerletFinishKick(
  n: i32,
  dt: f64,
  p: ptr<f64>,
  accNext: ptr<f64>
): void {
  let halfDt: f64 = 0.5 * dt;
  for (let i: i32 = 0; i < n; i += 1) {
    p[i] = p[i] + halfDt * accNext[i];
  }
}

// ============================================================================
// ODE Parameter Estimation (Trajectory MSE & Levenberg-Marquardt / Gauss-Newton)
// ============================================================================

export fn odeTrajectoryMse(yPred: ptr<f64>, yObs: ptr<f64>, totalCount: i32): f64 {
  if (totalCount <= 0) return 0.0;
  let acc: f64 = 0.0;
  for (let i: i32 = 0; i < totalCount; i += 1) {
    let d: f64 = yPred[i] - yObs[i];
    acc += d * d;
  }
  return acc / (totalCount as f64);
}

// Solves (J^T J + damping * I) * deltaP = -J^T * r for nParams unknowns and nRes residuals.
// `J` is row-major nRes x nParams; `jtjBuf` has nParams*nParams f64s, `rhsBuf` has nParams f64s, `pivBuf` has nParams i32s.
export fn odeGaussNewtonStep(
  nParams: i32,
  nRes: i32,
  r: ptr<f64>,
  J: ptr<f64>,
  damping: f64,
  outDeltaP: ptr<f64>,
  jtjBuf: ptr<f64>,
  rhsBuf: ptr<f64>,
  pivBuf: ptr<i32>
): bool {
  if (nParams <= 0 || nRes <= 0) return false;
  for (let i: i32 = 0; i < nParams; i += 1) {
    let g: f64 = 0.0;
    for (let k: i32 = 0; k < nRes; k += 1) {
      g += J[k * nParams + i] * r[k];
    }
    rhsBuf[i] = -g;
    for (let j: i32 = 0; j < nParams; j += 1) {
      let s: f64 = 0.0;
      for (let k: i32 = 0; k < nRes; k += 1) {
        s += J[k * nParams + i] * J[k * nParams + j];
      }
      if (i == j) s += damping;
      jtjBuf[i * nParams + j] = s;
    }
  }
  if (!luFactorF64(nParams, jtjBuf, pivBuf)) return false;
  luSolveF64(nParams, jtjBuf, pivBuf, rhsBuf, outDeltaP);
  return true;
}
