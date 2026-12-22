// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Dependency Abstract Domains for Phase 5 Round 2:
//   - Congruence (a*Z + b) with CRT meet via Extended Euclidean Algorithm
//   - KnownBits (zeros/ones tri-bit lattice) with carry-ripple add/sub & shifts
//   - FloatError (Fluctuat-style real interval + rounding error + NaN/Inf flags)
//   - ReducedProduct (IntInterval x KnownBits x Congruence) with mutual reduction
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import {
  MIR_CC_EQ,
  MIR_CC_NE,
  MIR_CC_SGE,
  MIR_CC_SGT,
  MIR_CC_SLE,
  MIR_CC_SLT,
  MIR_CC_UGE,
  MIR_CC_UGT,
  MIR_CC_ULE,
  MIR_CC_ULT,
  OVF_WRAP,
} from "../ir/mir-types";
import { f64NegInf, f64PosInf, ivIsFinite, nextDown, nextUp } from "./interval";

// ─── Integer helpers ─────────────────────────────────────────────────────────

export function absI64(n: i64): i64 {
  if (n < (0 as i64)) return -n;
  return n;
}

export function gcdI64(aIn: i64, bIn: i64): i64 {
  let a = absI64(aIn);
  let b = absI64(bIn);
  while (b != (0 as i64)) {
    let t = a % b;
    a = b;
    b = t;
  }
  return a;
}

export function modI64(a: i64, m: i64): i64 {
  if (m <= (0 as i64)) return 0 as i64;
  let r = a % m;
  if (r < (0 as i64)) r += m;
  return r;
}

export function egcdI64(a: i64, b: i64, outG: i64*, outU: i64*, outV: i64*): void {
  let oldR = a;
  let r = b;
  let oldS: i64 = 1 as i64;
  let s: i64 = 0 as i64;
  let oldT: i64 = 0 as i64;
  let t: i64 = 1 as i64;
  while (r != (0 as i64)) {
    let q = oldR / r;
    let nr = oldR - q * r;
    oldR = r; r = nr;
    let ns = oldS - q * s;
    oldS = s; s = ns;
    let nt = oldT - q * t;
    oldT = t; t = nt;
  }
  if (oldR < (0 as i64)) {
    oldR = -oldR;
    oldS = -oldS;
    oldT = -oldT;
  }
  unsafe { outG[0] = oldR;
  outU[0] = oldS;
  outV[0] = oldT; }
}

function lcmSafeI64(aIn: i64, bIn: i64, maxVal: i64): i64 {
  let a = absI64(aIn);
  let b = absI64(bIn);
  if (a == (0 as i64) || b == (0 as i64)) return 0 as i64;
  let g = gcdI64(a, b);
  let qa = a / g;
  if (qa > maxVal / b) return 0 as i64;
  return qa * b;
}

export function trailingZerosU64(x: u64, maxBits: i32): i32 {
  if (x == (0 as u64)) return maxBits;
  let tz: i32 = 0;
  let v = x;
  while (tz < maxBits && (v & (1 as u64)) == (0 as u64)) {
    v = v >> (1 as u64);
    tz += 1;
  }
  return tz;
}

export function widthMinI64(width: i32, isSigned: bool): i64 {
  if (!isSigned) return 0 as i64;
  if (width >= 64) return -9223372036854775807 as i64 - (1 as i64);
  if (width <= 1) return -1 as i64;
  return -((1 as i64) << ((width - 1) as i64));
}

export function widthMaxI64(width: i32, isSigned: bool): i64 {
  if (width >= 64) {
    return 9223372036854775807 as i64;
  }
  if (isSigned) {
    if (width <= 1) return 0 as i64;
    return ((1 as i64) << ((width - 1) as i64)) - (1 as i64);
  }
  return ((1 as i64) << (width as i64)) - (1 as i64);
}

// ─── 1. Congruence Domain (a*Z + b) ──────────────────────────────────────────

export class Congruence {
  stride: i64; // 0 = singleton offset, 1 = Z (top), >1 = stride*Z + offset
  offset: i64;
  isBot: bool;

  constructor(stride: i64, offset: i64, isBot: bool) {
    this.stride = stride;
    this.offset = offset;
    this.isBot = isBot;
  }
}

export function congTop(): Congruence {
  return new Congruence(1 as i64, 0 as i64, false);
}

export function congBot(): Congruence {
  return new Congruence(0 as i64, 0 as i64, true);
}

export function congConst(c: i64): Congruence {
  return new Congruence(0 as i64, c, false);
}

export function congMake(strideIn: i64, offsetIn: i64): Congruence {
  let s = absI64(strideIn);
  if (s == (0 as i64)) return congConst(offsetIn);
  if (s == (1 as i64)) return congTop();
  return new Congruence(s, modI64(offsetIn, s), false);
}

export function congEquals(a: Congruence, b: Congruence): bool {
  if (a.isBot && b.isBot) return true;
  if (a.isBot || b.isBot) return false;
  return a.stride == b.stride && a.offset == b.offset;
}

export function congContains(c: Congruence, v: i64): bool {
  if (c.isBot) return false;
  if (c.stride == (0 as i64)) return v == c.offset;
  if (c.stride == (1 as i64)) return true;
  return modI64(v, c.stride) == c.offset;
}

export function congJoin(a: Congruence, b: Congruence): Congruence {
  if (a.isBot) return b;
  if (b.isBot) return a;
  let g = gcdI64(gcdI64(a.stride, b.stride), a.offset - b.offset);
  return congMake(g, a.offset);
}

export function congMeet(a: Congruence, b: Congruence): Congruence {
  if (a.isBot || b.isBot) return congBot();
  if (a.stride == (0 as i64)) return a if congContains(b, a.offset) else congBot();
  if (b.stride == (0 as i64)) return b if congContains(a, b.offset) else congBot();
  if (a.stride == (1 as i64)) return b;
  if (b.stride == (1 as i64)) return a;
  let diff = b.offset - a.offset;
  unsafe { let gBox = alloc(8 as usize) as i64*;
  let uBox = alloc(8 as usize) as i64*;
  let vBox = alloc(8 as usize) as i64*;
  egcdI64(a.stride, b.stride, gBox, uBox, vBox);
  let g = gBox[0];
  if (g == (0 as i64) || diff % g != (0 as i64)) return congBot();
  let lcm = lcmSafeI64(a.stride, b.stride, 1000000000000 as i64);
  if (lcm == (0 as i64)) return a if a.stride >= b.stride else b;
  let q = diff / g;
  let bMod = b.stride / g;
  let k = modI64(uBox[0], bMod) * modI64(q, bMod);
  k = modI64(k, bMod);
  let off = modI64(a.offset + a.stride * k, lcm);
  return congMake(lcm, off); }
}

export function congAdd(a: Congruence, b: Congruence): Congruence {
  if (a.isBot || b.isBot) return congBot();
  return congMake(gcdI64(a.stride, b.stride), a.offset + b.offset);
}

export function congSub(a: Congruence, b: Congruence): Congruence {
  if (a.isBot || b.isBot) return congBot();
  return congMake(gcdI64(a.stride, b.stride), a.offset - b.offset);
}

export function congNeg(a: Congruence): Congruence {
  if (a.isBot) return congBot();
  return congMake(a.stride, -a.offset);
}

export function congMul(a: Congruence, b: Congruence): Congruence {
  if (a.isBot || b.isBot) return congBot();
  let g1 = a.stride * b.stride;
  let g2 = a.stride * b.offset;
  let g3 = b.stride * a.offset;
  let g = gcdI64(gcdI64(g1, g2), g3);
  return congMake(g, a.offset * b.offset);
}

export function congShlConst(a: Congruence, shift: i32): Congruence {
  if (a.isBot) return congBot();
  if (shift <= 0) return a;
  if (shift >= 63) return congConst(0 as i64);
  let factor = (1 as i64) << (shift as i64);
  return congMake(a.stride * factor, a.offset * factor);
}

