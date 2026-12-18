// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable pure-ModelScript elementary & special math functions for f64 and f32.
// Zero allocations; safe across WASM, x86-64, AArch64, RISC-V, C99, and GPU targets.

const MATH_LN2_HI: f64 = 0.6931471803691238;
const MATH_LN2_LO: f64 = 1.9082149292705877e-10;

export const MATH_PI: f64 = 3.14159265358979323846;
export const MATH_TWO_PI: f64 = 6.28318530717958647692;
export const MATH_HALF_PI: f64 = 1.57079632679489661923;
export const MATH_E: f64 = 2.71828182845904523536;
export const MATH_LN2: f64 = 0.69314718055994530942;
export const MATH_LN10: f64 = 2.30258509299404568402;
export const MATH_SQRT2: f64 = 1.41421356237309504880;
export const MATH_INV_SQRT_2PI: f64 = 0.39894228040143267794;

// --- Scalar Utilities (f64) ---

export function fabs(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export function fmin(a: f64, b: f64): f64 {
  return a if a < b else b;
}

export function fmax(a: f64, b: f64): f64 {
  return a if a > b else b;
}

export function clampF64(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export function isNaNF64(x: f64): bool {
  return x != x;
}

export function isFiniteF64(x: f64): bool {
  return x == x && x < 1.7976931348623157e308 && x > -1.7976931348623157e308;
}

export function floorF64(x: f64): f64 {
  if (x >= 4503599627370496.0 || x <= -4503599627370496.0) return x;
  let t: i64 = x as i64;
  let f: f64 = t as f64;
  return f - 1.0 if f > x else f;
}

export function ceilF64(x: f64): f64 {
  let f: f64 = floorF64(x);
  return f + 1.0 if f < x else f;
}

export function roundF64(x: f64): f64 {
  return floorF64(x + 0.5) if x >= 0.0 else ceilF64(x - 0.5);
}

export function truncF64(x: f64): f64 {
  return floorF64(x) if x >= 0.0 else ceilF64(x);
}

// --- Roots & Exponentials (f64) ---

export function sqrtF64(x: f64): f64 {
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

export function rsqrtF64(x: f64): f64 {
  return 1.0 / sqrtF64(x);
}

export function expF64(x: f64): f64 {
  if (x > 709.78) return 1.7976931348623157e308;
  if (x < -745.0) return 0.0;
  let kf: f64 = floorF64(x / MATH_LN2 + 0.5);
  let r: f64 = (x - kf * MATH_LN2_HI) - kf * MATH_LN2_LO;

  // Horner evaluation of exp(r) up to r^12 / 12!
  let p: f64 = 1.0 + r / 12.0;
  p = 1.0 + (r / 11.0) * p;
  p = 1.0 + (r / 10.0) * p;
  p = 1.0 + (r / 9.0) * p;
  p = 1.0 + (r / 8.0) * p;
  p = 1.0 + (r / 7.0) * p;
  p = 1.0 + (r / 6.0) * p;
  p = 1.0 + (r / 5.0) * p;
  p = 1.0 + (r / 4.0) * p;
  p = 1.0 + (r / 3.0) * p;
  p = 1.0 + (r / 2.0) * p;
  p = 1.0 + r * p;

  let k: i32 = kf as i32;
  if (k == 0) return p;

  let pow2: f64 = 1.0;
  let base: f64 = 2.0 if k > 0 else 0.5;
  let e: i32 = k if k > 0 else -k;
  while (e > 0) {
    if ((e & 1) != 0) pow2 = pow2 * base;
    base = base * base;
    e = e >> 1;
  }
  return p * pow2;
}

export function exp2F64(x: f64): f64 {
  return expF64(x * MATH_LN2);
}

export function logF64(x: f64): f64 {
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

export function log2F64(x: f64): f64 {
  return logF64(x) / MATH_LN2;
}

export function log10F64(x: f64): f64 {
  return logF64(x) / MATH_LN10;
}

export function powF64(base: f64, exponent: f64): f64 {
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
    let absE: i32 = -ei if ei < 0 else ei;
    let res: f64 = 1.0;
    let b: f64 = base;
    while (absE > 0) {
      if ((absE & 1) != 0) res = res * b;
      b = b * b;
      absE = absE >> 1;
    }
    return (1.0 / res) if ei < 0 else res;
  }
  if (base < 0.0) { let z: f64 = 0.0; return z / z; }
  return expF64(exponent * logF64(base));
}

// --- Hyperbolic & Activation Functions (f64) ---

function sinPoly(r: f64): f64 {
  let r2: f64 = r * r;
  let acc: f64 = 1.0 / 121645100408832000.0;       // 1 / 19!
  acc = (1.0 / 355687428096000.0) - r2 * acc;      // 1 / 17!
  acc = (1.0 / 1307674368000.0) - r2 * acc;        // 1 / 15!
  acc = (1.0 / 6227020800.0) - r2 * acc;           // 1 / 13!
  acc = (1.0 / 39916800.0) - r2 * acc;             // 1 / 11!
  acc = (1.0 / 362880.0) - r2 * acc;               // 1 / 9!
  acc = (1.0 / 5040.0) - r2 * acc;                 // 1 / 7!
  acc = (1.0 / 120.0) - r2 * acc;                  // 1 / 5!
  acc = (1.0 / 6.0) - r2 * acc;                    // 1 / 3!
  return r * (1.0 - r2 * acc);
}

function cosPoly(r: f64): f64 {
  let r2: f64 = r * r;
  let acc: f64 = 1.0 / 2432902008176640000.0;    // 1 / 20!
  acc = (1.0 / 6402373705728000.0) - r2 * acc;     // 1 / 18!
  acc = (1.0 / 20922789888000.0) - r2 * acc;       // 1 / 16!
  acc = (1.0 / 87178291200.0) - r2 * acc;          // 1 / 14!
  acc = (1.0 / 479001600.0) - r2 * acc;            // 1 / 12!
  acc = (1.0 / 3628800.0) - r2 * acc;              // 1 / 10!
  acc = (1.0 / 40320.0) - r2 * acc;                // 1 / 8!
  acc = (1.0 / 720.0) - r2 * acc;                  // 1 / 6!
  acc = (1.0 / 24.0) - r2 * acc;                   // 1 / 4!
  acc = 0.5 - r2 * acc;                            // 1 / 2!
  return 1.0 - r2 * acc;
}

export function sinF64(x: f64): f64 {
  let k: f64 = floorF64((x + MATH_PI) / MATH_TWO_PI);
  let r: f64 = x - k * MATH_TWO_PI;
  if (r > MATH_HALF_PI) {
    r = MATH_PI - r;
  } else if (r < -MATH_HALF_PI) {
    r = -MATH_PI - r;
  }
  return sinPoly(r);
}

export function cosF64(x: f64): f64 {
  let k: f64 = floorF64((x + MATH_PI) / MATH_TWO_PI);
  let r: f64 = x - k * MATH_TWO_PI;
  let sign: f64 = 1.0;
  if (r > MATH_HALF_PI) {
    r = MATH_PI - r;
    sign = -1.0;
  } else if (r < -MATH_HALF_PI) {
    r = -MATH_PI - r;
    sign = -1.0;
  }
  return sign * cosPoly(r);
}

export function tanF64(x: f64): f64 {
  let c: f64 = cosF64(x);
  return sinF64(x) / c;
}

export function sinhF64(x: f64): f64 {
  if (fabs(x) < 1e-5) {
    return x + (x * x * x) / 6.0;
  }
  let ex: f64 = expF64(x);
  return 0.5 * (ex - 1.0 / ex);
}

export function coshF64(x: f64): f64 {
  let ex: f64 = expF64(fabs(x));
  return 0.5 * (ex + 1.0 / ex);
}

export function tanhF64(x: f64): f64 {
  if (x > 20.0) return 1.0;
  if (x < -20.0) return -1.0;
  let e2x: f64 = expF64(2.0 * x);
  return (e2x - 1.0) / (e2x + 1.0);
}

export function sigmoidF64(x: f64): f64 {
  if (x >= 0.0) {
    let z: f64 = expF64(-x);
    return 1.0 / (1.0 + z);
  }
  let z: f64 = expF64(x);
  return z / (1.0 + z);
}

// --- Inverse Trig & Error Function (f64) ---

export function atanF64(x: f64): f64 {
  if (x != x) return x;
  let neg: bool = x < 0.0;
  let ax: f64 = -x if neg else x;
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
  return -res if neg else res;
}

export function atan2F64(y: f64, x: f64): f64 {
  if (x > 0.0) return atanF64(y / x);
  if (x < 0.0 && y >= 0.0) return atanF64(y / x) + MATH_PI;
  if (x < 0.0 && y < 0.0) return atanF64(y / x) - MATH_PI;
  if (x == 0.0 && y > 0.0) return MATH_HALF_PI;
  if (x == 0.0 && y < 0.0) return -MATH_HALF_PI;
  return 0.0;
}

export function asinF64(x: f64): f64 {
  if (x < -1.0 || x > 1.0) { let z: f64 = 0.0; return z / z; }
  if (x == 1.0) return MATH_HALF_PI;
  if (x == -1.0) return -MATH_HALF_PI;
  return atanF64(x / sqrtF64(1.0 - x * x));
}

export function acosF64(x: f64): f64 {
  return MATH_HALF_PI - asinF64(x);
}

// Abramowitz & Stegun 7.1.26 erf approximation (max error < 1.5e-7)
export function erfF64(x: f64): f64 {
  let sign: f64 = -1.0 if x < 0.0 else 1.0;
  let ax: f64 = fabs(x);
  let t: f64 = 1.0 / (1.0 + 0.3275911 * ax);
  let poly: f64 = (((((1.061405429 * t - 1.453152027) * t) + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  return sign * (1.0 - poly * expF64(-ax * ax));
}

// --- f32 Variants (ML / GPU fast path) ---

export function absF32(x: f32): f32 {
  return -x if x < (0.0f32) else x;
}

export function minF32(a: f32, b: f32): f32 {
  return a if a < b else b;
}

export function maxF32(a: f32, b: f32): f32 {
  return a if a > b else b;
}

export function clampF32(x: f32, lo: f32, hi: f32): f32 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export function sqrtF32(x: f32): f32 {
  return sqrtF64(x as f64) as f32;
}

export function rsqrtF32(x: f32): f32 {
  return (1.0 / sqrtF64(x as f64)) as f32;
}

export function expF32(x: f32): f32 {
  return expF64(x as f64) as f32;
}

export function logF32(x: f32): f32 {
  return logF64(x as f64) as f32;
}

export function powF32(base: f32, exponent: f32): f32 {
  return powF64(base as f64, exponent as f64) as f32;
}

export function sinF32(x: f32): f32 {
  return sinF64(x as f64) as f32;
}

export function cosF32(x: f32): f32 {
  return cosF64(x as f64) as f32;
}

export function tanhF32(x: f32): f32 {
  return tanhF64(x as f64) as f32;
}

export function sigmoidF32(x: f32): f32 {
  return sigmoidF64(x as f64) as f32;
}

export function erfF32(x: f32): f32 {
  return erfF64(x as f64) as f32;
}

// --- Unboxed Dual-Number Extensions (2 x f64 slot: [val, der]) ---

export function dualSqrtInto(out: ptr<f64>, a: ptr<f64>): void {
  let s: f64 = sqrtF64(a[0]);
  out[0] = s;
  out[1] = (0.5 / s) * a[1];
}

export function dualLogInto(out: ptr<f64>, a: ptr<f64>): void {
  out[0] = logF64(a[0]);
  out[1] = a[1] / a[0];
}

export function dualTanhInto(out: ptr<f64>, a: ptr<f64>): void {
  let th: f64 = tanhF64(a[0]);
  out[0] = th;
  out[1] = (1.0 - th * th) * a[1];
}

export function dualSigmoidInto(out: ptr<f64>, a: ptr<f64>): void {
  let sg: f64 = sigmoidF64(a[0]);
  out[0] = sg;
  out[1] = sg * (1.0 - sg) * a[1];
}
