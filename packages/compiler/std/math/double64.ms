// SPDX-License-Identifier: AGPL-3.0-or-later
// Quad-Precision (Double64 / Double-Double) 106-bit Mantissa Arithmetic.
// Ported from packages/runtime/src/math/double64.ts.
// Zero-allocation value struct with @no_gc methods & error-free transformations (Dekker, Knuth).

import { fabs, roundF64, sqrtF64 } from "./elementary";

const DD_SPLITTER: f64 = 134217729.0; // 2^27 + 1

export struct Double64 {
  hi: f64;
  lo: f64;

  fn fromF64(v: f64): Double64 {
    return Double64 { hi: v, lo: 0.0 };
  }

  fn fromPair(hi: f64, lo: f64): Double64 {
    if (lo == 0.0) return Double64 { hi: hi, lo: 0.0 };
    let s: f64 = hi + lo;
    let v: f64 = s - hi;
    let e: f64 = hi - (s - v) + (lo - v);
    return Double64 { hi: s, lo: e };
  }

  fn zero(): Double64 {
    return Double64 { hi: 0.0, lo: 0.0 };
  }

  fn one(): Double64 {
    return Double64 { hi: 1.0, lo: 0.0 };
  }

  fn pi(): Double64 {
    return Double64 { hi: 3.141592653589793, lo: 1.2246467991473532e-16 };
  }

  fn twoPi(): Double64 {
    return Double64 { hi: 6.283185307179586, lo: 2.4492935982947064e-16 };
  }

  fn halfPi(): Double64 {
    return Double64 { hi: 1.5707963267948966, lo: 6.123233995736766e-17 };
  }

  fn ln2(): Double64 {
    return Double64 { hi: 0.6931471805599453, lo: 2.3190468138462996e-17 };
  }

  fn toF64(self: Double64): f64 {
    return self.hi + self.lo;
  }

  fn neg(self: Double64): Double64 {
    return Double64 { hi: -self.hi, lo: -self.lo };
  }

  fn abs(self: Double64): Double64 {
    if (self.hi < 0.0 || (self.hi == 0.0 && self.lo < 0.0)) {
      return Double64 { hi: -self.hi, lo: -self.lo };
    }
    return self;
  }

  fn add(self: Double64, b: Double64): Double64 {
    let s: Double64 = twoSum(self.hi, b.hi);
    let t: Double64 = twoSum(self.lo, b.lo);
    let s1: f64 = s.hi;
    let s2: f64 = s.lo + t.hi;
    let q1: Double64 = quickTwoSum(s1, s2);
    s1 = q1.hi;
    s2 = q1.lo + t.lo;
    return quickTwoSum(s1, s2);
  }

  fn sub(self: Double64, b: Double64): Double64 {
    return self.add(b.neg());
  }

  fn mul(self: Double64, b: Double64): Double64 {
    let p: Double64 = twoProd(self.hi, b.hi);
    let p2: f64 = p.lo + self.hi * b.lo + self.lo * b.hi + self.lo * b.lo;
    return quickTwoSum(p.hi, p2);
  }

  fn mulScalar(self: Double64, s: f64): Double64 {
    let p: Double64 = twoProd(self.hi, s);
    let p2: f64 = p.lo + self.lo * s;
    return quickTwoSum(p.hi, p2);
  }

  fn div(self: Double64, b: Double64): Double64 {
    let q1: f64 = self.hi / b.hi;
    let r: Double64 = self.sub(b.mulScalar(q1));
    let q2: f64 = r.hi / b.hi;
    r = r.sub(b.mulScalar(q2));
    let q3: f64 = r.hi / b.hi;
    let q: Double64 = quickTwoSum(q1, q2);
    return q.add(Double64 { hi: q3, lo: 0.0 });
  }

  fn sqrt(self: Double64): Double64 {
    if (self.hi == 0.0 && self.lo == 0.0) return Double64 { hi: 0.0, lo: 0.0 };
    if (self.hi < 0.0) {
      let z: f64 = 0.0;
      let nan: f64 = z / z;
      return Double64 { hi: nan, lo: nan };
    }
    let x0: f64 = sqrtF64(self.hi);
    let x: Double64 = Double64 { hi: x0, lo: 0.0 };
    x = x.add(self.div(x)).mulScalar(0.5);
    x = x.add(self.div(x)).mulScalar(0.5);
    return x;
  }

  fn exp(self: Double64): Double64 {
    return ddExp(self);
  }

  fn sin(self: Double64): Double64 {
    return ddSin(self);
  }

  fn cos(self: Double64): Double64 {
    return ddCos(self);
  }
}

// Error-free Knuth TwoSum(a, b): returns Double64 { hi: s, lo: err } with s + err = a + b exactly.
@no_gc
export fn twoSum(a: f64, b: f64): Double64 {
  let s: f64 = a + b;
  let v: f64 = s - a;
  let err: f64 = a - (s - v) + (b - v);
  return Double64 { hi: s, lo: err };
}

// Fast error-free QuickTwoSum(a, b) assuming |a| >= |b|.
@no_gc
export fn quickTwoSum(a: f64, b: f64): Double64 {
  let s: f64 = a + b;
  let err: f64 = b - (s - a);
  return Double64 { hi: s, lo: err };
}

// Veltkamp 27-bit splitting of an IEEE-754 f64 into high and low 26-bit halves.
@no_gc
export fn splitFloat64(a: f64): Double64 {
  let temp: f64 = DD_SPLITTER * a;
  let hi: f64 = temp - (temp - a);
  let lo: f64 = a - hi;
  return Double64 { hi: hi, lo: lo };
}