export function congRemConst(a: Congruence, m: i64): Congruence {
  if (a.isBot || m == (0 as i64)) return congBot();
  let am = absI64(m);
  if (a.stride == (0 as i64)) return congConst(a.offset % am);
  let g = gcdI64(a.stride, am);
  return congMake(g, modI64(a.offset, g));
}

// ─── 2. KnownBits Domain (zeros, ones) ───────────────────────────────────────

export function kbWidthMask(width: i32): u64 {
  if (width >= 64) return 0xffffffffffffffff as u64;
  if (width <= 0) return 0 as u64;
  return ((1 as u64) << (width as u64)) - (1 as u64);
}

export class KnownBits {
  zeros: u64;
  ones: u64;
  width: i32;
  isBot: bool;

  constructor(zeros: u64, ones: u64, width: i32, isBot: bool) {
    this.zeros = zeros;
    this.ones = ones;
    this.width = width;
    this.isBot = isBot;
  }
}

export function kbTop(w: i32): KnownBits {
  return new KnownBits(0 as u64, 0 as u64, w, false);
}

export function kbBot(w: i32): KnownBits {
  return new KnownBits(0 as u64, 0 as u64, w, true);
}

export function kbConst(v: u64, w: i32): KnownBits {
  let m = kbWidthMask(w);
  let ones = v & m;
  let zeros = (~ones) & m;
  return new KnownBits(zeros, ones, w, false);
}

export function kbMake(zIn: u64, oIn: u64, w: i32): KnownBits {
  let m = kbWidthMask(w);
  let z = zIn & m;
  let o = oIn & m;
  if ((z & o) != (0 as u64)) return kbBot(w);
  return new KnownBits(z, o, w, false);
}

export function kbEquals(a: KnownBits, b: KnownBits): bool {
  if (a.isBot && b.isBot) return true;
  if (a.isBot || b.isBot) return false;
  return a.width == b.width && a.zeros == b.zeros && a.ones == b.ones;
}

export function kbRangeUnsigned(lo: u64, hi: u64, w: i32): KnownBits {
  let m = kbWidthMask(w);
  let l = lo & m;
  let h = hi & m;
  if (l > h) return kbTop(w);
  let diff = l ^ h;
  if (diff == (0 as u64)) return kbConst(l, w);
  // Find highest differing bit and clear it and all lower bits.
  let unknownMask: u64 = 0 as u64;
  let tmp = diff;
  while (tmp != (0 as u64)) {
    unknownMask = (unknownMask << (1 as u64)) | (1 as u64);
    tmp = tmp >> (1 as u64);
  }
  let knownMask = m & (~unknownMask);
  return kbMake(knownMask & (~l), knownMask & l, w);
}

export function kbJoin(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot) return b;
  if (b.isBot) return a;
  let w = a.width if a.width >= b.width else b.width;
  return kbMake(a.zeros & b.zeros, a.ones & b.ones, w);
}

export function kbMeet(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  let w = a.width if a.width >= b.width else b.width;
  return kbMake(a.zeros | b.zeros, a.ones | b.ones, w);
}

export function kbAnd(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  return kbMake(a.zeros | b.zeros, a.ones & b.ones, a.width);
}

export function kbOr(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  return kbMake(a.zeros & b.zeros, a.ones | b.ones, a.width);
}

export function kbXor(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  let z = (a.zeros & b.zeros) | (a.ones & b.ones);
  let o = (a.zeros & b.ones) | (a.ones & b.zeros);
  return kbMake(z, o, a.width);
}

export function kbNot(a: KnownBits): KnownBits {
  if (a.isBot) return a;
  return kbMake(a.ones, a.zeros, a.width);
}

export function kbShlConst(a: KnownBits, sh: i32): KnownBits {
  if (a.isBot) return a;
  if (sh <= 0) return a;
  if (sh >= a.width) return kbConst(0 as u64, a.width);
  let m = kbWidthMask(a.width);
  let su = sh as u64;
  let lowZeros = ((1 as u64) << su) - (1 as u64);
  return kbMake(((a.zeros << su) | lowZeros) & m, (a.ones << su) & m, a.width);
}

export function kbLshrConst(a: KnownBits, sh: i32): KnownBits {
  if (a.isBot) return a;
  if (sh <= 0) return a;
  if (sh >= a.width) return kbConst(0 as u64, a.width);
  let m = kbWidthMask(a.width);
  let su = sh as u64;
  let highZeros = m & (~(m >> su));
  return kbMake(((a.zeros >> su) | highZeros) & m, (a.ones >> su) & m, a.width);
}

export function kbAshrConst(a: KnownBits, sh: i32): KnownBits {
  if (a.isBot) return a;
  if (sh <= 0) return a;
  let w = a.width;
  let m = kbWidthMask(w);
  let eff = sh if sh < w else w - 1;
  let signBit = (1 as u64) << ((w - 1) as u64);
  let su = eff as u64;
  let highMask = m & (~(m >> su));
  let z = (a.zeros >> su) & m;
  let o = (a.ones >> su) & m;
  if ((a.zeros & signBit) != (0 as u64)) z = z | highMask;
  else if ((a.ones & signBit) != (0 as u64)) o = o | highMask;
  return kbMake(z, o, w);
}

function kbAddWithCarry(a: KnownBits, b: KnownBits, initCarry: u64): KnownBits {
  let w = a.width;
  let cLo: u64 = initCarry;
  let cHi: u64 = initCarry;
  let outZ: u64 = 0 as u64;
  let outO: u64 = 0 as u64;
  for (let i = 0; i < w; i += 1) {
    let bit = (1 as u64) << (i as u64);
    let aMin: u64 = (1 as u64) if (a.ones & bit) != (0 as u64) else (0 as u64);
    let aMax: u64 = (0 as u64) if (a.zeros & bit) != (0 as u64) else (1 as u64);
    let bMin: u64 = (1 as u64) if (b.ones & bit) != (0 as u64) else (0 as u64);
    let bMax: u64 = (0 as u64) if (b.zeros & bit) != (0 as u64) else (1 as u64);
    let sMin = aMin + bMin + cLo;
    let sMax = aMax + bMax + cHi;
    if (sMin == sMax) {
      if ((sMin & (1 as u64)) == (0 as u64)) outZ = outZ | bit;
      else outO = outO | bit;
    } else if (cLo == cHi) {
      // Exact carry into bit i: if a_i and b_i are both known, bit i is known.
      let aKnown = ((a.zeros | a.ones) & bit) != (0 as u64);
      let bKnown = ((b.zeros | b.ones) & bit) != (0 as u64);
      if (aKnown && bKnown) {
        let sumBit = (aMin + bMin + cLo) & (1 as u64);
        if (sumBit == (0 as u64)) outZ = outZ | bit;
        else outO = outO | bit;
      }
    }
    cLo = sMin >> (1 as u64);
    cHi = sMax >> (1 as u64);
  }
  return kbMake(outZ, outO, w);
}

export function kbAdd(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  return kbAddWithCarry(a, b, 0 as u64);
}

export function kbSub(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  // Single-pass exact two's-complement ripple: a - b == a + (~b) + 1
  return kbAddWithCarry(a, kbNot(b), 1 as u64);
}

