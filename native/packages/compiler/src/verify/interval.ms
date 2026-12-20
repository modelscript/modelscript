// SPDX-License-Identifier: AGPL-3.0-or-later
// Outward-rounded IEEE-754 f64 Interval domain & HC4 contractor.
// Ported from packages/compiler/std/{math/rounding,verify/interval,verify/hc4}.ms
// for native stage0-compatible compilation.
import { String } from "@modelscript/std/text/string";

const ROUND_PHI: f64 = 1.1102230246251568e-16;
const ROUND_TWO_MIN_NORM: f64 = 4.450147717014403e-308;
const ROUND_MAX_F64: f64 = 1.7976931348623157e308;
const ROUND_SCALE_UP: f64 = 9007199254740992.0;
const ROUND_SCALE_DN: f64 = 1.1102230246251565e-16;

let gRoundEta: f64 = 0.0;

// Compute IEEE-754 smallest positive subnormal (2^-1074) dynamically because
// `4.94e-324` literals can underflow to 0.0 in the lexer/parser.
function getRoundEta(): f64 {
  if (gRoundEta > 0.0) return gRoundEta;
  let e: f64 = 1.0e-300;
  let k: i32 = 0;
  while (k < 120) {
    let half: f64 = e * 0.5;
    if (half == 0.0) {
      gRoundEta = e;
      return e;
    }
    e = half;
    k += 1;
  }
  gRoundEta = e;
  return e;
}

export function f64PosInf(): f64 {
  let z: f64 = 0.0;
  return 1.0 / z;
}

export function f64NegInf(): f64 {
  let z: f64 = 0.0;
  return -1.0 / z;
}

export function ivIsFinite(x: f64): bool {
  return x == x && x <= ROUND_MAX_F64 && x >= -ROUND_MAX_F64;
}

export function nextUp(x: f64): f64 {
  if (x != x || x == f64PosInf()) return x;
  if (x == f64NegInf()) return -ROUND_MAX_F64;
  let eta: f64 = getRoundEta();
  if (x == 0.0) return eta;
  let ax: f64 = -x if x < 0.0 else x;
  if (ax < ROUND_TWO_MIN_NORM) return x + eta;
  if (ax < 1.0e-290) {
    let s: f64 = x * ROUND_SCALE_UP;
    let asVal: f64 = -s if s < 0.0 else s;
    return (s + asVal * ROUND_PHI) * ROUND_SCALE_DN;
  }
  return x + ax * ROUND_PHI;
}

export function nextDown(x: f64): f64 {
  return -nextUp(-x);
}

export class Interval {
  lo: f64;
  hi: f64;

  constructor(lo: f64, hi: f64) {
    this.lo = lo;
    this.hi = hi;
  }
}

export function ivRange(lo: f64, hi: f64): Interval {
  return new Interval(lo, hi);
}

export function ivConst(v: f64): Interval {
  return new Interval(nextDown(v), nextUp(v));
}

export function ivTop(): Interval {
  return new Interval(f64NegInf(), f64PosInf());
}

export function ivHasNaN(a: Interval): bool {
  return a.lo != a.lo || a.hi != a.hi;
}

export function ivIsEmpty(a: Interval): bool {
  if (ivHasNaN(a)) return false;
  return a.lo > a.hi;
}

export function ivContainsZero(a: Interval): bool {
  if (ivHasNaN(a)) return true;
  if (ivIsEmpty(a)) return false;
  return a.lo <= 0.0 && a.hi >= 0.0;
}

export function ivIsZero(a: Interval): bool {
  if (ivHasNaN(a) || ivIsEmpty(a)) return false;
  return a.lo == 0.0 && a.hi == 0.0;
}

export function ivNeg(a: Interval): Interval {
  if (ivHasNaN(a)) return ivTop();
  if (ivIsEmpty(a)) return a;
  return new Interval(-a.hi, -a.lo);
}

export function ivAdd(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b)) return new Interval(1.0, 0.0);
  let lo: f64 = a.lo + b.lo;
  let hi: f64 = a.hi + b.hi;
  if (lo != lo || hi != hi) return ivTop();
  return new Interval(nextDown(lo), nextUp(hi));
}

export function ivSub(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b)) return new Interval(1.0, 0.0);
  let lo: f64 = a.lo - b.hi;
  let hi: f64 = a.hi - b.lo;
  if (lo != lo || hi != hi) return ivTop();
  return new Interval(nextDown(lo), nextUp(hi));
}

