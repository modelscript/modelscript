// SPDX-License-Identifier: AGPL-3.0-or-later
// Abstract Interpretation Domains: Congruence, KnownBits, Taint, FloatError, TVPI, & Reduced Product.
// Ported from packages/formal/src/abstract_interpretation/*.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ceilF64, fabs, floorF64, fmax, fmin, roundF64, sqrtF64 } from "../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, nextDown, nextUp, subDown, subUp } from "../solve/interval";
import { OCT_INF, Octagon } from "./octagon";

export newtype AiVarId = i32;

// ============================================================================
// 1. Linear Congruence Abstract Domain (a*Z + b)
// ============================================================================

@no_gc
fn absI64(n: i64): i64 {
  if (n < (0 as i64)) return -n;
  return n;
}

@no_gc
fn gcdI64Ai(a: i64, b: i64): i64 {
  let z: i64 = 0 as i64;
  let x: i64 = absI64(a);
  let y: i64 = absI64(b);
  while (y != z) {
    let t: i64 = x % y;
    x = y;
    y = t;
  }
  return x;
}

@no_gc
fn modI64(a: i64, m: i64): i64 {
  let r: i64 = a % m;
  if (r < (0 as i64)) return r + m;
  return r;
}

@no_gc
fn egcdI64(a: i64, b: i64, outG: ptr<i64>, outU: ptr<i64>, outV: ptr<i64>): void {
  let z: i64 = 0 as i64;
  let oldR: i64 = a;
  let r: i64 = b;
  let oldS: i64 = 1 as i64;
  let s: i64 = 0 as i64;
  let oldT: i64 = 0 as i64;
  let t: i64 = 1 as i64;
  while (r != z) {
    let q: i64 = oldR / r;
    let nr: i64 = oldR - q * r;
    oldR = r;
    r = nr;
    let ns: i64 = oldS - q * s;
    oldS = s;
    s = ns;
    let nt: i64 = oldT - q * t;
    oldT = t;
    t = nt;
  }
  if (oldR < z) {
    outG[0] = -oldR;
    outU[0] = -oldS;
    outV[0] = -oldT;
  } else {
    outG[0] = oldR;
    outU[0] = oldS;
    outV[0] = oldT;
  }
}

@no_gc
fn congRaw(stride: i64, offset: i64, isBot: bool): CongruenceVal {
  let p: usize = stdAlloc(sizeof(CongruenceVal) as i32);
  let c: CongruenceVal = changetype<CongruenceVal>(p);
  c.stride = stride;
  c.offset = offset;
  c.isBot = isBot;
  return c;
}

export struct CongruenceVal {
  stride: i64;
  offset: i64;
  isBot: bool;

  export fn top(): CongruenceVal {
    return congRaw(1 as i64, 0 as i64, false);
  }

  export fn bottom(): CongruenceVal {
    return congRaw(-1 as i64, 0 as i64, true);
  }

  export fn constant(v: i64): CongruenceVal {
    return congRaw(0 as i64, v, false);
  }

  export fn make(stride: i64, offset: i64): CongruenceVal {
    let a: i64 = absI64(stride);
    if (a == (0 as i64)) return congRaw(0 as i64, offset, false);
    if (a == (1 as i64)) return CongruenceVal.top();
    return congRaw(a, modI64(offset, a), false);
  }

  export fn isBottom(self: CongruenceVal): bool {
    return self.isBot || self.stride < (0 as i64);
  }

  export fn isTop(self: CongruenceVal): bool {
    return !self.isBottom() && self.stride == (1 as i64) && self.offset == (0 as i64);
  }

  export fn isConstant(self: CongruenceVal): bool {
    return !self.isBottom() && self.stride == (0 as i64);
  }

  export fn contains(self: CongruenceVal, x: i64): bool {
    if (self.isBottom()) return false;
    if (self.stride == (0 as i64)) return x == self.offset;
    return modI64(x - self.offset, self.stride) == (0 as i64);
  }

  export fn equals(self: CongruenceVal, other: CongruenceVal): bool {
    if (self.isBottom() && other.isBottom()) return true;
    if (self.isBottom() != other.isBottom()) return false;
    return self.stride == other.stride && self.offset == other.offset;
  }

  export fn isLeq(self: CongruenceVal, other: CongruenceVal): bool {
    if (self.isBottom()) return true;
    if (other.isBottom()) return false;
    if (other.stride == (0 as i64)) {
      return self.stride == (0 as i64) && self.offset == other.offset;
    }
    return (self.stride % other.stride) == (0 as i64) && modI64(self.offset - other.offset, other.stride) == (0 as i64);
  }

  export fn domainJoin(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom()) return other;
    if (other.isBottom()) return self;
    let g: i64 = gcdI64Ai(gcdI64Ai(self.stride, other.stride), absI64(self.offset - other.offset));
    if (g == (0 as i64)) return congRaw(0 as i64, self.offset, false);
    return CongruenceVal.make(g, self.offset);
  }

  export fn meet(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let a1: i64 = self.stride;
    let b1: i64 = self.offset;
    let a2: i64 = other.stride;
    let b2: i64 = other.offset;
    let z: i64 = 0 as i64;
    if (a1 == z && a2 == z) {
      return b1 == b2 ? self : CongruenceVal.bottom();
    }
    if (a1 == z) {
      return modI64(b1 - b2, a2) == z ? self : CongruenceVal.bottom();
    }
    if (a2 == z) {
      return modI64(b2 - b1, a1) == z ? other : CongruenceVal.bottom();
    }
    let mark: usize = stdArenaMark();
    let gPtr: ptr<i64> = stdAlloc(8) as ptr<i64>;
    let uPtr: ptr<i64> = stdAlloc(8) as ptr<i64>;
    let vPtr: ptr<i64> = stdAlloc(8) as ptr<i64>;
    egcdI64(a1, a2, gPtr, uPtr, vPtr);
    let g: i64 = gPtr[0];
    let u: i64 = uPtr[0];
    stdArenaReset(mark);

    let diff: i64 = b2 - b1;
    if (modI64(diff, g) != z) return CongruenceVal.bottom();
    let lcm: i64 = (a1 / g) * a2;
    let k: i64 = (diff / g) * u;
    let b: i64 = modI64(b1 + a1 * k, lcm);
    return CongruenceVal.make(lcm, b);
  }

  export fn widen(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    return self.domainJoin(other);
  }

  export fn narrow(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    return self.meet(other);
  }

  export fn neg(self: CongruenceVal): CongruenceVal {
    if (self.isBottom()) return CongruenceVal.bottom();
    return CongruenceVal.make(self.stride, -self.offset);
  }

  export fn add(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let g: i64 = gcdI64Ai(self.stride, other.stride);
    return CongruenceVal.make(g, self.offset + other.offset);
  }

  export fn sub(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let g: i64 = gcdI64Ai(self.stride, other.stride);
    return CongruenceVal.make(g, self.offset - other.offset);
  }

  export fn mul(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let a1: i64 = self.stride;
    let b1: i64 = self.offset;
    let a2: i64 = other.stride;
    let b2: i64 = other.offset;
    let g: i64 = gcdI64Ai(gcdI64Ai(a1 * a2, a1 * absI64(b2)), a2 * absI64(b1));
    return CongruenceVal.make(g, b1 * b2);
  }

  export fn rem(self: CongruenceVal, other: CongruenceVal): CongruenceVal {
    if (self.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let z: i64 = 0 as i64;
    if (other.stride == z) {
      if (other.offset == z) return CongruenceVal.bottom();
      let d: i64 = absI64(other.offset);
      if (self.stride == z) return CongruenceVal.constant(self.offset % other.offset);
      if ((self.stride % d) == z && modI64(self.offset, d) == z) return CongruenceVal.constant(z);
      return CongruenceVal.make(gcdI64Ai(self.stride, d), self.offset);
    }
    let gDiv: i64 = gcdI64Ai(other.stride, absI64(other.offset));
    return CongruenceVal.make(gcdI64Ai(self.stride, gDiv), self.offset);
  }

  export fn tightenInterval(self: CongruenceVal, iv: Interval): Interval {
    if (self.isBottom() || iv.isEmpty()) return Interval.empty();
    if (self.isTop()) return iv;
    if (self.stride == (0 as i64)) {
      let c: f64 = self.offset as f64;
      if (c < iv.lo || c > iv.hi) return Interval.empty();
      return Interval.fromPoint(c);
    }
    let newLo: f64 = iv.lo;
    let newHi: f64 = iv.hi;
    if (ivIsFinite(iv.lo)) {
      let loBig: i64 = ceilF64(iv.lo) as i64;
      let delta: i64 = modI64(self.offset - loBig, self.stride);
      newLo = (loBig + delta) as f64;
    }
    if (ivIsFinite(iv.hi)) {
      let hiBig: i64 = floorF64(iv.hi) as i64;
      let delta: i64 = modI64(hiBig - self.offset, self.stride);
      newHi = (hiBig - delta) as f64;
    }
    if (newLo > newHi) return Interval.empty();
    return Interval.fromBounds(newLo, newHi);
  }
}

export struct CongruenceEnv {
  numVars: i32;
  stridePtr: ptr<i64>;
  offsetPtr: ptr<i64>;
  isBot: bool;

