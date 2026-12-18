// SPDX-License-Identifier: AGPL-3.0-or-later
// Abstract Interpretation Domains: Congruence, KnownBits, Taint, FloatError, TVPI, & Reduced Product.
// Ported from packages/formal/src/abstract_interpretation/*.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { ceilF64, fabs, floorF64, fmax, fmin, roundF64, sqrtF64 } from "../math/elementary";
import { Interval, addDown, addUp, f64NegInf, f64PosInf, ivIsFinite, nextDown, nextUp, subDown, subUp } from "../math/interval";
import { OCT_INF, Octagon } from "./octagon";

export newtype AiVarId = i32;

// ============================================================================
// 1. Linear Congruence Abstract Domain (a*Z + b)
// ============================================================================

@no_gc
function absI64(n: i64): i64 {
  if (n < (0i64)) return -n;
  return n;
}

@no_gc
function gcdI64Ai(a: i64, b: i64): i64 {
  let z: i64 = 0i64;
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
function modI64(a: i64, m: i64): i64 {
  let r: i64 = a % m;
  if (r < (0i64)) return r + m;
  return r;
}

@no_gc
function egcdI64(a: i64, b: i64, outG: ptr<i64>, outU: ptr<i64>, outV: ptr<i64>): void {
  let z: i64 = 0i64;
  let oldR: i64 = a;
  let r: i64 = b;
  let oldS: i64 = 1i64;
  let s: i64 = 0i64;
  let oldT: i64 = 0i64;
  let t: i64 = 1i64;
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
function congRaw(stride: i64, offset: i64, isBot: bool): CongruenceVal {
  let p: usize = stdAlloc(sizeof(CongruenceVal) as i32);
  let c: CongruenceVal = (p as CongruenceVal);
  c.stride = stride;
  c.offset = offset;
  c.isBot = isBot;
  return c;
}

export struct CongruenceVal {
  stride: i64;
  offset: i64;
  isBot: bool;

  export top(): CongruenceVal {
    return congRaw(1i64, 0i64, false);
  }

  export bottom(): CongruenceVal {
    return congRaw(-1i64, 0i64, true);
  }

  export constant(v: i64): CongruenceVal {
    return congRaw(0i64, v, false);
  }

  export make(stride: i64, offset: i64): CongruenceVal {
    let a: i64 = absI64(stride);
    if (a == (0i64)) return congRaw(0i64, offset, false);
    if (a == (1i64)) return CongruenceVal.top();
    return congRaw(a, modI64(offset, a), false);
  }

  export isBottom(): bool {
    return this.isBot || this.stride < (0i64);
  }

  export isTop(): bool {
    return !this.isBottom() && this.stride == (1i64) && this.offset == (0i64);
  }

  export isConstant(): bool {
    return !this.isBottom() && this.stride == (0i64);
  }

  export contains(x: i64): bool {
    if (this.isBottom()) return false;
    if (this.stride == (0i64)) return x == this.offset;
    return modI64(x - this.offset, this.stride) == (0i64);
  }

  export equals(other: CongruenceVal): bool {
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() != other.isBottom()) return false;
    return this.stride == other.stride && this.offset == other.offset;
  }

  export isLeq(other: CongruenceVal): bool {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    if (other.stride == (0i64)) {
      return this.stride == (0i64) && this.offset == other.offset;
    }
    return (this.stride % other.stride) == (0i64) && modI64(this.offset - other.offset, other.stride) == (0i64);
  }

  export domainJoin(other: CongruenceVal): CongruenceVal {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    let g: i64 = gcdI64Ai(gcdI64Ai(this.stride, other.stride), absI64(this.offset - other.offset));
    if (g == (0i64)) return congRaw(0i64, this.offset, false);
    return CongruenceVal.make(g, this.offset);
  }

  export meet(other: CongruenceVal): CongruenceVal {
    if (this.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let a1: i64 = this.stride;
    let b1: i64 = this.offset;
    let a2: i64 = other.stride;
    let b2: i64 = other.offset;
    let z: i64 = 0i64;
    if (a1 == z && a2 == z) {
      return this if b1 == b2 else CongruenceVal.bottom();
    }
    if (a1 == z) {
      return this if modI64(b1 - b2, a2) == z else CongruenceVal.bottom();
    }
    if (a2 == z) {
      return other if modI64(b2 - b1, a1) == z else CongruenceVal.bottom();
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

  export widen(other: CongruenceVal): CongruenceVal {
    return this.domainJoin(other);
  }

  export narrow(other: CongruenceVal): CongruenceVal {
    return this.meet(other);
  }

  export neg(): CongruenceVal {
    if (this.isBottom()) return CongruenceVal.bottom();
    return CongruenceVal.make(this.stride, -this.offset);
  }

  export add(other: CongruenceVal): CongruenceVal {
    if (this.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let g: i64 = gcdI64Ai(this.stride, other.stride);
    return CongruenceVal.make(g, this.offset + other.offset);
  }

  export sub(other: CongruenceVal): CongruenceVal {
    if (this.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let g: i64 = gcdI64Ai(this.stride, other.stride);
    return CongruenceVal.make(g, this.offset - other.offset);
  }

  export mul(other: CongruenceVal): CongruenceVal {
    if (this.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let a1: i64 = this.stride;
    let b1: i64 = this.offset;
    let a2: i64 = other.stride;
    let b2: i64 = other.offset;
    let g: i64 = gcdI64Ai(gcdI64Ai(a1 * a2, a1 * absI64(b2)), a2 * absI64(b1));
    return CongruenceVal.make(g, b1 * b2);
  }

  export rem(other: CongruenceVal): CongruenceVal {
    if (this.isBottom() || other.isBottom()) return CongruenceVal.bottom();
    let z: i64 = 0i64;
    if (other.stride == z) {
      if (other.offset == z) return CongruenceVal.bottom();
      let d: i64 = absI64(other.offset);
      if (this.stride == z) return CongruenceVal.constant(this.offset % other.offset);
      if ((this.stride % d) == z && modI64(this.offset, d) == z) return CongruenceVal.constant(z);
      return CongruenceVal.make(gcdI64Ai(this.stride, d), this.offset);
    }
    let gDiv: i64 = gcdI64Ai(other.stride, absI64(other.offset));
    return CongruenceVal.make(gcdI64Ai(this.stride, gDiv), this.offset);
  }

  export tightenInterval(iv: Interval): Interval {
    if (this.isBottom() || iv.isEmpty()) return Interval.empty();
    if (this.isTop()) return iv;
    if (this.stride == (0i64)) {
      let c: f64 = this.offset as f64;
      if (c < iv.lo || c > iv.hi) return Interval.empty();
      return Interval.fromPoint(c);
    }
    let newLo: f64 = iv.lo;
    let newHi: f64 = iv.hi;
    if (ivIsFinite(iv.lo)) {
      let loBig: i64 = ceilF64(iv.lo) as i64;
      let delta: i64 = modI64(this.offset - loBig, this.stride);
      newLo = (loBig + delta) as f64;
    }
    if (ivIsFinite(iv.hi)) {
      let hiBig: i64 = floorF64(iv.hi) as i64;
      let delta: i64 = modI64(hiBig - this.offset, this.stride);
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

  export create(numVars: i32, isBot: bool): ptr<CongruenceEnv> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let e: ptr<CongruenceEnv> = stdAlloc(sizeof(CongruenceEnv) as i32) as ptr<CongruenceEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.stridePtr = stdAlloc(nv * 8) as ptr<i64>;
    e.offsetPtr = stdAlloc(nv * 8) as ptr<i64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.stridePtr[i] = 1i64;
      e.offsetPtr[i] = 0i64;
    }
    return e;
  }

  export get(v: AiVarId): CongruenceVal {
    if (this.isBot) return CongruenceVal.bottom();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return CongruenceVal.top();
    return congRaw(this.stridePtr[vi], this.offsetPtr[vi], false);
  }

  export set(v: AiVarId, val: CongruenceVal): void {
    if (this.isBot || val.isBottom()) {
      this.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    this.stridePtr[vi] = val.stride;
    this.offsetPtr[vi] = val.offset;
  }

  export clone(): ptr<CongruenceEnv> {
    let c: ptr<CongruenceEnv> = CongruenceEnv.create(this.numVars, this.isBot);
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.stridePtr[i] = this.stridePtr[i];
      c.offsetPtr[i] = this.offsetPtr[i];
    }
    return c;
  }

  export domainJoin(other: ptr<CongruenceEnv>): ptr<CongruenceEnv> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<CongruenceEnv> = CongruenceEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = this.get(i as AiVarId) if i < this.numVars else CongruenceVal.top();
      let b: CongruenceVal = other.get(i as AiVarId) if i < other.numVars else CongruenceVal.top();
      res.set(i as AiVarId, a.domainJoin(b));
    }
    return res;
  }

  export meet(other: ptr<CongruenceEnv>): ptr<CongruenceEnv> {
    if (this.isBot || other.isBot) return CongruenceEnv.create(this.numVars, true);
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<CongruenceEnv> = CongruenceEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = this.get(i as AiVarId) if i < this.numVars else CongruenceVal.top();
      let b: CongruenceVal = other.get(i as AiVarId) if i < other.numVars else CongruenceVal.top();
      let m: CongruenceVal = a.meet(b);
      if (m.isBottom()) { res.isBot = true; return res; }
      res.set(i as AiVarId, m);
    }
    return res;
  }

  export isLeq(other: ptr<CongruenceEnv>): bool {
    if (this.isBot) return true;
    if (other.isBot) return false;
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: CongruenceVal = this.get(i as AiVarId) if i < this.numVars else CongruenceVal.top();
      let b: CongruenceVal = other.get(i as AiVarId) if i < other.numVars else CongruenceVal.top();
      if (!a.isLeq(b)) return false;
    }
    return true;
  }
}

// ============================================================================
// 2. Known-Bits & Modular Congruence Domain (64-bit / w-bit Bitwise + Mod)
// ============================================================================

@no_gc
function widthMaskI64(width: i32): i64 {
  if (width >= 64) return (-1i64);
  if (width <= 0) return (0i64);
  return ((1i64) << (width as i64)) - (1i64);
}

@no_gc
function kbRaw(kz: i64, ko: i64, w: i32, bot: bool, hasC: bool, cm: i64, cr: i64): KnownBitsVal {
  let p: usize = stdAlloc(sizeof(KnownBitsVal) as i32);
  let k: KnownBitsVal = (p as KnownBitsVal);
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

  export top(width: i32): KnownBitsVal {
    return kbRaw(0i64, 0i64, width, false, false, 1i64, 0i64);
  }

  export bottom(width: i32): KnownBitsVal {
    return kbRaw(-1i64, -1i64, width, true, false, 1i64, 0i64);
  }

  export fromConst(val: i64, width: i32): KnownBitsVal {
    let m: i64 = widthMaskI64(width);
    let masked: i64 = val & m;
    return kbRaw((masked ^ (-1i64)) & m, masked, width, false, true, 0i64, masked);
  }

  export fromBits(kz: i64, ko: i64, width: i32, hasCong: bool, congMod: i64, congRem: i64): KnownBitsVal {
    let m: i64 = widthMaskI64(width);
    let z: i64 = kz & m;
    let o: i64 = ko & m;
    if ((z & o) != (0i64)) return KnownBitsVal.bottom(width);

    // Bidirectional reduction: trailing known bits -> power-of-two congruence
    let known: i64 = z | o;
    let trailK: i32 = 0;
    while (trailK < width && (((known >> (trailK as i64)) & (1i64)) != (0i64))) {
      trailK += 1;
    }

    let effHasC: bool = hasCong;
    let effM: i64 = congMod;
    let effR: i64 = congRem;

    if (trailK > 0) {
      let bitMod: i64 = (0i64) if trailK >= 63 else ((1i64) << (trailK as i64));
      let bitRem: i64 = o if bitMod == (0i64) else (o & (bitMod - (1i64)));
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
      if (effM == (0i64)) {
        let v: i64 = effR & m;
        if ((v & z) != (0i64) || ((v ^ (-1i64)) & o) != (0i64)) return KnownBitsVal.bottom(width);
        return kbRaw((v ^ (-1i64)) & m, v, width, false, true, 0i64, v);
      }
      // Extract trailing zero bits from modulus
      let tz: i32 = 0;
      let tmpM: i64 = effM;
      while (tz < width && (tmpM & (1i64)) == (0i64)) {
        tmpM = tmpM >> (1i64);
        tz += 1;
      }
      for (let b: i32 = 0; b < tz; b += 1) {
        let bit: i64 = (1i64) << (b as i64);
        if ((effR & bit) != (0i64)) o = o | bit;
        else z = z | bit;
      }
      if ((z & o) != (0i64)) return KnownBitsVal.bottom(width);
    }

    return kbRaw(z, o, width, false, effHasC, effM, effR);
  }

  export isBottom(): bool {
    return this.isBot || (this.knownZero & this.knownOne) != (0i64);
  }

  export isTop(): bool {
    if (this.isBottom()) return false;
    return this.knownZero == (0i64) && this.knownOne == (0i64) && (!this.hasCong || this.congMod == (1i64));
  }

  export isConstant(): bool {
    if (this.isBottom()) return false;
    let m: i64 = widthMaskI64(this.width);
    return ((this.knownZero | this.knownOne) & m) == m;
  }

  export equals(other: KnownBitsVal): bool {
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() != other.isBottom()) return false;
    return this.knownZero == other.knownZero && this.knownOne == other.knownOne &&
           this.width == other.width && this.hasCong == other.hasCong &&
           this.congMod == other.congMod && this.congRem == other.congRem;
  }

  export isLeq(other: KnownBitsVal): bool {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    if ((this.knownZero & other.knownZero) != other.knownZero) return false;
    if ((this.knownOne & other.knownOne) != other.knownOne) return false;
    if (other.hasCong) {
      if (!this.hasCong) return other.congMod == (1i64);
      let c1: CongruenceVal = CongruenceVal.make(this.congMod, this.congRem);
      let c2: CongruenceVal = CongruenceVal.make(other.congMod, other.congRem);
      return c1.isLeq(c2);
    }
    return true;
  }

  export domainJoin(other: KnownBitsVal): KnownBitsVal {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    let w: i32 = this.width if this.width < other.width else other.width;
    let m: i64 = widthMaskI64(w);
    let kz: i64 = this.knownZero & other.knownZero & m;
    let ko: i64 = this.knownOne & other.knownOne & m;
    if (this.hasCong && other.hasCong) {
      let cj: CongruenceVal = CongruenceVal.make(this.congMod, this.congRem).domainJoin(CongruenceVal.make(other.congMod, other.congRem));
      return KnownBitsVal.fromBits(kz, ko, w, !cj.isTop(), cj.stride, cj.offset);
    }
    return KnownBitsVal.fromBits(kz, ko, w, false, 1i64, 0i64);
  }

  export meet(other: KnownBitsVal): KnownBitsVal {
    if (this.isBottom() || other.isBottom()) return KnownBitsVal.bottom(this.width);
    let w: i32 = this.width if this.width < other.width else other.width;
    let kz: i64 = this.knownZero | other.knownZero;
    let ko: i64 = this.knownOne | other.knownOne;
    if ((kz & ko) != (0i64)) return KnownBitsVal.bottom(w);
    if (this.hasCong && other.hasCong) {
      let cm: CongruenceVal = CongruenceVal.make(this.congMod, this.congRem).meet(CongruenceVal.make(other.congMod, other.congRem));
      if (cm.isBottom()) return KnownBitsVal.bottom(w);
      return KnownBitsVal.fromBits(kz, ko, w, true, cm.stride, cm.offset);
    }
    if (this.hasCong) return KnownBitsVal.fromBits(kz, ko, w, true, this.congMod, this.congRem);
    if (other.hasCong) return KnownBitsVal.fromBits(kz, ko, w, true, other.congMod, other.congRem);
    return KnownBitsVal.fromBits(kz, ko, w, false, 1i64, 0i64);
  }

  export widen(other: KnownBitsVal): KnownBitsVal {
    return this.domainJoin(other);
  }

  export narrow(other: KnownBitsVal): KnownBitsVal {
    return this.meet(other);
  }

  export bitAnd(other: KnownBitsVal): KnownBitsVal {
    if (this.isBottom() || other.isBottom()) return KnownBitsVal.bottom(this.width);
    let w: i32 = this.width;
    return KnownBitsVal.fromBits(this.knownZero | other.knownZero, this.knownOne & other.knownOne, w, false, 1i64, 0i64);
  }

  export bitOr(other: KnownBitsVal): KnownBitsVal {
    if (this.isBottom() || other.isBottom()) return KnownBitsVal.bottom(this.width);
    let w: i32 = this.width;
    return KnownBitsVal.fromBits(this.knownZero & other.knownZero, this.knownOne | other.knownOne, w, false, 1i64, 0i64);
  }

  export bitXor(other: KnownBitsVal): KnownBitsVal {
    if (this.isBottom() || other.isBottom()) return KnownBitsVal.bottom(this.width);
    let w: i32 = this.width;
    let kz: i64 = (this.knownZero & other.knownZero) | (this.knownOne & other.knownOne);
    let ko: i64 = (this.knownZero & other.knownOne) | (this.knownOne & other.knownZero);
    return KnownBitsVal.fromBits(kz, ko, w, false, 1i64, 0i64);
  }

  export bitNot(): KnownBitsVal {
    if (this.isBottom()) return KnownBitsVal.bottom(this.width);
    let m: i64 = widthMaskI64(this.width);
    return KnownBitsVal.fromBits(this.knownOne & m, this.knownZero & m, this.width, false, 1i64, 0i64);
  }

  export shl(shift: i32): KnownBitsVal {
    if (this.isBottom()) return KnownBitsVal.bottom(this.width);
    if (shift <= 0) return this;
    if (shift >= this.width) return KnownBitsVal.fromConst(0i64, this.width);
    let m: i64 = widthMaskI64(this.width);
    let lowMask: i64 = widthMaskI64(shift);
    let kz: i64 = ((this.knownZero << (shift as i64)) | lowMask) & m;
    let ko: i64 = (this.knownOne << (shift as i64)) & m;
    return KnownBitsVal.fromBits(kz, ko, this.width, false, 1i64, 0i64);
  }

  export toInterval(isSigned: bool): Interval {
    if (this.isBottom()) return Interval.empty();
    let m: i64 = widthMaskI64(this.width);
    if (!isSigned) {
      let uMin: i64 = this.knownOne & m;
      let uMax: i64 = (this.knownZero ^ (-1i64)) & m;
      return Interval.fromBounds(uMin as f64, uMax as f64);
    }
    let signBit: i64 = (1i64) << ((this.width - 1) as i64);
    let magMask: i64 = signBit - (1i64);
    let minMag: i64 = this.knownOne & magMask;
    let maxMag: i64 = (this.knownZero ^ (-1i64)) & magMask;
    let canNeg: bool = (this.knownZero & signBit) == (0i64);
    let canPos: bool = (this.knownOne & signBit) == (0i64);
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

  export create(numVars: i32, width: i32, isBot: bool): ptr<KnownBitsEnv> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let e: ptr<KnownBitsEnv> = stdAlloc(sizeof(KnownBitsEnv) as i32) as ptr<KnownBitsEnv>;
    e.numVars = nv;
    e.width = width if width > 0 else 64;
    e.isBot = isBot;
    e.kzPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.koPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.hasCongPtr = stdAlloc(nv) as ptr<u8>;
    e.cmPtr = stdAlloc(nv * 8) as ptr<i64>;
    e.crPtr = stdAlloc(nv * 8) as ptr<i64>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.kzPtr[i] = 0i64;
      e.koPtr[i] = 0i64;
      e.hasCongPtr[i] = 0;
      e.cmPtr[i] = 1i64;
      e.crPtr[i] = 0i64;
    }
    return e;
  }

  export get(v: AiVarId): KnownBitsVal {
    if (this.isBot) return KnownBitsVal.bottom(this.width);
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return KnownBitsVal.top(this.width);
    return kbRaw(this.kzPtr[vi], this.koPtr[vi], this.width, false, this.hasCongPtr[vi] != 0, this.cmPtr[vi], this.crPtr[vi]);
  }

  export set(v: AiVarId, val: KnownBitsVal): void {
    if (this.isBot || val.isBottom()) {
      this.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    this.kzPtr[vi] = val.knownZero;
    this.koPtr[vi] = val.knownOne;
    this.hasCongPtr[vi] = 1 if val.hasCong else 0;
    this.cmPtr[vi] = val.congMod;
    this.crPtr[vi] = val.congRem;
  }

  export clone(): ptr<KnownBitsEnv> {
    let c: ptr<KnownBitsEnv> = KnownBitsEnv.create(this.numVars, this.width, this.isBot);
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.kzPtr[i] = this.kzPtr[i];
      c.koPtr[i] = this.koPtr[i];
      c.hasCongPtr[i] = this.hasCongPtr[i];
      c.cmPtr[i] = this.cmPtr[i];
      c.crPtr[i] = this.crPtr[i];
    }
    return c;
  }

  export domainJoin(other: ptr<KnownBitsEnv>): ptr<KnownBitsEnv> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<KnownBitsEnv> = KnownBitsEnv.create(nv, this.width, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: KnownBitsVal = this.get(i as AiVarId) if i < this.numVars else KnownBitsVal.top(this.width);
      let b: KnownBitsVal = other.get(i as AiVarId) if i < other.numVars else KnownBitsVal.top(this.width);
      res.set(i as AiVarId, a.domainJoin(b));
    }
    return res;
  }

  export meet(other: ptr<KnownBitsEnv>): ptr<KnownBitsEnv> {
    if (this.isBot || other.isBot) return KnownBitsEnv.create(this.numVars, this.width, true);
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<KnownBitsEnv> = KnownBitsEnv.create(nv, this.width, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: KnownBitsVal = this.get(i as AiVarId) if i < this.numVars else KnownBitsVal.top(this.width);
      let b: KnownBitsVal = other.get(i as AiVarId) if i < other.numVars else KnownBitsVal.top(this.width);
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
function taintRaw(kind: TaintKind, mask: i64): TaintVal {
  let p: usize = stdAlloc(sizeof(TaintVal) as i32);
  let t: TaintVal = (p as TaintVal);
  t.kind = kind;
  t.sourceMask = mask;
  return t;
}

export struct TaintVal {
  kind: TaintKind;
  sourceMask: i64;

  export bottom(): TaintVal { return taintRaw(TaintKind.Bottom, 0i64); }
  export clean(): TaintVal { return taintRaw(TaintKind.Clean, 0i64); }
  export top(): TaintVal { return taintRaw(TaintKind.Top, -1i64); }

  export tainted(sourceBit: i32): TaintVal {
    if (sourceBit < 0 || sourceBit >= 63) return TaintVal.top();
    return taintRaw(TaintKind.Tainted, (1i64) << (sourceBit as i64));
  }

  export taintedMask(mask: i64): TaintVal {
    if (mask == (0i64)) return TaintVal.clean();
    return taintRaw(TaintKind.Tainted, mask);
  }

  export isBottom(): bool { return this.kind == TaintKind.Bottom; }
  export isClean(): bool { return this.kind == TaintKind.Clean; }
  export isTainted(): bool { return this.kind == TaintKind.Tainted || this.kind == TaintKind.Top; }
  export isTop(): bool { return this.kind == TaintKind.Top; }

  export equals(other: TaintVal): bool {
    if (this.kind != other.kind) return false;
    if (this.kind != TaintKind.Tainted) return true;
    return this.sourceMask == other.sourceMask;
  }

  export isLeq(other: TaintVal): bool {
    if (this.kind == TaintKind.Bottom || other.kind == TaintKind.Top) return true;
    if (other.kind == TaintKind.Bottom || this.kind == TaintKind.Top) return false;
    if (this.kind == TaintKind.Clean) return true;
    if (other.kind == TaintKind.Clean) return false;
    return (this.sourceMask & other.sourceMask) == this.sourceMask;
  }

  export domainJoin(other: TaintVal): TaintVal {
    if (this.kind == TaintKind.Bottom) return other;
    if (other.kind == TaintKind.Bottom) return this;
    if (this.kind == TaintKind.Top || other.kind == TaintKind.Top) return TaintVal.top();
    if (this.kind == TaintKind.Clean) return other;
    if (other.kind == TaintKind.Clean) return this;
    return taintRaw(TaintKind.Tainted, this.sourceMask | other.sourceMask);
  }

  export meet(other: TaintVal): TaintVal {
    if (this.kind == TaintKind.Bottom || other.kind == TaintKind.Bottom) return TaintVal.bottom();
    if (this.kind == TaintKind.Top) return other;
    if (other.kind == TaintKind.Top) return this;
    if (this.kind == TaintKind.Clean || other.kind == TaintKind.Clean) return TaintVal.clean();
    let inter: i64 = this.sourceMask & other.sourceMask;
    if (inter == (0i64)) return TaintVal.clean();
    return taintRaw(TaintKind.Tainted, inter);
  }

  export propagate(other: TaintVal): TaintVal {
    return this.domainJoin(other);
  }
}

export struct TaintEnv {
  numVars: i32;
  kindPtr: ptr<i32>;
  maskPtr: ptr<i64>;
  isBot: bool;
  isTopState: bool;

  export create(numVars: i32, isBot: bool, isTopState: bool): ptr<TaintEnv> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let e: ptr<TaintEnv> = stdAlloc(sizeof(TaintEnv) as i32) as ptr<TaintEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.isTopState = isTopState;
    e.kindPtr = stdAlloc(nv * 4) as ptr<i32>;
    e.maskPtr = stdAlloc(nv * 8) as ptr<i64>;
    let defK: i32 = (TaintKind.Bottom as i32) if isBot else ((TaintKind.Top as i32) if isTopState else (TaintKind.Clean as i32));
    for (let i: i32 = 0; i < nv; i += 1) {
      e.kindPtr[i] = defK;
      e.maskPtr[i] = 0i64;
    }
    return e;
  }

  export get(v: AiVarId): TaintVal {
    if (this.isBot) return TaintVal.bottom();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return TaintVal.top() if this.isTopState else TaintVal.clean();
    return taintRaw(this.kindPtr[vi] as TaintKind, this.maskPtr[vi]);
  }

  export set(v: AiVarId, val: TaintVal): void {
    if (this.isBot || val.isBottom()) {
      this.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    this.kindPtr[vi] = val.kind as i32;
    this.maskPtr[vi] = val.sourceMask;
  }

  export taint(v: AiVarId, sourceBit: i32): void {
    this.set(v, TaintVal.tainted(sourceBit));
  }

  export sanitize(v: AiVarId): void {
    this.set(v, TaintVal.clean());
  }

  export isTainted(v: AiVarId): bool {
    return this.get(v).isTainted();
  }

  export clone(): ptr<TaintEnv> {
    let c: ptr<TaintEnv> = TaintEnv.create(this.numVars, this.isBot, this.isTopState);
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.kindPtr[i] = this.kindPtr[i];
      c.maskPtr[i] = this.maskPtr[i];
    }
    return c;
  }

  export domainJoin(other: ptr<TaintEnv>): ptr<TaintEnv> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<TaintEnv> = TaintEnv.create(nv, false, this.isTopState || other.isTopState);
    for (let i: i32 = 0; i < nv; i += 1) {
      res.set(i as AiVarId, this.get(i as AiVarId).domainJoin(other.get(i as AiVarId)));
    }
    return res;
  }

  export meet(other: ptr<TaintEnv>): ptr<TaintEnv> {
    if (this.isBot || other.isBot) return TaintEnv.create(this.numVars, true, false);
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<TaintEnv> = TaintEnv.create(nv, false, this.isTopState && other.isTopState);
    for (let i: i32 = 0; i < nv; i += 1) {
      let m: TaintVal = this.get(i as AiVarId).meet(other.get(i as AiVarId));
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
function feUnitRoundoff(prec: FloatPrecision, fracBits: i32): f64 {
  switch (prec) {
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

  export top(prec: FloatPrecision): FloatErrorVal {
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

  export bottom(prec: FloatPrecision): FloatErrorVal {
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

  export fromInterval(lo: f64, hi: f64, prec: FloatPrecision, fracBits: i32): FloatErrorVal {
    if (lo > hi) return FloatErrorVal.bottom(prec);
    let u: f64 = feUnitRoundoff(prec, fracBits);
    let maxAbs: f64 = fmax(fabs(lo), fabs(hi));
    let rndErr: f64 = u if prec == FloatPrecision.FixedQ else addUp(maxAbs * u, 1.0e-308);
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

  export fromConst(val: f64, prec: FloatPrecision, fracBits: i32): FloatErrorVal {
    let u: f64 = feUnitRoundoff(prec, fracBits);
    let err: f64 = 0.0 if prec == FloatPrecision.Float64 else (u if prec == FloatPrecision.FixedQ else nextUp(fabs(val) * u));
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

  export isBottom(): bool { return this.isBot; }
  export isTop(): bool { return this.isTopFlag && !this.isBot; }

  export add(other: FloatErrorVal): FloatErrorVal {
    if (this.isBot || other.isBot) return FloatErrorVal.bottom(this.precision);
    let rLo: f64 = addDown(this.realLo, other.realLo);
    let rHi: f64 = addUp(this.realHi, other.realHi);
    let u: f64 = feUnitRoundoff(this.precision, this.fracBits);
    let sumAbs: f64 = fmax(fabs(rLo), fabs(rHi));
    let newRnd: f64 = 0.0 if this.precision == FloatPrecision.FixedQ else addUp(sumAbs * u, 1.0e-308);
    let eLo: f64 = subDown(addDown(this.errLo, other.errLo), newRnd);
    let eHi: f64 = addUp(addUp(this.errHi, other.errHi), newRnd);
    let maxE: f64 = fmax(fabs(eLo), fabs(eHi));
    let fLo: f64 = addDown(rLo, eLo);
    let fHi: f64 = addUp(rHi, eHi);
    return FloatErrorVal {
      realLo: rLo, realHi: rHi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: maxE,
      canBeNaN: this.canBeNaN || other.canBeNaN || (this.canBeInf && other.canBeInf),
      canBeInf: this.canBeInf || other.canBeInf || !ivIsFinite(fLo) || !ivIsFinite(fHi),
      isBot: false, isTopFlag: false,
      precision: this.precision, fracBits: this.fracBits,
    };
  }

  export sub(other: FloatErrorVal): FloatErrorVal {
    let negOther: FloatErrorVal = FloatErrorVal {
      realLo: -other.realHi, realHi: -other.realLo,
      errLo: -other.errHi, errHi: -other.errLo,
      floatLo: -other.floatHi, floatHi: -other.floatLo,
      maxAbsErr: other.maxAbsErr,
      canBeNaN: other.canBeNaN, canBeInf: other.canBeInf,
      isBot: other.isBot, isTopFlag: other.isTopFlag,
      precision: other.precision, fracBits: other.fracBits,
    };
    return this.add(negOther);
  }

  export mul(other: FloatErrorVal): FloatErrorVal {
    if (this.isBot || other.isBot) return FloatErrorVal.bottom(this.precision);
    let rA: Interval = Interval.fromBounds(this.realLo, this.realHi);
    let rB: Interval = Interval.fromBounds(other.realLo, other.realHi);
    let rProd: Interval = rA.mul(rB);

    let eA: Interval = Interval.fromBounds(this.errLo, this.errHi);
    let eB: Interval = Interval.fromBounds(other.errLo, other.errHi);
    let errProp: Interval = rA.mul(eB).add(rB.mul(eA)).add(eA.mul(eB));

    let u: f64 = feUnitRoundoff(this.precision, this.fracBits);
    let maxMag: f64 = fmax(fabs(rProd.lo), fabs(rProd.hi));
    let newRnd: f64 = u if this.precision == FloatPrecision.FixedQ else addUp(maxMag * u, 1.0e-308);
    let eLo: f64 = subDown(errProp.lo, newRnd);
    let eHi: f64 = addUp(errProp.hi, newRnd);
    let fLo: f64 = addDown(rProd.lo, eLo);
    let fHi: f64 = addUp(rProd.hi, eHi);
    return FloatErrorVal {
      realLo: rProd.lo, realHi: rProd.hi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: fmax(fabs(eLo), fabs(eHi)),
      canBeNaN: this.canBeNaN || other.canBeNaN,
      canBeInf: this.canBeInf || other.canBeInf || !ivIsFinite(fLo) || !ivIsFinite(fHi),
      isBot: false, isTopFlag: false,
      precision: this.precision, fracBits: this.fracBits,
    };
  }

  export domainJoin(other: FloatErrorVal): FloatErrorVal {
    if (this.isBot) return other;
    if (other.isBot) return this;
    if (this.isTopFlag || other.isTopFlag) return FloatErrorVal.top(this.precision);
    let eLo: f64 = fmin(this.errLo, other.errLo);
    let eHi: f64 = fmax(this.errHi, other.errHi);
    return FloatErrorVal {
      realLo: fmin(this.realLo, other.realLo),
      realHi: fmax(this.realHi, other.realHi),
      errLo: eLo, errHi: eHi,
      floatLo: fmin(this.floatLo, other.floatLo),
      floatHi: fmax(this.floatHi, other.floatHi),
      maxAbsErr: fmax(this.maxAbsErr, other.maxAbsErr),
      canBeNaN: this.canBeNaN || other.canBeNaN,
      canBeInf: this.canBeInf || other.canBeInf,
      isBot: false, isTopFlag: false,
      precision: this.precision, fracBits: this.fracBits,
    };
  }

  export meet(other: FloatErrorVal): FloatErrorVal {
    if (this.isBot || other.isBot) return FloatErrorVal.bottom(this.precision);
    if (this.isTopFlag) return other;
    if (other.isTopFlag) return this;
    let rLo: f64 = fmax(this.realLo, other.realLo);
    let rHi: f64 = fmin(this.realHi, other.realHi);
    let eLo: f64 = fmax(this.errLo, other.errLo);
    let eHi: f64 = fmin(this.errHi, other.errHi);
    let fLo: f64 = fmax(this.floatLo, other.floatLo);
    let fHi: f64 = fmin(this.floatHi, other.floatHi);
    if (rLo > rHi || eLo > eHi || fLo > fHi) return FloatErrorVal.bottom(this.precision);
    return FloatErrorVal {
      realLo: rLo, realHi: rHi,
      errLo: eLo, errHi: eHi,
      floatLo: fLo, floatHi: fHi,
      maxAbsErr: fmax(fabs(eLo), fabs(eHi)),
      canBeNaN: this.canBeNaN && other.canBeNaN,
      canBeInf: this.canBeInf && other.canBeInf,
      isBot: false, isTopFlag: false,
      precision: this.precision, fracBits: this.fracBits,
    };
  }

  export floatBounds(): Interval {
    if (this.isBot) return Interval.empty();
    return Interval.fromBounds(this.floatLo, this.floatHi);
  }
}

export struct FloatErrorEnv {
  numVars: i32;
  valsPtr: ptr<usize>; // ptr<FloatErrorVal as usize>
  isBot: bool;

  export create(numVars: i32, isBot: bool): ptr<FloatErrorEnv> {
    let nv: i32 = numVars if numVars > 0 else 1;
    let e: ptr<FloatErrorEnv> = stdAlloc(sizeof(FloatErrorEnv) as i32) as ptr<FloatErrorEnv>;
    e.numVars = nv;
    e.isBot = isBot;
    e.valsPtr = stdAlloc(nv * (sizeof(usize) as i32)) as ptr<usize>;
    for (let i: i32 = 0; i < nv; i += 1) {
      e.valsPtr[i] = 0;
    }
    return e;
  }

  export get(v: AiVarId): FloatErrorVal {
    if (this.isBot) return FloatErrorVal.bottom(FloatPrecision.Float64);
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars || this.valsPtr[vi] == 0) {
      return FloatErrorVal.top(FloatPrecision.Float64);
    }
    return (this.valsPtr[vi] as FloatErrorVal);
  }

  export set(v: AiVarId, val: FloatErrorVal): void {
    if (this.isBot || val.isBot) {
      this.isBot = true;
      return;
    }
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    let copy: ptr<FloatErrorVal> = stdAlloc(sizeof(FloatErrorVal) as i32) as ptr<FloatErrorVal>;
    let cVal: FloatErrorVal = ((copy as usize) as FloatErrorVal);
    cVal.realLo = val.realLo; cVal.realHi = val.realHi;
    cVal.errLo = val.errLo; cVal.errHi = val.errHi;
    cVal.floatLo = val.floatLo; cVal.floatHi = val.floatHi;
    cVal.maxAbsErr = val.maxAbsErr;
    cVal.canBeNaN = val.canBeNaN; cVal.canBeInf = val.canBeInf;
    cVal.isBot = val.isBot; cVal.isTopFlag = val.isTopFlag;
    cVal.precision = val.precision; cVal.fracBits = val.fracBits;
    this.valsPtr[vi] = copy as usize;
  }

  export clone(): ptr<FloatErrorEnv> {
    let c: ptr<FloatErrorEnv> = FloatErrorEnv.create(this.numVars, this.isBot);
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.valsPtr[i] = this.valsPtr[i];
    }
    return c;
  }

  export domainJoin(other: ptr<FloatErrorEnv>): ptr<FloatErrorEnv> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<FloatErrorEnv> = FloatErrorEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      res.set(i as AiVarId, this.get(i as AiVarId).domainJoin(other.get(i as AiVarId)));
    }
    return res;
  }

  export meet(other: ptr<FloatErrorEnv>): ptr<FloatErrorEnv> {
    if (this.isBot || other.isBot) return FloatErrorEnv.create(this.numVars, true);
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<FloatErrorEnv> = FloatErrorEnv.create(nv, false);
    for (let i: i32 = 0; i < nv; i += 1) {
      let m: FloatErrorVal = this.get(i as AiVarId).meet(other.get(i as AiVarId));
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

  export create(isBot: bool): ptr<TvpiPolygon> {
    let p: ptr<TvpiPolygon> = stdAlloc(sizeof(TvpiPolygon) as i32) as ptr<TvpiPolygon>;
    p.cap = 16;
    p.len = 0;
    p.isBot = isBot;
    p.aPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    p.bPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    p.cPtr = stdAlloc(p.cap * 8) as ptr<f64>;
    return p;
  }

  export clone(): ptr<TvpiPolygon> {
    let c: ptr<TvpiPolygon> = TvpiPolygon.create(this.isBot);
    if (this.len > c.cap) {
      c.cap = this.len;
      c.aPtr = stdAlloc(c.cap * 8) as ptr<f64>;
      c.bPtr = stdAlloc(c.cap * 8) as ptr<f64>;
      c.cPtr = stdAlloc(c.cap * 8) as ptr<f64>;
    }
    c.len = this.len;
    for (let i: i32 = 0; i < this.len; i += 1) {
      c.aPtr[i] = this.aPtr[i];
      c.bPtr[i] = this.bPtr[i];
      c.cPtr[i] = this.cPtr[i];
    }
    return c;
  }

  export addConstraint(a: f64, b: f64, c: f64): bool {
    if (this.isBot) return false;
    let norm: f64 = sqrtF64(a * a + b * b);
    if (norm < 1.0e-12) {
      if (c < -1.0e-12) {
        this.isBot = true;
        this.len = 0;
        return false;
      }
      return true;
    }
    let na: f64 = a / norm;
    let nb: f64 = b / norm;
    let nc: f64 = c / norm;

    for (let i: i32 = 0; i < this.len; i += 1) {
      let dot: f64 = na * this.aPtr[i] + nb * this.bPtr[i];
      if (dot > 1.0 - 1.0e-7) {
        if (nc < this.cPtr[i]) this.cPtr[i] = nc;
        return true;
      }
      if (dot < -1.0 + 1.0e-7) {
        if (nc + this.cPtr[i] < -1.0e-9) {
          this.isBot = true;
          this.len = 0;
          return false;
        }
      }
    }

    if (this.len >= this.cap) {
      let ncap: i32 = this.cap * 2;
      let naP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      let nbP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      let ncP: ptr<f64> = stdAlloc(ncap * 8) as ptr<f64>;
      for (let i: i32 = 0; i < this.len; i += 1) {
        naP[i] = this.aPtr[i];
        nbP[i] = this.bPtr[i];
        ncP[i] = this.cPtr[i];
      }
      this.aPtr = naP;
      this.bPtr = nbP;
      this.cPtr = ncP;
      this.cap = ncap;
    }
    this.aPtr[this.len] = na;
    this.bPtr[this.len] = nb;
    this.cPtr[this.len] = nc;
    this.len += 1;
    return true;
  }

  export support(dirA: f64, dirB: f64): f64 {
    if (this.isBot) return f64NegInf();
    if (this.len == 0) return f64PosInf();
    let norm: f64 = sqrtF64(dirA * dirA + dirB * dirB);
    if (norm < 1.0e-12) return 0.0;
    let na: f64 = dirA / norm;
    let nb: f64 = dirB / norm;

    let directBound: f64 = f64PosInf();
    for (let i: i32 = 0; i < this.len; i += 1) {
      let dot: f64 = na * this.aPtr[i] + nb * this.bPtr[i];
      if (dot > 1.0 - 1.0e-7) {
        let cand: f64 = this.cPtr[i] * norm;
        if (cand < directBound) directBound = cand;
      }
    }

    // Check recession cone rays
    let mark: usize = stdArenaMark();
    let numRays: i32 = 1 + 2 * this.len;
    let rxPtr: ptr<f64> = stdAlloc(numRays * 8) as ptr<f64>;
    let ryPtr: ptr<f64> = stdAlloc(numRays * 8) as ptr<f64>;
    rxPtr[0] = na; ryPtr[0] = nb;
    for (let i: i32 = 0; i < this.len; i += 1) {
      rxPtr[1 + 2 * i] = -this.bPtr[i]; ryPtr[1 + 2 * i] = this.aPtr[i];
      rxPtr[2 + 2 * i] = this.bPtr[i];  ryPtr[2 + 2 * i] = -this.aPtr[i];
    }
    for (let r: i32 = 0; r < numRays; r += 1) {
      let rx: f64 = rxPtr[r];
      let ry: f64 = ryPtr[r];
      if (na * rx + nb * ry <= 1.0e-9) continue;
      let inCone: bool = true;
      for (let i: i32 = 0; i < this.len; i += 1) {
        if (this.aPtr[i] * rx + this.bPtr[i] * ry > 1.0e-9) {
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
    for (let i: i32 = 0; i < this.len; i += 1) {
      for (let j: i32 = i + 1; j < this.len; j += 1) {
        let a1: f64 = this.aPtr[i]; let b1: f64 = this.bPtr[i]; let c1: f64 = this.cPtr[i];
        let a2: f64 = this.aPtr[j]; let b2: f64 = this.bPtr[j]; let c2: f64 = this.cPtr[j];
        let det: f64 = a1 * b2 - b1 * a2;
        if (fabs(det) > 1.0e-8) {
          let x: f64 = (c1 * b2 - b1 * c2) / det;
          let y: f64 = (a1 * c2 - c1 * a2) / det;
          let feasible: bool = true;
          for (let k: i32 = 0; k < this.len; k += 1) {
            if (this.aPtr[k] * x + this.bPtr[k] * y > this.cPtr[k] + 1.0e-7) {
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

  export meet(other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (this.isBot || other.isBot) return TvpiPolygon.create(true);
    let res: ptr<TvpiPolygon> = this.clone();
    for (let i: i32 = 0; i < other.len; i += 1) {
      if (!res.addConstraint(other.aPtr[i], other.bPtr[i], other.cPtr[i])) {
        return TvpiPolygon.create(true);
      }
    }
    return res;
  }

  export domainJoin(other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    if (this.len == 0 || other.len == 0) return TvpiPolygon.create(false);
    let res: ptr<TvpiPolygon> = TvpiPolygon.create(false);
    for (let i: i32 = 0; i < this.len; i += 1) {
      let s1: f64 = this.support(this.aPtr[i], this.bPtr[i]);
      let s2: f64 = other.support(this.aPtr[i], this.bPtr[i]);
      if (ivIsFinite(s1) && ivIsFinite(s2)) res.addConstraint(this.aPtr[i], this.bPtr[i], fmax(s1, s2));
    }
    for (let i: i32 = 0; i < other.len; i += 1) {
      let s1: f64 = this.support(other.aPtr[i], other.bPtr[i]);
      let s2: f64 = other.support(other.aPtr[i], other.bPtr[i]);
      if (ivIsFinite(s1) && ivIsFinite(s2)) res.addConstraint(other.aPtr[i], other.bPtr[i], fmax(s1, s2));
    }
    return res;
  }

  export widen(other: ptr<TvpiPolygon>): ptr<TvpiPolygon> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let res: ptr<TvpiPolygon> = TvpiPolygon.create(false);
    for (let i: i32 = 0; i < this.len; i += 1) {
      let os: f64 = other.support(this.aPtr[i], this.bPtr[i]);
      if (os <= this.cPtr[i] + 1.0e-7) {
        res.addConstraint(this.aPtr[i], this.bPtr[i], this.cPtr[i]);
      }
    }
    return res;
  }

  export isLeq(other: ptr<TvpiPolygon>): bool {
    if (this.isBot) return true;
    if (other.isBot) return false;
    for (let i: i32 = 0; i < other.len; i += 1) {
      if (this.support(other.aPtr[i], other.bPtr[i]) > other.cPtr[i] + 1.0e-7) return false;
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

  export create(numVars: i32, isBot: bool): ptr<TvpiDomain> {
    let nv: i32 = numVars if numVars > 0 else 1;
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

  export getPolygon(v1: AiVarId, v2: AiVarId): ptr<TvpiPolygon> {
    let a: i32 = v1 as i32;
    let b: i32 = v2 as i32;
    let lo: i32 = a if a < b else b;
    let hi: i32 = b if a < b else a;
    for (let i: i32 = 0; i < this.pairCount; i += 1) {
      if (this.v1Ptr[i] == lo && this.v2Ptr[i] == hi) {
        return this.polyPtrs[i] as ptr<TvpiPolygon>;
      }
    }
    if (this.pairCount >= this.pairCap) {
      let nc: i32 = this.pairCap * 2;
      let nv1: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nv2: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
      let nps: ptr<usize> = stdAlloc(nc * (sizeof(usize) as i32)) as ptr<usize>;
      for (let i: i32 = 0; i < this.pairCount; i += 1) {
        nv1[i] = this.v1Ptr[i];
        nv2[i] = this.v2Ptr[i];
        nps[i] = this.polyPtrs[i];
      }
      this.v1Ptr = nv1;
      this.v2Ptr = nv2;
      this.polyPtrs = nps;
      this.pairCap = nc;
    }
    let poly: ptr<TvpiPolygon> = TvpiPolygon.create(this.isBot);
    this.v1Ptr[this.pairCount] = lo;
    this.v2Ptr[this.pairCount] = hi;
    this.polyPtrs[this.pairCount] = poly as usize;
    this.pairCount += 1;
    return poly;
  }

  export addInequality(v1: AiVarId, v2: AiVarId, a: f64, b: f64, c: f64): bool {
    if (this.isBot) return false;
    let poly: ptr<TvpiPolygon> = this.getPolygon(v1, v2);
    let swapped: bool = (v1 as i32) > (v2 as i32);
    let ca: f64 = b if swapped else a;
    let cb: f64 = a if swapped else b;
    if (!poly.addConstraint(ca, cb, c)) {
      this.isBot = true;
      return false;
    }
    return this.close();
  }

  // Fourier-Motzkin triple closure across (u, v, w).
  export close(): bool {
    if (this.isBot) return false;
    let changed: bool = true;
    let passes: i32 = 0;
    while (changed && passes < 2) {
      passes += 1;
      changed = false;
      for (let u: i32 = 0; u < this.numVars; u += 1) {
        for (let w: i32 = u + 1; w < this.numVars; w += 1) {
          for (let v: i32 = 0; v < this.numVars; v += 1) {
            if (v == u || v == w) continue;
            let pUV: ptr<TvpiPolygon> = tvpiFindPoly(this, u, v);
            let pVW: ptr<TvpiPolygon> = tvpiFindPoly(this, v, w);
            if ((pUV as usize) == 0 || (pVW as usize) == 0) continue;
            if (pUV.isBot || pVW.isBot) { this.isBot = true; return false; }

            let swapUV: bool = u > v;
            let swapVW: bool = v > w;
            let pUW: ptr<TvpiPolygon> = this.getPolygon(u as AiVarId, w as AiVarId);
            if (pUW.isBot) { this.isBot = true; return false; }

            for (let i: i32 = 0; i < pUV.len; i += 1) {
              let uC: f64 = pUV.bPtr[i] if swapUV else pUV.aPtr[i];
              let vC1: f64 = pUV.aPtr[i] if swapUV else pUV.bPtr[i];
              if (fabs(vC1) < 1.0e-9) continue;
              for (let j: i32 = 0; j < pVW.len; j += 1) {
                let vC2: f64 = pVW.bPtr[j] if swapVW else pVW.aPtr[j];
                let wC: f64 = pVW.aPtr[j] if swapVW else pVW.bPtr[j];
                if (vC1 * vC2 < -1.0e-9) {
                  let m1: f64 = fabs(vC2);
                  let m2: f64 = fabs(vC1);
                  let oldLen: i32 = pUW.len;
                  if (!pUW.addConstraint(m1 * uC, m2 * wC, m1 * pUV.cPtr[i] + m2 * pVW.cPtr[j])) {
                    this.isBot = true;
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

  export clone(): ptr<TvpiDomain> {
    let c: ptr<TvpiDomain> = TvpiDomain.create(this.numVars, this.isBot);
    for (let i: i32 = 0; i < this.pairCount; i += 1) {
      let p: ptr<TvpiPolygon> = this.polyPtrs[i] as ptr<TvpiPolygon>;
      let dst: ptr<TvpiPolygon> = c.getPolygon(this.v1Ptr[i] as AiVarId, this.v2Ptr[i] as AiVarId);
      let cloned: ptr<TvpiPolygon> = p.clone();
      dst.aPtr = cloned.aPtr; dst.bPtr = cloned.bPtr; dst.cPtr = cloned.cPtr;
      dst.len = cloned.len; dst.cap = cloned.cap; dst.isBot = cloned.isBot;
    }
    return c;
  }

  export domainJoin(other: ptr<TvpiDomain>): ptr<TvpiDomain> {
    if (this.isBot) return other.clone();
    if (other.isBot) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<TvpiDomain> = TvpiDomain.create(nv, false);
    for (let i: i32 = 0; i < this.pairCount; i += 1) {
      let u: i32 = this.v1Ptr[i];
      let v: i32 = this.v2Ptr[i];
      let pB: ptr<TvpiPolygon> = tvpiFindPoly(other, u, v);
      if ((pB as usize) != 0) {
        let pA: ptr<TvpiPolygon> = this.polyPtrs[i] as ptr<TvpiPolygon>;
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

  export meet(other: ptr<TvpiDomain>): ptr<TvpiDomain> {
    if (this.isBot || other.isBot) return TvpiDomain.create(this.numVars, true);
    let res: ptr<TvpiDomain> = this.clone();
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

function tvpiFindPoly(d: ptr<TvpiDomain>, a: i32, b: i32): ptr<TvpiPolygon> {
  let lo: i32 = a if a < b else b;
  let hi: i32 = b if a < b else a;
  for (let i: i32 = 0; i < d.pairCount; i += 1) {
    if (d.v1Ptr[i] == lo && d.v2Ptr[i] == hi) return d.polyPtrs[i] as ptr<TvpiPolygon>;
  }
  return 0 as ptr<TvpiPolygon>;
}

// ============================================================================
// 6. Reduced Product Domain (Intervals x Octagon x TVPI x Congruence x KnownBits x FloatError x Taint)
// ============================================================================

export interface AbstractDomain {
  isBottom(): bool;
  isTop(): bool;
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

  export create(numVars: i32): ptr<ReducedProductState> {
    return ReducedProductState.top(numVars);
  }

  export top(numVars: i32): ptr<ReducedProductState> {
    let nv: i32 = numVars if numVars > 0 else 1;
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

  export bottom(numVars: i32): ptr<ReducedProductState> {
    let s: ptr<ReducedProductState> = ReducedProductState.top(numVars);
    s.isBot = true;
    s.congruence.isBot = true;
    s.knownBits.isBot = true;
    s.floatErrors.isBot = true;
    s.taint.isBot = true;
    s.tvpi.isBot = true;
    return s;
  }

  export isBottom(): bool {
    if (this.isBot || this.congruence.isBot || this.knownBits.isBot ||
        this.floatErrors.isBot || this.taint.isBot || this.tvpi.isBot) {
      return true;
    }
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      if (this.ivLoPtr[i] > this.ivHiPtr[i]) return true;
    }
    return false;
  }

  export isTop(): bool {
    if (this.isBottom()) return false;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      if (ivIsFinite(this.ivLoPtr[i]) || ivIsFinite(this.ivHiPtr[i])) return false;
    }
    return this.tvpi.pairCount == 0;
  }

  export setInterval(v: AiVarId, iv: Interval): void {
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return;
    if (iv.isEmpty()) { this.isBot = true; return; }
    this.ivLoPtr[vi] = iv.lo;
    this.ivHiPtr[vi] = iv.hi;
  }

  export getInterval(v: AiVarId): Interval {
    if (this.isBottom()) return Interval.empty();
    let vi: i32 = v as i32;
    if (vi < 0 || vi >= this.numVars) return Interval.entire();
    return Interval.fromBounds(this.ivLoPtr[vi], this.ivHiPtr[vi]);
  }

  // Bidirectional reduction across KnownBits, Congruence, FloatError, Intervals, Octagon, and TVPI.
  export reduce(): bool {
    if (this.isBottom()) return false;

    for (let i: i32 = 0; i < this.numVars; i += 1) {
      let vid: AiVarId = i as AiVarId;
      let curIv: Interval = Interval.fromBounds(this.ivLoPtr[i], this.ivHiPtr[i]);

      // 1. KnownBits -> Interval
      let kb: KnownBitsVal = this.knownBits.get(vid);
      if (kb.isBottom()) { this.isBot = true; return false; }
      if (!kb.isTop()) {
        let kbIv: Interval = kb.toInterval(curIv.lo < 0.0);
        curIv = curIv.intersect(kbIv);
        if (curIv.isEmpty()) { this.isBot = true; return false; }
      }

      // 2. Congruence -> Interval
      let cg: CongruenceVal = this.congruence.get(vid);
      if (cg.isBottom()) { this.isBot = true; return false; }
      if (!cg.isTop()) {
        curIv = cg.tightenInterval(curIv);
        if (curIv.isEmpty()) { this.isBot = true; return false; }
      }

      // 3. FloatError -> Interval
      let fe: FloatErrorVal = this.floatErrors.get(vid);
      if (fe.isBottom()) { this.isBot = true; return false; }
      if (!fe.isTop()) {
        curIv = curIv.intersect(fe.floatBounds());
        if (curIv.isEmpty()) { this.isBot = true; return false; }
      }

      this.ivLoPtr[i] = curIv.lo;
      this.ivHiPtr[i] = curIv.hi;

      // 4. Interval -> Octagon
      if (ivIsFinite(curIv.lo)) this.octagon.addLower(i, floorF64(curIv.lo) as i32);
      if (ivIsFinite(curIv.hi)) this.octagon.addUpper(i, ceilF64(curIv.hi) as i32);
    }

    // 5. Octagon closure -> Interval
    if (!this.octagon.close()) {
      this.isBot = true;
      return false;
    }
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      let ub: i32 = this.octagon.upperBound(i);
      if (ub < OCT_INF / 2) {
        let ubf: f64 = ub as f64;
        if (ubf < this.ivHiPtr[i]) this.ivHiPtr[i] = ubf;
      }
      if (this.ivLoPtr[i] > this.ivHiPtr[i]) {
        this.isBot = true;
        return false;
      }
    }

    // 6. TVPI <-> Interval
    for (let p: i32 = 0; p < this.tvpi.pairCount; p += 1) {
      let u: i32 = this.tvpi.v1Ptr[p];
      let v: i32 = this.tvpi.v2Ptr[p];
      let poly: ptr<TvpiPolygon> = this.tvpi.polyPtrs[p] as ptr<TvpiPolygon>;
      if (ivIsFinite(this.ivHiPtr[u]) && !poly.addConstraint(1.0, 0.0, this.ivHiPtr[u])) {
        this.isBot = true; return false;
      }
      if (ivIsFinite(this.ivLoPtr[u]) && !poly.addConstraint(-1.0, 0.0, -this.ivLoPtr[u])) {
        this.isBot = true; return false;
      }
      if (ivIsFinite(this.ivHiPtr[v]) && !poly.addConstraint(0.0, 1.0, this.ivHiPtr[v])) {
        this.isBot = true; return false;
      }
      if (ivIsFinite(this.ivLoPtr[v]) && !poly.addConstraint(0.0, -1.0, -this.ivLoPtr[v])) {
        this.isBot = true; return false;
      }
      let uMax: f64 = poly.support(1.0, 0.0);
      let uMin: f64 = -poly.support(-1.0, 0.0);
      let vMax: f64 = poly.support(0.0, 1.0);
      let vMin: f64 = -poly.support(0.0, -1.0);
      if (uMin > this.ivLoPtr[u]) this.ivLoPtr[u] = uMin;
      if (uMax < this.ivHiPtr[u]) this.ivHiPtr[u] = uMax;
      if (vMin > this.ivLoPtr[v]) this.ivLoPtr[v] = vMin;
      if (vMax < this.ivHiPtr[v]) this.ivHiPtr[v] = vMax;
      if (this.ivLoPtr[u] > this.ivHiPtr[u] || this.ivLoPtr[v] > this.ivHiPtr[v]) {
        this.isBot = true;
        return false;
      }
    }

    // 7. Re-tighten Intervals with Congruence after relational Octagon/TVPI narrowing
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      let cg: CongruenceVal = this.congruence.get(i as AiVarId);
      if (!cg.isTop()) {
        let curIv: Interval = Interval.fromBounds(this.ivLoPtr[i], this.ivHiPtr[i]);
        curIv = cg.tightenInterval(curIv);
        if (curIv.isEmpty()) { this.isBot = true; return false; }
        this.ivLoPtr[i] = curIv.lo;
        this.ivHiPtr[i] = curIv.hi;
      }
    }

    return true;
  }

  export clone(): ptr<ReducedProductState> {
    let c: ptr<ReducedProductState> = ReducedProductState.top(this.numVars);
    c.isBot = this.isBot;
    for (let i: i32 = 0; i < this.numVars; i += 1) {
      c.ivLoPtr[i] = this.ivLoPtr[i];
      c.ivHiPtr[i] = this.ivHiPtr[i];
    }
    let dim: i32 = this.octagon.dim;
    let srcM: ptr<i32> = this.octagon.matPtr as ptr<i32>;
    let dstM: ptr<i32> = c.octagon.matPtr as ptr<i32>;
    for (let i: i32 = 0; i < dim * dim; i += 1) dstM[i] = srcM[i];
    c.tvpi = this.tvpi.clone();
    c.congruence = this.congruence.clone();
    c.knownBits = this.knownBits.clone();
    c.floatErrors = this.floatErrors.clone();
    c.taint = this.taint.clone();
    return c;
  }

  export domainJoin(other: ptr<ReducedProductState>): ptr<ReducedProductState> {
    if (this.isBottom()) return other.clone();
    if (other.isBottom()) return this.clone();
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<ReducedProductState> = ReducedProductState.top(nv);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: Interval = Interval.fromBounds(this.ivLoPtr[i], this.ivHiPtr[i]) if i < this.numVars else Interval.entire();
      let b: Interval = Interval.fromBounds(other.ivLoPtr[i], other.ivHiPtr[i]) if i < other.numVars else Interval.entire();
      let j: Interval = a.hull(b);
      res.ivLoPtr[i] = j.lo;
      res.ivHiPtr[i] = j.hi;
    }
    res.octagon = this.octagon.joinWith(other.octagon);
    res.tvpi = this.tvpi.domainJoin(other.tvpi);
    res.congruence = this.congruence.domainJoin(other.congruence);
    res.knownBits = this.knownBits.domainJoin(other.knownBits);
    res.floatErrors = this.floatErrors.domainJoin(other.floatErrors);
    res.taint = this.taint.domainJoin(other.taint);
    return res;
  }

  export meet(other: ptr<ReducedProductState>): ptr<ReducedProductState> {
    if (this.isBottom() || other.isBottom()) return ReducedProductState.bottom(this.numVars);
    let nv: i32 = this.numVars if this.numVars > other.numVars else other.numVars;
    let res: ptr<ReducedProductState> = ReducedProductState.top(nv);
    for (let i: i32 = 0; i < nv; i += 1) {
      let a: Interval = Interval.fromBounds(this.ivLoPtr[i], this.ivHiPtr[i]) if i < this.numVars else Interval.entire();
      let b: Interval = Interval.fromBounds(other.ivLoPtr[i], other.ivHiPtr[i]) if i < other.numVars else Interval.entire();
      let m: Interval = a.intersect(b);
      if (m.isEmpty()) return ReducedProductState.bottom(nv);
      res.ivLoPtr[i] = m.lo;
      res.ivHiPtr[i] = m.hi;
    }
    res.tvpi = this.tvpi.meet(other.tvpi);
    res.congruence = this.congruence.meet(other.congruence);
    res.knownBits = this.knownBits.meet(other.knownBits);
    res.floatErrors = this.floatErrors.meet(other.floatErrors);
    res.taint = this.taint.meet(other.taint);
    res.reduce();
    return res;
  }
}

extend ReducedProductState implements AbstractDomain {
  isBottom(): bool {
    return this.isBottom();
  }
  isTop(): bool {
    return this.isTop();
  }
}
