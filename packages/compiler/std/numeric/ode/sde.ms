// SPDX-License-Identifier: AGPL-3.0-or-later
// Stochastic Differential Equation (SDE) solvers:
// Euler-Maruyama (diagonal noise) and 1st-order strong Milstein stepper.

import { stdAlloc } from "../../alloc/arena";
import { sqrtF64 } from "../../math/elementary";
import { Pcg32, pcg32NormalF64 } from "../../rand/random";

export enum SdeMethod {
  EulerMaruyama = 0,
  Milstein1D = 1
}

export enum SdeStatus {
  Ok = 0,
  InvalidDimension = 1,
  InvalidStepSize = 2
}

export struct SdeStepper {
  method: SdeMethod;
  n: i32;
  stepsTaken: i32;
  lastStatus: SdeStatus;
  rng: Pcg32;

  create(method: SdeMethod, n: i32, rng: Pcg32): ptr<SdeStepper> {
    let s: ptr<SdeStepper> = stdAlloc(sizeof(SdeStepper) as i32) as ptr<SdeStepper>;
    s.method = method;
    s.n = n;
    s.stepsTaken = 0;
    s.lastStatus = SdeStatus.Ok if n > 0 else SdeStatus.InvalidDimension;
    s.rng = rng;
    return s;
  }

  reset(rng: Pcg32): void {
    this.stepsTaken = 0;
    this.lastStatus = SdeStatus.Ok if this.n > 0 else SdeStatus.InvalidDimension;
    this.rng = rng;
  }

  step(
    dt: f64,
    y: ptr<f64>,
    drift: ptr<f64>,
    diffusionDiag: ptr<f64>,
    outY: ptr<f64>
  ): SdeStatus {
    if (this.n <= 0) {
      this.lastStatus = SdeStatus.InvalidDimension;
      return this.lastStatus;
    }
    if (dt < 0.0) {
      this.lastStatus = SdeStatus.InvalidStepSize;
      return this.lastStatus;
    }
    sdeEulerMaruyamaKernel(this.rng, this.n, dt, y, drift, diffusionDiag, outY);
    this.stepsTaken += 1;
    this.lastStatus = SdeStatus.Ok;
    return this.lastStatus;
  }

  stepMilstein1D(
    dt: f64,
    y: f64,
    drift: f64,
    diff: f64,
    dDiffDy: f64
  ): f64 {
    if (dt < 0.0) {
      this.lastStatus = SdeStatus.InvalidStepSize;
      return y;
    }
    this.stepsTaken += 1;
    this.lastStatus = SdeStatus.Ok;
    return sdeMilsteinStep1D(this.rng, dt, y, drift, diff, dDiffDy);
  }

  status(): SdeStatus {
    return this.lastStatus;
  }
}

@no_gc
export function sdeEulerMaruyamaKernel(
  rng: Pcg32,
  n: i32,
  dt: f64,
  y: ptr<f64>,
  drift: ptr<f64>,
  diffusionDiag: ptr<f64>,
  outY: ptr<f64>
): void {
  let sqrtDt: f64 = sqrtF64(dt);
  for (let i: i32 = 0; i < n; i += 1) {
    let dW: f64 = sqrtDt * pcg32NormalF64(rng);
    outY[i] = y[i] + drift[i] * dt + diffusionDiag[i] * dW;
  }
}

@no_gc
export function sdeEulerMaruyamaStep(
  rng: Pcg32,
  n: i32,
  dt: f64,
  y: ptr<f64>,
  drift: ptr<f64>,
  diffusionDiag: ptr<f64>,
  outY: ptr<f64>
): void {
  let sqrtDt: f64 = sqrtF64(dt);
  for (let i: i32 = 0; i < n; i += 1) {
    let dW: f64 = sqrtDt * pcg32NormalF64(rng);
    outY[i] = y[i] + drift[i] * dt + diffusionDiag[i] * dW;
  }
}

// 1D Milstein step: y_{k+1} = y + f*dt + g*dW + 0.5*g*g'*(dW^2 - dt)
export function sdeMilsteinStep1D(
  rng: Pcg32,
  dt: f64,
  y: f64,
  drift: f64,
  diff: f64,
  dDiffDy: f64
): f64 {
  let dW: f64 = sqrtF64(dt) * pcg32NormalF64(rng);
  return y + drift * dt + diff * dW + 0.5 * diff * dDiffDy * (dW * dW - dt);
}