  export fn create(numVars: i32, isBot: bool): ptr<CongruenceEnv> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let e: ptr<CongruenceEnv> = stdAlloc(sizeof(CongruenceEnv) as i32) as ptr<CongruenceEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.stridePtr = stdAlloc(nv * 8) as ptr<i64>;
    e.offsetPtr = stdAlloc(nv * 8) as ptr<i64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.stridePtr[i] = 1 as i64;
      e.offsetPtr[i] = 0 as i64;
    }
    return e;
  }

  export fn get(self: ptr<CongruenceEnv>, v: AiVarId): CongruenceVal {
    if (self.isBot) return CongruenceVal.bottom();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return CongruenceVal.top();
    return congRaw(self.stridePtr[vi], self.offsetPtr[vi], false);
  }

  export fn set(self: ptr<CongruenceEnv>, v: AiVarId, val: CongruenceVal): void {
    if (self.isBot || val.isBottom()) {
      self.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return;
    self.stridePtr[vi] = val.stride;
    self.offsetPtr[vi] = val.offset;
  }

  export fn clone(self: ptr<CongruenceEnv>): ptr<CongruenceEnv> {
    let c: ptr<CongruenceEnv> = CongruenceEnv.create(self.numVars, self.isBot);
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      c.stridePtr[i] = self.stridePtr[i];
      c.offsetPtr[i] = self.offsetPtr[i];
    }
    return c;
  }

  export fn domainJoin(self: ptr<CongruenceEnv>, other: ptr<CongruenceEnv>): ptr<CongruenceEnv> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<CongruenceEnv> = CongruenceEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = i < self.numVars ? self.get(i as AiVarId) : CongruenceVal.top();
      let b: CongruenceVal = i < other.numVars ? other.get(i as AiVarId) : CongruenceVal.top();
      res.set(i as AiVarId, a.domainJoin(b));
    }
    return res;
  }

  export fn meet(self: ptr<CongruenceEnv>, other: ptr<CongruenceEnv>): ptr<CongruenceEnv> {
    if (self.isBot || other.isBot) return CongruenceEnv.create(self.numVars, true);
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<CongruenceEnv> = CongruenceEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = i < self.numVars ? self.get(i as AiVarId) : CongruenceVal.top();
      let b: CongruenceVal = i < other.numVars ? other.get(i as AiVarId) : CongruenceVal.top();
      let m: CongruenceVal = a.meet(b);
      if (m.isBottom()) { res.isBot = true; return res; }
      res.set(i as AiVarId, m);
    }
    return res;
  }

  export fn isLeq(self: ptr<CongruenceEnv>, other: ptr<CongruenceEnv>): bool {
    if (self.isBot) return true;
    if (other.isBot) return false;
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = i < self.numVars ? self.get(i as AiVarId) : CongruenceVal.top();
      let b: CongruenceVal = i < other.numVars ? other.get(i as AiVarId) : CongruenceVal.top();
      if (!a.isLeq(b)) return false;
    }
    return true;
  }
}

// ============================================================================
// 2. Known-Bits & Modular Congruence Domain (64-bit / w-bit Bitwise + Mod)
// ============================================================================

@no_gc
fn widthMaskI64(width: i32): i64 {
  if (width >= 64) return (-1 as i64);
  if (width <= 0) return (0 as i64);
  return ((1 as i64) << (width as i64)) - (1 as i64);
}

@no_gc
fn kbRaw(kz: i64, ko: i64, w: i32, bot: bool, hasC: bool, cm: i64, cr: i64): KnownBitsVal {
  let p: usize = stdAlloc(sizeof(KnownBitsVal) as i32);
  let k: KnownBitsVal = changetype<KnownBitsVal>(p);
  k.knownZero = kz;
  k.knownOne = ko;
  k.width = w;
  k.isBot = bot;
  k.hasCong = hasC;
  k.congMod = cm;
  k.congRem = cr;
  return k;
}

export struct KnownBitsVal {
  knownZero: i64;
  knownOne: i64;
  width: i32;
  isBot: bool;
  hasCong: bool;
  congMod: i64;
  congRem: i64;

  export fn top(width: i32): KnownBitsVal {
    return kbRaw(0 as i64, 0 as i64, width, false, false, 1 as i64, 0 as i64);
  }

  export fn bottom(width: i32): KnownBitsVal {
    return kbRaw(-1 as i64, -1 as i64, width, true, false, 1 as i64, 0 as i64);
  }

  export fn fromConst(val: i64, width: i32): KnownBitsVal {
    let m: i64 = widthMaskI64(width);
    let masked: i64 = val & m;
    return kbRaw((masked ^ (-1 as i64)) & m, masked, width, false, true, 0 as i64, masked);
  }

  export fn fromBits(kz: i64, ko: i64, width: i32, hasCong: bool, congMod: i64, congRem: i64): KnownBitsVal {
    let m: i64 = widthMaskI64(width);
    let z: i64 = kz & m;
    let o: i64 = ko & m;
    if ((z & o) != (0 as i64)) return KnownBitsVal.bottom(width);

    // Bidirectional reduction: trailing known bits -> power-of-two congruence
    let known: i64 = z | o;
    let trailK: i32 = 0;
    while (trailK < width && (((known >> (trailK as i64)) & (1 as i64)) != (0 as i64))) {
      trailK += 1;
    }

    let effHasC: bool = hasCong;
    let effM: i64 = congMod;
    let effR: i64 = congRem;

    if (trailK > 0) {
      let bitMod: i64 = trailK >= 63 ? (0 as i64) : ((1 as i64) << (trailK as i64));
      let bitRem: i64 = bitMod == (0 as i64) ? o : (o & (bitMod - (1 as i64)));
      if (!effHasC) {
        effHasC = true;
        effM = bitMod;
        effR = bitRem;
      } else {
        let c1: CongruenceVal = CongruenceVal.make(effM, effR);
        let c2: CongruenceVal = CongruenceVal.make(bitMod, bitRem);
        let cm: CongruenceVal = c1.meet(c2);
        if (cm.isBottom()) return KnownBitsVal.bottom(width);
        effM = cm.stride;
        effR = cm.offset;
      }
    }

    if (effHasC) {
      if (effM == (0 as i64)) {
        let v: i64 = effR & m;
        if ((v & z) != (0 as i64) || ((v ^ (-1 as i64)) & o) != (0 as i64)) return KnownBitsVal.bottom(width);
        return kbRaw((v ^ (-1 as i64)) & m, v, width, false, true, 0 as i64, v);
      }
      // Extract trailing zero bits from modulus
      let tz: i32 = 0;
      let tmpM: i64 = effM;
      while (tz < width && (tmpM & (1 as i64)) == (0 as i64)) {
        tmpM = tmpM >> (1 as i64);
        tz += 1;
      }
      for (let b: i32 = 0; b < tz; b += 1) {
        let bit: i64 = (1 as i64) << (b as i64);
        if ((effR & bit) != (0 as i64)) o = o | bit;
        else z = z | bit;
      }
      if ((z & o) != (0 as i64)) return KnownBitsVal.bottom(width);
    }

    return kbRaw(z, o, width, false, effHasC, effM, effR);
  }

  export fn isBottom(self: KnownBitsVal): bool {
    return self.isBot || (self.knownZero & self.knownOne) != (0 as i64);
  }

  export fn isTop(self: KnownBitsVal): bool {
    if (self.isBottom()) return false;
    return self.knownZero == (0 as i64) && self.knownOne == (0 as i64) && (!self.hasCong || self.congMod == (1 as i64));
  }

  export fn isConstant(self: KnownBitsVal): bool {
    if (self.isBottom()) return false;
    let m: i64 = widthMaskI64(self.width);
    return ((self.knownZero | self.knownOne) & m) == m;
  }

  export fn equals(self: KnownBitsVal, other: KnownBitsVal): bool {
    if (self.isBottom() && other.isBottom()) return true;
    if (self.isBottom() != other.isBottom()) return false;
    return self.knownZero == other.knownZero && self.knownOne == other.knownOne &&
           self.width == other.width && self.hasCong == other.hasCong &&
           self.congMod == other.congMod && self.congRem == other.congRem;
  }

  export fn isLeq(self: KnownBitsVal, other: KnownBitsVal): bool {
    if (self.isBottom()) return true;
    if (other.isBottom()) return false;
    if ((self.knownZero & other.knownZero) != other.knownZero) return false;
    if ((self.knownOne & other.knownOne) != other.knownOne) return false;
    if (other.hasCong) {
      if (!self.hasCong) return other.congMod == (1 as i64);
      let c1: CongruenceVal = CongruenceVal.make(self.congMod, self.congRem);
      let c2: CongruenceVal = CongruenceVal.make(other.congMod, other.congRem);
      return c1.isLeq(c2);
    }
    return true;
  }

  export fn domainJoin(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    if (self.isBottom()) return other;
    if (other.isBottom()) return self;
    let w: i32 = self.width < other.width ? self.width : other.width;
    let m: i64 = widthMaskI64(w);
    let kz: i64 = self.knownZero & other.knownZero & m;
    let ko: i64 = self.knownOne & other.knownOne & m;
    if (self.hasCong && other.hasCong) {
      let cj: CongruenceVal = CongruenceVal.make(self.congMod, self.congRem).domainJoin(CongruenceVal.make(other.congMod, other.congRem));
      return KnownBitsVal.fromBits(kz, ko, w, !cj.isTop(), cj.stride, cj.offset);
    }
    return KnownBitsVal.fromBits(kz, ko, w, false, 1 as i64, 0 as i64);
  }