export function ivMul(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b)) return new Interval(1.0, 0.0);
  let p1: f64 = a.lo * b.lo;
  let p2: f64 = a.lo * b.hi;
  let p3: f64 = a.hi * b.lo;
  let p4: f64 = a.hi * b.hi;
  if (p1 != p1 || p2 != p2 || p3 != p3 || p4 != p4) return ivTop();
  let mn: f64 = p1;
  if (p2 < mn) mn = p2;
  if (p3 < mn) mn = p3;
  if (p4 < mn) mn = p4;
  let mx: f64 = p1;
  if (p2 > mx) mx = p2;
  if (p3 > mx) mx = p3;
  if (p4 > mx) mx = p4;
  return new Interval(nextDown(mn), nextUp(mx));
}

export function ivDiv(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b) || ivContainsZero(b)) return ivTop();
  let invLo: f64 = nextDown(1.0 / b.hi);
  let invHi: f64 = nextUp(1.0 / b.lo);
  return ivMul(a, new Interval(invLo, invHi));
}

export function ivIntersect(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b)) return new Interval(1.0, 0.0);
  let lo: f64 = a.lo if a.lo > b.lo else b.lo;
  let hi: f64 = a.hi if a.hi < b.hi else b.hi;
  return new Interval(lo, hi);
}

export function ivJoin(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a)) return new Interval(b.lo, b.hi);
  if (ivIsEmpty(b)) return new Interval(a.lo, a.hi);
  let lo: f64 = a.lo if a.lo < b.lo else b.lo;
  let hi: f64 = a.hi if a.hi > b.hi else b.hi;
  return new Interval(lo, hi);
}

// HC4 reverse contractor for x + y = z; returns false if any operand contracts to empty.
export function hc4RevAdd(x: Interval, y: Interval, z: Interval): bool {
  let nxLo: f64 = nextDown(z.lo - y.hi);
  if (x.lo > nxLo) nxLo = x.lo;
  let nxHi: f64 = nextUp(z.hi - y.lo);
  if (x.hi < nxHi) nxHi = x.hi;
  if (nxLo > nxHi) return false;
  x.lo = nxLo;
  x.hi = nxHi;

  let nyLo: f64 = nextDown(z.lo - x.hi);
  if (y.lo > nyLo) nyLo = y.lo;
  let nyHi: f64 = nextUp(z.hi - x.lo);
  if (y.hi < nyHi) nyHi = y.hi;
  if (nyLo > nyHi) return false;
  y.lo = nyLo;
  y.hi = nyHi;
  return true;
}

export class IntervalEnv {
  name: String;
  iv: Interval;
  valid: bool;
  next: IntervalEnv?;

  constructor(name: String, iv: Interval, valid: bool, next: IntervalEnv?) {
    this.name = name;
    this.iv = iv;
    this.valid = valid;
    this.next = next;
  }

  lookup(name: String): Interval? {
    let cur: IntervalEnv? = this;
    while (cur != null) {
      if (cur.name.equals(name)) {
        if (!cur.valid) return null;
        return cur.iv;
      }
      cur = cur.next;
    }
    return null;
  }

  bind(name: String, iv: Interval): IntervalEnv {
    return new IntervalEnv(name, new Interval(iv.lo, iv.hi), true, this);
  }

  forget(name: String): IntervalEnv {
    return new IntervalEnv(name, ivTop(), false, this);
  }

  clone(): IntervalEnv {
    return new IntervalEnv(this.name, new Interval(this.iv.lo, this.iv.hi), this.valid, this.next);
  }
}

export function ivEnvLookup(env: IntervalEnv?, name: String): Interval? {
  if (env == null) return null;
  return env.lookup(name);
}

export function ivEnvBind(env: IntervalEnv?, name: String, iv: Interval): IntervalEnv {
  return new IntervalEnv(name, new Interval(iv.lo, iv.hi), true, env);
}

export function ivEnvForget(env: IntervalEnv?, name: String): IntervalEnv {
  return new IntervalEnv(name, ivTop(), false, env);
}

export function ivEnvJoin(a: IntervalEnv?, b: IntervalEnv?): IntervalEnv? {
  if (a == null || b == null) return null;
  let res: IntervalEnv? = null;
  let cur: IntervalEnv? = a;
  while (cur != null) {
    let nm = cur.name;
    // Skip shadowed duplicates already inserted into res
    let already = false;
    let chk = res;
    while (chk != null) {
      if (chk.name.equals(nm)) {
        already = true;
        break;
      }
      chk = chk.next;
    }
    if (!already && cur.valid) {
      let biv = ivEnvLookup(b, nm);
      if (biv != null) {
        res = new IntervalEnv(nm, ivJoin(cur.iv, biv), true, res);
      }
    }
    cur = cur.next;
  }
  return res;
}
