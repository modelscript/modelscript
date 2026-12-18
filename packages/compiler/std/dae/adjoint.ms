// SPDX-License-Identifier: AGPL-3.0-or-later
// Smooth Hybrid Event Relaxation & Continuous Adjoint Sensitivity Accumulation.

import { stdAlloc } from "../alloc/arena";
import { tanhF64 } from "../math/elementary";

// Smooth step approximation of (x >= 0 ? 1 : 0) with steepness k > 0.
@no_gc
export function smoothStep(x: f64, k: f64): f64 {
  return 0.5 * (1.0 + tanhF64(k * x));
}

// Smooth differentiable `if cond >= 0 then a else b`.
@no_gc
export function smoothIf(cond: f64, a: f64, b: f64, k: f64): f64 {
  let w: f64 = smoothStep(cond, k);
  return w * a + (1.0 - w) * b;
}

// Backward adjoint step: lambda_{k} = (I + dt * J^T) * lambda_{k+1} + dt * dgDx.
@no_gc
export function adjointAccumStep(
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

  create(dim: i32, steepness: f64): ptr<AdjointEngine> {
    let n: i32 = dim if dim > 0 else 1;
    let p: usize = stdAlloc(sizeof(AdjointEngine));
    let e: ptr<AdjointEngine> = p as ptr<AdjointEngine>;
    e.dim = dim if dim > 0 else 0;
    e.steepness = steepness if steepness > 0.0 else 50.0;
    e.mode = AdjointMode.SmoothHybrid as i32;
    e.lambdaCur = stdAlloc(n * 8) as ptr<f64>;
    e.lambdaPrev = stdAlloc(n * 8) as ptr<f64>;
    e.stepCount = 0;
    return e;
  }

  setMode(mode: AdjointMode): void {
    if ((this as usize) == 0) return;
    this.mode = mode as i32;
  }

  resetTerminal(terminalLambda: ptr<f64>): void {
    if ((this as usize) == 0 || this.dim <= 0) return;
    for (let i: i32 = 0; i < this.dim; i += 1) {
      this.lambdaCur[i] = terminalLambda[i] if terminalLambda != (0 as ptr<f64>) else 0.0;
    }
    this.stepCount = 0;
  }

  stepBackward(dt: f64, jMat: ptr<f64>, dgDx: ptr<f64>): void {
    if ((this as usize) == 0 || this.dim <= 0) return;
    adjointAccumStep(this.dim, dt, jMat, dgDx, this.lambdaCur, this.lambdaPrev);
    for (let i: i32 = 0; i < this.dim; i += 1) {
      this.lambdaCur[i] = this.lambdaPrev[i];
    }
    this.stepCount += 1;
  }

  lambdaAt(idx: i32): f64 {
    if ((this as usize) == 0 || idx < 0 || idx >= this.dim) return 0.0;
    return this.lambdaCur[idx];
  }

  relaxStep(x: f64): f64 {
    if ((this as usize) == 0) return 1.0 if x >= 0.0 else 0.0;
    if (this.mode == (AdjointMode.DiscreteBackward as i32)) {
      return 1.0 if x >= 0.0 else 0.0;
    }
    return smoothStep(x, this.steepness);
  }

  relaxIf(cond: f64, a: f64, b: f64): f64 {
    if ((this as usize) == 0) return a if cond >= 0.0 else b;
    if (this.mode == (AdjointMode.DiscreteBackward as i32)) {
      return a if cond >= 0.0 else b;
    }
    return smoothIf(cond, a, b, this.steepness);
  }

  steps(): i32 {
    if ((this as usize) == 0) return 0;
    return this.stepCount;
  }
}