  export fn meet(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    if (self.isBottom() || other.isBottom()) return KnownBitsVal.bottom(self.width);
    let w: i32 = self.width < other.width ? self.width : other.width;
    let kz: i64 = self.knownZero | other.knownZero;
    let ko: i64 = self.knownOne | other.knownOne;
    if ((kz & ko) != (0 as i64)) return KnownBitsVal.bottom(w);
    if (self.hasCong && other.hasCong) {
      let cm: CongruenceVal = CongruenceVal.make(self.congMod, self.congRem).meet(CongruenceVal.make(other.congMod, other.congRem));
      if (cm.isBottom()) return KnownBitsVal.bottom(w);
      return KnownBitsVal.fromBits(kz, ko, w, true, cm.stride, cm.offset);
    }
    if (self.hasCong) return KnownBitsVal.fromBits(kz, ko, w, true, self.congMod, self.congRem);
    if (other.hasCong) return KnownBitsVal.fromBits(kz, ko, w, true, other.congMod, other.congRem);
    return KnownBitsVal.fromBits(kz, ko, w, false, 1 as i64, 0 as i64);
  }

  export fn widen(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    return self.domainJoin(other);
  }

  export fn narrow(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    return self.meet(other);
  }

  export fn bitAnd(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    if (self.isBottom() || other.isBottom()) return KnownBitsVal.bottom(self.width);
    let w: i32 = self.width;
    return KnownBitsVal.fromBits(self.knownZero | other.knownZero, self.knownOne & other.knownOne, w, false, 1 as i64, 0 as i64);
  }

  export fn bitOr(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    if (self.isBottom() || other.isBottom()) return KnownBitsVal.bottom(self.width);
    let w: i32 = self.width;
    return KnownBitsVal.fromBits(self.knownZero & other.knownZero, self.knownOne | other.knownOne, w, false, 1 as i64, 0 as i64);
  }

  export fn bitXor(self: KnownBitsVal, other: KnownBitsVal): KnownBitsVal {
    if (self.isBottom() || other.isBottom()) return KnownBitsVal.bottom(self.width);
    let w: i32 = self.width;
    let kz: i64 = (self.knownZero & other.knownZero) | (self.knownOne & other.knownOne);
    let ko: i64 = (self.knownZero & other.knownOne) | (self.knownOne & other.knownZero);
    return KnownBitsVal.fromBits(kz, ko, w, false, 1 as i64, 0 as i64);
  }

  export fn bitNot(self: KnownBitsVal): KnownBitsVal {
    if (self.isBottom()) return KnownBitsVal.bottom(self.width);
    let m: i64 = widthMaskI64(self.width);
    return KnownBitsVal.fromBits(self.knownOne & m, self.knownZero & m, self.width, false, 1 as i64, 0 as i64);
  }

  export fn shl(self: KnownBitsVal, shift: i32): KnownBitsVal {
    if (self.isBottom()) return KnownBitsVal.bottom(self.width);
    if (shift <= 0) return self;
    if (shift >= self.width) return KnownBitsVal.fromConst(0 as i64, self.width);
    let m: i64 = widthMaskI64(self.width);
    let lowMask: i64 = widthMaskI64(shift);
    let kz: i64 = ((self.knownZero << (shift as i64)) | lowMask) & m;
    let ko: i64 = (self.knownOne << (shift as i64)) & m;
    return KnownBitsVal.fromBits(kz, ko, self.width, false, 1 as i64, 0 as i64);
  }

  export fn toInterval(self: KnownBitsVal, isSigned: bool): Interval {
    if (self.isBottom()) return Interval.empty();
    let m: i64 = widthMaskI64(self.width);
    if (!isSigned) {
      let uMin: i64 = self.knownOne & m;
      let uMax: i64 = (self.knownZero ^ (-1 as i64)) & m;
      return Interval.fromBounds(uMin as f64, uMax as f64);
    }
    let signBit: i64 = (1 as i64) << ((self.width - 1) as i64);
    let magMask: i64 = signBit - (1 as i64);
    let minMag: i64 = self.knownOne & magMask;
    let maxMag: i64 = (self.knownZero ^ (-1 as i64)) & magMask;
    let canNeg: bool = (self.knownZero & signBit) == (0 as i64);
    let canPos: bool = (self.knownOne & signBit) == (0 as i64);
    if (!canNeg) return Interval.fromBounds(minMag as f64, maxMag as f64);
    if (!canPos) return Interval.fromBounds((minMag - signBit) as f64, (maxMag - signBit) as f64);
    return Interval.fromBounds((minMag - signBit) as f64, maxMag as f64);
  }
}

export struct KnownBitsEnv {
  numVars: i32;
  width: i32;
  kzPtr: ptr<i64>;
  koPtr: ptr<i64>;
  hasCongPtr: ptr<u8>;
  cmPtr: ptr<i64>;
  crPtr: ptr<i64>;
  isBot: bool;

  export fn create(numVars: i32, width: i32, isBot: bool): ptr<KnownBitsEnv> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let e: ptr<KnownBitsEnv> = stdAlloc(sizeof(KnownBitsEnv) as i32) as ptr<KnownBitsEnv>;
    e.numVars = nv;
    e.width = width > 0 ? width : 64;
    e.isBot = isBot;
    e.kzPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.koPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.hasCongPtr = stdAlloc(nv) as ptr<u8>;
    e.cmPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.crPtr = stdAlloc(nv * 8) as ptr<i64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.kzPtr[i] = 0 as i64;
      e.koPtr[i] = 0 as i64;
      e.hasCongPtr[i] = 0;
      e.cmPtr[i] = 1 as i64;
      e.crPtr[i] = 0 as i64;
    }
    return e;
  }

  export fn get(self: ptr<KnownBitsEnv>, v: AiVarId): KnownBitsVal {
    if (self.isBot) return KnownBitsVal.bottom(self.width);
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return KnownBitsVal.top(self.width);
    return kbRaw(self.kzPtr[vi], self.koPtr[vi], self.width, false, self.hasCongPtr[vi] != 0, self.cmPtr[vi], self.crPtr[vi]);
  }

  export fn set(self: ptr<KnownBitsEnv>, v: AiVarId, val: KnownBitsVal): void {
    if (self.isBot || val.isBottom()) {
      self.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return;
    self.kzPtr[vi] = val.knownZero;
    self.koPtr[vi] = val.knownOne;
    self.hasCongPtr[vi] = val.hasCong ? 1 : 0;
    self.cmPtr[vi] = val.congMod;
    self.crPtr[vi] = val.congRem;
  }

  export fn clone(self: ptr<KnownBitsEnv>): ptr<KnownBitsEnv> {
    let c: ptr<KnownBitsEnv> = KnownBitsEnv.create(self.numVars, self.width, self.isBot);
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      c.kzPtr[i] = self.kzPtr[i];
      c.koPtr[i] = self.koPtr[i];
      c.hasCongPtr[i] = self.hasCongPtr[i];
      c.cmPtr[i] = self.cmPtr[i];
      c.crPtr[i] = self.crPtr[i];
    }
    return c;
  }

  export fn domainJoin(self: ptr<KnownBitsEnv>, other: ptr<KnownBitsEnv>): ptr<KnownBitsEnv> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<KnownBitsEnv> = KnownBitsEnv.create(nv, self.width, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: KnownBitsVal = i < self.numVars ? self.get(i as AiVarId) : KnownBitsVal.top(self.width);
      let b: KnownBitsVal = i < other.numVars ? other.get(i as AiVarId) : KnownBitsVal.top(self.width);
      res.set(i as AiVarId, a.domainJoin(b));
    }
    return res;
  }

  export fn meet(self: ptr<KnownBitsEnv>, other: ptr<KnownBitsEnv>): ptr<KnownBitsEnv> {
    if (self.isBot || other.isBot) return KnownBitsEnv.create(self.numVars, self.width, true);
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<KnownBitsEnv> = KnownBitsEnv.create(nv, self.width, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: KnownBitsVal = i < self.numVars ? self.get(i as AiVarId) : KnownBitsVal.top(self.width);
      let b: KnownBitsVal = i < other.numVars ? other.get(i as AiVarId) : KnownBitsVal.top(self.width);
      let m: KnownBitsVal = a.meet(b);
      if (m.isBottom()) { res.isBot = true; return res; }
      res.set(i as AiVarId, m);
    }
    return res;
  }
}

// ============================================================================
// 3. Information-Flow Taint Abstract Domain (Bottom < Clean < Tainted < Top)
// ============================================================================

export enum TaintKind {
  Bottom = 0,
  Clean = 1,
  Tainted = 2,
  Top = 3,
}

@no_gc
fn taintRaw(kind: TaintKind, mask: i64): TaintVal {
  let p: usize = stdAlloc(sizeof(TaintVal) as i32);
  let t: TaintVal = changetype<TaintVal>(p);
  t.kind = kind;
  t.sourceMask = mask;
  return t;
}

export struct TaintVal {
  kind: TaintKind;
  sourceMask: i64;

  export fn bottom(): TaintVal { return taintRaw(TaintKind.Bottom, 0 as i64); }
  export fn clean(): TaintVal { return taintRaw(TaintKind.Clean, 0 as i64); }
  export fn top(): TaintVal { return taintRaw(TaintKind.Top, -1 as i64); }

  export fn tainted(sourceBit: i32): TaintVal {
    if (sourceBit < 0 || sourceBit >= 63) return TaintVal.top();
    return taintRaw(TaintKind.Tainted, (1 as i64) << (sourceBit as i64));
  }

  export fn taintedMask(mask: i64): TaintVal {
    if (mask == (0 as i64)) return TaintVal.clean();
    return taintRaw(TaintKind.Tainted, mask);
  }

  export fn isBottom(self: TaintVal): bool { return self.kind == TaintKind.Bottom; }
  export fn isClean(self: TaintVal): bool { return self.kind == TaintKind.Clean; }
  export fn isTainted(self: TaintVal): bool { return self.kind == TaintKind.Tainted || self.kind == TaintKind.Top; }
  export fn isTop(self: TaintVal): bool { return self.kind == TaintKind.Top; }