// Error-free Dekker TwoProd(a, b): returns Double64 { hi: p, lo: err } with p + err = a * b exactly.
@no_gc
export fn twoProd(a: f64, b: f64): Double64 {
  let p: f64 = a * b;
  let aSp: Double64 = splitFloat64(a);
  let bSp: Double64 = splitFloat64(b);
  let err: f64 = aSp.hi * bSp.hi - p + aSp.hi * bSp.lo + aSp.lo * bSp.hi + aSp.lo * bSp.lo;
  return Double64 { hi: p, lo: err };
}

@no_gc
export fn ddFromF64(v: f64): Double64 {
  return Double64.fromF64(v);
}

@no_gc
export fn ddFromNumber(hi: f64, lo: f64): Double64 {
  return Double64.fromPair(hi, lo);
}

@no_gc
export fn ddToF64(x: Double64): f64 {
  return x.toF64();
}

@no_gc
export fn ddToNumber(x: Double64): f64 {
  return x.toF64();
}

@no_gc
export fn ddNeg(a: Double64): Double64 {
  return a.neg();
}

@no_gc
export fn ddAbs(a: Double64): Double64 {
  return a.abs();
}

@no_gc
export fn ddAdd(a: Double64, b: Double64): Double64 {
  return a.add(b);
}

@no_gc
export fn ddSub(a: Double64, b: Double64): Double64 {
  return a.sub(b);
}

@no_gc
export fn ddMul(a: Double64, b: Double64): Double64 {
  return a.mul(b);
}

@no_gc
export fn ddMulScalar(a: Double64, s: f64): Double64 {
  return a.mulScalar(s);
}

@no_gc
export fn ddDiv(a: Double64, b: Double64): Double64 {
  return a.div(b);
}

@no_gc
export fn ddSqrt(a: Double64): Double64 {
  return a.sqrt();
}

@no_gc
export fn ddExp(a: Double64): Double64 {
  if (a.hi == 0.0 && a.lo == 0.0) return Double64.one();
  let ln2: Double64 = Double64.ln2();
  let kf: f64 = roundF64(a.hi / ln2.hi);
  let r: Double64 = a.sub(ln2.mulScalar(kf));
  let u: Double64 = r.mulScalar(1.0 / 16.0);

  let sum: Double64 = Double64.one().add(u);
  let term: Double64 = u;
  for (let n: i32 = 2; n <= 22; n++) {
    term = term.mul(u).div(Double64.fromF64(n as f64));
    sum = sum.add(term);
    if (fabs(term.hi) < 1e-34) break;
  }

  for (let i: i32 = 0; i < 4; i++) {
    sum = sum.mul(sum);
  }

  let k: i32 = kf as i32;
  let scale: f64 = 1.0;
  if (k > 0) {
    for (let i: i32 = 0; i < k; i++) scale = scale * 2.0;
  } else if (k < 0) {
    for (let i: i32 = 0; i < -k; i++) scale = scale * 0.5;
  }
  return Double64 { hi: sum.hi * scale, lo: sum.lo * scale };
}

@no_gc
function ddSinReduced(r: Double64): Double64 {
  let r2: Double64 = r.mul(r).neg();
  let sinSum: Double64 = r;
  let sinTerm: Double64 = r;
  for (let k: i32 = 1; k <= 16; k++) {
    let denom: i32 = 2 * k * (2 * k + 1);
    sinTerm = sinTerm.mul(r2).div(Double64.fromF64(denom as f64));
    sinSum = sinSum.add(sinTerm);
    if (fabs(sinTerm.hi) < 1e-34) break;
  }
  return sinSum;
}

@no_gc
function ddCosReduced(r: Double64): Double64 {
  let r2: Double64 = r.mul(r).neg();
  let cosSum: Double64 = Double64.one();
  let cosTerm: Double64 = Double64.one();
  for (let k: i32 = 1; k <= 16; k++) {
    let denom: i32 = (2 * k - 1) * (2 * k);
    cosTerm = cosTerm.mul(r2).div(Double64.fromF64(denom as f64));
    cosSum = cosSum.add(cosTerm);
    if (fabs(cosTerm.hi) < 1e-34) break;
  }
  return cosSum;
}

@no_gc
export fn ddSin(a: Double64): Double64 {
  let halfPi: Double64 = Double64.halfPi();
  let jf: f64 = roundF64(a.hi / halfPi.hi);
  let r: Double64 = a.sub(halfPi.mulScalar(jf));
  let j: i32 = jf as i32;
  let q: i32 = ((j % 4) + 4) % 4;
  if (q == 0) return ddSinReduced(r);
  if (q == 1) return ddCosReduced(r);
  if (q == 2) return ddSinReduced(r).neg();
  return ddCosReduced(r).neg();
}

@no_gc
export fn ddCos(a: Double64): Double64 {
  let halfPi: Double64 = Double64.halfPi();
  let jf: f64 = roundF64(a.hi / halfPi.hi);
  let r: Double64 = a.sub(halfPi.mulScalar(jf));
  let j: i32 = jf as i32;
  let q: i32 = ((j % 4) + 4) % 4;
  if (q == 0) return ddCosReduced(r);
  if (q == 1) return ddSinReduced(r).neg();
  if (q == 2) return ddCosReduced(r).neg();
  return ddSinReduced(r);
}