export function kbMul(a: KnownBits, b: KnownBits): KnownBits {
  if (a.isBot || b.isBot) return kbBot(a.width);
  let w = a.width;
  let m = kbWidthMask(w);
  let aKnown = (a.zeros | a.ones) & m;
  let bKnown = (b.zeros | b.ones) & m;
  if (aKnown == m && bKnown == m) {
    return kbConst((a.ones * b.ones) & m, w);
  }
  // Sound trailing-zero count: tz(a*b) >= min(w, tz(a) + tz(b)).
  let tzA = trailingZerosU64(~a.zeros, w);
  let tzB = trailingZerosU64(~b.zeros, w);
  let tzSum = tzA + tzB;
  if (tzSum >= w) return kbConst(0 as u64, w);
  let outZ = kbWidthMask(tzSum);
  let outO: u64 = 0 as u64;
  // If both factors have bit tzA / tzB known to be 1, bit tzA + tzB of the product is known 1.
  let aBit = (1 as u64) << (tzA as u64);
  let bBit = (1 as u64) << (tzB as u64);
  if ((a.ones & aBit) != (0 as u64) && (b.ones & bBit) != (0 as u64)) {
    outO = (1 as u64) << (tzSum as u64);
  }
  // If one operand is exact and small, accumulate shifted partial products for tighter bits.
  if (bKnown == m && b.ones != (0 as u64)) {
    let acc = kbConst(0 as u64, w);
    let tmp = b.ones;
    let bit: i32 = 0;
    let count: i32 = 0;
    while (tmp != (0 as u64) && bit < w && count <= 8) {
      if ((tmp & (1 as u64)) != (0 as u64)) {
        acc = kbAdd(acc, kbShlConst(a, bit));
        count += 1;
      }
      tmp = tmp >> (1 as u64);
      bit += 1;
    }
    if (tmp == (0 as u64)) {
      return kbMeet(acc, kbMake(outZ, outO, w));
    }
  }
  if (aKnown == m && a.ones != (0 as u64)) {
    let acc = kbConst(0 as u64, w);
    let tmp = a.ones;
    let bit: i32 = 0;
    let count: i32 = 0;
    while (tmp != (0 as u64) && bit < w && count <= 8) {
      if ((tmp & (1 as u64)) != (0 as u64)) {
        acc = kbAdd(acc, kbShlConst(b, bit));
        count += 1;
      }
      tmp = tmp >> (1 as u64);
      bit += 1;
    }
    if (tmp == (0 as u64)) {
      return kbMeet(acc, kbMake(outZ, outO, w));
    }
  }
  return kbMake(outZ, outO, w);
}

export function kbIsSubsumed(a: KnownBits, b: KnownBits): bool {
  if (a.isBot) return true;
  if (b.isBot) return false;
  return ((a.zeros & b.zeros) == b.zeros) && ((a.ones & b.ones) == b.ones);
}

export function congIsSubsumed(a: Congruence, b: Congruence): bool {
  if (a.isBot) return true;
  if (b.isBot) return false;
  if (b.stride == (1 as i64)) return true;
  if (a.stride == (0 as i64)) return congContains(b, a.offset);
  if (b.stride == (0 as i64)) return false;
  return (a.stride % b.stride == (0 as i64)) && (modI64(a.offset, b.stride) == b.offset);
}

export function kbMinUnsigned(a: KnownBits): u64 {
  return a.ones & kbWidthMask(a.width);
}

export function kbMaxUnsigned(a: KnownBits): u64 {
  return (~a.zeros) & kbWidthMask(a.width);
}

export function kbMinSigned(a: KnownBits): i64 {
  let w = a.width;
  if (w >= 64) {
    let minU = a.ones;
    if ((minU & (0x8000000000000000 as u64)) != (0 as u64)) return minU as i64;
    if ((a.zeros & (0x8000000000000000 as u64)) == (0 as u64)) return (minU | (0x8000000000000000 as u64)) as i64;
    return minU as i64;
  }
  let signBit = (1 as u64) << ((w - 1) as u64);
  let m = kbWidthMask(w);
  let lowMin = a.ones & (m & (~signBit));
  if ((a.zeros & signBit) == (0 as u64)) {
    return (lowMin as i64) - (signBit as i64);
  }
  return lowMin as i64;
}

export function kbMaxSigned(a: KnownBits): i64 {
  let w = a.width;
  if (w >= 64) {
    let maxU = (~a.zeros);
    if ((a.ones & (0x8000000000000000 as u64)) != (0 as u64)) return maxU as i64;
    return (maxU & (0x7fffffffffffffff as u64)) as i64;
  }
  let signBit = (1 as u64) << ((w - 1) as u64);
  let m = kbWidthMask(w);
  let lowMax = (~a.zeros) & (m & (~signBit));
  if ((a.ones & signBit) != (0 as u64)) {
    return (lowMax as i64) - (signBit as i64);
  }
  return lowMax as i64;
}

export function kbIsNonZero(a: KnownBits): bool {
  if (a.isBot) return false;
  return a.ones != (0 as u64);
}

// ─── 3. FloatError Domain (Fluctuat-style real + error + special flags) ─────

function feUnitRoundoff(isF32: bool): f64 {
  return 5.960464477539063e-8 if isF32 else 1.1102230246251565e-16;
}

function f64Min4(a: f64, b: f64, c: f64, d: f64): f64 {
  let m1 = a if a < b else b;
  let m2 = c if c < d else d;
  return m1 if m1 < m2 else m2;
}

function f64Max4(a: f64, b: f64, c: f64, d: f64): f64 {
  let m1 = a if a > b else b;
  let m2 = c if c > d else d;
  return m1 if m1 > m2 else m2;
}

