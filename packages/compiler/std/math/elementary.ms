// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable pure-ModelScript elementary & special math functions for f64 and f32.
// Zero allocations; safe across WASM, x86-64, AArch64, RISC-V, C99, and GPU targets.

import { absF64, cosApprox, expApprox, floorF64, sinApprox } from "./ad-dual-unboxed";

export const MATH_PI: f64 = 3.14159265358979323846;
export const MATH_TWO_PI: f64 = 6.28318530717958647692;
export const MATH_HALF_PI: f64 = 1.57079632679489661923;
export const MATH_E: f64 = 2.71828182845904523536;
export const MATH_LN2: f64 = 0.69314718055994530942;
export const MATH_LN10: f64 = 2.30258509299404568402;
export const MATH_SQRT2: f64 = 1.41421356237309504880;
export const MATH_INV_SQRT_2PI: f64 = 0.39894228040143267794;

// --- Scalar Utilities (f64) ---

export fn fabs(x: f64): f64 {
  return x < 0.0 ? -x : x;
}

export fn fmin(a: f64, b: f64): f64 {
  return a < b ? a : b;
}

export fn fmax(a: f64, b: f64): f64 {
  return a > b ? a : b;
}

export fn clampF64(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export fn isNaNF64(x: f64): bool {
  return x != x;
}

export fn isFiniteF64(x: f64): bool {
  return x == x && x < 1.7976931348623157e308 && x > -1.7976931348623157e308;
}

export fn ceilF64(x: f64): f64 {
  let f: f64 = floorF64(x);
  return f < x ? f + 1.0 : f;
}

export fn roundF64(x: f64): f64 {
  return x >= 0.0 ? floorF64(x + 0.5) : ceilF64(x - 0.5);
}

export fn truncF64(x: f64): f64 {
  return x >= 0.0 ? floorF64(x) : ceilF64(x);
}

// --- Roots & Exponentials (f64) ---

export fn sqrtF64(x: f64): f64 {
  if (x <= 0.0) {
    if (x == 0.0) return 0.0;
    let z: f64 = 0.0;
    return z / z;
  }
  // Range-reduce x = m * 4^k with m in [0.5, 2.0) for fast 6-iter Heron convergence
  let m: f64 = x;
  let scale: f64 = 1.0;
  while (m >= 4.0) {
    m = m * 0.25;
    scale = scale * 2.0;
  }
  while (m < 0.5) {
    m = m * 4.0;
    scale = scale * 0.5;
  }
  let g: f64 = 0.5 * (m + 1.0);
  for (let i: i32 = 0; i < 6; i += 1) {
    g = 0.5 * (g + m / g);
  }
  return g * scale;
}

export fn rsqrtF64(x: f64): f64 {
  return 1.0 / sqrtF64(x);
}

export fn expF64(x: f64): f64 {
  return expApprox(x);
}

export fn exp2F64(x: f64): f64 {
  return expApprox(x * MATH_LN2);
}

export fn logF64(x: f64): f64 {
  if (x < 0.0) { let z: f64 = 0.0; return z / z; }
  if (x == 0.0) { let z: f64 = 0.0; return -1.0 / z; }
  // Range reduce x = m * 2^k with m in [sqrt(0.5), sqrt(2)]
  let m: f64 = x;
  let k: i32 = 0;
  while (m >= 1.4142135623730951) {
    m = m * 0.5;
    k += 1;
  }
  while (m < 0.7071067811865475) {
    m = m * 2.0;
    k -= 1;
  }
  // atanh series: ln(m) = 2 * (u + u^3/3 + u^5/5 + ...), u = (m - 1)/(m + 1)
  let u: f64 = (m - 1.0) / (m + 1.0);
  let u2: f64 = u * u;
  let term: f64 = u;
  let sum: f64 = u;
  for (let n: i32 = 3; n <= 17; n += 2) {
    term = term * u2;
    sum = sum + term / (n as f64);
  }
  return 2.0 * sum + (k as f64) * MATH_LN2;
}

export fn log2F64(x: f64): f64 {
  return logF64(x) / MATH_LN2;
}

export fn log10F64(x: f64): f64 {
  return logF64(x) / MATH_LN10;
}

export fn powF64(base: f64, exponent: f64): f64 {
  if (exponent == 0.0) return 1.0;
  if (base == 0.0) {
    if (exponent > 0.0) return 0.0;
    let z: f64 = 0.0;
    return 1.0 / z;
  }
  if (base == 1.0) return 1.0;
  // Fast integer exponent check
  let ei: i32 = exponent as i32;
  if ((ei as f64) == exponent && ei >= -16 && ei <= 16) {
    let absE: i32 = ei < 0 ? -ei : ei;
    let res: f64 = 1.0;
    let b: f64 = base;
    while (absE > 0) {
      if ((absE & 1) != 0) res = res * b;
      b = b * b;
      absE = absE >> 1;
    }
    return ei < 0 ? (1.0 / res) : res;
  }
  if (base < 0.0) { let z: f64 = 0.0; return z / z; }
  return expApprox(exponent * logF64(base));
}

// --- Hyperbolic & Activation Functions (f64) ---

export fn sinF64(x: f64): f64 {
  return sinApprox(x);
}

export fn cosF64(x: f64): f64 {
  return cosApprox(x);
}

export fn tanF64(x: f64): f64 {
  let c: f64 = cosApprox(x);
  return sinApprox(x) / c;
}

export fn sinhF64(x: f64): f64 {
  if (absF64(x) < 1e-5) {
    return x + (x * x * x) / 6.0;
  }
  let ex: f64 = expApprox(x);
  return 0.5 * (ex - 1.0 / ex);
}

export fn coshF64(x: f64): f64 {
  let ex: f64 = expApprox(absF64(x));
  return 0.5 * (ex + 1.0 / ex);
}

export fn tanhF64(x: f64): f64 {
  if (x > 20.0) return 1.0;
  if (x < -20.0) return -1.0;
  let e2x: f64 = expApprox(2.0 * x);
  return (e2x - 1.0) / (e2x + 1.0);
}

export fn sigmoidF64(x: f64): f64 {
  if (x >= 0.0) {
    let z: f64 = expApprox(-x);
    return 1.0 / (1.0 + z);
  }
  let z: f64 = expApprox(x);
  return z / (1.0 + z);
}

// --- Inverse Trig & Error Function (f64) ---

export fn atanF64(x: f64): f64 {
  if (x != x) return x;
  let neg: bool = x < 0.0;
  let ax: f64 = neg ? -x : x;
  let inv: bool = ax > 1.0;
  if (inv) ax = 1.0 / ax;
  // Range-reduce [0, 1] -> [0, tan(pi/12)] using atan(x) = pi/6 + atan((x*sqrt(3)-1)/(x+sqrt(3)))
  let high: bool = ax > 0.2679491924311227;
  if (high) {
    ax = (ax * 1.7320508075688772 - 1.0) / (ax + 1.7320508075688772);
  }
  let x2: f64 = ax * ax;
  let res: f64 = ax * (
    1.0 - x2 * (
      1.0 / 3.0 - x2 * (
        1.0 / 5.0 - x2 * (
          1.0 / 7.0 - x2 * (
            1.0 / 9.0 - x2 * (
              1.0 / 11.0 - x2 * (
                1.0 / 13.0 - x2 * (
                  1.0 / 15.0 - x2 * (1.0 / 17.0)
                )
              )
            )
          )
        )
      )
    )
  );
  if (high) res = res + 0.5235987755982989; // pi / 6
  if (inv) res = MATH_HALF_PI - res;
  return neg ? -res : res;
}

export fn atan2F64(y: f64, x: f64): f64 {
  if (x > 0.0) return atanF64(y / x);
  if (x < 0.0 && y >= 0.0) return atanF64(y / x) + MATH_PI;
  if (x < 0.0 && y < 0.0) return atanF64(y / x) - MATH_PI;
  if (x == 0.0 && y > 0.0) return MATH_HALF_PI;
  if (x == 0.0 && y < 0.0) return -MATH_HALF_PI;
  return 0.0;
}

export fn asinF64(x: f64): f64 {
  if (x < -1.0 || x > 1.0) { let z: f64 = 0.0; return z / z; }
  if (x == 1.0) return MATH_HALF_PI;
  if (x == -1.0) return -MATH_HALF_PI;
  return atanF64(x / sqrtF64(1.0 - x * x));
}

export fn acosF64(x: f64): f64 {
  return MATH_HALF_PI - asinF64(x);
}

// Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7)
export fn erfF64(x: f64): f64 {
  let sign: f64 = x < 0.0 ? -1.0 : 1.0;
  let ax: f64 = absF64(x);
  let t: f64 = 1.0 / (1.0 + 0.3275911 * ax);
  let poly: f64 = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1.0 - poly * expApprox(-ax * ax));
}