  export fn equals(self: TaintVal, other: TaintVal): bool {
    if (self.kind != other.kind) return false;
    if (self.kind != TaintKind.Tainted) return true;
    return self.sourceMask == other.sourceMask;
  }

  export fn isLeq(self: TaintVal, other: TaintVal): bool {
    if (self.kind == TaintKind.Bottom || other.kind == TaintKind.Top) return true;
    if (other.kind == TaintKind.Bottom || self.kind == TaintKind.Top) return false;
    if (self.kind == TaintKind.Clean) return true;
    if (other.kind == TaintKind.Clean) return false;
    return (self.sourceMask & other.sourceMask) == self.sourceMask;
  }

  export fn domainJoin(self: TaintVal, other: TaintVal): TaintVal {
    if (self.kind == TaintKind.Bottom) return other;
    if (other.kind == TaintKind.Bottom) return self;
    if (self.kind == TaintKind.Top || other.kind == TaintKind.Top) return TaintVal.top();
    if (self.kind == TaintKind.Clean) return other;
    if (other.kind == TaintKind.Clean) return self;
    return taintRaw(TaintKind.Tainted, self.sourceMask | other.sourceMask);
  }

  export fn meet(self: TaintVal, other: TaintVal): TaintVal {
    if (self.kind == TaintKind.Bottom || other.kind == TaintKind.Bottom) return TaintVal.bottom();
    if (self.kind == TaintKind.Top) return other;
    if (other.kind == TaintKind.Top) return self;
    if (self.kind == TaintKind.Clean || other.kind == TaintKind.Clean) return TaintVal.clean();
    let inter: i64 = self.sourceMask & other.sourceMask;
    if (inter == (0 as i64)) return TaintVal.clean();
    return taintRaw(TaintKind.Tainted, inter);
  }

  export fn propagate(self: TaintVal, other: TaintVal): TaintVal {
    return self.domainJoin(other);
  }
}

export struct TaintEnv {
  numVars: i32;
  kindPtr: ptr<i32>;
  maskPtr: ptr<i64>;
  isBot: bool;
  isTopState: bool;

  export fn create(numVars: i32, isBot: bool, isTopState: bool): ptr<TaintEnv> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let e: ptr<TaintEnv> = stdAlloc(sizeof(TaintEnv) as i32) as ptr<TaintEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.isTopState = isTopState;
    e.kindPtr = stdAlloc(nv * 4) as ptr<i32>;
    e.maskPtr = stdAlloc(nv * 8) as ptr<i64>;
    let defK: i32 = isBot ? (TaintKind.Bottom as i32) : (isTopState ? (TaintKind.Top as i32) : (TaintKind.Clean as i32));
    for (let i: i32 = 0; i < nv; i += 1) {
      e.kindPtr[i] = defK;
      e.maskPtr[i] = 0 as i64;
    }
    return e;
  }

  export fn get(self: ptr<TaintEnv>, v: AiVarId): TaintVal {
    if (self.isBot) return TaintVal.bottom();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return self.isTopState ? TaintVal.top() : TaintVal.clean();
    return taintRaw(self.kindPtr[vi] as TaintKind, self.maskPtr[vi]);
  }

  export fn set(self: ptr<TaintEnv>, v: AiVarId, val: TaintVal): void {
    if (self.isBot || val.isBottom()) {
      self.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return;
    self.kindPtr[vi] = val.kind as i32;
    self.maskPtr[vi] = val.sourceMask;
  }

  export fn taint(self: ptr<TaintEnv>, v: AiVarId, sourceBit: i32): void {
    self.set(v, TaintVal.tainted(sourceBit));
  }

  export fn sanitize(self: ptr<TaintEnv>, v: AiVarId): void {
    self.set(v, TaintVal.clean());
  }

  export fn isTainted(self: ptr<TaintEnv>, v: AiVarId): bool {
    return self.get(v).isTainted();
  }

  export fn clone(self: ptr<TaintEnv>): ptr<TaintEnv> {
    let c: ptr<TaintEnv> = TaintEnv.create(self.numVars, self.isBot, self.isTopState);
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      c.kindPtr[i] = self.kindPtr[i];
      c.maskPtr[i] = self.maskPtr[i];
    }
    return c;
  }

  export fn domainJoin(self: ptr<TaintEnv>, other: ptr<TaintEnv>): ptr<TaintEnv> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<TaintEnv> = TaintEnv.create(nv, false, self.isTopState || other.isTopState);
    for (let i: i32 = 0; i < nv; i += 1) {
      res.set(i as AiVarId, self.get(i as AiVarId).domainJoin(other.get(i as AiVarId)));
    }
    return res;
  }

  export fn meet(self: ptr<TaintEnv>, other: ptr<TaintEnv>): ptr<TaintEnv> {
    if (self.isBot || other.isBot) return TaintEnv.create(self.numVars, true, false);
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<TaintEnv> = TaintEnv.create(nv, false, self.isTopState && other.isTopState);
    for (let i: i32 = 0; i < nv; i += 1) {
      let m: TaintVal = self.get(i as AiVarId).meet(other.get(i as AiVarId));
      if (m.isBottom()) { res.isBot = true; return res; }
      res.set(i as AiVarId, m);
    }
    return res;
  }
}

// ============================================================================
// 4. Fluctuat-style Affine Real & Rounding-Error Domain
// ============================================================================

export enum FloatPrecision {
  Float64 = 0,
  Float32 = 1,
  FixedQ = 2,
}

const FE_F64_UNIT: f64 = 1.1102230246251565e-16; // 2^-53
const FE_F32_UNIT: f64 = 5.960464477539063e-8;   // 2^-24

@no_gc
fn feUnitRoundoff(prec: FloatPrecision, fracBits: i32): f64 {
  match (prec) {
    Float64 => { return FE_F64_UNIT; },
    Float32 => { return FE_F32_UNIT; },
    FixedQ => {
      let q: f64 = 1.0;
      for (let i: i32 = 0; i <= fracBits; i += 1) q = q * 0.5;
      return q;
    },
    _ => { return FE_F64_UNIT; }
  }
}

export struct FloatErrorVal {
  realLo: f64;
  realHi: f64;
  errLo: f64;
  errHi: f64;
  floatLo: f64;
  floatHi: f64;
  maxAbsErr: f64;
  canBeNaN: bool;
  canBeInf: bool;
  isBot: bool;
  isTopFlag: bool;
  precision: FloatPrecision;
  fracBits: i32;

  export fn top(prec: FloatPrecision): FloatErrorVal {
    return FloatErrorVal {
      realLo: f64NegInf(), realHi: f64PosInf(),
      errLo: f64NegInf(), errHi: f64PosInf(),
      floatLo: f64NegInf(), floatHi: f64PosInf(),
      maxAbsErr: f64PosInf(),
      canBeNaN: true, canBeInf: true,
      isBot: false, isTopFlag: true,
      precision: prec, fracBits: 0,
    };
  }

  export fn bottom(prec: FloatPrecision): FloatErrorVal {
    return FloatErrorVal {
      realLo: f64PosInf(), realHi: f64NegInf(),
      errLo: 0.0, errHi: 0.0,
      floatLo: f64PosInf(), floatHi: f64NegInf(),
      maxAbsErr: 0.0,
      canBeNaN: false, canBeInf: false,
      isBot: true, isTopFlag: false,
      precision: prec, fracBits: 0,
    };
  }

  export fn fromInterval(lo: f64, hi: f64, prec: FloatPrecision, fracBits: i32): FloatErrorVal {
    if (lo > hi) return FloatErrorVal.bottom(prec);
    let u: f64 = feUnitRoundoff(prec, fracBits);
    let maxAbs: f64 = fmax(fabs(lo), fabs(hi));
    let rndErr: f64 = prec == FloatPrecision.FixedQ ? u : addUp(maxAbs * u, 1.0e-308);
    let fLo: f64 = subDown(lo, rndErr);
    let fHi: f64 = addUp(hi, rndErr);
    return FloatErrorVal {
      realLo: lo, realHi: hi,
      errLo: -rndErr, errHi: rndErr,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: rndErr,
      canBeNaN: false, canBeInf: !ivIsFinite(fLo) || !ivIsFinite(fHi),
      isBot: false, isTopFlag: false,
      precision: prec, fracBits: fracBits,
    };
  }

  export fn fromConst(val: f64, prec: FloatPrecision, fracBits: i32): FloatErrorVal {
    let u: f64 = feUnitRoundoff(prec, fracBits);
    let err: f64 = prec == FloatPrecision.Float64 ? 0.0 : (prec == FloatPrecision.FixedQ ? u : nextUp(fabs(val) * u));
    return FloatErrorVal {
      realLo: val, realHi: val,
      errLo: -err, errHi: err,
      floatLo: subDown(val, err), floatHi: addUp(val, err),
      maxAbsErr: err,
      canBeNaN: val != val, canBeInf: !ivIsFinite(val),
      isBot: false, isTopFlag: false,
      precision: prec, fracBits: fracBits,
    };
  }

  export fn isBottom(self: FloatErrorVal): bool { return self.isBot; }
  export fn isTop(self: FloatErrorVal): bool { return self.isTopFlag && !self.isBot; }

