// SPDX-License-Identifier: AGPL-3.0-or-later
// Stochastic Differential Equation (SDE) solvers:
// Euler-Maruyama (diagonal noise) and 1st-order strong Milstein stepper.

import { sqrtF64 } from "../math/elementary";
import { Pcg32, pcg32NormalF64 } from "../rand/random";

export fn sdeEulerMaruyamaStep(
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
export fn sdeMilsteinStep1D(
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
