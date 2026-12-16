// SPDX-License-Identifier: AGPL-3.0-or-later
// Variable-Order Variable-Step BDF(1..5) Stiff ODE/DAE Stepper (CVODE/IDA-style).

import { stdAlloc } from "../alloc/arena";
import { luFactorF64, luSolveF64 } from "../linalg/linalg";

export newtype BdfOrder = i32;

export enum BdfStatus {
  Ok = 0,
  SingularJacobian = 1,
  InvalidDimension = 2
}

export struct BdfStepper {
  n: i32;
  order: i32; // 1..5
  histLen: i32;
  yHistPtr: ptr<f64>; // 6 * n circular history: [y_n, y_{n-1}, ...]
  luMatPtr: ptr<f64>;
  pivPtr: ptr<i32>;
  rhsPtr: ptr<f64>;
  dyPtr: ptr<f64>;

  fn create(n: i32, y0: ptr<f64>): ptr<BdfStepper> {
    let dim: i32 = n > 0 ? n : 1;
    let b: ptr<BdfStepper> = stdAlloc(sizeof(BdfStepper) as i32) as ptr<BdfStepper>;
    b.n = n;
    b.order = 1;
    b.histLen = 1;
    b.yHistPtr = stdAlloc(6 * dim * 8) as ptr<f64>;
    b.luMatPtr = stdAlloc(dim * dim * 8) as ptr<f64>;
    b.pivPtr = stdAlloc(dim * 4) as ptr<i32>;
    b.rhsPtr = stdAlloc(dim * 8) as ptr<f64>;
    b.dyPtr = stdAlloc(dim * 8) as ptr<f64>;
    if ((y0 as usize) != 0) {
      for (let i: i32 = 0; i < n; i += 1) b.yHistPtr[i] = y0[i];
    }
    return b;
  }

  fn reset(self: ptr<BdfStepper>, y0: ptr<f64>): void {
    self.order = 1;
    self.histLen = 1;
    if ((y0 as usize) != 0) {
      for (let i: i32 = 0; i < self.n; i += 1) self.yHistPtr[i] = y0[i];
    }
  }

  fn step(
    self: ptr<BdfStepper>,
    dt: f64,
    maxOrder: i32,
    f0: ptr<f64>,
    jMat: ptr<f64>,
    yOut: ptr<f64>
  ): BdfStatus {
    return bdfStepKernel(self, dt, maxOrder, f0, jMat, yOut);
  }

  fn currentOrder(self: ptr<BdfStepper>): BdfOrder {
    return self.order as BdfOrder;
  }

  fn historyLength(self: ptr<BdfStepper>): i32 {
    return self.histLen;
  }

  fn state(self: ptr<BdfStepper>): ptr<f64> {
    return self.yHistPtr;
  }
}

@no_gc
export fn bdfStepKernel(
  b: ptr<BdfStepper>,
  dt: f64,
  maxOrder: i32,
  f0: ptr<f64>,
  jMat: ptr<f64>,
  yOut: ptr<f64>
): BdfStatus {
  let n: i32 = b.n;
  if (n <= 0) return BdfStatus.InvalidDimension;
  let k: i32 = b.order;
  if (k < 1) k = 1;
  if (k > 5) k = 5;

  // BDF(k) beta & alpha coefficients for constant step size:
  // sum_{j=0..k} alpha_j * y_{n+1-j} = dt * beta * f(y_{n+1})
  let beta: f64 = 1.0;
  let a1: f64 = -1.0;
  let a2: f64 = 0.0;
  let a3: f64 = 0.0;
  let a4: f64 = 0.0;
  let a5: f64 = 0.0;
  if (k == 2) {
    beta = 2.0 / 3.0;
    a1 = -4.0 / 3.0; a2 = 1.0 / 3.0;
  } else if (k == 3) {
    beta = 6.0 / 11.0;
    a1 = -18.0 / 11.0; a2 = 9.0 / 11.0; a3 = -2.0 / 11.0;
  } else if (k == 4) {
    beta = 12.0 / 25.0;
    a1 = -48.0 / 25.0; a2 = 36.0 / 25.0; a3 = -16.0 / 25.0; a4 = 3.0 / 25.0;
  } else if (k == 5) {
    beta = 60.0 / 137.0;
    a1 = -300.0 / 137.0; a2 = 300.0 / 137.0; a3 = -200.0 / 137.0; a4 = 75.0 / 137.0; a5 = -12.0 / 137.0;
  }

  // Solve (I - beta*dt*J) * (y_{n+1} - y_n) = -y_n - a1*y_n - a2*y_{n-1} ... + beta*dt*f0
  for (let r: i32 = 0; r < n; r += 1) {
    for (let c: i32 = 0; c < n; c += 1) {
      let idx: i32 = r * n + c;
      b.luMatPtr[idx] = (r == c ? 1.0 : 0.0) - beta * dt * jMat[idx];
    }
    let yn: f64 = b.yHistPtr[r];
    let histSum: f64 = a1 * yn;
    if (k >= 2) histSum += a2 * b.yHistPtr[1 * n + r];
    if (k >= 3) histSum += a3 * b.yHistPtr[2 * n + r];
    if (k >= 4) histSum += a4 * b.yHistPtr[3 * n + r];
    if (k >= 5) histSum += a5 * b.yHistPtr[4 * n + r];
    b.rhsPtr[r] = -(yn + histSum) + beta * dt * f0[r];
  }

  if (!luFactorF64(n, b.luMatPtr, b.pivPtr)) return BdfStatus.SingularJacobian;
  luSolveF64(n, b.luMatPtr, b.pivPtr, b.rhsPtr, b.dyPtr);

  // Shift history and store y_{n+1}
  for (let h: i32 = 5; h >= 1; h -= 1) {
    for (let i: i32 = 0; i < n; i += 1) b.yHistPtr[h * n + i] = b.yHistPtr[(h - 1) * n + i];
  }
  for (let i: i32 = 0; i < n; i += 1) {
    let val: f64 = b.yHistPtr[i] + b.dyPtr[i];
    b.yHistPtr[i] = val;
    yOut[i] = val;
  }
  if (b.histLen < 6) b.histLen += 1;
  let capOrd: i32 = maxOrder > 5 ? 5 : (maxOrder < 1 ? 1 : maxOrder);
  if (b.order < capOrd && b.histLen > b.order) b.order += 1;
  return BdfStatus.Ok;
}

export fn bdfNew(n: i32, y0: ptr<f64>): usize {
  return BdfStepper.create(n, y0) as usize;
}

// Fixed-step BDF(order) linear-implicit Newton step using f0 = f(t, y_n) & J = df/dy.
// Automatically ramps order from 1 -> maxOrder (up to 5).
export fn bdfStep(
  bp: usize,
  dt: f64,
  maxOrder: i32,
  f0: ptr<f64>,
  jMat: ptr<f64>,
  yOut: ptr<f64>
): bool {
  let b: ptr<BdfStepper> = bp as ptr<BdfStepper>;
  let st: BdfStatus = bdfStepKernel(b, dt, maxOrder, f0, jMat, yOut);
  let ok: bool = false;
  match (st) {
    Ok => { ok = true; },
    _ => { ok = false; }
  }
  return ok;
}
