// SPDX-License-Identifier: AGPL-3.0-or-later
// Smooth Hybrid Event Relaxation & Continuous Adjoint Sensitivity Accumulation.

import { stdAlloc } from "../alloc/arena";
import { tanhF64 } from "../math/elementary";

// Smooth step approximation of (x >= 0 ? 1 : 0) with steepness k > 0.
@no_gc
export fn smoothStep(x: f64, k: f64): f64 {
  return 0.5 * (1.0 + tanhF64(k * x));
}

// Smooth differentiable `if cond >= 0 then a else b`.
@no_gc
export fn smoothIf(cond: f64, a: f64, b: f64, k: f64): f64 {
  let w: f64 = smoothStep(cond, k);
  return w * a + (1.0 - w) * b;
}

// Backward adjoint step: lambda_{k} = (I + dt * J^T) * lambda_{k+1} + dt * dgDx.
@no_gc
export fn adjointAccumStep(
  n: i32,
  dt: f64,
  jMat: ptr<f64>,
  dgDx: ptr<f64>,
  lambdaCur: ptr<f64>,
  lambdaPrevOut: ptr<f64>
): void {
  for (let i: i32 = 0; i < n; i += 1) {
    let jtLambda: f64 = 0.0;
    for (let j: i32 = 0; j < n; j += 1) {
      jtLambda += jMat[j * n + i] * lambdaCur[j];
    }
    lambdaPrevOut[i] = lambdaCur[i] + dt * (jtLambda + dgDx[i]);
  }
}

export enum AdjointMode {
  DiscreteBackward = 0,
  SmoothHybrid = 1,
}

export struct AdjointEngine {
  dim: i32;
  steepness: f64;
  mode: i32;
  lambdaCur: ptr<f64>;
  lambdaPrev: ptr<f64>;
  stepCount: i32;

  fn create(dim: i32, steepness: f64): ptr<AdjointEngine> {
    let n: i32 = dim > 0 ? dim : 1;
    let p: usize = stdAlloc(sizeof(AdjointEngine));
    let e: ptr<AdjointEngine> = p as ptr<AdjointEngine>;
    e.dim = dim > 0 ? dim : 0;
    e.steepness = steepness > 0.0 ? steepness : 50.0;
    e.mode = AdjointMode.SmoothHybrid as i32;
    e.lambdaCur = stdAlloc(n * 8) as ptr<f64>;
    e.lambdaPrev = stdAlloc(n * 8) as ptr<f64>;
    e.stepCount = 0;
    return e;
  }

  fn setMode(self: ptr<AdjointEngine>, mode: AdjointMode): void {
    if ((self as usize) == 0) return;
    self.mode = mode as i32;
  }

  fn resetTerminal(self: ptr<AdjointEngine>, terminalLambda: ptr<f64>): void {
    if ((self as usize) == 0 || self.dim <= 0) return;
    for (let i: i32 = 0; i < self.dim; i += 1) {
      self.lambdaCur[i] = terminalLambda != (0 as ptr<f64>) ? terminalLambda[i] : 0.0;
    }
    self.stepCount = 0;
  }

  fn stepBackward(self: ptr<AdjointEngine>, dt: f64, jMat: ptr<f64>, dgDx: ptr<f64>): void {
    if ((self as usize) == 0 || self.dim <= 0) return;
    adjointAccumStep(self.dim, dt, jMat, dgDx, self.lambdaCur, self.lambdaPrev);
    for (let i: i32 = 0; i < self.dim; i += 1) {
      self.lambdaCur[i] = self.lambdaPrev[i];
    }
    self.stepCount += 1;
  }

  fn lambdaAt(self: ptr<AdjointEngine>, idx: i32): f64 {
    if ((self as usize) == 0 || idx < 0 || idx >= self.dim) return 0.0;
    return self.lambdaCur[idx];
  }

  fn relaxStep(self: ptr<AdjointEngine>, x: f64): f64 {
    if ((self as usize) == 0) return x >= 0.0 ? 1.0 : 0.0;
    if (self.mode == (AdjointMode.DiscreteBackward as i32)) {
      return x >= 0.0 ? 1.0 : 0.0;
    }
    return smoothStep(x, self.steepness);
  }

  fn relaxIf(self: ptr<AdjointEngine>, cond: f64, a: f64, b: f64): f64 {
    if ((self as usize) == 0) return cond >= 0.0 ? a : b;
    if (self.mode == (AdjointMode.DiscreteBackward as i32)) {
      return cond >= 0.0 ? a : b;
    }
    return smoothIf(cond, a, b, self.steepness);
  }

  fn steps(self: ptr<AdjointEngine>): i32 {
    if ((self as usize) == 0) return 0;
    return self.stepCount;
  }
}