  export fn add(self: FloatErrorVal, other: FloatErrorVal): FloatErrorVal {
    if (self.isBot || other.isBot) return FloatErrorVal.bottom(self.precision);
    let rLo: f64 = addDown(self.realLo, other.realLo);
    let rHi: f64 = addUp(self.realHi, other.realHi);
    let u: f64 = feUnitRoundoff(self.precision, self.fracBits);
    let sumAbs: f64 = fmax(fabs(rLo), fabs(rHi));
    let newRnd: f64 = self.precision == FloatPrecision.FixedQ ? 0.0 : addUp(sumAbs * u, 1.0e-308);
    let eLo: f64 = subDown(addDown(self.errLo, other.errLo), newRnd);
    let eHi: f64 = addUp(addUp(self.errHi, other.errHi), newRnd);
    let maxE: f64 = fmax(fabs(eLo), fabs(eHi));
    let fLo: f64 = addDown(rLo, eLo);
    let fHi: f64 = addUp(rHi, eHi);
    return FloatErrorVal {
      realLo: rLo, realHi: rHi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: maxE,
      canBeNaN: self.canBeNaN || other.canBeNaN || (self.canBeInf && other.canBeInf),
      canBeInf: self.canBeInf || other.canBeInf || !ivIsFinite(fLo) || !ivIsFinite(fHi),
      isBot: false, isTopFlag: false,
      precision: self.precision, fracBits: self.fracBits,
    };
  }

  export fn sub(self: FloatErrorVal, other: FloatErrorVal): FloatErrorVal {
    let negOther: FloatErrorVal = FloatErrorVal {
      realLo: -other.realHi, realHi: -other.realLo,
      errLo: -other.errHi, errHi: -other.errLo,
      floatLo: -other.floatHi, floatHi: -other.floatLo,
      maxAbsErr: other.maxAbsErr,
      canBeNaN: other.canBeNaN, canBeInf: other.canBeInf,
      isBot: other.isBot, isTopFlag: other.isTopFlag,
      precision: other.precision, fracBits: other.fracBits,
    };
    return self.add(negOther);
  }

  export fn mul(self: FloatErrorVal, other: FloatErrorVal): FloatErrorVal {
    if (self.isBot || other.isBot) return FloatErrorVal.bottom(self.precision);
    let rA: Interval = Interval.fromBounds(self.realLo, self.realHi);
    let rB: Interval = Interval.fromBounds(other.realLo, other.realHi);
    let rProd: Interval = rA.mul(rB);

    let eA: Interval = Interval.fromBounds(self.errLo, self.errHi);
    let eB: Interval = Interval.fromBounds(other.errLo, other.errHi);
    let errProp: Interval = rA.mul(eB).add(rB.mul(eA)).add(eA.mul(eB));

    let u: f64 = feUnitRoundoff(self.precision, self.fracBits);
    let maxMag: f64 = fmax(fabs(rProd.lo), fabs(rProd.hi));
    let newRnd: f64 = self.precision == FloatPrecision.FixedQ ? u : addUp(maxMag * u, 1.0e-308);
    let eLo: f64 = subDown(errProp.lo, newRnd);
    let eHi: f64 = addUp(errProp.hi, newRnd);
    let fLo: f64 = addDown(rProd.lo, eLo);
    let fHi: f64 = addUp(rProd.hi, eHi);
    return FloatErrorVal {
      realLo: rProd.lo, realHi: rProd.hi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: fmax(fabs(eLo), fabs(eHi)),
      canBeNaN: self.canBeNaN || other.canBeNaN,
      canBeInf: self.canBeInf || other.canBeInf || !ivIsFinite(fLo) || !ivIsFinite(fHi),
      isBot: false, isTopFlag: false,
      precision: self.precision, fracBits: self.fracBits,
    };
  }

  export fn domainJoin(self: FloatErrorVal, other: FloatErrorVal): FloatErrorVal {
    if (self.isBot) return other;
    if (other.isBot) return self;
    if (self.isTopFlag || other.isTopFlag) return FloatErrorVal.top(self.precision);
    let eLo: f64 = fmin(self.errLo, other.errLo);
    let eHi: f64 = fmax(self.errHi, other.errHi);
    return FloatErrorVal {
      realLo: fmin(self.realLo, other.realLo),
      realHi: fmax(self.realHi, other.realHi),
      errLo: eLo, errHi: eHi,
      floatLo: fmin(self.floatLo, other.floatLo),
      floatHi: fmax(self.floatHi, other.floatHi),
      maxAbsErr: fmax(self.maxAbsErr, other.maxAbsErr),
      canBeNaN: self.canBeNaN || other.canBeNaN,
      canBeInf: self.canBeInf || other.canBeInf,
      isBot: false, isTopFlag: false,
      precision: self.precision, fracBits: self.fracBits,
    };
  }

  export fn meet(self: FloatErrorVal, other: FloatErrorVal): FloatErrorVal {
    if (self.isBot || other.isBot) return FloatErrorVal.bottom(self.precision);
    if (self.isTopFlag) return other;
    if (other.isTopFlag) return self;
    let rLo: f64 = fmax(self.realLo, other.realLo);
    let rHi: f64 = fmin(self.realHi, other.realHi);
    let eLo: f64 = fmax(self.errLo, other.errLo);
    let eHi: f64 = fmin(self.errHi, other.errHi);
    let fLo: f64 = fmax(self.floatLo, other.floatLo);
    let fHi: f64 = fmin(self.floatHi, other.floatHi);
    if (rLo > rHi || eLo > eHi || fLo > fHi) return FloatErrorVal.bottom(self.precision);
    return FloatErrorVal {
      realLo: rLo, realHi: rHi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: fmax(fabs(eLo), fabs(eHi)),
      canBeNaN: self.canBeNaN && other.canBeNaN,
      canBeInf: self.canBeInf && other.canBeInf,
      isBot: false, isTopFlag: false,
      precision: self.precision, fracBits: self.fracBits,
    };
  }

  export fn floatBounds(self: FloatErrorVal): Interval {
    if (self.isBot) return Interval.empty();
    return Interval.fromBounds(self.floatLo, self.floatHi);
  }
}

export struct FloatErrorEnv {
  numVars: i32;
  valsPtr: ptr<usize>; // ptr<FloatErrorVal as usize>
  isBot: bool;

  export fn create(numVars: i32, isBot: bool): ptr<FloatErrorEnv> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let e: ptr<FloatErrorEnv> = stdAlloc(sizeof(FloatErrorEnv) as i32) as ptr<FloatErrorEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.valsPtr = stdAlloc(nv * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.valsPtr[i] = 0;
    }
    return e;
  }

  export fn get(self: ptr<FloatErrorEnv>, v: AiVarId): FloatErrorVal {
    if (self.isBot) return FloatErrorVal.bottom(FloatPrecision.Float64);
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars || self.valsPtr[vi] == 0) {
      return FloatErrorVal.top(FloatPrecision.Float64);
    }
    return changetype<FloatErrorVal>(self.valsPtr[vi]);
  }

  export fn set(self: ptr<FloatErrorEnv>, v: AiVarId, val: FloatErrorVal): void {
    if (self.isBot || val.isBot) {
      self.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return;
    let copy: ptr<FloatErrorVal> = stdAlloc(sizeof(FloatErrorVal) as i32) as ptr<FloatErrorVal>;
    let cVal: FloatErrorVal = changetype<FloatErrorVal>(copy as usize);
    cVal.realLo = val.realLo; cVal.realHi = val.realHi;
    cVal.errLo = val.errLo; cVal.errHi = val.errHi;
    cVal.floatLo = val.floatLo; cVal.floatHi = val.floatHi;
    cVal.maxAbsErr = val.maxAbsErr;
    cVal.canBeNaN = val.canBeNaN; cVal.canBeInf = val.canBeInf;
    cVal.isBot = val.isBot; cVal.isTopFlag = val.isTopFlag;
    cVal.precision = val.precision; cVal.fracBits = val.fracBits;
    self.valsPtr[vi] = copy as usize;
  }

  export fn clone(self: ptr<FloatErrorEnv>): ptr<FloatErrorEnv> {
    let c: ptr<FloatErrorEnv> = FloatErrorEnv.create(self.numVars, self.isBot);
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      c.valsPtr[i] = self.valsPtr[i];
    }
    return c;
  }

  export fn domainJoin(self: ptr<FloatErrorEnv>, other: ptr<FloatErrorEnv>): ptr<FloatErrorEnv> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<FloatErrorEnv> = FloatErrorEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      res.set(i as AiVarId, self.get(i as AiVarId).domainJoin(other.get(i as AiVarId)));
    }
    return res;
  }

  export fn meet(self: ptr<FloatErrorEnv>, other: ptr<FloatErrorEnv>): ptr<FloatErrorEnv> {
    if (self.isBot || other.isBot) return FloatErrorEnv.create(self.numVars, true);
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<FloatErrorEnv> = FloatErrorEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let m: FloatErrorVal = self.get(i as AiVarId).meet(other.get(i as AiVarId));
      if (m.isBot) { res.isBot = true; return res; }
      res.set(i as AiVarId, m);
    }
    return res;
  }
}

// ============================================================================
// 5. Two-Variables-Per-Inequality (TVPI) Planar Polyhedral Domain
// ============================================================================

export struct TvpiPolygon {
  aPtr: ptr<f64>;
  bPtr: ptr<f64>;
  cPtr: ptr<f64>;
  len: i32;
  cap: i32;
  isBot: bool;

  export fn create(isBot: bool): ptr<TvpiPolygon> {
    let p: ptr<TvpiPolygon> = stdAlloc(sizeof(TvpiPolygon) as i32) as ptr<TvpiPolygon>;
    p.cap = 16;
    p.len = 0;
    p.isBot = isBot;
    p.aPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    p.bPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    p.cPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    return p;
  }