function f64AbsFe(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export class FloatError {
  realLo: f64;
  realHi: f64;
  errLo: f64;
  errHi: f64;
  mayBeNaN: bool;
  mayBeInf: bool;
  isBot: bool;
  isF32: bool;

  constructor(
    realLo: f64,
    realHi: f64,
    errLo: f64,
    errHi: f64,
    mayBeNaN: bool,
    mayBeInf: bool,
    isBot: bool,
    isF32: bool
  ) {
    this.realLo = realLo;
    this.realHi = realHi;
    this.errLo = errLo;
    this.errHi = errHi;
    this.mayBeNaN = mayBeNaN;
    this.mayBeInf = mayBeInf;
    this.isBot = isBot;
    this.isF32 = isF32;
  }
}

export function feTop(isF32: bool): FloatError {
  return new FloatError(f64NegInf(), f64PosInf(), f64NegInf(), f64PosInf(), true, true, false, isF32);
}

export function feBot(isF32: bool): FloatError {
  return new FloatError(1.0, 0.0, 0.0, 0.0, false, false, true, isF32);
}

export function feConst(v: f64, isF32: bool): FloatError {
  if (v != v) {
    return new FloatError(0.0, 0.0, 0.0, 0.0, true, false, false, isF32);
  }
  if (!ivIsFinite(v)) {
    return new FloatError(v, v, 0.0, 0.0, false, true, false, isF32);
  }
  let u = feUnitRoundoff(isF32);
  let rErr = f64AbsFe(v) * u;
  return new FloatError(nextDown(v), nextUp(v), -nextUp(rErr), nextUp(rErr), false, false, false, isF32);
}

export function feRange(lo: f64, hi: f64, isF32: bool): FloatError {
  if (lo != lo || hi != hi) return feTop(isF32);
  if (lo > hi) return feBot(isF32);
  let isInf = !ivIsFinite(lo) || !ivIsFinite(hi);
  return new FloatError(lo, hi, 0.0, 0.0, false, isInf, false, isF32);
}

export function feMaxAbsError(a: FloatError): f64 {
  let e1 = f64AbsFe(a.errLo);
  let e2 = f64AbsFe(a.errHi);
  return e1 if e1 > e2 else e2;
}

export function feIsDefinitelyFinite(a: FloatError): bool {
  if (a.isBot) return false;
  if (a.mayBeNaN || a.mayBeInf) return false;
  return ivIsFinite(a.realLo) && ivIsFinite(a.realHi) && ivIsFinite(a.errLo) && ivIsFinite(a.errHi);
}

export function feJoin(a: FloatError, b: FloatError): FloatError {
  if (a.isBot) return b;
  if (b.isBot) return a;
  let rLo = a.realLo if a.realLo < b.realLo else b.realLo;
  let rHi = a.realHi if a.realHi > b.realHi else b.realHi;
  let eLo = a.errLo if a.errLo < b.errLo else b.errLo;
  let eHi = a.errHi if a.errHi > b.errHi else b.errHi;
  return new FloatError(rLo, rHi, eLo, eHi, a.mayBeNaN || b.mayBeNaN, a.mayBeInf || b.mayBeInf, false, a.isF32 || b.isF32);
}

export function feWiden(prev: FloatError, next: FloatError): FloatError {
  if (prev.isBot) return next;
  if (next.isBot) return prev;
  let rLo = f64NegInf() if next.realLo < prev.realLo else prev.realLo;
  let rHi = f64PosInf() if next.realHi > prev.realHi else prev.realHi;
  let eLo = f64NegInf() if next.errLo < prev.errLo else prev.errLo;
  let eHi = f64PosInf() if next.errHi > prev.errHi else prev.errHi;
  let mInf = prev.mayBeInf || next.mayBeInf || !ivIsFinite(rLo) || !ivIsFinite(rHi);
  return new FloatError(rLo, rHi, eLo, eHi, prev.mayBeNaN || next.mayBeNaN, mInf, false, prev.isF32 || next.isF32);
}

export function feNeg(a: FloatError): FloatError {
  if (a.isBot) return a;
  return new FloatError(-a.realHi, -a.realLo, -a.errHi, -a.errLo, a.mayBeNaN, a.mayBeInf, false, a.isF32);
}

export function feAdd(a: FloatError, b: FloatError): FloatError {
  if (a.isBot || b.isBot) return feBot(a.isF32);
  let isF32 = a.isF32 && b.isF32;
  let rLo = nextDown(a.realLo + b.realLo);
  let rHi = nextUp(a.realHi + b.realHi);
  let mInf = a.mayBeInf || b.mayBeInf || !ivIsFinite(rLo) || !ivIsFinite(rHi);
  let mNaN = a.mayBeNaN || b.mayBeNaN || (a.mayBeInf && b.mayBeInf);
  if (mInf || mNaN) {
    return new FloatError(rLo, rHi, a.errLo + b.errLo, a.errHi + b.errHi, mNaN, mInf, false, isF32);
  }
  let maxRes = f64AbsFe(rLo) if f64AbsFe(rLo) > f64AbsFe(rHi) else f64AbsFe(rHi);
  let maxSum = maxRes + feMaxAbsError(a) + feMaxAbsError(b);
  let rErr = nextUp(maxSum * feUnitRoundoff(isF32));
  return new FloatError(rLo, rHi, nextDown(a.errLo + b.errLo - rErr), nextUp(a.errHi + b.errHi + rErr), false, false, false, isF32);
}

export function feSub(a: FloatError, b: FloatError): FloatError {
  return feAdd(a, feNeg(b));
}

export function feMul(a: FloatError, b: FloatError): FloatError {
  if (a.isBot || b.isBot) return feBot(a.isF32);
  let isF32 = a.isF32 && b.isF32;
  let p1 = a.realLo * b.realLo;
  let p2 = a.realLo * b.realHi;
  let p3 = a.realHi * b.realLo;
  let p4 = a.realHi * b.realHi;
  let rLo = nextDown(f64Min4(p1, p2, p3, p4));
  let rHi = nextUp(f64Max4(p1, p2, p3, p4));
  let mInf = a.mayBeInf || b.mayBeInf || !ivIsFinite(rLo) || !ivIsFinite(rHi);
  let mNaN = a.mayBeNaN || b.mayBeNaN || (a.mayBeInf && b.realLo <= 0.0 && b.realHi >= 0.0) || (b.mayBeInf && a.realLo <= 0.0 && a.realHi >= 0.0);
  if (mInf || mNaN) {
    return new FloatError(rLo, rHi, f64NegInf(), f64PosInf(), mNaN, mInf, false, isF32);
  }
  let maxA = f64AbsFe(a.realLo) if f64AbsFe(a.realLo) > f64AbsFe(a.realHi) else f64AbsFe(a.realHi);
  let maxB = f64AbsFe(b.realLo) if f64AbsFe(b.realLo) > f64AbsFe(b.realHi) else f64AbsFe(b.realHi);
  let ea = feMaxAbsError(a);
  let eb = feMaxAbsError(b);
  let maxR = f64AbsFe(rLo) if f64AbsFe(rLo) > f64AbsFe(rHi) else f64AbsFe(rHi);
  let errBound = nextUp(maxA * eb + maxB * ea + ea * eb + (maxR + maxA * eb + maxB * ea + ea * eb) * feUnitRoundoff(isF32));
  return new FloatError(rLo, rHi, -errBound, errBound, false, false, false, isF32);
}

export function feDiv(a: FloatError, b: FloatError): FloatError {
  if (a.isBot || b.isBot) return feBot(a.isF32);
  let isF32 = a.isF32 && b.isF32;
  let totBLo = b.realLo + b.errLo;
  let totBHi = b.realHi + b.errHi;
  if (a.mayBeNaN || b.mayBeNaN || (totBLo <= 0.0 && totBHi >= 0.0)) {
    return feTop(isF32);
  }
  let q1 = a.realLo / b.realLo;
  let q2 = a.realLo / b.realHi;
  let q3 = a.realHi / b.realLo;
  let q4 = a.realHi / b.realHi;
  let rLo = nextDown(f64Min4(q1, q2, q3, q4));
  let rHi = nextUp(f64Max4(q1, q2, q3, q4));
  let mInf = a.mayBeInf || !ivIsFinite(rLo) || !ivIsFinite(rHi);
  if (mInf) return new FloatError(rLo, rHi, f64NegInf(), f64PosInf(), false, true, false, isF32);
  let minB = f64AbsFe(totBLo) if f64AbsFe(totBLo) < f64AbsFe(totBHi) else f64AbsFe(totBHi);
  let maxA = f64AbsFe(a.realLo) if f64AbsFe(a.realLo) > f64AbsFe(a.realHi) else f64AbsFe(a.realHi);
  let ea = feMaxAbsError(a);
  let eb = feMaxAbsError(b);
  let maxR = f64AbsFe(rLo) if f64AbsFe(rLo) > f64AbsFe(rHi) else f64AbsFe(rHi);
  let errBound = nextUp((ea / minB) + ((maxA * eb) / (minB * minB)) + maxR * feUnitRoundoff(isF32));
  return new FloatError(rLo, rHi, -errBound, errBound, false, false, false, isF32);
}

function f64SqrtLocal(x: f64): f64 {
  if (x <= 0.0) return 0.0;
  let g = x if x >= 1.0 else 1.0;
  let i = 0;
  while (i < 64) {
    let nextG = 0.5 * (g + x / g);
    let diff = nextG - g;
    if (diff < 0.0) diff = -diff;
    g = nextG;
    if (diff <= g * 1.0e-15) break;
    i += 1;
  }
  return g;
}

export function feTotalLo(a: FloatError): f64 {
  return nextDown(a.realLo + a.errLo);
}

export function feTotalHi(a: FloatError): f64 {
  return nextUp(a.realHi + a.errHi);
}

export function feAbs(a: FloatError): FloatError {
  if (a.isBot) return a;
  if (a.realLo >= 0.0) return a;
  if (a.realHi <= 0.0) return feNeg(a);
  let maxR = -a.realLo if (-a.realLo) > a.realHi else a.realHi;
  let e = feMaxAbsError(a);
  return new FloatError(0.0, maxR, -e, e, a.mayBeNaN, a.mayBeInf, false, a.isF32);
}

export function feFma(a: FloatError, b: FloatError, c: FloatError): FloatError {
  let prod = feMul(a, b);
  return feAdd(prod, c);
}

export function feAccumulate(acc: FloatError, term: FloatError, steps: i32): FloatError {
  let cur = acc;
  let n = steps if steps > 0 else 0;
  let i = 0;
  while (i < n) {
    cur = feAdd(cur, term);
    i += 1;
  }
  return cur;
}

export function feSqrt(a: FloatError): FloatError {
  if (a.isBot) return feBot(a.isF32);
  let mNaN = a.mayBeNaN || (a.realLo + a.errLo < 0.0);
  if (mNaN || a.mayBeInf || !ivIsFinite(a.realHi)) {
    return new FloatError(0.0, f64PosInf(), f64NegInf(), f64PosInf(), mNaN, a.mayBeInf, false, a.isF32);
  }
  let loIn = a.realLo if a.realLo > 0.0 else 0.0;
  let rLo = nextDown(f64SqrtLocal(loIn));
  let rHi = nextUp(f64SqrtLocal(a.realHi));
  let rErr = nextUp(rHi * feUnitRoundoff(a.isF32) + feMaxAbsError(a));
  return new FloatError(rLo, rHi, -rErr, rErr, false, false, false, a.isF32);
}

// ─── 4. ReducedProduct (IntInterval x KnownBits x Congruence) ────────────────

export class ReducedProduct {
  lo: i64;
  hi: i64;
  width: i32;
  isSigned: bool;
  isBot: bool;
  kb: KnownBits;
  cong: Congruence;

  constructor(lo: i64, hi: i64, width: i32, isSigned: bool, isBot: bool, kb: KnownBits, cong: Congruence) {
    this.lo = lo;
    this.hi = hi;
    this.width = width;
    this.isSigned = isSigned;
    this.isBot = isBot;
    this.kb = kb;
    this.cong = cong;
  }
}

export class RpCmpRefined {
  a: ReducedProduct;
  b: ReducedProduct;

  constructor(a: ReducedProduct, b: ReducedProduct) {
    this.a = a;
    this.b = b;
  }
}

export function rpTop(width: i32, isSigned: bool): ReducedProduct {
  let w = width if width > 0 else 32;
  return new ReducedProduct(
    widthMinI64(w, isSigned),
    widthMaxI64(w, isSigned),
    w,
    isSigned,
    false,
    kbTop(w),
    congTop()
  );
}

export function rpBot(width: i32, isSigned: bool): ReducedProduct {
  let w = width if width > 0 else 32;
  return new ReducedProduct(1 as i64, 0 as i64, w, isSigned, true, kbBot(w), congBot());
}

export function rpReduce(rpIn: ReducedProduct): ReducedProduct {
  if (rpIn.isBot || rpIn.kb.isBot || rpIn.cong.isBot || rpIn.lo > rpIn.hi) {
    return rpBot(rpIn.width, rpIn.isSigned);
  }
  let w = rpIn.width;
  let isSigned = rpIn.isSigned;
  let lo = rpIn.lo;
  let hi = rpIn.hi;
  let kb = rpIn.kb;
  let cong = rpIn.cong;

  let iter = 0;
  while (iter < 3) {
    let oldLo = lo;
    let oldHi = hi;

    // 1. Congruence -> Interval
    if (cong.stride == (0 as i64)) {
      if (cong.offset < lo || cong.offset > hi) return rpBot(w, isSigned);
      lo = cong.offset;
      hi = cong.offset;
    } else if (cong.stride > (1 as i64)) {
      let remLo = modI64(lo, cong.stride);
      if (remLo != cong.offset) {
        let step = modI64(cong.offset - remLo, cong.stride);
        if (lo > widthMaxI64(w, isSigned) - step) return rpBot(w, isSigned);
        lo += step;
      }
      let remHi = modI64(hi, cong.stride);
      if (remHi != cong.offset) {
        let step = modI64(remHi - cong.offset, cong.stride);
        if (hi < widthMinI64(w, isSigned) + step) return rpBot(w, isSigned);
        hi -= step;
      }
      if (lo > hi) return rpBot(w, isSigned);
    }

    // 2. Interval -> Congruence
    if (lo == hi) {
      cong = congMeet(cong, congConst(lo));
      if (cong.isBot) return rpBot(w, isSigned);
      kb = kbMeet(kb, kbConst(lo as u64, w));
      if (kb.isBot) return rpBot(w, isSigned);
    }

    // 3. KnownBits -> Congruence (trailing known bits up to 16)
    let known = kb.zeros | kb.ones;
    let k: i32 = 0;
    while (k < 16 && k < w && ((known >> (k as u64)) & (1 as u64)) != (0 as u64)) {
      k += 1;
    }
    if (k > 0) {
      let modVal = (1 as i64) << (k as i64);
      let remVal = (kb.ones & (((1 as u64) << (k as u64)) - (1 as u64))) as i64;
      cong = congMeet(cong, congMake(modVal, remVal));
      if (cong.isBot) return rpBot(w, isSigned);
    }

    // 4. Congruence -> KnownBits (power-of-2 factor dividing stride)
    if (cong.stride == (0 as i64)) {
      kb = kbMeet(kb, kbConst(cong.offset as u64, w));
      if (kb.isBot) return rpBot(w, isSigned);
    } else if (cong.stride > (1 as i64)) {
      let tz = trailingZerosU64(cong.stride as u64, w);
      if (tz > 0) {
        let lowMask = kbWidthMask(tz);
        let lowOff = (cong.offset as u64) & lowMask;
        kb = kbMeet(kb, kbMake(lowMask & (~lowOff), lowOff, w));
        if (kb.isBot) return rpBot(w, isSigned);
      }
    }

    // 5. KnownBits <-> Interval
    if (!isSigned || lo >= (0 as i64)) {
      let kMin = kbMinUnsigned(kb) as i64;
      let kMax = kbMaxUnsigned(kb) as i64;
      if (kMin >= (0 as i64) && kMin > lo) lo = kMin;
      if (kMax >= (0 as i64) && kMax < hi) hi = kMax;
      if (lo > hi) return rpBot(w, isSigned);
      if (lo >= (0 as i64) && hi >= lo) {
        kb = kbMeet(kb, kbRangeUnsigned(lo as u64, hi as u64, w));
        if (kb.isBot) return rpBot(w, isSigned);
      }
    } else {
      let sMin = kbMinSigned(kb);
      let sMax = kbMaxSigned(kb);
      if (sMin > lo) lo = sMin;
      if (sMax < hi) hi = sMax;
      if (lo > hi) return rpBot(w, isSigned);
    }

    if (lo == oldLo && hi == oldHi) break;
    iter += 1;
  }

  return new ReducedProduct(lo, hi, w, isSigned, false, kb, cong);
}

export function rpConst(v: i64, width: i32, isSigned: bool): ReducedProduct {
  let w = width if width > 0 else 32;
  return new ReducedProduct(v, v, w, isSigned, false, kbConst(v as u64, w), congConst(v));
}

export function rpRange(lo: i64, hi: i64, width: i32, isSigned: bool): ReducedProduct {
  let w = width if width > 0 else 32;
  if (lo > hi) return rpBot(w, isSigned);
  let minW = widthMinI64(w, isSigned);
  let maxW = widthMaxI64(w, isSigned);
  let cl = lo if lo >= minW else minW;
  let ch = hi if hi <= maxW else maxW;
  if (cl > ch) return rpBot(w, isSigned);
  return rpReduce(new ReducedProduct(cl, ch, w, isSigned, false, kbTop(w), congTop()));
}

export function rpEquals(a: ReducedProduct, b: ReducedProduct): bool {
  if (a.isBot && b.isBot) return true;
  if (a.isBot || b.isBot) return false;
  return a.lo == b.lo && a.hi == b.hi && a.width == b.width &&
    a.isSigned == b.isSigned && kbEquals(a.kb, b.kb) && congEquals(a.cong, b.cong);
}

export function rpContains(a: ReducedProduct, v: i64): bool {
  if (a.isBot) return false;
  if (v < a.lo || v > a.hi) return false;
  if (!congContains(a.cong, v)) return false;
  let uv = v as u64;
  if ((uv & a.kb.zeros) != (0 as u64)) return false;
  if (((~uv) & a.kb.ones) != (0 as u64)) return false;
  return true;
}

export function rpJoin(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot) return b;
  if (b.isBot) return a;
  let w = a.width if a.width >= b.width else b.width;
  let lo = a.lo if a.lo < b.lo else b.lo;
  let hi = a.hi if a.hi > b.hi else b.hi;
  return rpReduce(new ReducedProduct(lo, hi, w, a.isSigned, false, kbJoin(a.kb, b.kb), congJoin(a.cong, b.cong)));
}

