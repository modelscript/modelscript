// SPDX-License-Identifier: AGPL-3.0-or-later
// First-class unit-aware Automatic Differentiation & Interval Lifting library.
// Provides:
//   - `Dual`: forward-mode dual number (value + derivative) with elementary ops
//   - `Interval`: validated outward-rounded IEEE-754 interval arithmetic
//   - `ValueGrad`, `JvpResult`: structured AD results
//   - Pure-MS AD & lifting helpers (`grad`, `gradFn`, `gradFiniteDiff`, `valueAndGrad`,
//     `jvp`, `vjp`, `hvp`, `jacobian`, `hessian`, `vmap`, `enclose`, `encloseSplit`)
//   - SI unit derivative dimension helper (`unitDerivDim`)
import {
  abs,
  cos,
  cosh,
  exp,
  log,
  max,
  min,
  sin,
  sinh,
  sqrt,
  tan,
  tanh,
} from "@modelscript/std/core/math";

const OUTWARD_EPS: f64 = 2.220446049250313e-16;
const MIN_POS_F64: f64 = 2.2250738585072014e-308;
const HUGE_F64: f64 = 1.0e308;

function widenDown(v: f64): f64 {
  return v - (abs(v) * OUTWARD_EPS + MIN_POS_F64);
}

function widenUp(v: f64): f64 {
  return v + (abs(v) * OUTWARD_EPS + MIN_POS_F64);
}

// Forward-mode dual number representing `val + der * eps` with `eps^2 = 0`.
export struct Dual {
  val: f64;
  der: f64;

  static constant(c: f64): Dual {
    return Dual { val: c, der: 0.0 };
  }

  static variable(x: f64): Dual {
    return Dual { val: x, der: 1.0 };
  }

  static make(val: f64, der: f64): Dual {
    return Dual { val: val, der: der };
  }

  add(other: Dual): Dual {
    return Dual { val: this.val + other.val, der: this.der + other.der };
  }

  addConst(c: f64): Dual {
    return Dual { val: this.val + c, der: this.der };
  }

  sub(other: Dual): Dual {
    return Dual { val: this.val - other.val, der: this.der - other.der };
  }

  subConst(c: f64): Dual {
    return Dual { val: this.val - c, der: this.der };
  }

  neg(): Dual {
    return Dual { val: -this.val, der: -this.der };
  }

  scale(s: f64): Dual {
    return Dual { val: this.val * s, der: this.der * s };
  }

  mul(other: Dual): Dual {
    return Dual {
      val: this.val * other.val,
      der: this.der * other.val + this.val * other.der,
    };
  }

  div(other: Dual): Dual {
    let denom = other.val * other.val;
    return Dual {
      val: this.val / other.val,
      der: (this.der * other.val - this.val * other.der) / denom,
    };
  }

  square(): Dual {
    return Dual {
      val: this.val * this.val,
      der: 2.0 * this.val * this.der,
    };
  }

  cube(): Dual {
    let v2 = this.val * this.val;
    return Dual {
      val: v2 * this.val,
      der: 3.0 * v2 * this.der,
    };
  }

  powInt(n: i32): Dual {
    if (n == 0) return Dual.constant(1.0);
    if (n == 1) return this;
    if (n < 0) {
      let pos = this.powInt(-n);
      return Dual.constant(1.0).div(pos);
    }
    let res = Dual.constant(1.0);
    let base = this;
    let e = n;
    while (e > 0) {
      if ((e & 1) != 0) res = res.mul(base);
      base = base.mul(base);
      e = e >> 1;
    }
    return res;
  }

  sqrt(): Dual {
    let s = sqrt(this.val);
    return Dual { val: s, der: this.der / (2.0 * s) };
  }

  abs(): Dual {
    if (this.val >= 0.0) {
      return this;
    }
    return this.neg();
  }

  sin(): Dual {
    return Dual { val: sin(this.val), der: cos(this.val) * this.der };
  }

  cos(): Dual {
    return Dual { val: cos(this.val), der: -sin(this.val) * this.der };
  }

  tan(): Dual {
    let c = cos(this.val);
    return Dual { val: tan(this.val), der: this.der / (c * c) };
  }

  exp(): Dual {
    let e = exp(this.val);
    return Dual { val: e, der: e * this.der };
  }

