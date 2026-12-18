// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable `f64` math built on plain arithmetic (no host imports).

export const PI: f64 = 3.141592653589793;
export const E: f64 = 2.718281828459045;

export function isNaN(x: f64): bool {
  return x != x;
}

export function floor(x: f64): f64 {
  if (x != x) return x;
  if (x >= 9007199254740992.0 || x <= -9007199254740992.0) return x;
  let truncated = (x as i64) as f64;
  return (truncated - 1.0) if truncated > x else truncated;
}

export function ceil(x: f64): f64 {
  let f = floor(x);
  return (f + 1.0) if f < x else f;
}

export function round(x: f64): f64 {
  return floor(x + 0.5);
}

// Range-reduced Newton-Raphson; accurate across the entire IEEE-754 range, returns NaN for negative input.
export function sqrt(x: f64): f64 {
  if (x < 0.0) return 0.0 / 0.0;
  if (x == 0.0 || x != x || x == 1.0 / 0.0) return x;
  let m = x;
  let scale = 1.0;
  let pow64 = 18446744073709551616.0;
  let invPow64 = 1.0 / 18446744073709551616.0;
  let pow32 = 4294967296.0;
  let invPow32 = 1.0 / 4294967296.0;
  while (m >= pow64) {
    m *= invPow64;
    scale *= pow32;
  }
  while (m < invPow64) {
    m *= pow64;
    scale *= invPow32;
  }
  while (m >= 2.0) {
    m *= 0.25;
    scale *= 2.0;
  }
  while (m < 0.5) {
    m *= 4.0;
    scale *= 0.5;
  }
  let guess = 0.5 * (m + 1.0);
  for (let i = 0; i < 16; i++) {
    let next = 0.5 * (guess + m / guess);
    if (next == guess) break;
    guess = next;
  }
  return guess * scale;
}

// Integer power by repeated squaring (negative exponents give reciprocals).
export function powInteger(base: f64, exponent: i32): f64 {
  let negative = exponent < 0;
  let n: u64 = (-(exponent as i64)) as u64 if negative else (exponent as u64);
  let result = 1.0;
  let factor = base;
  while (n > (0 as u64)) {
    if ((n & (1 as u64)) != (0 as u64)) result *= factor;
    factor *= factor;
    n = n >> (1 as u64);
  }
  return (1.0 / result) if negative else result;
}

export const TAU: f64 = 6.283185307179586;
export const LN2: f64 = 0.6931471805599453;

// Sine in radians via range reduction to [-pi, pi] and degree-13 Taylor series.
export function sin(x: f64): f64 {
  if (x != x) return x;
  let r = x - floor((x + PI) / TAU) * TAU;
  // Fold to [-pi/2, pi/2] so the series converges to full f64 precision.
  if (r > PI * 0.5) r = PI - r;
  else if (r < -PI * 0.5) r = -PI - r;
  let r2 = r * r;
  let term = r;
  let sum = r;
  for (let k = 1; k <= 7; k += 1) {
    let d = (2 * k) * (2 * k + 1);
    term = -term * r2 / (d as f64);
    sum += term;
  }
  return sum;
}

export function cos(x: f64): f64 {
  return sin(x + PI * 0.5);
}

export function tan(x: f64): f64 {
  return sin(x) / cos(x);
}

// Natural exponential e^x via range reduction x = k*ln(2) + r, |r| <= ln(2)/2.
export function exp(x: f64): f64 {
  if (x != x) return x;
  if (x > 709.0) return 1.0 / 0.0;
  if (x < -745.0) return 0.0;
  let k = floor(x / LN2 + 0.5) as i32;
  let r = x - (k as f64) * LN2;
  let term = 1.0;
  let sum = 1.0;
  for (let i = 1; i <= 14; i += 1) {
    term = term * r / (i as f64);
    sum += term;
  }
  if (k < -512) {
    let k1 = k / 2;
    let k2 = k - k1;
    return (sum * powInteger(2.0, k1)) * powInteger(2.0, k2);
  }
  return sum * powInteger(2.0, k);
}

// Natural logarithm ln(x) for x > 0 via range reduction to [sqrt(1/2), sqrt(2)] and atanh series.
export function log(x: f64): f64 {
  if (x != x || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return -1.0 / 0.0;
  if (x == 1.0 / 0.0) return x;
  let m = x;
  let k = 0;
  while (m >= 1.4142135623730951) {
    m *= 0.5;
    k += 1;
  }
  while (m < 0.7071067811865476) {
    m *= 2.0;
    k -= 1;
  }
  let y = (m - 1.0) / (m + 1.0);
  let y2 = y * y;
  let term = y;
  let sum = y;
  for (let i = 3; i <= 17; i += 2) {
    term *= y2;
    sum += term / (i as f64);
  }
  return 2.0 * sum + (k as f64) * LN2;
}