  export fn clone(self: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    let c: ptr<TvpiPolygon> = TvpiPolygon.create(self.isBot);
    if (self.len > c.cap) {
      c.cap = self.len;
      c.aPtr = stdAlloc(c.cap * 8) as ptr<f64>;
      c.bPtr = stdAlloc(c.cap * 8) as ptr<f64>;
      c.cPtr = stdAlloc(c.cap * 8) as ptr<f64>;
    }
    c.len = self.len;
    for (let i: i32 = 0; i < self.len; i += 1) {
      c.aPtr[i] = self.aPtr[i];
      c.bPtr[i] = self.bPtr[i];
      c.cPtr[i] = self.cPtr[i];
    }
    return c;
  }

  export fn addConstraint(self: ptr<TvpiPolygon>, a: f64, b: f64, c: f64): bool {
    if (self.isBot) return false;
    let norm: f64 = sqrtF64(a * a + b * b);
    if (norm < 1.0e-12) {
      if (c < -1.0e-12) {
        self.isBot = true;
        self.len = 0;
        return false;
      }
      return true;
    }
    let na: f64 = a / norm;
    let nb: f64 = b / norm;
    let nc: f64 = c / norm;

    for (let i: i32 = 0; i < self.len; i += 1) {
      let dot: f64 = na * self.aPtr[i] + nb * self.bPtr[i];
      if (dot > 1.0 - 1.0e-7) {
        if (nc < self.cPtr[i]) self.cPtr[i] = nc;
        return true;
      }
      if (dot < -1.0 + 1.0e-7) {
        if (nc + self.cPtr[i] < -1.0e-9) {
          self.isBot = true;
          self.len = 0;
          return false;
        }
      }
    }

    if (self.len >= self.cap) {
      let ncap: i32 = self.cap * 2;
      let naP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      let nbP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      let ncP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      for (let i: i32 = 0; i < self.len; i += 1) {
        naP[i] = self.aPtr[i];
        nbP[i] = self.bPtr[i];
        ncP[i] = self.cPtr[i];
      }
      self.aPtr = naP;
      self.bPtr = nbP;
      self.cPtr = ncP;
      self.cap = ncap;
    }
    self.aPtr[self.len] = na;
    self.bPtr[self.len] = nb;
    self.cPtr[self.len] = nc;
    self.len += 1;
    return true;
  }

  export fn support(self: ptr<TvpiPolygon>, dirA: f64, dirB: f64): f64 {
    if (self.isBot) return f64NegInf();
    if (self.len == 0) return f64PosInf();
    let norm: f64 = sqrtF64(dirA * dirA + dirB * dirB);
    if (norm < 1.0e-12) return 0.0;
    let na: f64 = dirA / norm;
    let nb: f64 = dirB / norm;

    let directBound: f64 = f64PosInf();
    for (let i: i32 = 0; i < self.len; i += 1) {
      let dot: f64 = na * self.aPtr[i] + nb * self.bPtr[i];
      if (dot > 1.0 - 1.0e-7) {
        let cand: f64 = self.cPtr[i] * norm;
        if (cand < directBound) directBound = cand;
      }
    }

    // Check recession cone rays
    let mark: usize = stdArenaMark();
    let numRays: i32 = 1 + 2 * self.len;
    let rxPtr: ptr<f64> = stdAlloc(numRays * 8) as ptr<f64>;
    let ryPtr: ptr<f64> = stdAlloc(numRays * 8) as ptr<f64>;
    rxPtr[0] = na; ryPtr[0] = nb;
    for (let i: i32 = 0; i < self.len; i += 1) {
      rxPtr[1 + 2 * i] = -self.bPtr[i]; ryPtr[1 + 2 * i] = self.aPtr[i];
      rxPtr[2 + 2 * i] = self.bPtr[i];  ryPtr[2 + 2 * i] = -self.aPtr[i];
    }
    for (let r: i32 = 0; r < numRays; r += 1) {
      let rx: f64 = rxPtr[r];
      let ry: f64 = ryPtr[r];
      if (na * rx + nb * ry <= 1.0e-9) continue;
      let inCone: bool = true;
      for (let i: i32 = 0; i < self.len; i += 1) {
        if (self.aPtr[i] * rx + self.bPtr[i] * ry > 1.0e-9) {
          inCone = false;
          break;
        }
      }
      if (inCone) {
        stdArenaReset(mark);
        return f64PosInf();
      }
    }
    stdArenaReset(mark);

    // Pairwise vertex intersections
    let maxVal: f64 = f64NegInf();
    let foundVertex: bool = false;
    for (let i: i32 = 0; i < self.len; i += 1) {
      for (let j: i32 = i + 1; j < self.len; j += 1) {
        let a1: f64 = self.aPtr[i]; let b1: f64 = self.bPtr[i]; let c1: f64 = self.cPtr[i];
        let a2: f64 = self.aPtr[j]; let b2: f64 = self.bPtr[j]; let c2: f64 = self.cPtr[j];
        let det: f64 = a1 * b2 - b1 * a2;
        if (fabs(det) > 1.0e-8) {
          let x: f64 = (c1 * b2 - b1 * c2) / det;
          let y: f64 = (a1 * c2 - c1 * a2) / det;
          let feasible: bool = true;
          for (let k: i32 = 0; k < self.len; k += 1) {
            if (self.aPtr[k] * x + self.bPtr[k] * y > self.cPtr[k] + 1.0e-7) {
              feasible = false;
              break;
            }
          }
          if (feasible) {
            foundVertex = true;
            let v: f64 = dirA * x + dirB * y;
            if (v > maxVal) maxVal = v;
          }
        }
      }
    }

    if (foundVertex) return fmin(directBound, maxVal);
    return directBound;
  }

  export fn meet(self: ptr<TvpiPolygon>, other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (self.isBot || other.isBot) return TvpiPolygon.create(true);
    let res: ptr<TvpiPolygon> = self.clone();
    for (let i: i32 = 0; i < other.len; i += 1) {
      if (!res.addConstraint(other.aPtr[i], other.bPtr[i], other.cPtr[i])) {
        return TvpiPolygon.create(true);
      }
    }
    return res;
  }

  export fn domainJoin(self: ptr<TvpiPolygon>, other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    if (self.len == 0 || other.len == 0) return TvpiPolygon.create(false);
    let res: ptr<TvpiPolygon> = TvpiPolygon.create(false);
    for (let i: i32 = 0; i < self.len; i += 1) {
      let s1: f64 = self.support(self.aPtr[i], self.bPtr[i]);
      let s2: f64 = other.support(self.aPtr[i], self.bPtr[i]);
      if (ivIsFinite(s1) && ivIsFinite(s2)) res.addConstraint(self.aPtr[i], self.bPtr[i], fmax(s1, s2));
    }
    for (let i: i32 = 0; i < other.len; i += 1) {
      let s1: f64 = self.support(other.aPtr[i], other.bPtr[i]);
      let s2: f64 = other.support(other.aPtr[i], other.bPtr[i]);
      if (ivIsFinite(s1) && ivIsFinite(s2)) res.addConstraint(other.aPtr[i], other.bPtr[i], fmax(s1, s2));
    }
    return res;
  }

  export fn widen(self: ptr<TvpiPolygon>, other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let res: ptr<TvpiPolygon> = TvpiPolygon.create(false);
    for (let i: i32 = 0; i < self.len; i += 1) {
      let os: f64 = other.support(self.aPtr[i], self.bPtr[i]);
      if (os <= self.cPtr[i] + 1.0e-7) {
        res.addConstraint(self.aPtr[i], self.bPtr[i], self.cPtr[i]);
      }
    }
    return res;
  }

  export fn isLeq(self: ptr<TvpiPolygon>, other: ptr<TvpiPolygon>): bool {
    if (self.isBot) return true;
    if (other.isBot) return false;
    for (let i: i32 = 0; i < other.len; i += 1) {
      if (self.support(other.aPtr[i], other.bPtr[i]) > other.cPtr[i] + 1.0e-7) return false;
    }
    return true;
  }
}

export struct TvpiDomain {
  numVars: i32;
  v1Ptr: ptr<i32>;
  v2Ptr: ptr<i32>;
  polyPtrs: ptr<usize>;
  pairCount: i32;
  pairCap: i32;
  isBot: bool;