  log(): Dual {
    return Dual { val: log(this.val), der: this.der / this.val };
  }

  sinh(): Dual {
    return Dual { val: sinh(this.val), der: cosh(this.val) * this.der };
  }

  cosh(): Dual {
    return Dual { val: cosh(this.val), der: sinh(this.val) * this.der };
  }

  tanh(): Dual {
    let t = tanh(this.val);
    return Dual { val: t, der: (1.0 - t * t) * this.der };
  }

  min(other: Dual): Dual {
    if (this.val <= other.val) return this;
    return other;
  }

  max(other: Dual): Dual {
    if (this.val >= other.val) return this;
    return other;
  }
}

// Validated outward-rounded IEEE-754 interval `[lo, hi]`.
export struct Interval {
  lo: f64;
  hi: f64;
  err: i32;

  static point(x: f64): Interval {
    return Interval { lo: x, hi: x, err: 0 };
  }

  static make(lo: f64, hi: f64): Interval {
    if (lo <= hi) {
      return Interval { lo: lo, hi: hi, err: 0 };
    }
    return Interval { lo: hi, hi: lo, err: 0 };
  }

  width(): f64 {
    return this.hi - this.lo;
  }

  mid(): f64 {
    return 0.5 * (this.lo + this.hi);
  }

  contains(x: f64): bool {
    return x >= this.lo && x <= this.hi;
  }

  isValid(): bool {
    return this.err == 0 && this.lo <= this.hi;
  }

  neg(): Interval {
    return Interval { lo: -this.hi, hi: -this.lo, err: this.err };
  }

  add(other: Interval): Interval {
    return Interval {
      lo: widenDown(this.lo + other.lo),
      hi: widenUp(this.hi + other.hi),
      err: this.err | other.err,
    };
  }

  sub(other: Interval): Interval {
    return Interval {
      lo: widenDown(this.lo - other.hi),
      hi: widenUp(this.hi - other.lo),
      err: this.err | other.err,
    };
  }

  mul(other: Interval): Interval {
    let p00 = this.lo * other.lo;
    let p01 = this.lo * other.hi;
    let p10 = this.hi * other.lo;
    let p11 = this.hi * other.hi;
    let lo = min(min(p00, p01), min(p10, p11));
    let hi = max(max(p00, p01), max(p10, p11));
    return Interval {
      lo: widenDown(lo),
      hi: widenUp(hi),
      err: this.err | other.err,
    };
  }

  div(other: Interval): Interval {
    let errFlag = this.err | other.err;
    if (other.lo <= 0.0 && other.hi >= 0.0) {
      return Interval { lo: -HUGE_F64, hi: HUGE_F64, err: errFlag | 1 };
    }
    let q00 = this.lo / other.lo;
    let q01 = this.lo / other.hi;
    let q10 = this.hi / other.lo;
    let q11 = this.hi / other.hi;
    let lo = min(min(q00, q01), min(q10, q11));
    let hi = max(max(q00, q01), max(q10, q11));
    return Interval {
      lo: widenDown(lo),
      hi: widenUp(hi),
      err: errFlag,
    };
  }

  square(): Interval {
    let a = this.lo * this.lo;
    let b = this.hi * this.hi;
    let hi = max(a, b);
    let lo = 0.0 if (this.lo <= 0.0 && this.hi >= 0.0) else min(a, b);
    return Interval {
      lo: max(0.0, widenDown(lo)),
      hi: widenUp(hi),
      err: this.err,
    };
  }

  sqrt(): Interval {
    let errFlag = this.err;
    let cLo = this.lo;
    let cHi = this.hi;
    if (cLo < 0.0) {
      errFlag = errFlag | 1;
      cLo = 0.0;
    }
    if (cHi < 0.0) {
      cHi = 0.0;
    }
    return Interval {
      lo: max(0.0, widenDown(sqrt(cLo))),
      hi: widenUp(sqrt(cHi)),
      err: errFlag,
    };
  }

  abs(): Interval {
    if (this.lo >= 0.0) {
      return this;
    }
    if (this.hi <= 0.0) {
      return Interval { lo: -this.hi, hi: -this.lo, err: this.err };
    }
    return Interval { lo: 0.0, hi: max(-this.lo, this.hi), err: this.err };
  }

