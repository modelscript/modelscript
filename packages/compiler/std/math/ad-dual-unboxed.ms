// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation unboxed Forward-Mode AD (Dual & vectorized DualK) + pure-.ms math helpers.
// Zero calls to alloc() anywhere in this module; operates purely on f64 scalars or caller-owned ptr<f64> slots.

const PI: f64 = 3.14159265358979323846;
const TWO_PI: f64 = 6.28318530717958647692;
const HALF_PI: f64 = 1.57079632679489661923;
const LN2: f64 = 0.69314718055994530942;
const LN2_HI: f64 = 0.6931471803691238;
const LN2_LO: f64 = 1.9082149292705877e-10;

export fn absF64(x: f64): f64 {
  return x < 0.0 ? -x : x;
}

export fn floorF64(x: f64): f64 {
  if (x >= 4503599627370496.0 || x <= -4503599627370496.0) return x;
  let t: i64 = x as i64;
  let f: f64 = t as f64;
  return f > x ? f - 1.0 : f;
}

function sinPoly(r: f64): f64 {
  // Valid for r in [-PI/2, PI/2] with ~1e-16 accuracy (up to r^19 / 19!)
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
  // Valid for r in [-PI/2, PI/2] with ~1e-16 accuracy (up to r^20 / 20!)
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

export fn sinApprox(x: f64): f64 {
  let k: f64 = floorF64((x + PI) / TWO_PI);
  let r: f64 = x - k * TWO_PI;
  if (r > HALF_PI) {
    r = PI - r;
  } else if (r < -HALF_PI) {
    r = -PI - r;
  }
  return sinPoly(r);
}

export fn cosApprox(x: f64): f64 {
  let k: f64 = floorF64((x + PI) / TWO_PI);
  let r: f64 = x - k * TWO_PI;
  let sign: f64 = 1.0;
  if (r > HALF_PI) {
    r = PI - r;
    sign = -1.0;
  } else if (r < -HALF_PI) {
    r = -PI - r;
    sign = -1.0;
  }
  return sign * cosPoly(r);
}

export fn expApprox(x: f64): f64 {
  if (x > 709.78) return 1.7976931348623157e308;
  if (x < -745.0) return 0.0;
  let kf: f64 = floorF64(x / LN2 + 0.5);
  let r: f64 = (x - kf * LN2_HI) - kf * LN2_LO;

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
  let base: f64 = k > 0 ? 2.0 : 0.5;
  let e: i32 = k > 0 ? k : -k;
  while (e > 0) {
    if ((e & 1) != 0) pow2 = pow2 * base;
    base = base * base;
    e = e >> 1;
  }
  return p * pow2;
}

// ---- Scalar Dual Slot Operations (slot layout: [val, der]) ----

export fn dualSet(out: ptr<f64>, val: f64, der: f64): void {
  out[0] = val;
  out[1] = der;
}

export fn dualValAt(slot: ptr<f64>): f64 {
  return slot[0];
}

export fn dualDerAt(slot: ptr<f64>): f64 {
  return slot[1];
}

export fn dualAddInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av + bv;
  out[1] = ad + bd;
}

export fn dualSubInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av - bv;
  out[1] = ad - bd;
}

export fn dualMulInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av * bv;
  out[1] = ad * bv + av * bd;
}

export fn dualDivInto(out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let bv: f64 = b[0];
  let bd: f64 = b[1];
  out[0] = av / bv;
  out[1] = (ad * bv - av * bd) / (bv * bv);
}

export fn dualNegInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = -av;
  out[1] = -ad;
}

export fn dualSinInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = sinApprox(av);
  out[1] = cosApprox(av) * ad;
}

export fn dualCosInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  out[0] = cosApprox(av);
  out[1] = -sinApprox(av) * ad;
}

export fn dualExpInto(out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ad: f64 = a[1];
  let e: f64 = expApprox(av);
  out[0] = e;
  out[1] = e * ad;
}

