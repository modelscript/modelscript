// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable `f64`/`f32` math backed by hardware WASM float intrinsics (no host imports).

export const PI: f64 = 3.141592653589793;
export const E: f64 = 2.718281828459045;
export const TAU: f64 = 6.283185307179586;
export const LN2: f64 = 0.6931471805599453;
export const INFINITY: f64 = 1.0e309;
export const NAN: f64 = 0.0 / 0.0;

const FRAC_PI_2: f64 = 1.5707963267948966;
const FRAC_PI_2_LO: f64 = 6.123233995736766e-17;
const FRAC_PI_4: f64 = 0.7853981633974483;
const FRAC_PI_6: f64 = 0.5235987755982989;
const FRAC_PI_6_LO: f64 = -5.360408832255455e-17;
const PI_LO: f64 = 1.2246467991473532e-16;
const PIO2_HI: f64 = 1.5707963267341256;
const PIO2_LO: f64 = 6.077100506506192e-11;
const PIO2_LO2: f64 = 2.0222662487959506e-21;
const INV_PIO2: f64 = 0.6366197723675814;
const LN2_HI: f64 = 0.6931471803691238;
const LN2_LO: f64 = 1.9082149292705877e-10;
const INV_LN2: f64 = 1.4426950408889634;
const INV_LN2_LO: f64 = 2.0355273740931033e-17;
const INV_LN10_HI: f64 = 0.4342944819032518;
const INV_LN10_LO: f64 = 1.098319650216765e-17;
const LOG10_2_HI: f64 = 0.3010299955494702;
const LOG10_2_LO: f64 = 1.1451100898021838e-10;
const SQRT2: f64 = 1.4142135623730951;
const SQRT_HALF: f64 = 0.7071067811865476;
const POW2_256: f64 = 1.157920892373162e77;
const POW2_64: f64 = 1.8446744073709552e19;
const POW2_16: f64 = 65536.0;
const POW2_4: f64 = 16.0;
const POW2_M256: f64 = 8.636168555094445e-78;
const POW2_M64: f64 = 5.421010862427522e-20;
const POW2_M16: f64 = 1.52587890625e-5;
const POW2_M4: f64 = 0.0625;
const TAN_PI_12: f64 = 0.2679491924311227;
const TAN_PI_6_HI: f64 = 0.5773502691896257;
const TAN_PI_6_LO: f64 = 3.3450280739356345e-17;

export function isNaN(x: f64): bool {
  return x != x;
}

export function isFinite(x: f64): bool {
  return x == x && f64Abs(x) != (1.0 / 0.0);
}

export function isInf(x: f64): bool {
  return f64Abs(x) == (1.0 / 0.0);
}

export function floor(x: f64): f64 {
  return f64Floor(x);
}

export function ceil(x: f64): f64 {
  return f64Ceil(x);
}

// Rounds half toward +Infinity (matches `floor(x + 0.5)`).
// Use `nearest` for IEEE-754 round-to-nearest ties-to-even semantics.
export function round(x: f64): f64 {
  return f64Floor(x + 0.5);
}

export function nearest(x: f64): f64 {
  return f64Nearest(x);
}

export function trunc(x: f64): f64 {
  return f64Trunc(x);
}

export function abs(x: f64): f64 {
  return f64Abs(x);
}

export function min(a: f64, b: f64): f64 {
  return f64Min(a, b);
}

export function max(a: f64, b: f64): f64 {
  return f64Max(a, b);
}

export function copysign(mag: f64, sign: f64): f64 {
  return f64Copysign(mag, sign);
}

export function sqrt(x: f64): f64 {
  return f64Sqrt(x);
}

// Single-precision (`f32`) hardware intrinsic wrappers.
export function sqrtF32(x: f32): f32 {
  return f32Sqrt(x);
}

export function floorF32(x: f32): f32 {
  return f32Floor(x);
}

export function ceilF32(x: f32): f32 {
  return f32Ceil(x);
}

export function nearestF32(x: f32): f32 {
  return f32Nearest(x);
}

export function truncF32(x: f32): f32 {
  return f32Trunc(x);
}