function widenLoThreshold(nextLo: i64, minW: i64): i64 {
  if (nextLo >= (0 as i64)) return 0 as i64;
  if (nextLo >= (-1 as i64)) return -1 as i64;
  if (nextLo >= (-128 as i64)) return -128 as i64;
  if (nextLo >= (-32768 as i64)) return -32768 as i64;
  if (nextLo >= (-2147483648 as i64)) return -2147483648 as i64;
  return minW;
}

function widenHiThreshold(nextHi: i64, maxW: i64): i64 {
  if (nextHi <= (0 as i64)) return 0 as i64;
  if (nextHi <= (1 as i64)) return 1 as i64;
  if (nextHi <= (127 as i64)) return 127 as i64;
  if (nextHi <= (255 as i64)) return 255 as i64;
  if (nextHi <= (32767 as i64)) return 32767 as i64;
  if (nextHi <= (65535 as i64)) return 65535 as i64;
  if (nextHi <= (2147483647 as i64)) return 2147483647 as i64;
  return maxW;
}

export function rpWiden(prev: ReducedProduct, next: ReducedProduct): ReducedProduct {
  if (prev.isBot) return next;
  if (next.isBot) return prev;
  let w = prev.width;
  let minW = widthMinI64(w, prev.isSigned);
  let maxW = widthMaxI64(w, prev.isSigned);
  let lo = prev.lo;
  if (next.lo < prev.lo) {
    let t = widenLoThreshold(next.lo, minW);
    lo = t if t >= minW else minW;
  }
  let hi = prev.hi;
  if (next.hi > prev.hi) {
    let t = widenHiThreshold(next.hi, maxW);
    hi = t if t <= maxW else maxW;
  }
  let kb = kbJoin(prev.kb, next.kb);
  let cong = congJoin(prev.cong, next.cong);
  return new ReducedProduct(lo, hi, w, prev.isSigned, false, kb, cong);
}