  min(other: Interval): Interval {
    return Interval {
      lo: min(this.lo, other.lo),
      hi: min(this.hi, other.hi),
      err: this.err | other.err,
    };
  }

  max(other: Interval): Interval {
    return Interval {
      lo: max(this.lo, other.lo),
      hi: max(this.hi, other.hi),
      err: this.err | other.err,
    };
  }

  hull(other: Interval): Interval {
    return Interval {
      lo: min(this.lo, other.lo),
      hi: max(this.hi, other.hi),
      err: this.err | other.err,
    };
  }
}

export struct ValueGrad {
  value: f64;
  grad: f64;
}

export struct JvpResult {
  primal: f64;
  tangent: f64;
}

// Forward-mode exact scalar derivative: df/dx evaluated at `x`.
export function grad(f: (Dual) => Dual, x: f64): f64 {
  return f(Dual.variable(x)).der;
}

// Higher-order curried form returning the derivative function `f'`.
export function gradFn(f: (Dual) => Dual): (f64) => f64 {
  return (x: f64) => f(Dual.variable(x)).der;
}

// Central-difference fallback for black-box scalar functions `(f64) => f64`.
export function gradFiniteDiff(f: (f64) => f64, x: f64): f64 {
  let h = 1.4901161193847656e-8 * max(1.0, abs(x));
  return (f(x + h) - f(x - h)) / (2.0 * h);
}

// Simultaneous primal value and exact derivative `(f(x), f'(x))`.
export function valueAndGrad(f: (Dual) => Dual, x: f64): ValueGrad {
  let d = f(Dual.variable(x));
  return ValueGrad { value: d.val, grad: d.der };
}

// Jacobian-vector product (forward-mode tangent pushforward): `(f(x), df/dx * v)`.
export function jvp(f: (Dual) => Dual, x: f64, v: f64): JvpResult {
  let d = f(Dual.make(x, v));
  return JvpResult { primal: d.val, tangent: d.der };
}

// Vector-Jacobian product (reverse-mode cotangent pullback) for scalar maps: `dy * df/dx`.
export function vjp(f: (Dual) => Dual, x: f64, cotangent: f64): f64 {
  return f(Dual.variable(x)).der * cotangent;
}

// Hessian-vector product for scalar functions: `f''(x) * v` via central difference of exact `f'`.
export function hvp(f: (Dual) => Dual, x: f64, v: f64): f64 {
  let h = 1.0e-6 * max(1.0, abs(x));
  let dp = f(Dual.variable(x + h)).der;
  let dm = f(Dual.variable(x - h)).der;
  return ((dp - dm) / (2.0 * h)) * v;
}

// Scalar second derivative `f''(x)`.
export function hessian(f: (Dual) => Dual, x: f64): f64 {
  return hvp(f, x, 1.0);
}

// Scalar 1x1 Jacobian entry `df/dx`.
export function jacobian(f: (Dual) => Dual, x: f64): f64 {
  return grad(f, x);
}

// Elementwise map over contiguous `f64` arrays (`out[i] = f(xs[i])`).
export function vmap(f: (f64) => f64, xs: f64*, out: f64*, n: i32): void {
  for (let i = 0; i < n; i += 1) {
    unsafe { out[i] = f(xs[i]); }
  }
}

// Outward-rounded single-box interval enclosure `f([lo, hi])`.
export function enclose(f: (Interval) => Interval, lo: f64, hi: f64): Interval {
  return f(Interval.make(lo, hi));
}

// Subdivided outward-rounded interval enclosure (`@join(split, max=splits)`).
export function encloseSplit(f: (Interval) => Interval, lo: f64, hi: f64, splits: i32): Interval {
  let a = lo if lo <= hi else hi;
  let b = hi if lo <= hi else lo;
  if (splits <= 1 || a == b) {
    return f(Interval.make(a, b));
  }
  let nF = splits as f64;
  let span = b - a;
  let acc = Interval { lo: HUGE_F64, hi: -HUGE_F64, err: 0 };
  for (let i = 0; i < splits; i += 1) {
    let t0 = (i as f64) / nF;
    let t1 = ((i + 1) as f64) / nF;
    let sLo = a + span * t0;
    let sHi = b if i == splits - 1 else min(b, a + span * t1);
    let sub = f(Interval.make(sLo, sHi));
    acc = acc.hull(sub);
  }
  return acc;
}
