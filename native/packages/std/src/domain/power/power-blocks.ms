// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC Control-Block Primitives for Power System RMS & EMT Dynamic Simulation.
// Equations and non-windup clamping semantics match `languages/psse/src/dae/blocks.ts`.

import { abs, exp, log, sqrt } from "../../core/math";

export struct PbOut {
  dx: f64;
  y: f64;
  clamped: i32;   // 0 = free, 1 = clamped at upper limit, -1 = clamped at lower limit
  algebraic: i32; // 1 = degenerate T <= 1e-6 collapsed to algebraic, 0 = differential
}

export function pbClamp(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export function pbDeadband(x: f64, loDb: f64, hiDb: f64): f64 {
  if (x > hiDb) return x - hiDb;
  if (x < loDb) return x - loDb;
  return 0.0;
}

// First-order lag: T * der(x) = K * u - x, collapsing to x = K * u when T <= 1e-6.
export function pbFirstOrderLag(x: f64, u: f64, k: f64, t: f64): PbOut {
  let ku: f64 = k * u;
  if (t <= 1.0e-6) {
    return PbOut { dx: ku - x, y: ku, clamped: 0, algebraic: 1 };
  }
  return PbOut { dx: (ku - x) / t, y: x, clamped: 0, algebraic: 0 };
}

// Windup lag: T * der(x) = K * u - x, with external output clamping y = clamp(x, minVal, maxVal).
export function pbWindupLag(x: f64, u: f64, k: f64, t: f64, minVal: f64, maxVal: f64): PbOut {
  let ku: f64 = k * u;
  if (t <= 1.0e-6) {
    let yAlg: f64 = pbClamp(ku, minVal, maxVal);
    let flgAlg: i32 = 1 if ku > maxVal else (-1 if ku < minVal else 0);
    return PbOut { dx: ku - x, y: yAlg, clamped: flgAlg, algebraic: 1 };
  }
  let y: f64 = pbClamp(x, minVal, maxVal);
  let flg: i32 = 1 if x > maxVal else (-1 if x < minVal else 0);
  return PbOut { dx: (ku - x) / t, y: y, clamped: flg, algebraic: 0 };
}

// IEEE Std 421.5 Annex E non-windup lag limiter:
// Clamps state x within [minVal, maxVal] and zeros derivative when saturated and pushing outward.
export function pbNonWindupLag(x: f64, u: f64, k: f64, t: f64, minVal: f64, maxVal: f64): PbOut {
  let ku: f64 = k * u;
  if (t <= 1.0e-6) {
    let target: f64 = pbClamp(ku, minVal, maxVal);
    let flgAlg: i32 = 1 if ku > maxVal else (-1 if ku < minVal else 0);
    return PbOut { dx: target - x, y: target, clamped: flgAlg, algebraic: 1 };
  }
  let rawNum: f64 = ku - x;
  if (x >= maxVal && rawNum > 0.0) {
    return PbOut { dx: 0.0, y: maxVal, clamped: 1, algebraic: 0 };
  }
  if (x <= minVal && rawNum < 0.0) {
    return PbOut { dx: 0.0, y: minVal, clamped: -1, algebraic: 0 };
  }
  return PbOut { dx: rawNum / t, y: pbClamp(x, minVal, maxVal), clamped: 0, algebraic: 0 };
}

// Non-windup pure integrator: T * der(x) = u (blocked when saturated and pushing outward).
export function pbNonWindupIntegrator(x: f64, u: f64, t: f64, minVal: f64, maxVal: f64): PbOut {
  if (abs(t) <= 1.0e-9) {
    return PbOut { dx: 0.0, y: pbClamp(x, minVal, maxVal), clamped: 0, algebraic: 0 };
  }
  if (x >= maxVal && u > 0.0) {
    return PbOut { dx: 0.0, y: maxVal, clamped: 1, algebraic: 0 };
  }
  if (x <= minVal && u < 0.0) {
    return PbOut { dx: 0.0, y: minVal, clamped: -1, algebraic: 0 };
  }
  return PbOut { dx: u / t, y: pbClamp(x, minVal, maxVal), clamped: 0, algebraic: 0 };
}

// Lead-lag compensator (1 + s*Tc) / (1 + s*Tb):
//   Tb * der(x) = u - x
//   y = (Tc / Tb) * u + (1 - Tc / Tb) * x
// Collapses algebraically to y = u if Tb <= 1e-6.
export function pbLeadLag(x: f64, u: f64, tc: f64, tb: f64): PbOut {
  if (tb <= 1.0e-6) {
    return PbOut { dx: u - x, y: u, clamped: 0, algebraic: 1 };
  }
  let dx: f64 = (u - x) / tb;
  let ratio: f64 = tc / tb;
  let y: f64 = ratio * u + (1.0 - ratio) * x;
  return PbOut { dx: dx, y: y, clamped: 0, algebraic: 0 };
}

// Washout high-pass filter s * K * Tw / (1 + s * Tw):
//   Tw * der(xw) = K * u - xw,  y = K * u - xw
// Collapses to y = 0 if Tw <= 1e-6.
export function pbWashout(xw: f64, u: f64, k: f64, tw: f64): PbOut {
  if (tw <= 1.0e-6) {
    return PbOut { dx: -xw, y: 0.0, clamped: 0, algebraic: 1 };
  }
  let diff: f64 = k * u - xw;
  return PbOut { dx: diff / tw, y: diff, clamped: 0, algebraic: 0 };
}

// Rate- and position-limited lag:
//   der(x) = clamp((u - x) / max(1e-4, T), rMin, rMax) with non-windup [yMin, yMax] limits.
export function pbRateLimitedLag(
  x: f64,
  u: f64,
  t: f64,
  rMin: f64,
  rMax: f64,
  yMin: f64,
  yMax: f64
): PbOut {
  let tEff: f64 = t if t > 1.0e-4 else 1.0e-4;
  let rawRate: f64 = (u - x) / tEff;
  let limitedRate: f64 = pbClamp(rawRate, rMin, rMax);
  if (x >= yMax && limitedRate > 0.0) {
    return PbOut { dx: 0.0, y: yMax, clamped: 1, algebraic: 0 };
  }
  if (x <= yMin && limitedRate < 0.0) {
    return PbOut { dx: 0.0, y: yMin, clamped: -1, algebraic: 0 };
  }
  return PbOut { dx: limitedRate, y: pbClamp(x, yMin, yMax), clamped: 0, algebraic: 0 };
}

// Quadratic magnetic saturation S_E(E) = B * max(0, E - A)^2 / E
// fitted through (e1, se1) and (e2, se2).
export function pbQuadraticSat(e: f64, e1: f64, se1: f64, e2: f64, se2: f64): f64 {
  if (!(e1 > 0.0 && e2 > e1 && se1 > 0.0 && se2 > 0.0)) return 0.0;
  let prod1: f64 = e1 * se1;
  let prod2: f64 = e2 * se2;
  let a: f64 = 0.0;
  let b: f64 = 0.0;
  if (prod2 <= prod1) {
    a = 0.8 * e1;
    let d0: f64 = e2 - a;
    if (d0 * d0 <= 1.0e-12) return 0.0;
    b = prod2 / (d0 * d0);
  } else {
    let r: f64 = sqrt(prod1 / prod2);
    a = (e1 - r * e2) / (1.0 - r);
    let d1: f64 = e2 - a;
    if (d1 * d1 <= 1.0e-12) return 0.0;
    b = prod2 / (d1 * d1);
  }
  if (e <= a || e <= 1.0e-6) return 0.0;
  let excess: f64 = e - a;
  return (b * excess * excess) / e;
}

export function pbNonWindupLagInto(
  x: f64,
  u: f64,
  k: f64,
  t: f64,
  minVal: f64,
  maxVal: f64,
  outDx: f64*,
  outY: f64*,
  outClamped: i32*,
  outAlg: i32*
): void {
  let ku: f64 = k * u;
  unsafe {
    if (t <= 1.0e-6) {
      let target: f64 = pbClamp(ku, minVal, maxVal);
      outDx[0] = target - x;
      outY[0] = target;
      outClamped[0] = 1 if ku > maxVal else (-1 if ku < minVal else 0);
      outAlg[0] = 1;
      return;
    }
    let rawNum: f64 = ku - x;
    if (x >= maxVal && rawNum > 0.0) {
      outDx[0] = 0.0;
      outY[0] = maxVal;
      outClamped[0] = 1;
      outAlg[0] = 0;
      return;
    }
    if (x <= minVal && rawNum < 0.0) {
      outDx[0] = 0.0;
      outY[0] = minVal;
      outClamped[0] = -1;
      outAlg[0] = 0;
      return;
    }
    outDx[0] = rawNum / t;
    outY[0] = pbClamp(x, minVal, maxVal);
    outClamped[0] = 0;
    outAlg[0] = 0;
  }
}

export function pbLeadLagInto(
  x: f64,
  u: f64,
  tc: f64,
  tb: f64,
  outDx: f64*,
  outY: f64*,
  outClamped: i32*,
  outAlg: i32*
): void {
  unsafe {
    if (tb <= 1.0e-6) {
      outDx[0] = u - x;
      outY[0] = u;
      outClamped[0] = 0;
      outAlg[0] = 1;
      return;
    }
    outDx[0] = (u - x) / tb;
    let ratio: f64 = tc / tb;
    outY[0] = ratio * u + (1.0 - ratio) * x;
    outClamped[0] = 0;
    outAlg[0] = 0;
  }
}

export function pbWashoutInto(
  xw: f64,
  u: f64,
  k: f64,
  tw: f64,
  outDx: f64*,
  outY: f64*,
  outClamped: i32*,
  outAlg: i32*
): void {
  unsafe {
    if (tw <= 1.0e-6) {
      outDx[0] = -xw;
      outY[0] = 0.0;
      outClamped[0] = 0;
      outAlg[0] = 1;
      return;
    }
    let diff: f64 = k * u - xw;
    outDx[0] = diff / tw;
    outY[0] = diff;
    outClamped[0] = 0;
    outAlg[0] = 0;
  }
}

// Exponential magnetic saturation S_E(E) = A * exp(B * E)
// fitted through (e1, se1) and (e2, se2), falling back to quadratic if non-monotonic.
export function pbExponentialSat(e: f64, e1: f64, se1: f64, e2: f64, se2: f64): f64 {
  if (se1 <= 1.0e-9 || se2 <= 1.0e-9 || e2 <= e1 + 1.0e-6 || se2 <= se1) {
    return pbQuadraticSat(e, e1, se1, e2, se2);
  }
  let bExp: f64 = log(se2 / se1) / (e2 - e1);
  let aExp: f64 = se1 / exp(bExp * e1);
  let arg: f64 = pbClamp(bExp * e, -20.0, 20.0);
  return aExp * exp(arg);
}