// --- f32 Variants (ML / GPU fast path) ---

export fn absF32(x: f32): f32 {
  return x < (0.0 as f32) ? -x : x;
}

export fn minF32(a: f32, b: f32): f32 {
  return a < b ? a : b;
}

export fn maxF32(a: f32, b: f32): f32 {
  return a > b ? a : b;
}

export fn clampF32(x: f32, lo: f32, hi: f32): f32 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export fn sqrtF32(x: f32): f32 {
  return sqrtF64(x as f64) as f32;
}

export fn rsqrtF32(x: f32): f32 {
  return (1.0 / sqrtF64(x as f64)) as f32;
}

export fn expF32(x: f32): f32 {
  return expApprox(x as f64) as f32;
}

export fn logF32(x: f32): f32 {
  return logF64(x as f64) as f32;
}

export fn powF32(base: f32, exponent: f32): f32 {
  return powF64(base as f64, exponent as f64) as f32;
}

export fn sinF32(x: f32): f32 {
  return sinApprox(x as f64) as f32;
}

export fn cosF32(x: f32): f32 {
  return cosApprox(x as f64) as f32;
}

export fn tanhF32(x: f32): f32 {
  return tanhF64(x as f64) as f32;
}

export fn sigmoidF32(x: f32): f32 {
  return sigmoidF64(x as f64) as f32;
}

export fn erfF32(x: f32): f32 {
  return erfF64(x as f64) as f32;
}

// --- Unboxed Dual-Number Extensions (2 x f64 slot: [val, der]) ---

export fn dualSqrtInto(out: ptr<f64>, a: ptr<f64>): void {
  let s: f64 = sqrtF64(a[0]);
  out[0] = s;
  out[1] = (0.5 / s) * a[1];
}

export fn dualLogInto(out: ptr<f64>, a: ptr<f64>): void {
  out[0] = logF64(a[0]);
  out[1] = a[1] / a[0];
}

export fn dualTanhInto(out: ptr<f64>, a: ptr<f64>): void {
  let th: f64 = tanhF64(a[0]);
  out[0] = th;
  out[1] = (1.0 - th * th) * a[1];
}

export fn dualSigmoidInto(out: ptr<f64>, a: ptr<f64>): void {
  let sg: f64 = sigmoidF64(a[0]);
  out[0] = sg;
  out[1] = sg * (1.0 - sg) * a[1];
}