// Pure-register scalar AD derivative combinators (0 memory ops)
export fn dualMulDer(av: f64, ad: f64, bv: f64, bd: f64): f64 {
  return ad * bv + av * bd;
}

export fn dualDivDer(av: f64, ad: f64, bv: f64, bd: f64): f64 {
  return (ad * bv - av * bd) / (bv * bv);
}

export fn dualSinDer(av: f64, ad: f64): f64 {
  return cosApprox(av) * ad;
}

export fn dualCosDer(av: f64, ad: f64): f64 {
  return -sinApprox(av) * ad;
}

export fn dualExpDer(av: f64, ad: f64): f64 {
  return expApprox(av) * ad;
}

// Unboxed quadratic polynomial evaluation: p(x) = c0 + c1*x + c2*x^2
// Writes [val, der] into `out` (if non-null) and returns primal value.
export fn dualEvalPolyUnboxed(c0: f64, c1: f64, c2: f64, x: f64, out: ptr<f64>): f64 {
  let v: f64 = c0 + x * (c1 + c2 * x);
  let d: f64 = c1 + 2.0 * c2 * x;
  if ((out as usize) != 0) {
    out[0] = v;
    out[1] = d;
  }
  return v;
}

// Unboxed Horner polynomial evaluation for arbitrary degree: sum_{i=0}^{deg} coeffs[i] * x^i
export fn dualEvalPolyHornerUnboxed(coeffs: ptr<f64>, deg: i32, x: f64, out: ptr<f64>): f64 {
  if (deg < 0) {
    if ((out as usize) != 0) {
      out[0] = 0.0;
      out[1] = 0.0;
    }
    return 0.0;
  }
  let v: f64 = coeffs[deg];
  let d: f64 = 0.0;
  let i: i32 = deg - 1;
  while (i >= 0) {
    d = d * x + v;
    v = v * x + coeffs[i];
    i -= 1;
  }
  if ((out as usize) != 0) {
    out[0] = v;
    out[1] = d;
  }
  return v;
}

// ---- Vectorized DualK Operations (buffer layout: [val, d0, d1, ..., d_{k-1}]) ----

export fn dualKSet(k: i32, out: ptr<f64>, val: f64, ders: ptr<f64>): void {
  out[0] = val;
  let hasDers: bool = (ders as usize) != 0;
  for (let i: i32 = 0; i < k; i += 1) {
    out[i + 1] = hasDers ? ders[i] : 0.0;
  }
}

export fn dualKAdd(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  out[0] = a[0] + b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] + b[i];
  }
}

export fn dualKSub(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  out[0] = a[0] - b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] - b[i];
  }
}

export fn dualKMul(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let bv: f64 = b[0];
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = a[i] * bv + av * b[i];
  }
  out[0] = av * bv;
}

export fn dualKDiv(k: i32, out: ptr<f64>, a: ptr<f64>, b: ptr<f64>): void {
  let av: f64 = a[0];
  let bv: f64 = b[0];
  let denom: f64 = bv * bv;
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = (a[i] * bv - av * b[i]) / denom;
  }
  out[0] = av / bv;
}

export fn dualKNeg(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  for (let i: i32 = 0; i <= k; i += 1) {
    out[i] = -a[i];
  }
}

export fn dualKSin(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let ca: f64 = cosApprox(av);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = ca * a[i];
  }
  out[0] = sinApprox(av);
}

export fn dualKCos(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let av: f64 = a[0];
  let nsa: f64 = -sinApprox(av);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = nsa * a[i];
  }
  out[0] = cosApprox(av);
}

export fn dualKExp(k: i32, out: ptr<f64>, a: ptr<f64>): void {
  let e: f64 = expApprox(a[0]);
  for (let i: i32 = 1; i <= k; i += 1) {
    out[i] = e * a[i];
  }
  out[0] = e;
}