export function rpNarrow(prev: ReducedProduct, next: ReducedProduct): ReducedProduct {
  if (prev.isBot || next.isBot) return rpBot(prev.width, prev.isSigned);
  let w = prev.width;
  let minW = widthMinI64(w, prev.isSigned);
  let maxW = widthMaxI64(w, prev.isSigned);
  let lo = next.lo if prev.lo == minW else (prev.lo if prev.lo > next.lo else next.lo);
  let hi = next.hi if prev.hi == maxW else (prev.hi if prev.hi < next.hi else next.hi);
  if (lo > hi) return rpBot(w, prev.isSigned);
  return rpReduce(new ReducedProduct(lo, hi, w, prev.isSigned, false, kbMeet(prev.kb, next.kb), congMeet(prev.cong, next.cong)));
}

export function rpAdd(a: ReducedProduct, b: ReducedProduct, ovfMode: i32, noOvfOut: i32*): ReducedProduct {
  unsafe { noOvfOut[0] = 0; }
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  let minW = widthMinI64(w, a.isSigned);
  let maxW = widthMaxI64(w, a.isSigned);
  let kbRes = kbAdd(a.kb, b.kb);
  let congRes = congAdd(a.cong, b.cong);

  // Check overflow safely without i64 wrapping.
  let canSafeLo = (b.lo >= (0 as i64)) || (a.lo >= (-9223372036854775807 as i64) - b.lo);
  let canSafeHi = (b.hi <= (0 as i64)) || (a.hi <= (9223372036854775807 as i64) - b.hi);
  if (!canSafeLo || !canSafeHi) {
    if (ovfMode == OVF_WRAP) {
      return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
    }
    return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congRes));
  }
  let sLo = a.lo + b.lo;
  let sHi = a.hi + b.hi;
  let noOvf = sLo >= minW && sHi <= maxW;
  if (noOvf) {
    unsafe { noOvfOut[0] = 1; }
    return rpReduce(new ReducedProduct(sLo, sHi, w, a.isSigned, false, kbRes, congRes));
  }
  if (ovfMode == OVF_WRAP) {
    return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
  }
  let cl = sLo if sLo >= minW else minW;
  let ch = sHi if sHi <= maxW else maxW;
  return rpReduce(new ReducedProduct(cl, ch, w, a.isSigned, false, kbRes, congRes));
}

export function rpSub(a: ReducedProduct, b: ReducedProduct, ovfMode: i32, noOvfOut: i32*): ReducedProduct {
  unsafe { noOvfOut[0] = 0; }
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  let minW = widthMinI64(w, a.isSigned);
  let maxW = widthMaxI64(w, a.isSigned);
  let kbRes = kbSub(a.kb, b.kb);
  let congRes = congSub(a.cong, b.cong);

  let canSafeLo = (b.hi <= (0 as i64)) || (a.lo >= (-9223372036854775807 as i64) + b.hi);
  let canSafeHi = (b.lo >= (0 as i64)) || (a.hi <= (9223372036854775807 as i64) + b.lo);
  if (!canSafeLo || !canSafeHi) {
    if (ovfMode == OVF_WRAP) return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
    return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congRes));
  }
  let sLo = a.lo - b.hi;
  let sHi = a.hi - b.lo;
  let noOvf = sLo >= minW && sHi <= maxW;
  if (noOvf) {
    unsafe { noOvfOut[0] = 1; }
    return rpReduce(new ReducedProduct(sLo, sHi, w, a.isSigned, false, kbRes, congRes));
  }
  if (ovfMode == OVF_WRAP) {
    return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
  }
  let cl = sLo if sLo >= minW else minW;
  let ch = sHi if sHi <= maxW else maxW;
  return rpReduce(new ReducedProduct(cl, ch, w, a.isSigned, false, kbRes, congRes));
}

export function rpNeg(a: ReducedProduct, ovfMode: i32, noOvfOut: i32*): ReducedProduct {
  return rpSub(rpConst(0 as i64, a.width, a.isSigned), a, ovfMode, noOvfOut);
}

export function rpMeet(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width if a.width >= b.width else b.width;
  let lo = a.lo if a.lo > b.lo else b.lo;
  let hi = a.hi if a.hi < b.hi else b.hi;
  if (lo > hi) return rpBot(w, a.isSigned);
  return rpReduce(new ReducedProduct(lo, hi, w, a.isSigned, false, kbMeet(a.kb, b.kb), congMeet(a.cong, b.cong)));
}

export function rpIsSubsumed(a: ReducedProduct, b: ReducedProduct): bool {
  if (a.isBot) return true;
  if (b.isBot) return false;
  return a.lo >= b.lo && a.hi <= b.hi && kbIsSubsumed(a.kb, b.kb) && congIsSubsumed(a.cong, b.cong);
}

export function rpFromParts(lo: i64, hi: i64, width: i32, isSigned: bool, kb: KnownBits, cong: Congruence): ReducedProduct {
  return rpReduce(new ReducedProduct(lo, hi, width, isSigned, false, kb, cong));
}

export function rpZext(a: ReducedProduct, dstWidth: i32, dstSigned: bool): ReducedProduct {
  if (a.isBot) return rpBot(dstWidth, dstSigned);
  let dw = dstWidth if dstWidth > 0 else 32;
  let srcMask = kbWidthMask(a.width);
  let dstMask = kbWidthMask(dw);
  let upperZeros = dstMask & (~srcMask);
  let kb = kbMake((a.kb.zeros & srcMask) | upperZeros, a.kb.ones & srcMask, dw);
  let lo: i64 = a.lo if a.lo >= (0 as i64) else (0 as i64);
  let hi: i64 = a.hi if (a.lo >= (0 as i64) && a.hi <= (srcMask as i64)) else (srcMask as i64);
  let cong = a.cong if a.lo >= (0 as i64) else congTop();
  return rpReduce(new ReducedProduct(lo, hi, dw, dstSigned, false, kb, cong));
}

