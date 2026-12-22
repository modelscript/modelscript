// SPDX-License-Identifier: AGPL-3.0-or-later
// Continuous-Time Barrier Certificate & Zonotope Flowpipe Verifier (`verify/barrier.ms`).
// Checks 1D/linear ODE barrier certificates `B(x) = x - xSafe <= 0`:
//   1. Initial set safety: `x0Hi <= xSafe`
//   2. Nagumo / Lie-derivative invariance on boundary `x = xSafe`:
//      `f(xSafe) <= 0` => trajectory is forward-invariant in `(-inf, xSafe]` for all t >= 0!
//   3. If `f(xSafe) > 0` strictly at the boundary, the barrier is violated.
import { Interval, ivAdd, ivConst, ivIsEmpty, ivMul } from "./interval";
import { Zonotope, zonoAdd, zonoConst, zonoFromInterval, zonoMul } from "./zonotope";
import {
  computeLinearFlowpipe,
  FlowpipeResult,
  PolyDynSystem,
  SosBarrierResult,
  synthesizeSosBarrier,
} from "./barriers-flowpipe";

export const BARRIER_PROVED: i32 = 1;
export const BARRIER_VIOLATED: i32 = -1;
export const BARRIER_UNKNOWN: i32 = 0;

// Verify upper barrier `x(t) <= xSafe` for linear dynamics `der(x) = a * x + u`
// with initial interval `[x0Lo, x0Hi]` and input interval `[uLo, uHi]`.
export function checkLinearUpperBarrier(
  x0Lo: f64,
  x0Hi: f64,
  aCoeff: f64,
  uLo: f64,
  uHi: f64,
  xSafe: f64
): i32 {
  if (x0Hi > xSafe) return BARRIER_VIOLATED;
  // Evaluate Lie derivative `dB/dt = a * xSafe + u` via outward-rounded intervals
  let ax = ivMul(ivConst(aCoeff), ivConst(xSafe));
  let uIv = new Interval(uLo, uHi);
  let lie = ivAdd(ax, uIv);
  if (ivIsEmpty(lie)) return BARRIER_UNKNOWN;
  if (lie.hi <= 0.0) return BARRIER_PROVED;
  if (lie.lo > 0.0) return BARRIER_VIOLATED;
  return BARRIER_UNKNOWN;
}

// Compute an N-step Euler Zonotope flowpipe enclosure for `x_{k+1} = (1 + dt*a)*x_k + dt*u`
// and verify that `x_k <= xSafe` holds for every step `k = 0..steps`.
export function checkZonotopeFlowpipeUpper(
  x0Lo: f64,
  x0Hi: f64,
  aCoeff: f64,
  uLo: f64,
  uHi: f64,
  dt: f64,
  steps: i32,
  xSafe: f64
): i32 {
  let state: Zonotope = zonoFromInterval(x0Lo, x0Hi, 0);
  let factor: Zonotope = zonoConst(1.0 + dt * aCoeff);
  let uStep: Zonotope = zonoMul(zonoConst(dt), zonoFromInterval(uLo, uHi, 1));
  let k: i32 = 0;
  while (k <= steps) {
    if (state.hi() > xSafe) return BARRIER_VIOLATED;
    state = zonoAdd(zonoMul(factor, state), uStep);
    k += 1;
  }
  return BARRIER_PROVED;
}

// Synthesize and Lean-check a quadratic SOS barrier certificate `B(x) = x^T P x`
// separating `||x|| <= r0` from `||x|| >= ru` via `verify/barriers-flowpipe.ms`.
export function checkQuadraticSosBarrier(sys: PolyDynSystem, r0: f64, ru: f64): SosBarrierResult {
  return synthesizeSosBarrier(sys, r0, ru, 100.0);
}

// Compute a validated continuous-time linear ODE flowpipe via matrix-exponential zonotopes.
export function checkLinearFlowpipeSafe(
  dim: i32,
  aMat: f64*,
  bVec: f64*,
  x0Lo: f64*,
  x0Hi: f64*,
  uLo: f64*,
  uHi: f64*,
  dt: f64,
  steps: i32,
  safeNormal: f64*,
  safeRhs: f64
): FlowpipeResult {
  return computeLinearFlowpipe(dim, aMat, bVec, x0Lo, x0Hi, uLo, uHi, dt, steps, safeNormal, safeRhs, true);
}