  export fn create(numVars: i32, isBot: bool): ptr<TvpiDomain> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let d: ptr<TvpiDomain> = stdAlloc(sizeof(TvpiDomain) as i32) as ptr<TvpiDomain>;
    d.numVars = nv;
    d.isBot = isBot;
    d.pairCap = 32;
    d.pairCount = 0;
    d.v1Ptr = stdAlloc(d.pairCap * 4) as ptr<i32>;
    d.v2Ptr = stdAlloc(d.pairCap * 4) as ptr<i32>;
    d.polyPtrs = stdAlloc(d.pairCap * (sizeof(usize) as i32)) as ptr<usize>;
    return d;
  }

  export fn getPolygon(self: ptr<TvpiDomain>, v1: AiVarId, v2: AiVarId): ptr<TvpiPolygon> {
    let a: i32 = v1 as i32;
    let b: i32 = v2 as i32;
    let lo: i32 = a < b ? a : b;
    let hi: i32 = a < b ? b : a;
    for (let i: i32 = 0; i < self.pairCount; i += 1) {
      if (self.v1Ptr[i] == lo && self.v2Ptr[i] == hi) {
        return self.polyPtrs[i] as ptr<TvpiPolygon>;
      }
    }
    if (self.pairCount >= self.pairCap) {
      let nc: i32 = self.pairCap * 2;
      let nv1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nps: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
      for (let i: i32 = 0; i < self.pairCount; i += 1) {
        nv1[i] = self.v1Ptr[i];
        nv2[i] = self.v2Ptr[i];
        nps[i] = self.polyPtrs[i];
      }
      self.v1Ptr = nv1;
      self.v2Ptr = nv2;
      self.polyPtrs = nps;
      self.pairCap = nc;
    }
    let poly: ptr<TvpiPolygon> = TvpiPolygon.create(self.isBot);
    self.v1Ptr[self.pairCount] = lo;
    self.v2Ptr[self.pairCount] = hi;
    self.polyPtrs[self.pairCount] = poly as usize;
    self.pairCount += 1;
    return poly;
  }

  export fn addInequality(self: ptr<TvpiDomain>, v1: AiVarId, v2: AiVarId, a: f64, b: f64, c: f64): bool {
    if (self.isBot) return false;
    let poly: ptr<TvpiPolygon> = self.getPolygon(v1, v2);
    let swapped: bool = (v1 as i32) > (v2 as i32);
    let ca: f64 = swapped ? b : a;
    let cb: f64 = swapped ? a : b;
    if (!poly.addConstraint(ca, cb, c)) {
      self.isBot = true;
      return false;
    }
    return self.close();
  }

  // Fourier-Motzkin triple closure across (u, v, w).
  export fn close(self: ptr<TvpiDomain>): bool {
    if (self.isBot) return false;
    let changed: bool = true;
    let passes: i32 = 0;
    while (changed && passes < 2) {
      passes += 1;
      changed = false;
      for (let u: i32 = 0; u < self.numVars; u += 1) {
        for (let w: i32 = u + 1; w < self.numVars; w += 1) {
          for (let v: i32 = 0; v < self.numVars; v += 1) {
            if (v == u || v == w) continue;
            let pUV: ptr<TvpiPolygon> = tvpiFindPoly(self, u, v);
            let pVW: ptr<TvpiPolygon> = tvpiFindPoly(self, v, w);
            if ((pUV as usize) == 0 || (pVW as usize) == 0) continue;
            if (pUV.isBot || pVW.isBot) { self.isBot = true; return false; }

            let swapUV: bool = u > v;
            let swapVW: bool = v > w;
            let pUW: ptr<TvpiPolygon> = self.getPolygon(u as AiVarId, w as AiVarId);
            if (pUW.isBot) { self.isBot = true; return false; }

            for (let i: i32 = 0; i < pUV.len; i += 1) {
              let uC: f64 = swapUV ? pUV.bPtr[i] : pUV.aPtr[i];
              let vC1: f64 = swapUV ? pUV.aPtr[i] : pUV.bPtr[i];
              if (fabs(vC1) < 1.0e-9) continue;
              for (let j: i32 = 0; j < pVW.len; j += 1) {
                let vC2: f64 = swapVW ? pVW.bPtr[j] : pVW.aPtr[j];
                let wC: f64 = swapVW ? pVW.aPtr[j] : pVW.bPtr[j];
                if (vC1 * vC2 < -1.0e-9) {
                  let m1: f64 = fabs(vC2);
                  let m2: f64 = fabs(vC1);
                  let oldLen: i32 = pUW.len;
                  if (!pUW.addConstraint(m1 * uC, m2 * wC, m1 * pUV.cPtr[i] + m2 * pVW.cPtr[j])) {
                    self.isBot = true;
                    return false;
                  }
                  if (pUW.len != oldLen) changed = true;
                }
              }
            }
          }
        }
      }
    }
    return true;
  }

  export fn clone(self: ptr<TvpiDomain>): ptr<TvpiDomain> {
    let c: ptr<TvpiDomain> = TvpiDomain.create(self.numVars, self.isBot);
    for (let i: i32 = 0; i < self.pairCount; i += 1) {
      let p: ptr<TvpiPolygon> = self.polyPtrs[i] as ptr<TvpiPolygon>;
      let dst: ptr<TvpiPolygon> = c.getPolygon(self.v1Ptr[i] as AiVarId, self.v2Ptr[i] as AiVarId);
      let cloned: ptr<TvpiPolygon> = p.clone();
      dst.aPtr = cloned.aPtr; dst.bPtr = cloned.bPtr; dst.cPtr = cloned.cPtr;
      dst.len = cloned.len; dst.cap = cloned.cap; dst.isBot = cloned.isBot;
    }
    return c;
  }

  export fn domainJoin(self: ptr<TvpiDomain>, other: ptr<TvpiDomain>): ptr<TvpiDomain> {
    if (self.isBot) return other.clone();
    if (other.isBot) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<TvpiDomain> = TvpiDomain.create(nv, false);
    for (let i: i32 = 0; i < self.pairCount; i += 1) {
      let u: i32 = self.v1Ptr[i];
      let v: i32 = self.v2Ptr[i];
      let pB: ptr<TvpiPolygon> = tvpiFindPoly(other, u, v);
      if ((pB as usize) != 0) {
        let pA: ptr<TvpiPolygon> = self.polyPtrs[i] as ptr<TvpiPolygon>;
        let jP: ptr<TvpiPolygon> = pA.domainJoin(pB);
        if (jP.len > 0) {
          let dst: ptr<TvpiPolygon> = res.getPolygon(u as AiVarId, v as AiVarId);
          dst.aPtr = jP.aPtr; dst.bPtr = jP.bPtr; dst.cPtr = jP.cPtr;
          dst.len = jP.len; dst.cap = jP.cap; dst.isBot = jP.isBot;
        }
      }
    }
    return res;
  }

  export fn meet(self: ptr<TvpiDomain>, other: ptr<TvpiDomain>): ptr<TvpiDomain> {
    if (self.isBot || other.isBot) return TvpiDomain.create(self.numVars, true);
    let res: ptr<TvpiDomain> = self.clone();
    for (let i: i32 = 0; i < other.pairCount; i += 1) {
      let u: i32 = other.v1Ptr[i];
      let v: i32 = other.v2Ptr[i];
      let pB: ptr<TvpiPolygon> = other.polyPtrs[i] as ptr<TvpiPolygon>;
      let pA: ptr<TvpiPolygon> = res.getPolygon(u as AiVarId, v as AiVarId);
      let mP: ptr<TvpiPolygon> = pA.meet(pB);
      if (mP.isBot) { res.isBot = true; return res; }
      pA.aPtr = mP.aPtr; pA.bPtr = mP.bPtr; pA.cPtr = mP.cPtr;
      pA.len = mP.len; pA.cap = mP.cap; pA.isBot = mP.isBot;
    }
    res.close();
    return res;
  }
}

fn tvpiFindPoly(d: ptr<TvpiDomain>, a: i32, b: i32): ptr<TvpiPolygon> {
  let lo: i32 = a < b ? a : b;
  let hi: i32 = a < b ? b : a;
  for (let i: i32 = 0; i < d.pairCount; i += 1) {
    if (d.v1Ptr[i] == lo && d.v2Ptr[i] == hi) return d.polyPtrs[i] as ptr<TvpiPolygon>;
  }
  return 0 as ptr<TvpiPolygon>;
}

// ============================================================================
// 6. Reduced Product Domain (Intervals x Octagon x TVPI x Congruence x KnownBits x FloatError x Taint)
// ============================================================================

export trait AbstractDomain {
  fn isBottom(self: ptr<ReducedProductState>): bool;
  fn isTop(self: ptr<ReducedProductState>): bool;
}

export struct ReducedProductState {
  numVars: i32;
  ivLoPtr: ptr<f64>;
  ivHiPtr: ptr<f64>;
  octagon: ptr<Octagon>;
  tvpi: ptr<TvpiDomain>;
  congruence: ptr<CongruenceEnv>;
  knownBits: ptr<KnownBitsEnv>;
  floatErrors: ptr<FloatErrorEnv>;
  taint: ptr<TaintEnv>;
  isBot: bool;

  export fn create(numVars: i32): ptr<ReducedProductState> {
    return ReducedProductState.top(numVars);
  }

  export fn top(numVars: i32): ptr<ReducedProductState> {
    let nv: i32 = numVars > 0 ? numVars : 1;
    let s: ptr<ReducedProductState> = stdAlloc(sizeof(ReducedProductState) as i32) as ptr<ReducedProductState>;
    s.numVars = nv;
    s.isBot = false;
    s.ivLoPtr = stdAlloc(nv * 8) as ptr<f64>;
    s.ivHiPtr = stdAlloc(nv * 8) as ptr<f64>;
    let nInf: f64 = f64NegInf();
    let pInf: f64 = f64PosInf();
    for (let i: i32 = 0; i < nv; i += 1) {
      s.ivLoPtr[i] = nInf;
      s.ivHiPtr[i] = pInf;
    }
    s.octagon = Octagon.create(nv);
    s.tvpi = TvpiDomain.create(nv, false);
    s.congruence = CongruenceEnv.create(nv, false);
    s.knownBits = KnownBitsEnv.create(nv, 64, false);
    s.floatErrors = FloatErrorEnv.create(nv, false);
    s.taint = TaintEnv.create(nv, false, false);
    return s;
  }

  export fn bottom(numVars: i32): ptr<ReducedProductState> {
    let s: ptr<ReducedProductState> = ReducedProductState.top(numVars);
    s.isBot = true;
    s.congruence.isBot = true;
    s.knownBits.isBot = true;
    s.floatErrors.isBot = true;
    s.taint.isBot = true;
    s.tvpi.isBot = true;
    return s;
  }