export function absF32(x: f32): f32 {
  return f32Abs(x);
}

export function minF32(a: f32, b: f32): f32 {
  return f32Min(a, b);
}

export function maxF32(a: f32, b: f32): f32 {
  return f32Max(a, b);
}

export function copysignF32(mag: f32, sign: f32): f32 {
  return f32Copysign(mag, sign);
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

// Degree-15 sine kernel for |r| <= pi/4.
function sinKernel(r: f64): f64 {
  let r2 = r * r;
  return r * (1.0 + r2 * (-1.0 / 6.0 + r2 * (1.0 / 120.0 + r2 * (-1.0 / 5040.0 + r2 * (1.0 / 362880.0 + r2 * (-1.0 / 39916800.0 + r2 * (1.0 / 6227020800.0 - r2 / 1307674368000.0)))))));
}

// Degree-16 cosine kernel for |r| <= pi/4.
function cosKernel(r: f64): f64 {
  let r2 = r * r;
  return 1.0 + r2 * (-0.5 + r2 * (1.0 / 24.0 + r2 * (-1.0 / 720.0 + r2 * (1.0 / 40320.0 + r2 * (-1.0 / 3628800.0 + r2 * (1.0 / 479001600.0 + r2 * (-1.0 / 87178291200.0 + r2 / 20922789888000.0)))))));
}

// Sine in radians via 3-part Cody-Waite quadrant reduction to [-pi/4, pi/4].
export function sin(x: f64): f64 {
  if (x != x || f64Abs(x) == 1.0 / 0.0) return 0.0 / 0.0;
  if (x == 0.0) return x;
  let kf = f64Nearest(x * INV_PIO2);
  let r = ((x - kf * PIO2_HI) - kf * PIO2_LO) - kf * PIO2_LO2;
  let q = (kf - 4.0 * f64Floor(kf * 0.25)) as i32;
  if (q == 0) return sinKernel(r);
  if (q == 1) return cosKernel(r);
  if (q == 2) return -sinKernel(r);
  return -cosKernel(r);
}

// Cosine in radians via 3-part Cody-Waite quadrant reduction to [-pi/4, pi/4].
export function cos(x: f64): f64 {
  if (x != x || f64Abs(x) == 1.0 / 0.0) return 0.0 / 0.0;
  let kf = f64Nearest(x * INV_PIO2);
  let r = ((x - kf * PIO2_HI) - kf * PIO2_LO) - kf * PIO2_LO2;
  let q = ((kf - 4.0 * f64Floor(kf * 0.25)) as i32 + 1) & 3;
  if (q == 0) return sinKernel(r);
  if (q == 1) return cosKernel(r);
  if (q == 2) return -sinKernel(r);
  return -cosKernel(r);
}

export function tan(x: f64): f64 {
  return sin(x) / cos(x);
}

// Natural exponential e^x via 2-part Cody-Waite range reduction x = k*ln(2) + r, |r| <= ln(2)/2.
export function exp(x: f64): f64 {
  if (x != x) return x;
  if (x > 709.782712893384) return 1.0 / 0.0;
  if (x < -745.1332191019412) return 0.0;
  let kf = f64Floor(x * INV_LN2 + 0.5);
  let r = (x - kf * LN2_HI) - kf * LN2_LO;
  let k = kf as i32;
  let term = 1.0;
  let sum = 1.0;
  for (let i = 1; i <= 16; i += 1) {
    term = term * r / (i as f64);
    sum += term;
  }
  if (k < -512 || k > 512) {
    let k1 = k / 2;
    let k2 = k - k1;
    return (sum * powInteger(2.0, k1)) * powInteger(2.0, k2);
  }
  return sum * powInteger(2.0, k);
}

// Dekker rounding error of a * b given p = a * b (exact for normal magnitudes near 1).
function twoProdErr(a: f64, b: f64, p: f64): f64 {
  let ca = 134217729.0 * a;
  let ah = ca - (ca - a);
  let al = a - ah;
  let cb = 134217729.0 * b;
  let bh = cb - (cb - b);
  let bl = b - bh;
  return ((ah * bh - p) + ah * bl + al * bh) + al * bl;
}

// Odd atanh tail polynomial y^2 * (1/3 + y^2 * (1/5 + ... + y^2 / 21)) for |y| <= 3 - 2*sqrt(2).
function atanhTailPoly(y2: f64): f64 {
  return y2 * (1.0 / 3.0 + y2 * (1.0 / 5.0 + y2 * (1.0 / 7.0 + y2 * (1.0 / 9.0 + y2 * (1.0 / 11.0 + y2 * (1.0 / 13.0 + y2 * (1.0 / 15.0 + y2 * (1.0 / 17.0 + y2 * (1.0 / 19.0 + y2 / 21.0)))))))));
}

// Horner Taylor kernel for exp(r) - 1 on |r| < 0.35 (up to r^16 / 16!).
function expm1Kernel(r: f64): f64 {
  let p = 1.0 / 2.0 + r * (1.0 / 6.0 + r * (1.0 / 24.0 + r * (1.0 / 120.0 + r * (1.0 / 720.0 + r * (1.0 / 5040.0 + r * (1.0 / 40320.0 + r * (1.0 / 362880.0 + r * (1.0 / 3628800.0 + r * (1.0 / 39916800.0 + r * (1.0 / 479001600.0 + r * (1.0 / 6227020800.0 + r * (1.0 / 87178291200.0 + r * (1.0 / 1307674368000.0 + r / 20922789888000.0)))))))))))));
  return r + (r * r) * p;
}

// Alternating atan tail polynomial t^2 * (-1/3 + t^2 * (1/5 - ... + t^2 / 29)) for |t| <= tan(pi/12).
function atanTailPoly(t2: f64): f64 {
  return t2 * (-1.0 / 3.0 + t2 * (1.0 / 5.0 + t2 * (-1.0 / 7.0 + t2 * (1.0 / 9.0 + t2 * (-1.0 / 11.0 + t2 * (1.0 / 13.0 + t2 * (-1.0 / 15.0 + t2 * (1.0 / 17.0 + t2 * (-1.0 / 19.0 + t2 * (1.0 / 21.0 + t2 * (-1.0 / 23.0 + t2 * (1.0 / 25.0 + t2 * (-1.0 / 27.0 + t2 / 29.0)))))))))))));
}

// Natural logarithm ln(x) for x > 0 via multi-step binary scaling, refined atanh series, and Cody-Waite TwoSum.
export function log(x: f64): f64 {
  if (x != x || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return -1.0 / 0.0;
  if (x == 1.0 / 0.0) return x;
  let m = x;
  let k = 0;
  while (m >= POW2_256) {
    m *= POW2_M256;
    k += 256;
  }
  while (m >= POW2_64) {
    m *= POW2_M64;
    k += 64;
  }
  while (m >= POW2_16) {
    m *= POW2_M16;
    k += 16;
  }
  while (m >= POW2_4) {
    m *= POW2_M4;
    k += 4;
  }
  while (m >= SQRT2) {
    m *= 0.5;
    k += 1;
  }
  while (m < POW2_M256) {
    m *= POW2_256;
    k -= 256;
  }
  while (m < POW2_M64) {
    m *= POW2_64;
    k -= 64;
  }
  while (m < POW2_M16) {
    m *= POW2_16;
    k -= 16;
  }
  while (m < POW2_M4) {
    m *= POW2_4;
    k -= 4;
  }
  while (m < SQRT_HALF) {
    m *= 2.0;
    k -= 1;
  }
  let u = m - 1.0;
  let v = m + 1.0;
  let vv = v - m;
  let ve = (m - (v - vv)) + (1.0 - vv);
  let y = u / v;
  let yv = y * v;
  let pe = twoProdErr(y, v, yv);
  let ye = ((u - yv) - pe - y * ve) / v;
  let r1 = 2.0 * y;
  let r2 = 2.0 * (ye + y * atanhTailPoly(y * y));
  if (k == 0) return r1 + r2;
  let kf = k as f64;
  let hi = kf * LN2_HI;
  let lo = kf * LN2_LO;
  let s = hi + r1;
  let sv = s - hi;
  let se = (hi - (s - sv)) + (r1 - sv);
  return s + (se + (lo + r2));
}

// Base-2 logarithm log2(x) via multi-step binary scaling; exact for all powers of 2.
export function log2(x: f64): f64 {
  if (x != x || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return -1.0 / 0.0;
  if (x == 1.0 / 0.0) return x;
  let m = x;
  let k = 0;
  while (m >= POW2_256) {
    m *= POW2_M256;
    k += 256;
  }
  while (m >= POW2_64) {
    m *= POW2_M64;
    k += 64;
  }
  while (m >= POW2_16) {
    m *= POW2_M16;
    k += 16;
  }
  while (m >= POW2_4) {
    m *= POW2_M4;
    k += 4;
  }
  while (m >= SQRT2) {
    m *= 0.5;
    k += 1;
  }
  while (m < POW2_M256) {
    m *= POW2_256;
    k -= 256;
  }
  while (m < POW2_M64) {
    m *= POW2_64;
    k -= 64;
  }
  while (m < POW2_M16) {
    m *= POW2_16;
    k -= 16;
  }
  while (m < POW2_M4) {
    m *= POW2_4;
    k -= 4;
  }
  while (m < SQRT_HALF) {
    m *= 2.0;
    k -= 1;
  }
  let kf = k as f64;
  if (m == 1.0) return kf;
  let u = m - 1.0;
  let v = m + 1.0;
  let vv = v - m;
  let ve = (m - (v - vv)) + (1.0 - vv);
  let y = u / v;
  let yv = y * v;
  let pe = twoProdErr(y, v, yv);
  let ye = ((u - yv) - pe - y * ve) / v;
  let r1 = 2.0 * y;
  let r2 = 2.0 * (ye + y * atanhTailPoly(y * y));
  let p = r1 * INV_LN2;
  let pErr = twoProdErr(r1, INV_LN2, p);
  let lo = pErr + (r1 + r2) * INV_LN2_LO + r2 * INV_LN2;
  if (k == 0) return p + lo;
  let s = kf + p;
  let sv = s - kf;
  let se = (kf - (s - sv)) + (p - sv);
  return s + (se + lo);
}

// Base-10 logarithm log10(x) via multi-step binary scaling and split LOG10_2 / INV_LN10.
export function log10(x: f64): f64 {
  if (x != x || x < 0.0) return 0.0 / 0.0;
  if (x == 0.0) return -1.0 / 0.0;
  if (x == 1.0 / 0.0) return x;
  let m = x;
  let k = 0;
  while (m >= POW2_256) {
    m *= POW2_M256;
    k += 256;
  }
  while (m >= POW2_64) {
    m *= POW2_M64;
    k += 64;
  }
  while (m >= POW2_16) {
    m *= POW2_M16;
    k += 16;
  }
  while (m >= POW2_4) {
    m *= POW2_M4;
    k += 4;
  }
  while (m >= SQRT2) {
    m *= 0.5;
    k += 1;
  }
  while (m < POW2_M256) {
    m *= POW2_256;
    k -= 256;
  }
  while (m < POW2_M64) {
    m *= POW2_64;
    k -= 64;
  }
  while (m < POW2_M16) {
    m *= POW2_16;
    k -= 16;
  }
  while (m < POW2_M4) {
    m *= POW2_4;
    k -= 4;
  }
  while (m < SQRT_HALF) {
    m *= 2.0;
    k -= 1;
  }
  let kf = k as f64;
  let kHi = kf * LOG10_2_HI;
  let kLo = kf * LOG10_2_LO;
  if (m == 1.0) return kHi + kLo;
  let u = m - 1.0;
  let v = m + 1.0;
  let vv = v - m;
  let ve = (m - (v - vv)) + (1.0 - vv);
  let y = u / v;
  let yv = y * v;
  let pe = twoProdErr(y, v, yv);
  let ye = ((u - yv) - pe - y * ve) / v;
  let r1 = 2.0 * y;
  let r2 = 2.0 * (ye + y * atanhTailPoly(y * y));
  let mHi = r1 * INV_LN10_HI;
  let mErr = twoProdErr(r1, INV_LN10_HI, mHi);
  let mLo = mErr + (r1 + r2) * INV_LN10_LO + r2 * INV_LN10_HI;
  if (k == 0) return mHi + mLo;
  let s = kHi + mHi;
  let sv = s - kHi;
  let se = (kHi - (s - sv)) + (mHi - sv);
  return s + (se + (kLo + mLo));
}

// Accurate exp(x) - 1 avoiding catastrophic cancellation near x = 0.
export function expm1(x: f64): f64 {
  if (x != x || x == 0.0) return x;
  if (x > 709.782712893384) return 1.0 / 0.0;
  if (x < -37.5) return -1.0;
  if (f64Abs(x) < 0.35) return expm1Kernel(x);
  let kf = f64Floor(x * INV_LN2 + 0.5);
  let r = (x - kf * LN2_HI) - kf * LN2_LO;
  let k = kf as i32;
  let er = expm1Kernel(r);
  if (k == 0) return er;
  if (k > 512) {
    let k1 = k / 2;
    let k2 = k - k1;
    return ((1.0 + er) * powInteger(2.0, k1)) * powInteger(2.0, k2) - 1.0;
  }
  let pk = powInteger(2.0, k);
  if (k < -53) return pk * (1.0 + er) - 1.0;
  return (pk - 1.0) + pk * er;
}

// Accurate log(1 + x) avoiding catastrophic cancellation near x = 0.
export function log1p(x: f64): f64 {
  if (x != x || x < -1.0) return 0.0 / 0.0;
  if (x == -1.0) return -1.0 / 0.0;
  if (x == 0.0 || x == 1.0 / 0.0) return x;
  if (f64Abs(x) < 0.35) {
    let v = 2.0 + x;
    let vv = v - 2.0;
    let ve = (2.0 - (v - vv)) + (x - vv);
    let y = x / v;
    let yv = y * v;
    let pe = twoProdErr(y, v, yv);
    let ye = ((x - yv) - pe - y * ve) / v;
    let r1 = 2.0 * y;
    return r1 + 2.0 * (ye + y * atanhTailPoly(y * y));
  }
  return log(1.0 + x);
}

// Arctangent in [-pi/2, pi/2] via range reduction to [0, tan(pi/12)] and split constants.
export function atan(x: f64): f64 {
  if (x != x || x == 0.0) return x;
  let inf = 1.0 / 0.0;
  let ax = f64Abs(x);
  if (ax == inf) return f64Copysign(FRAC_PI_2, x);
  let inv = false;
  if (ax > 1.0) {
    ax = 1.0 / ax;
    inv = true;
  }
  let shifted = false;
  if (ax > TAN_PI_12) {
    let num = (ax - TAN_PI_6_HI) - TAN_PI_6_LO;
    let p = ax * TAN_PI_6_HI;
    let pe = twoProdErr(ax, TAN_PI_6_HI, p);
    let s = 1.0 + p;
    let sv = s - 1.0;
    let se = (1.0 - (s - sv)) + (p - sv);
    let den = s + (se + pe + ax * TAN_PI_6_LO);
    ax = num / den;
    shifted = true;
  }
  let tail = ax * atanTailPoly(ax * ax);
  let resHi = ax;
  let resLo = tail;
  if (shifted) {
    let s = FRAC_PI_6 + ax;
    let sv = s - FRAC_PI_6;
    let se = (FRAC_PI_6 - (s - sv)) + (ax - sv);
    let lo = se + FRAC_PI_6_LO + tail;
    resHi = s + lo;
    let rv = resHi - s;
    resLo = (s - (resHi - rv)) + (lo - rv);
  }
  let val = resHi + resLo;
  if (inv) {
    let s = FRAC_PI_2 - resHi;
    let sv = s - FRAC_PI_2;
    let se = (FRAC_PI_2 - (s - sv)) - (resHi + sv);
    val = s + (se + FRAC_PI_2_LO - resLo);
  }
  return f64Copysign(val, x);
}

// Two-argument arctangent in [-pi, pi] following IEEE-754 quadrant and signed-zero rules.
export function atan2(y: f64, x: f64): f64 {
  if (y != y || x != x) return 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  let yNeg = f64Copysign(1.0, y) < 0.0;
  let xNeg = f64Copysign(1.0, x) < 0.0;
  if (y == 0.0) {
    if (!xNeg) return y;
    return -PI if yNeg else PI;
  }
  if (x == 0.0) {
    return -FRAC_PI_2 if yNeg else FRAC_PI_2;
  }
  if (f64Abs(y) == inf) {
    if (f64Abs(x) == inf) {
      let mag = (3.0 * FRAC_PI_4) if xNeg else FRAC_PI_4;
      return -mag if yNeg else mag;
    }
    return -FRAC_PI_2 if yNeg else FRAC_PI_2;
  }
  if (f64Abs(x) == inf) {
    if (xNeg) return -PI if yNeg else PI;
    return f64Copysign(0.0, y);
  }
  let a = atan(y / x);
  if (x > 0.0) return a;
  if (y > 0.0) {
    if (a == -FRAC_PI_2) return FRAC_PI_2;
    let s = PI + a;
    let sv = s - PI;
    let se = (PI - (s - sv)) + (a - sv);
    return s + (se + PI_LO);
  }
  if (a == FRAC_PI_2) return -FRAC_PI_2;
  let s = -PI + a;
  let sv = s + PI;
  let se = (-PI - (s - sv)) + (a - sv);
  return s + (se - PI_LO);
}

export function asin(x: f64): f64 {
  if (x != x || x < -1.0 || x > 1.0) return 0.0 / 0.0;
  if (x == 0.0) return x;
  if (x == 1.0) return FRAC_PI_2;
  if (x == -1.0) return -FRAC_PI_2;
  return atan(x / f64Sqrt((1.0 - x) * (1.0 + x)));
}

export function acos(x: f64): f64 {
  if (x != x || x < -1.0 || x > 1.0) return 0.0 / 0.0;
  if (x == 1.0) return 0.0;
  if (x == -1.0) return PI;
  return 2.0 * atan(f64Sqrt((1.0 - x) / (1.0 + x)));
}

// General floating-point exponentiation base^exponent with IEEE-754 edge cases.
export function pow(base: f64, exponent: f64): f64 {
  if (exponent == 0.0) return 1.0;
  if (base == 1.0) return 1.0;
  if (base != base || exponent != exponent) return 0.0 / 0.0;
  let inf = 1.0 / 0.0;
  let absBase = f64Abs(base);
  let expIsInt = f64Trunc(exponent) == exponent;
  let expIsOdd = expIsInt && f64Abs(exponent) < 9007199254740992.0 && (exponent - 2.0 * f64Floor(exponent * 0.5)) != 0.0;
  if (base == 0.0) {
    if (exponent < 0.0) {
      return f64Copysign(inf, base) if expIsOdd else inf;
    }
    return f64Copysign(0.0, base) if expIsOdd else 0.0;
  }
  if (f64Abs(exponent) == inf) {
    if (absBase == 1.0) return 1.0;
    if (exponent > 0.0) return inf if absBase > 1.0 else 0.0;
    return 0.0 if absBase > 1.0 else inf;
  }
  if (absBase == inf) {
    if (exponent > 0.0) return -inf if (base < 0.0 && expIsOdd) else inf;
    return -0.0 if (base < 0.0 && expIsOdd) else 0.0;
  }
  if (base < 0.0) {
    if (!expIsInt) return 0.0 / 0.0;
    let mag = powInteger(absBase, exponent as i32) if f64Abs(exponent) <= 2147483647.0 else exp(exponent * log(absBase));
    return -mag if expIsOdd else mag;
  }
  if (expIsInt && f64Abs(exponent) <= 2147483647.0) {
    return powInteger(base, exponent as i32);
  }
  return exp(exponent * log(base));
}

// Overflow/underflow-safe Euclidean norm sqrt(x^2 + y^2).
export function hypot(x: f64, y: f64): f64 {
  let inf = 1.0 / 0.0;
  let ax = f64Abs(x);
  let ay = f64Abs(y);
  if (ax == inf || ay == inf) return inf;
  if (x != x || y != y) return 0.0 / 0.0;
  let hi = f64Max(ax, ay);
  let lo = f64Min(ax, ay);
  if (hi == 0.0) return 0.0;
  let r = lo / hi;
  return hi * f64Sqrt(1.0 + r * r);
}

export function sinh(x: f64): f64 {
  if (x != x || x == 0.0) return x;
  let ax = f64Abs(x);
  if (ax < 0.1) {
    let x2 = x * x;
    return x * (1.0 + x2 * (1.0 / 6.0 + x2 * (1.0 / 120.0 + x2 * (1.0 / 5040.0 + x2 / 362880.0))));
  }
  if (ax > 709.0) {
    let t = exp(ax * 0.5);
    let r = (0.5 * t) * t;
    return -r if x < 0.0 else r;
  }
  let e = exp(x);
  return 0.5 * (e - 1.0 / e);
}

export function cosh(x: f64): f64 {
  if (x != x) return x;
  let ax = f64Abs(x);
  if (ax > 709.0) {
    let t = exp(ax * 0.5);
    return (0.5 * t) * t;
  }
  let e = exp(ax);
  return 0.5 * (e + 1.0 / e);
}

export function tanh(x: f64): f64 {
  if (x != x || x == 0.0) return x;
  let ax = f64Abs(x);
  if (ax > 20.0) return f64Copysign(1.0, x);
  if (ax < 0.1) return sinh(x) / cosh(x);
  let e2 = exp(2.0 * ax);
  let r = (e2 - 1.0) / (e2 + 1.0);
  return -r if x < 0.0 else r;
}

// Statically verified integer clamp helper with require/ensure contracts.
export function clampI64(x: i64, lo: i64, hi: i64): i64 {
  require lo <= hi;
  ensure result >= lo && result <= hi;
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

// Statically verified non-underflowing subtraction on `usize`.
export function checkedSubUsize(a: usize, b: usize): usize {
  require a >= b;
  ensure result <= a;
  return a - b;
}

// Real cube root via exact power-of-8 range reduction and cubic-convergent Halley iterations.
export function cbrt(x: f64): f64 {
  if (x != x || x == 0.0 || f64Abs(x) == (1.0 / 0.0)) return x;
  let neg = x < 0.0;
  let m = -x if neg else x;
  let scale = 1.0;
  let p192 = (POW2_64 * POW2_64) * POW2_64;
  let pm192 = (POW2_M64 * POW2_M64) * POW2_M64;
  let p48 = (POW2_16 * POW2_16) * POW2_16;
  let pm48 = (POW2_M16 * POW2_M16) * POW2_M16;
  let p12 = (POW2_4 * POW2_4) * POW2_4;
  let pm12 = (POW2_M4 * POW2_M4) * POW2_M4;
  while (m >= p192) { m *= pm192; scale *= POW2_64; }
  while (m >= p48) { m *= pm48; scale *= POW2_16; }
  while (m >= p12) { m *= pm12; scale *= POW2_4; }
  while (m >= 8.0) { m *= 0.125; scale *= 2.0; }
  while (m < pm192) { m *= p192; scale *= POW2_M64; }
  while (m < pm48) { m *= p48; scale *= POW2_M16; }
  while (m < pm12) { m *= p12; scale *= POW2_M4; }
  while (m < 1.0) { m *= 8.0; scale *= 0.5; }
  let y = 0.72 + 0.16 * m;
  for (let i = 0; i < 5; i += 1) {
    let y3 = (y * y) * y;
    y = y * (y3 + 2.0 * m) / (2.0 * y3 + m);
  }
  let res = y * scale;
  return -res if neg else res;
}

export function asinh(x: f64): f64 {
  if (x != x || x == 0.0 || f64Abs(x) == (1.0 / 0.0)) return x;
  let ax = f64Abs(x);
  if (ax < 1.0e-8) return x;
  let r: f64 = 0.0;
  if (ax < 2.0) {
    let ax2 = ax * ax;
    r = log1p(ax + ax2 / (1.0 + f64Sqrt(1.0 + ax2)));
  } else if (ax < 1.0e8) {
    r = log(ax + f64Sqrt(ax * ax + 1.0));
  } else {
    r = log(ax) + LN2;
  }
  return f64Copysign(r, x);
}

export function acosh(x: f64): f64 {
  if (x != x || x < 1.0) return 0.0 / 0.0;
  if (x == (1.0 / 0.0)) return x;
  if (x == 1.0) return 0.0;
  if (x >= 1.0e8) return log(x) + LN2;
  if (x < 2.0) {
    let t = x - 1.0;
    return log1p(t + f64Sqrt(2.0 * t + t * t));
  }
  return log(x + f64Sqrt((x - 1.0) * (x + 1.0)));
}

export function atanh(x: f64): f64 {
  if (x != x) return x;
  let ax = f64Abs(x);
  if (ax > 1.0) return 0.0 / 0.0;
  if (ax == 1.0) return f64Copysign(1.0 / 0.0, x);
  if (x == 0.0) return x;
  let r = 0.5 * log1p((2.0 * ax) / (1.0 - ax));
  return f64Copysign(r, x);
}

// Fused multiply-add (a * b + c) using scaled Dekker splitting and TwoSum error-free transforms.
export function fma(a: f64, b: f64, c: f64): f64 {
  let inf = 1.0 / 0.0;
  if (a != a || b != b || c != c) return 0.0 / 0.0;
  if (f64Abs(a) == inf || f64Abs(b) == inf || f64Abs(c) == inf) {
    return a * b + c;
  }
  if (a == 0.0 || b == 0.0) return a * b + c;

  let sa = a;
  let sb = b;
  let sc = c;
  let expShift = 0;
  while (f64Abs(sa) >= 1.0e100) { sa *= POW2_M256; sc *= POW2_M256; expShift += 256; }
  while (f64Abs(sb) >= 1.0e100) { sb *= POW2_M256; sc *= POW2_M256; expShift += 256; }
  while (f64Abs(sa) < 1.0e-100) { sa *= POW2_256; sc *= POW2_256; expShift -= 256; }
  while (f64Abs(sb) < 1.0e-100) { sb *= POW2_256; sc *= POW2_256; expShift -= 256; }

  let p = sa * sb;
  let pe = twoProdErr(sa, sb, p);

  let s = p + sc;
  if (f64Abs(s) == inf) {
    let infRes = s;
    while (expShift >= 256) { infRes *= POW2_256; expShift -= 256; }
    while (expShift <= -256) { infRes *= POW2_M256; expShift += 256; }
    return infRes;
  }
  let sv = s - p;
  let se = (p - (s - sv)) + (sc - sv);

  let e = se + pe;
  let ev = e - se;
  let ee = (se - (e - ev)) + (pe - ev);

  let res = s + (e + ee);
  while (expShift >= 256) { res *= POW2_256; expShift -= 256; }
  while (expShift <= -256) { res *= POW2_M256; expShift += 256; }
  return res;
}

// IEEE-754 floating-point remainder x - trunc(x / y) * y via exact Sterbenz doubling/halving.
export function fmod(x: f64, y: f64): f64 {
  let inf = 1.0 / 0.0;
  if (x != x || y != y || y == 0.0 || f64Abs(x) == inf) return 0.0 / 0.0;
  if (f64Abs(y) == inf) return x;
  if (x == 0.0) return x;
  let r = f64Abs(x);
  let ay = f64Abs(y);
  if (r < ay) return x;
  let d = ay;
  let halfR = r * 0.5;
  while (d <= halfR) {
    d *= 2.0;
  }
  while (r >= ay) {
    if (r >= d) r -= d;
    d *= 0.5;
  }
  return f64Copysign(r, x);
}