export function rpSext(a: ReducedProduct, dstWidth: i32, dstSigned: bool): ReducedProduct {
  if (a.isBot) return rpBot(dstWidth, dstSigned);
  let dw = dstWidth if dstWidth > 0 else 32;
  let srcMask = kbWidthMask(a.width);
  let dstMask = kbWidthMask(dw);
  let signBit = (1 as u64) << ((a.width - 1) as u64);
  let upperMask = dstMask & (~srcMask);
  let z = a.kb.zeros & srcMask;
  let o = a.kb.ones & srcMask;
  if ((a.kb.zeros & signBit) != (0 as u64)) z = z | upperMask;
  else if ((a.kb.ones & signBit) != (0 as u64)) o = o | upperMask;
  let kb = kbMake(z, o, dw);
  let minD = widthMinI64(dw, dstSigned);
  let maxD = widthMaxI64(dw, dstSigned);
  let lo = a.lo if a.lo >= minD else minD;
  let hi = a.hi if a.hi <= maxD else maxD;
  return rpReduce(new ReducedProduct(lo, hi, dw, dstSigned, false, kb, a.cong));
}

export function rpTrunc(a: ReducedProduct, dstWidth: i32, dstSigned: bool): ReducedProduct {
  if (a.isBot) return rpBot(dstWidth, dstSigned);
  let dw = dstWidth if dstWidth > 0 else 32;
  let dstMask = kbWidthMask(dw);
  let kb = kbMake(a.kb.zeros & dstMask, a.kb.ones & dstMask, dw);
  let minD = widthMinI64(dw, dstSigned);
  let maxD = widthMaxI64(dw, dstSigned);
  let fits = a.lo >= minD && a.hi <= maxD;
  let lo = a.lo if fits else minD;
  let hi = a.hi if fits else maxD;
  let cong = congTop();
  if (fits) {
    cong = a.cong;
  } else if (dw < 63) {
    let modulus = (1 as i64) << (dw as i64);
    let g = gcdI64(a.cong.stride, modulus);
    if (g > (1 as i64)) cong = congMake(g, modI64(a.cong.offset, g));
  }
  return rpReduce(new ReducedProduct(lo, hi, dw, dstSigned, false, kb, cong));
}

export function rpMul(a: ReducedProduct, b: ReducedProduct, ovfMode: i32, noOvfOut: i32*): ReducedProduct {
  unsafe { noOvfOut[0] = 0; }
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  let minW = widthMinI64(w, a.isSigned);
  let maxW = widthMaxI64(w, a.isSigned);
  let kbRes = kbMul(a.kb, b.kb);
  let congRes = congMul(a.cong, b.cong);

  // Conservative overflow guard using magnitude bounds.
  let maxAbsA = absI64(a.lo) if absI64(a.lo) > absI64(a.hi) else absI64(a.hi);
  let maxAbsB = absI64(b.lo) if absI64(b.lo) > absI64(b.hi) else absI64(b.hi);
  if (maxAbsA > (0 as i64) && maxAbsB > (9223372036854775807 as i64) / maxAbsA) {
    if (ovfMode == OVF_WRAP) return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
    return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congRes));
  }
  let p1 = a.lo * b.lo;
  let p2 = a.lo * b.hi;
  let p3 = a.hi * b.lo;
  let p4 = a.hi * b.hi;
  let sLo = p1;
  if (p2 < sLo) sLo = p2;
  if (p3 < sLo) sLo = p3;
  if (p4 < sLo) sLo = p4;
  let sHi = p1;
  if (p2 > sHi) sHi = p2;
  if (p3 > sHi) sHi = p3;
  if (p4 > sHi) sHi = p4;
  if (sLo >= minW && sHi <= maxW) {
    unsafe { noOvfOut[0] = 1; }
    return rpReduce(new ReducedProduct(sLo, sHi, w, a.isSigned, false, kbRes, congRes));
  }
  if (ovfMode == OVF_WRAP) return rpReduce(new ReducedProduct(minW, maxW, w, a.isSigned, false, kbRes, congTop()));
  let cl = sLo if sLo >= minW else minW;
  let ch = sHi if sHi <= maxW else maxW;
  return rpReduce(new ReducedProduct(cl, ch, w, a.isSigned, false, kbRes, congRes));
}

function isPow2PositiveI64(x: i64): i32 {
  if (x <= (0 as i64)) return -1;
  if ((x & (x - (1 as i64))) != (0 as i64)) return -1;
  return trailingZerosU64(x as u64, 63);
}

export function rpDiv(a: ReducedProduct, b: ReducedProduct, isSigned: bool, noTrapOut: i32*): ReducedProduct {
  unsafe { noTrapOut[0] = 0; }
  if (a.isBot || b.isBot) return rpBot(a.width, isSigned);
  let w = a.width;
  let minW = widthMinI64(w, isSigned);
  let maxW = widthMaxI64(w, isSigned);
  let zeroPoss = rpContains(b, 0 as i64);
  let ovfPoss = isSigned && rpContains(a, minW) && rpContains(b, -1 as i64);
  if (!zeroPoss && !ovfPoss) {
    unsafe { noTrapOut[0] = 1; }
    if (b.lo > (0 as i64) || b.hi < (0 as i64)) {
      let q1 = a.lo / b.lo;
      let q2 = a.lo / b.hi;
      let q3 = a.hi / b.lo;
      let q4 = a.hi / b.hi;
      let sLo = q1;
      if (q2 < sLo) sLo = q2;
      if (q3 < sLo) sLo = q3;
      if (q4 < sLo) sLo = q4;
      let sHi = q1;
      if (q2 > sHi) sHi = q2;
      if (q3 > sHi) sHi = q3;
      if (q4 > sHi) sHi = q4;
      let kbRes = kbTop(w);
      let cRes = congTop();
      if (b.lo == b.hi && a.lo >= (0 as i64)) {
        let p2 = isPow2PositiveI64(b.lo);
        if (p2 >= 0) {
          kbRes = kbLshrConst(a.kb, p2);
        }
        // Exact division congruence: if b divides both stride and offset, stride /= b, offset /= b
        if (a.cong.stride > (1 as i64) && (a.cong.stride % b.lo == (0 as i64)) && (a.cong.offset % b.lo == (0 as i64))) {
          cRes = congMake(a.cong.stride / b.lo, a.cong.offset / b.lo);
        }
      }
      return rpReduce(new ReducedProduct(sLo, sHi, w, isSigned, false, kbRes, cRes));
    }
  }
  return rpTop(w, isSigned);
}

export function rpRem(a: ReducedProduct, b: ReducedProduct, isSigned: bool, noTrapOut: i32*): ReducedProduct {
  unsafe { noTrapOut[0] = 0; }
  if (a.isBot || b.isBot) return rpBot(a.width, isSigned);
  let w = a.width;
  let minW = widthMinI64(w, isSigned);
  let zeroPoss = rpContains(b, 0 as i64);
  let ovfPoss = isSigned && rpContains(a, minW) && rpContains(b, -1 as i64);
  if (!zeroPoss && !ovfPoss) {
    unsafe { noTrapOut[0] = 1; }
    if (b.lo == b.hi && b.lo != (0 as i64)) {
      let m = absI64(b.lo);
      let cRes = congRemConst(a.cong, m);
      if (a.lo >= (0 as i64)) {
        let p2 = isPow2PositiveI64(m);
        let kbRes = kbAnd(a.kb, kbConst((m - (1 as i64)) as u64, w)) if p2 >= 0 else kbTop(w);
        return rpReduce(new ReducedProduct(0 as i64, m - (1 as i64), w, isSigned, false, kbRes, cRes));
      }
      if (isSigned) {
        return rpReduce(new ReducedProduct(-(m - (1 as i64)), m - (1 as i64), w, isSigned, false, kbTop(w), cRes));
      }
    }
  }
  return rpTop(w, isSigned);
}

export function rpAnd(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  let lo = widthMinI64(w, a.isSigned);
  let hi = widthMaxI64(w, a.isSigned);
  if (a.lo >= (0 as i64) && b.lo >= (0 as i64)) {
    lo = 0 as i64;
    let mn = a.hi if a.hi < b.hi else b.hi;
    if (mn < hi) hi = mn;
  }
  return rpReduce(new ReducedProduct(lo, hi, w, a.isSigned, false, kbAnd(a.kb, b.kb), congTop()));
}