  export fn isBottom(self: ptr<ReducedProductState>): bool {
    if (self.isBot || self.congruence.isBot || self.knownBits.isBot ||
        self.floatErrors.isBot || self.taint.isBot || self.tvpi.isBot) {
      return true;
    }
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (self.ivLoPtr[i] > self.ivHiPtr[i]) return true;
    }
    return false;
  }

  export fn isTop(self: ptr<ReducedProductState>): bool {
    if (self.isBottom()) return false;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      if (ivIsFinite(self.ivLoPtr[i]) || ivIsFinite(self.ivHiPtr[i])) return false;
    }
    return self.tvpi.pairCount == 0;
  }

  export fn setInterval(self: ptr<ReducedProductState>, v: AiVarId, iv: Interval): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return;
    if (iv.isEmpty()) { self.isBot = true; return; }
    self.ivLoPtr[vi] = iv.lo;
    self.ivHiPtr[vi] = iv.hi;
  }

  export fn getInterval(self: ptr<ReducedProductState>, v: AiVarId): Interval {
    if (self.isBottom()) return Interval.empty();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= self.numVars) return Interval.entire();
    return Interval.fromBounds(self.ivLoPtr[vi], self.ivHiPtr[vi]);
  }

  // Bidirectional reduction across KnownBits, Congruence, FloatError, Intervals, Octagon, and TVPI.
  export fn reduce(self: ptr<ReducedProductState>): bool {
    if (self.isBottom()) return false;

    for (let i: i32 = 0; i < self.numVars; i += 1) {
      let vid: AiVarId = i as AiVarId;
      let curIv: Interval = Interval.fromBounds(self.ivLoPtr[i], self.ivHiPtr[i]);

      // 1. KnownBits -> Interval
      let kb: KnownBitsVal = self.knownBits.get(vid);
      if (kb.isBottom()) { self.isBot = true; return false; }
      if (!kb.isTop()) {
        let kbIv: Interval = kb.toInterval(curIv.lo < 0.0);
        curIv = curIv.intersect(kbIv);
        if (curIv.isEmpty()) { self.isBot = true; return false; }
      }

      // 2. Congruence -> Interval
      let cg: CongruenceVal = self.congruence.get(vid);
      if (cg.isBottom()) { self.isBot = true; return false; }
      if (!cg.isTop()) {
        curIv = cg.tightenInterval(curIv);
        if (curIv.isEmpty()) { self.isBot = true; return false; }
      }

      // 3. FloatError -> Interval
      let fe: FloatErrorVal = self.floatErrors.get(vid);
      if (fe.isBottom()) { self.isBot = true; return false; }
      if (!fe.isTop()) {
        curIv = curIv.intersect(fe.floatBounds());
        if (curIv.isEmpty()) { self.isBot = true; return false; }
      }

      self.ivLoPtr[i] = curIv.lo;
      self.ivHiPtr[i] = curIv.hi;

      // 4. Interval -> Octagon
      if (ivIsFinite(curIv.lo)) self.octagon.addLower(i, floorF64(curIv.lo) as i32);
      if (ivIsFinite(curIv.hi)) self.octagon.addUpper(i, ceilF64(curIv.hi) as i32);
    }

    // 5. Octagon closure -> Interval
    if (!self.octagon.close()) {
      self.isBot = true;
      return false;
    }
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      let ub: i32 = self.octagon.upperBound(i);
      if (ub < OCT_INF / 2) {
        let ubf: f64 = ub as f64;
        if (ubf < self.ivHiPtr[i]) self.ivHiPtr[i] = ubf;
      }
      if (self.ivLoPtr[i] > self.ivHiPtr[i]) {
        self.isBot = true;
        return false;
      }
    }

    // 6. TVPI <-> Interval
    for (let p: i32 = 0; p < self.tvpi.pairCount; p += 1) {
      let u: i32 = self.tvpi.v1Ptr[p];
      let v: i32 = self.tvpi.v2Ptr[p];
      let poly: ptr<TvpiPolygon> = self.tvpi.polyPtrs[p] as ptr<TvpiPolygon>;
      if (ivIsFinite(self.ivHiPtr[u]) && !poly.addConstraint(1.0, 0.0, self.ivHiPtr[u])) {
        self.isBot = true; return false;
      }
      if (ivIsFinite(self.ivLoPtr[u]) && !poly.addConstraint(-1.0, 0.0, -self.ivLoPtr[u])) {
        self.isBot = true; return false;
      }
      if (ivIsFinite(self.ivHiPtr[v]) && !poly.addConstraint(0.0, 1.0, self.ivHiPtr[v])) {
        self.isBot = true; return false;
      }
      if (ivIsFinite(self.ivLoPtr[v]) && !poly.addConstraint(0.0, -1.0, -self.ivLoPtr[v])) {
        self.isBot = true; return false;
      }
      let uMax: f64 = poly.support(1.0, 0.0);
      let uMin: f64 = -poly.support(-1.0, 0.0);
      let vMax: f64 = poly.support(0.0, 1.0);
      let vMin: f64 = -poly.support(0.0, -1.0);
      if (uMin > self.ivLoPtr[u]) self.ivLoPtr[u] = uMin;
      if (uMax < self.ivHiPtr[u]) self.ivHiPtr[u] = uMax;
      if (vMin > self.ivLoPtr[v]) self.ivLoPtr[v] = vMin;
      if (vMax < self.ivHiPtr[v]) self.ivHiPtr[v] = vMax;
      if (self.ivLoPtr[u] > self.ivHiPtr[u] || self.ivLoPtr[v] > self.ivHiPtr[v]) {
        self.isBot = true;
        return false;
      }
    }

    // 7. Re-tighten Intervals with Congruence after relational Octagon/TVPI narrowing
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      let cg: CongruenceVal = self.congruence.get(i as AiVarId);
      if (!cg.isTop()) {
        let curIv: Interval = Interval.fromBounds(self.ivLoPtr[i], self.ivHiPtr[i]);
        curIv = cg.tightenInterval(curIv);
        if (curIv.isEmpty()) { self.isBot = true; return false; }
        self.ivLoPtr[i] = curIv.lo;
        self.ivHiPtr[i] = curIv.hi;
      }
    }

    return true;
  }

  export fn clone(self: ptr<ReducedProductState>): ptr<ReducedProductState> {
    let c: ptr<ReducedProductState> = ReducedProductState.top(self.numVars);
    c.isBot = self.isBot;
    for (let i: i32 = 0; i < self.numVars; i += 1) {
      c.ivLoPtr[i] = self.ivLoPtr[i];
      c.ivHiPtr[i] = self.ivHiPtr[i];
    }
    let dim: i32 = self.octagon.dim;
    let srcM: ptr<i32> = self.octagon.matPtr as ptr<i32>;
    let dstM: ptr<i32> = c.octagon.matPtr as ptr<i32>;
    for (let i: i32 = 0; i < dim * dim; i += 1) dstM[i] = srcM[i];
    c.tvpi = self.tvpi.clone();
    c.congruence = self.congruence.clone();
    c.knownBits = self.knownBits.clone();
    c.floatErrors = self.floatErrors.clone();
    c.taint = self.taint.clone();
    return c;
  }

  export fn domainJoin(self: ptr<ReducedProductState>, other: ptr<ReducedProductState>): ptr<ReducedProductState> {
    if (self.isBottom()) return other.clone();
    if (other.isBottom()) return self.clone();
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<ReducedProductState> = ReducedProductState.top(nv);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: Interval = i < self.numVars ? Interval.fromBounds(self.ivLoPtr[i], self.ivHiPtr[i]) : Interval.entire();
      let b: Interval = i < other.numVars ? Interval.fromBounds(other.ivLoPtr[i], other.ivHiPtr[i]) : Interval.entire();
      let j: Interval = a.hull(b);
      res.ivLoPtr[i] = j.lo;
      res.ivHiPtr[i] = j.hi;
    }
    res.octagon = self.octagon.joinWith(other.octagon);
    res.tvpi = self.tvpi.domainJoin(other.tvpi);
    res.congruence = self.congruence.domainJoin(other.congruence);
    res.knownBits = self.knownBits.domainJoin(other.knownBits);
    res.floatErrors = self.floatErrors.domainJoin(other.floatErrors);
    res.taint = self.taint.domainJoin(other.taint);
    return res;
  }

  export fn meet(self: ptr<ReducedProductState>, other: ptr<ReducedProductState>): ptr<ReducedProductState> {
    if (self.isBottom() || other.isBottom()) return ReducedProductState.bottom(self.numVars);
    let nv: i32 = self.numVars > other.numVars ? self.numVars : other.numVars;
    let res: ptr<ReducedProductState> = ReducedProductState.top(nv);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: Interval = i < self.numVars ? Interval.fromBounds(self.ivLoPtr[i], self.ivHiPtr[i]) : Interval.entire();
      let b: Interval = i < other.numVars ? Interval.fromBounds(other.ivLoPtr[i], other.ivHiPtr[i]) : Interval.entire();
      let m: Interval = a.intersect(b);
      if (m.isEmpty()) return ReducedProductState.bottom(nv);
      res.ivLoPtr[i] = m.lo;
      res.ivHiPtr[i] = m.hi;
    }
    res.tvpi = self.tvpi.meet(other.tvpi);
    res.congruence = self.congruence.meet(other.congruence);
    res.knownBits = self.knownBits.meet(other.knownBits);
    res.floatErrors = self.floatErrors.meet(other.floatErrors);
    res.taint = self.taint.meet(other.taint);
    res.reduce();
    return res;
  }
}

impl AbstractDomain for ReducedProductState {
  fn isBottom(self: ptr<ReducedProductState>): bool {
    return self.isBottom();
  }
  fn isTop(self: ptr<ReducedProductState>): bool {
    return self.isTop();
  }
}