export function rpOr(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  let lo = widthMinI64(w, a.isSigned);
  let hi = widthMaxI64(w, a.isSigned);
  if (a.lo >= (0 as i64) && b.lo >= (0 as i64)) {
    let mx = a.lo if a.lo > b.lo else b.lo;
    if (mx > lo) lo = mx;
  }
  return rpReduce(new ReducedProduct(lo, hi, w, a.isSigned, false, kbOr(a.kb, b.kb), congTop()));
}

export function rpXor(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  let w = a.width;
  return rpReduce(new ReducedProduct(widthMinI64(w, a.isSigned), widthMaxI64(w, a.isSigned), w, a.isSigned, false, kbXor(a.kb, b.kb), congTop()));
}

export function rpNot(a: ReducedProduct): ReducedProduct {
  if (a.isBot) return a;
  let w = a.width;
  return rpReduce(new ReducedProduct(widthMinI64(w, a.isSigned), widthMaxI64(w, a.isSigned), w, a.isSigned, false, kbNot(a.kb), congTop()));
}

export function rpShl(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  if (b.lo == b.hi && b.lo >= (0 as i64) && b.lo < (a.width as i64)) {
    let sh = b.lo as i32;
    let w = a.width;
    return rpReduce(new ReducedProduct(widthMinI64(w, a.isSigned), widthMaxI64(w, a.isSigned), w, a.isSigned, false, kbShlConst(a.kb, sh), congShlConst(a.cong, sh)));
  }
  return rpTop(a.width, a.isSigned);
}

export function rpLshr(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  if (b.lo == b.hi && b.lo >= (0 as i64) && b.lo < (a.width as i64)) {
    let sh = b.lo as i32;
    let w = a.width;
    return rpReduce(new ReducedProduct(widthMinI64(w, a.isSigned), widthMaxI64(w, a.isSigned), w, a.isSigned, false, kbLshrConst(a.kb, sh), congTop()));
  }
  return rpTop(a.width, a.isSigned);
}

export function rpAshr(a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(a.width, a.isSigned);
  if (b.lo == b.hi && b.lo >= (0 as i64) && b.lo < (a.width as i64)) {
    let sh = b.lo as i32;
    let w = a.width;
    return rpReduce(new ReducedProduct(widthMinI64(w, a.isSigned), widthMaxI64(w, a.isSigned), w, a.isSigned, false, kbAshrConst(a.kb, sh), congTop()));
  }
  return rpTop(a.width, a.isSigned);
}

function flipMirCc(cc: i32): i32 {
  switch (cc) {
    case MIR_CC_EQ: return MIR_CC_NE;
    case MIR_CC_NE: return MIR_CC_EQ;
    case MIR_CC_SLT: return MIR_CC_SGE;
    case MIR_CC_SLE: return MIR_CC_SGT;
    case MIR_CC_SGT: return MIR_CC_SLE;
    case MIR_CC_SGE: return MIR_CC_SLT;
    case MIR_CC_ULT: return MIR_CC_UGE;
    case MIR_CC_ULE: return MIR_CC_UGT;
    case MIR_CC_UGT: return MIR_CC_ULE;
    case MIR_CC_UGE: return MIR_CC_ULT;
    default: return -1;
  }
}

export function rpEvalCmp(cc: i32, a: ReducedProduct, b: ReducedProduct): ReducedProduct {
  if (a.isBot || b.isBot) return rpBot(1, false);
  switch (cc) {
    case MIR_CC_EQ: {
      if (a.lo == a.hi && b.lo == b.hi && a.lo == b.lo) return rpConst(1 as i64, 1, false);
      if (a.hi < b.lo || b.hi < a.lo) return rpConst(0 as i64, 1, false);
      let m = congMeet(a.cong, b.cong);
      if (m.isBot) return rpConst(0 as i64, 1, false);
      if (kbMeet(a.kb, b.kb).isBot) return rpConst(0 as i64, 1, false);
      break;
    }
    case MIR_CC_NE: {
      if (a.lo == a.hi && b.lo == b.hi && a.lo == b.lo) return rpConst(0 as i64, 1, false);
      if (a.hi < b.lo || b.hi < a.lo) return rpConst(1 as i64, 1, false);
      if (congMeet(a.cong, b.cong).isBot) return rpConst(1 as i64, 1, false);
      if (kbMeet(a.kb, b.kb).isBot) return rpConst(1 as i64, 1, false);
      break;
    }
    case MIR_CC_SLT:
    case MIR_CC_ULT: {
      if (a.hi < b.lo) return rpConst(1 as i64, 1, false);
      if (a.lo >= b.hi) return rpConst(0 as i64, 1, false);
      break;
    }
    case MIR_CC_SLE:
    case MIR_CC_ULE: {
      if (a.hi <= b.lo) return rpConst(1 as i64, 1, false);
      if (a.lo > b.hi) return rpConst(0 as i64, 1, false);
      break;
    }
    case MIR_CC_SGT:
    case MIR_CC_UGT: {
      if (a.lo > b.hi) return rpConst(1 as i64, 1, false);
      if (a.hi <= b.lo) return rpConst(0 as i64, 1, false);
      break;
    }
    case MIR_CC_SGE:
    case MIR_CC_UGE: {
      if (a.lo >= b.hi) return rpConst(1 as i64, 1, false);
      if (a.hi < b.lo) return rpConst(0 as i64, 1, false);
      break;
    }
    default: break;
  }
  return rpRange(0 as i64, 1 as i64, 1, false);
}

export function rpRefineCmp(ccIn: i32, a: ReducedProduct, b: ReducedProduct, isTrueBranch: bool): RpCmpRefined {
  let cc = ccIn if isTrueBranch else flipMirCc(ccIn);
  if (a.isBot || b.isBot) return new RpCmpRefined(a, b);
  let aLo = a.lo;
  let aHi = a.hi;
  let bLo = b.lo;
  let bHi = b.hi;
  let aCong = a.cong;
  let bCong = b.cong;
  let aKb = a.kb;
  let bKb = b.kb;

  switch (cc) {
    case MIR_CC_EQ: {
      if (bLo > aLo) aLo = bLo;
      if (bHi < aHi) aHi = bHi;
      if (aLo > bLo) bLo = aLo;
      if (aHi < bHi) bHi = aHi;
      aCong = congMeet(aCong, bCong);
      bCong = aCong;
      aKb = kbMeet(aKb, bKb);
      bKb = aKb;
      break;
    }
    case MIR_CC_NE: {
      if (bLo == bHi) {
        if (aLo == bLo) aLo += 1 as i64;
        if (aHi == bHi) aHi -= 1 as i64;
      }
      if (aLo == aHi) {
        if (bLo == aLo) bLo += 1 as i64;
        if (bHi == aHi) bHi -= 1 as i64;
      }
      break;
    }
    case MIR_CC_SLT:
    case MIR_CC_ULT: {
      if (bHi - (1 as i64) < aHi) aHi = bHi - (1 as i64);
      if (aLo + (1 as i64) > bLo) bLo = aLo + (1 as i64);
      break;
    }
    case MIR_CC_SLE:
    case MIR_CC_ULE: {
      if (bHi < aHi) aHi = bHi;
      if (aLo > bLo) bLo = aLo;
      break;
    }
    case MIR_CC_SGT:
    case MIR_CC_UGT: {
      if (bLo + (1 as i64) > aLo) aLo = bLo + (1 as i64);
      if (aHi - (1 as i64) < bHi) bHi = aHi - (1 as i64);
      break;
    }
    case MIR_CC_SGE:
    case MIR_CC_UGE: {
      if (bLo > aLo) aLo = bLo;
      if (aHi < bHi) bHi = aHi;
      break;
    }
    default: break;
  }

  let ra = rpReduce(new ReducedProduct(aLo, aHi, a.width, a.isSigned, false, aKb, aCong));
  let rb = rpReduce(new ReducedProduct(bLo, bHi, b.width, b.isSigned, false, bKb, bCong));
  return new RpCmpRefined(ra, rb);
}
