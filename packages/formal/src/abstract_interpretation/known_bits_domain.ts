// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Known-Bits & Modular Congruence Abstract Domain.
 *
 * Combines bit-level tristate abstraction (`knownZero`, `knownOne`, `width`)
 * with Granger's modular congruence domain (`x ≡ remainder (mod modulus)`),
 * bidirectional reduced-product narrowing with `NumericalInterval`, and
 * bitmask/alignment refinement for C/Rust/HDL integer & pointer analysis.
 */

import type { AbstractDomain } from "@modelscript/runtime";
import { NumericalInterval } from "@modelscript/runtime";

export interface CongruenceConstraint {
  readonly modulus: bigint;
  readonly remainder: bigint;
}

function maskForWidth(width: number): bigint {
  return (1n << BigInt(width)) - 1n;
}

function absBig(n: bigint): bigint {
  return n < 0n ? -n : n;
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = absBig(a);
  let y = absBig(b);
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x;
}

function modBig(a: bigint, m: bigint): bigint {
  const r = a % m;
  return r < 0n ? r + m : r;
}

/**
 * Extended Euclidean algorithm returning [g, u, v] such that a*u + b*v = g = gcd(a, b).
 */
function egcdBig(a: bigint, b: bigint): [bigint, bigint, bigint] {
  let oldR = a;
  let r = b;
  let oldS = 1n;
  let s = 0n;
  let oldT = 0n;
  let t = 1n;
  while (r !== 0n) {
    const q = oldR / r;
    const nextR = oldR - q * r;
    oldR = r;
    r = nextR;
    const nextS = oldS - q * s;
    oldS = s;
    s = nextS;
    const nextT = oldT - q * t;
    oldT = t;
    t = nextT;
  }
  if (oldR < 0n) {
    return [-oldR, -oldS, -oldT];
  }
  return [oldR, oldS, oldT];
}

function countTrailingKnownBits(knownZero: bigint, knownOne: bigint, width: number): number {
  const known = knownZero | knownOne;
  let k = 0;
  while (k < width && ((known >> BigInt(k)) & 1n) === 1n) {
    k++;
  }
  return k;
}

function countTrailingZerosBig(n: bigint, maxBits: number): number {
  if (n === 0n) return maxBits;
  let k = 0;
  let v = n;
  while (k < maxBits && (v & 1n) === 0n) {
    v >>= 1n;
    k++;
  }
  return k;
}

function meetCongruences(r1: bigint, m1: bigint, r2: bigint, m2: bigint): CongruenceConstraint | null {
  if (m1 === 0n && m2 === 0n) {
    return r1 === r2 ? { modulus: 0n, remainder: r1 } : null;
  }
  if (m1 === 0n) {
    return modBig(r1 - r2, m2) === 0n ? { modulus: 0n, remainder: r1 } : null;
  }
  if (m2 === 0n) {
    return modBig(r2 - r1, m1) === 0n ? { modulus: 0n, remainder: r2 } : null;
  }
  const [g, u] = egcdBig(m1, m2);
  const diff = r2 - r1;
  if (modBig(diff, g) !== 0n) {
    return null;
  }
  const lcm = (m1 / g) * m2;
  const k = (diff / g) * u;
  const x = modBig(r1 + m1 * k, lcm);
  return { modulus: lcm, remainder: x };
}

function joinCongruences(r1: bigint, m1: bigint, r2: bigint, m2: bigint): CongruenceConstraint {
  const m = gcdBig(gcdBig(m1, m2), absBig(r1 - r2));
  if (m === 0n) {
    return { modulus: 0n, remainder: r1 };
  }
  return { modulus: m, remainder: modBig(r1, m) };
}

function minMatchingBits(lower: bigint, knownZero: bigint, knownOne: bigint, width: number): bigint | null {
  const mask = maskForWidth(width);
  const known = (knownZero | knownOne) & mask;
  const fixedVal = knownOne & mask;

  // Scan from MSB to LSB to check if `lower` is compatible or needs bumping.
  for (let i = width - 1; i >= 0; i--) {
    const bit = 1n << BigInt(i);
    const lBit = (lower & bit) !== 0n;
    const isKnown = (known & bit) !== 0n;
    if (!isKnown) continue;
    const reqBit = (fixedVal & bit) !== 0n;
    if (lBit === reqBit) continue;

    if (!lBit && reqBit) {
      // Setting bit `i` to 1 makes the value > lower; fill bits < i with smallest valid bits (knownOne).
      const highMask = mask ^ ((bit << 1n) - 1n);
      const lowMask = bit - 1n;
      return (lower & highMask) | bit | (fixedVal & lowMask);
    }

    // lBit && !reqBit: bit `i` must drop from 1 to 0, so bump the lowest unknown bit j > i that is 0 in `lower`.
    let bump = -1;
    for (let j = i + 1; j < width; j++) {
      const jBit = 1n << BigInt(j);
      if ((known & jBit) === 0n && (lower & jBit) === 0n) {
        bump = j;
        break;
      }
    }
    if (bump === -1) return null;
    const bumpBit = 1n << BigInt(bump);
    const highMask = mask ^ ((bumpBit << 1n) - 1n);
    const lowMask = bumpBit - 1n;
    return (lower & highMask) | bumpBit | (fixedVal & lowMask);
  }

  return lower;
}

function maxMatchingBits(upper: bigint, knownZero: bigint, knownOne: bigint, width: number): bigint | null {
  const mask = maskForWidth(width);
  const known = (knownZero | knownOne) & mask;
  const fixedVal = knownOne & mask;
  const maxPattern = ~knownZero & mask;

  for (let i = width - 1; i >= 0; i--) {
    const bit = 1n << BigInt(i);
    const uBit = (upper & bit) !== 0n;
    const isKnown = (known & bit) !== 0n;
    if (!isKnown) continue;
    const reqBit = (fixedVal & bit) !== 0n;
    if (uBit === reqBit) continue;

    if (uBit && !reqBit) {
      // Dropping bit `i` from 1 to 0 makes the value < upper; fill bits < i with largest valid bits.
      const highMask = mask ^ ((bit << 1n) - 1n);
      const lowMask = bit - 1n;
      return (upper & highMask) | (maxPattern & lowMask);
    }

    // !uBit && reqBit: bit `i` must rise from 0 to 1, so drop the lowest unknown bit j > i that is 1 in `upper`.
    let drop = -1;
    for (let j = i + 1; j < width; j++) {
      const jBit = 1n << BigInt(j);
      if ((known & jBit) === 0n && (upper & jBit) !== 0n) {
        drop = j;
        break;
      }
    }
    if (drop === -1) return null;
    const dropBit = 1n << BigInt(drop);
    const highMask = mask ^ ((dropBit << 1n) - 1n);
    const lowMask = dropBit - 1n;
    return (upper & highMask) | (maxPattern & lowMask);
  }

  return upper;
}

function highestSetBitIndex(n: bigint, width: number): number {
  for (let i = width - 1; i >= 0; i--) {
    if (((n >> BigInt(i)) & 1n) !== 0n) {
      return i;
    }
  }
  return -1;
}

/**
 * Single abstract value combining bit-level known-0 / known-1 bitmasks with
 * modular congruence `(modulus, remainder)` over a fixed bit-width.
 */
export class KnownBitsValue {
  public readonly knownZero: bigint;
  public readonly knownOne: bigint;
  public readonly width: number;
  public readonly congruence?: CongruenceConstraint | undefined;

  private constructor(
    knownZero: bigint,
    knownOne: bigint,
    width: number,
    congruence?: CongruenceConstraint | undefined,
  ) {
    this.knownZero = knownZero;
    this.knownOne = knownOne;
    this.width = width;
    if (congruence !== undefined) {
      this.congruence = congruence;
    }
  }

  private static validateWidth(width: number): void {
    if (!Number.isInteger(width) || width < 1) {
      throw new RangeError(`KnownBitsValue width must be a positive integer, got ${width}`);
    }
  }

  /**
   * Canonical constructor that performs bidirectional reduction between
   * known-bits and congruence, collapsing inconsistent states to bottom.
   */
  static fromBits(
    knownZero: bigint,
    knownOne: bigint,
    width: number = 64,
    congruence?: CongruenceConstraint,
  ): KnownBitsValue {
    KnownBitsValue.validateWidth(width);
    const mask = maskForWidth(width);
    let kz = knownZero & mask;
    let ko = knownOne & mask;

    if ((kz & ko) !== 0n) {
      return KnownBitsValue.bottom(width);
    }

    let congMod = 1n;
    let congRem = 0n;

    if (congruence !== undefined) {
      const m = absBig(congruence.modulus);
      if (m === 0n) {
        const val = congruence.remainder & mask;
        // Constant congruence fixes all `width` bits
        kz |= ~val & mask;
        ko |= val;
        if ((kz & ko) !== 0n) {
          return KnownBitsValue.bottom(width);
        }
        congMod = 0n;
        congRem = val;
      } else if (m > 1n) {
        congMod = m;
        congRem = modBig(congruence.remainder, m);
        // Congruence mod 2^k * odd fixes the lowest k bits
        const pow2Bits = countTrailingZerosBig(m, width);
        if (pow2Bits > 0) {
          const lowMask = maskForWidth(pow2Bits);
          const lowBits = congRem & lowMask;
          kz |= ~lowBits & lowMask;
          ko |= lowBits;
          if ((kz & ko) !== 0n) {
            return KnownBitsValue.bottom(width);
          }
        }
      }
    }

    // Known trailing bits induce a power-of-2 congruence
    const trailing = countTrailingKnownBits(kz, ko, width);
    if (trailing === width && congMod !== 0n) {
      const exactVal = ko & mask;
      if (congMod > 1n && modBig(exactVal - congRem, congMod) !== 0n) {
        return KnownBitsValue.bottom(width);
      }
      congMod = 0n;
      congRem = exactVal;
    } else if (trailing > 0 && congMod !== 0n) {
      const pow2Mod = 1n << BigInt(trailing);
      const pow2Rem = ko & (pow2Mod - 1n);
      const met = meetCongruences(congRem, congMod, pow2Rem, pow2Mod);
      if (met === null) {
        return KnownBitsValue.bottom(width);
      }
      congMod = met.modulus;
      congRem = met.remainder;
    }

    const normalizedCong: CongruenceConstraint | undefined =
      congMod === 1n ? undefined : { modulus: congMod, remainder: congRem };

    return new KnownBitsValue(kz, ko, width, normalizedCong);
  }

  static top(width: number = 64): KnownBitsValue {
    KnownBitsValue.validateWidth(width);
    return new KnownBitsValue(0n, 0n, width, undefined);
  }

  static bottom(width: number = 64): KnownBitsValue {
    KnownBitsValue.validateWidth(width);
    const mask = maskForWidth(width);
    return new KnownBitsValue(mask, mask, width, undefined);
  }

  static const(value: bigint | number, width: number = 64): KnownBitsValue {
    KnownBitsValue.validateWidth(width);
    const mask = maskForWidth(width);
    const v = BigInt(value) & mask;
    return new KnownBitsValue(~v & mask, v, width, { modulus: 0n, remainder: v });
  }

  static fromCongruence(modulus: bigint, remainder: bigint, width: number = 64): KnownBitsValue {
    return KnownBitsValue.fromBits(0n, 0n, width, { modulus, remainder });
  }

  private effectiveCongruence(): CongruenceConstraint {
    return this.congruence ?? { modulus: 1n, remainder: 0n };
  }

  private alignWidth(other: KnownBitsValue): [KnownBitsValue, KnownBitsValue] {
    if (this.width === other.width) {
      return [this, other];
    }
    const w = Math.max(this.width, other.width);
    return [this.zeroExtend(w), other.zeroExtend(w)];
  }

  zeroExtend(targetWidth: number): KnownBitsValue {
    KnownBitsValue.validateWidth(targetWidth);
    if (targetWidth === this.width) return this;
    if (this.isBottom()) return KnownBitsValue.bottom(targetWidth);
    if (targetWidth < this.width) {
      return KnownBitsValue.fromBits(this.knownZero, this.knownOne, targetWidth, this.congruence);
    }
    const extraMask = maskForWidth(targetWidth) ^ maskForWidth(this.width);
    return KnownBitsValue.fromBits(this.knownZero | extraMask, this.knownOne, targetWidth, this.congruence);
  }

  isBottom(): boolean {
    return (this.knownZero & this.knownOne) !== 0n;
  }

  isTop(): boolean {
    return !this.isBottom() && this.knownZero === 0n && this.knownOne === 0n && this.congruence === undefined;
  }

  isConstant(): boolean {
    if (this.isBottom()) return false;
    const mask = maskForWidth(this.width);
    return ((this.knownZero | this.knownOne) & mask) === mask;
  }

  constantValue(): bigint | undefined {
    if (!this.isConstant()) return undefined;
    return this.knownOne & maskForWidth(this.width);
  }

  equals(other: KnownBitsValue): boolean {
    if (this.width !== other.width) return false;
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() !== other.isBottom()) return false;
    if (this.knownZero !== other.knownZero || this.knownOne !== other.knownOne) return false;
    const c1 = this.effectiveCongruence();
    const c2 = other.effectiveCongruence();
    return c1.modulus === c2.modulus && c1.remainder === c2.remainder;
  }

  isLeq(other: KnownBitsValue): boolean {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    const [a, b] = this.alignWidth(other);
    if ((b.knownZero & a.knownZero) !== b.knownZero) return false;
    if ((b.knownOne & a.knownOne) !== b.knownOne) return false;

    const c1 = a.effectiveCongruence();
    const c2 = b.effectiveCongruence();
    if (c2.modulus === 0n) {
      return c1.modulus === 0n && c1.remainder === c2.remainder;
    }
    return modBig(c1.modulus, c2.modulus) === 0n && modBig(c1.remainder - c2.remainder, c2.modulus) === 0n;
  }

  join(other: KnownBitsValue): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom()) return other.zeroExtend(w);
    if (other.isBottom()) return this.zeroExtend(w);
    const [a, b] = this.alignWidth(other);
    const c1 = a.effectiveCongruence();
    const c2 = b.effectiveCongruence();
    const joinedCong = joinCongruences(c1.remainder, c1.modulus, c2.remainder, c2.modulus);
    return KnownBitsValue.fromBits(a.knownZero & b.knownZero, a.knownOne & b.knownOne, w, joinedCong);
  }

  meet(other: KnownBitsValue): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom() || other.isBottom()) return KnownBitsValue.bottom(w);
    const [a, b] = this.alignWidth(other);
    const kz = a.knownZero | b.knownZero;
    const ko = a.knownOne | b.knownOne;
    if ((kz & ko) !== 0n) return KnownBitsValue.bottom(w);

    const c1 = a.effectiveCongruence();
    const c2 = b.effectiveCongruence();
    const metCong = meetCongruences(c1.remainder, c1.modulus, c2.remainder, c2.modulus);
    if (metCong === null) return KnownBitsValue.bottom(w);
    return KnownBitsValue.fromBits(kz, ko, w, metCong);
  }

  widen(other: KnownBitsValue, _thresholds?: number[]): KnownBitsValue {
    // Finite-width bitvectors + descending congruence divisor chains have finite height.
    return this.join(other);
  }

  narrow(other: KnownBitsValue): KnownBitsValue {
    return this.meet(other);
  }

  // ---------------------------------------------------------------------------
  // Exact Abstract Bitwise & Arithmetic Transfer Functions
  // ---------------------------------------------------------------------------

  not(): KnownBitsValue {
    if (this.isBottom()) return this;
    const mask = maskForWidth(this.width);
    const c = this.effectiveCongruence();
    const nextCong: CongruenceConstraint =
      c.modulus === 0n
        ? { modulus: 0n, remainder: (mask - c.remainder) & mask }
        : { modulus: c.modulus, remainder: modBig(mask - c.remainder, c.modulus) };
    return KnownBitsValue.fromBits(this.knownOne & mask, this.knownZero & mask, this.width, nextCong);
  }

  and(other: KnownBitsValue): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom() || other.isBottom()) return KnownBitsValue.bottom(w);
    const [a, b] = this.alignWidth(other);
    const mask = maskForWidth(w);
    const kz = (a.knownZero | b.knownZero) & mask;
    const ko = a.knownOne & b.knownOne & mask;
    return KnownBitsValue.fromBits(kz, ko, w);
  }

  or(other: KnownBitsValue): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom() || other.isBottom()) return KnownBitsValue.bottom(w);
    const [a, b] = this.alignWidth(other);
    const mask = maskForWidth(w);
    const kz = a.knownZero & b.knownZero & mask;
    const ko = (a.knownOne | b.knownOne) & mask;
    return KnownBitsValue.fromBits(kz, ko, w);
  }

  xor(other: KnownBitsValue): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom() || other.isBottom()) return KnownBitsValue.bottom(w);
    const [a, b] = this.alignWidth(other);
    const mask = maskForWidth(w);
    const kz = ((a.knownZero & b.knownZero) | (a.knownOne & b.knownOne)) & mask;
    const ko = ((a.knownZero & b.knownOne) | (a.knownOne & b.knownZero)) & mask;
    return KnownBitsValue.fromBits(kz, ko, w);
  }

  private shlByConst(shiftAmount: number): KnownBitsValue {
    if (this.isBottom()) return this;
    if (shiftAmount < 0) return KnownBitsValue.top(this.width);
    if (shiftAmount >= this.width) return KnownBitsValue.const(0n, this.width);
    if (shiftAmount === 0) return this;

    const s = BigInt(shiftAmount);
    const mask = maskForWidth(this.width);
    const lowZeroMask = (1n << s) - 1n;
    const kz = ((this.knownZero << s) | lowZeroMask) & mask;
    const ko = (this.knownOne << s) & mask;

    const maxUnsigned = ~this.knownZero & mask;
    const limit = 1n << BigInt(this.width - shiftAmount);
    const c = this.effectiveCongruence();
    let nextCong: CongruenceConstraint | undefined;
    if (maxUnsigned < limit) {
      nextCong =
        c.modulus === 0n
          ? { modulus: 0n, remainder: c.remainder << s }
          : { modulus: c.modulus << s, remainder: c.remainder << s };
    } else if (c.modulus !== 1n) {
      const mShifted = c.modulus === 0n ? 1n << BigInt(this.width) : gcdBig(c.modulus << s, 1n << BigInt(this.width));
      nextCong = { modulus: mShifted, remainder: modBig(c.remainder << s, mShifted) };
    }

    return KnownBitsValue.fromBits(kz, ko, this.width, nextCong);
  }

  shl(shift: KnownBitsValue | number | bigint): KnownBitsValue {
    if (this.isBottom()) return this;
    if (typeof shift === "number" || typeof shift === "bigint") {
      return this.shlByConst(Number(shift));
    }
    if (shift.isBottom()) return KnownBitsValue.bottom(this.width);

    const exact = shift.constantValue();
    if (exact !== undefined) {
      return exact >= BigInt(this.width) ? KnownBitsValue.const(0n, this.width) : this.shlByConst(Number(exact));
    }

    const maskS = maskForWidth(shift.width);
    const lo = shift.knownOne;
    const hi = ~shift.knownZero & maskS;

    let acc = KnownBitsValue.bottom(this.width);
    const maxS = hi < BigInt(this.width) ? Number(hi) : this.width - 1;
    const minS = Number(lo);
    for (let s = minS; s <= maxS; s++) {
      if (shift.canEqualConst(BigInt(s))) {
        acc = acc.join(this.shlByConst(s));
      }
    }
    if (hi >= BigInt(this.width)) {
      acc = acc.join(KnownBitsValue.const(0n, this.width));
    }
    return acc.isBottom() ? KnownBitsValue.top(this.width) : acc;
  }

  private shrByConst(shiftAmount: number, arithmetic: boolean): KnownBitsValue {
    if (this.isBottom()) return this;
    if (shiftAmount < 0) return KnownBitsValue.top(this.width);
    if (shiftAmount === 0) return this;

    const mask = maskForWidth(this.width);
    if (!arithmetic) {
      if (shiftAmount >= this.width) return KnownBitsValue.const(0n, this.width);
      const s = BigInt(shiftAmount);
      const keptBits = BigInt(this.width - shiftAmount);
      const highZeroMask = mask ^ ((1n << keptBits) - 1n);
      const kz = ((this.knownZero >> s) | highZeroMask) & mask;
      const ko = (this.knownOne >> s) & mask;
      return KnownBitsValue.fromBits(kz, ko, this.width);
    }

    // Arithmetic right shift (preserves sign bit in high bits)
    const eff = shiftAmount >= this.width ? this.width - 1 : shiftAmount;
    const s = BigInt(eff);
    const signMask = 1n << BigInt(this.width - 1);
    const signZero = (this.knownZero & signMask) !== 0n;
    const signOne = (this.knownOne & signMask) !== 0n;
    const keptBits = BigInt(this.width - eff);
    const highMask = mask ^ ((1n << keptBits) - 1n);

    let kz = (this.knownZero >> s) & mask;
    let ko = (this.knownOne >> s) & mask;
    if (signZero) {
      kz |= highMask;
    } else if (signOne) {
      ko |= highMask;
    }
    return KnownBitsValue.fromBits(kz, ko, this.width);
  }

  lshr(shift: KnownBitsValue | number | bigint): KnownBitsValue {
    return this.shr(shift, false);
  }

  ashr(shift: KnownBitsValue | number | bigint): KnownBitsValue {
    return this.shr(shift, true);
  }

  shr(shift: KnownBitsValue | number | bigint, arithmetic: boolean = false): KnownBitsValue {
    if (this.isBottom()) return this;
    if (typeof shift === "number" || typeof shift === "bigint") {
      return this.shrByConst(Number(shift), arithmetic);
    }
    if (shift.isBottom()) return KnownBitsValue.bottom(this.width);

    const exact = shift.constantValue();
    if (exact !== undefined) {
      const capped = exact >= BigInt(this.width) ? this.width : Number(exact);
      return this.shrByConst(capped, arithmetic);
    }

    const maskS = maskForWidth(shift.width);
    const lo = shift.knownOne;
    const hi = ~shift.knownZero & maskS;

    let acc = KnownBitsValue.bottom(this.width);
    const maxS = hi < BigInt(this.width) ? Number(hi) : this.width - 1;
    const minS = Number(lo);
    for (let s = minS; s <= maxS; s++) {
      if (shift.canEqualConst(BigInt(s))) {
        acc = acc.join(this.shrByConst(s, arithmetic));
      }
    }
    if (hi >= BigInt(this.width)) {
      acc = acc.join(this.shrByConst(this.width, arithmetic));
    }
    return acc.isBottom() ? KnownBitsValue.top(this.width) : acc;
  }

  private addSubCore(other: KnownBitsValue, isSub: boolean): KnownBitsValue {
    const w = Math.max(this.width, other.width);
    if (this.isBottom() || other.isBottom()) return KnownBitsValue.bottom(w);
    const [a, b] = this.alignWidth(other);
    const mask = maskForWidth(w);

    const aMin = a.knownOne & mask;
    const aMax = ~a.knownZero & mask;
    const bMin = (isSub ? b.knownZero : b.knownOne) & mask;
    const bMax = (isSub ? ~b.knownOne : ~b.knownZero) & mask;
    const carryIn = isSub ? 1n : 0n;

    const sumMin = aMin + bMin + carryIn;
    const sumMax = aMax + bMax + carryIn;
    const carryMin = sumMin ^ aMin ^ bMin;
    const carryMax = sumMax ^ aMax ^ bMax;

    const knownCarry = ~(carryMin ^ carryMax) & mask;
    const aKnown = (a.knownZero | a.knownOne) & mask;
    const bKnown = (b.knownZero | b.knownOne) & mask;
    const sumKnown = aKnown & bKnown & knownCarry;

    const kz = ~sumMin & mask & sumKnown;
    const ko = sumMin & mask & sumKnown;

    // Congruence propagation with wrap-around soundness check
    const c1 = a.effectiveCongruence();
    const c2 = b.effectiveCongruence();
    let m = gcdBig(c1.modulus, c2.modulus);
    const wraps = isSub ? aMin < (~b.knownZero & mask) : aMax + (~b.knownZero & mask) >= 1n << BigInt(w);
    if (wraps) {
      m = gcdBig(m, 1n << BigInt(w));
    }
    const rawR = isSub ? c1.remainder - c2.remainder : c1.remainder + c2.remainder;
    const nextCong: CongruenceConstraint =
      m === 0n ? { modulus: 0n, remainder: rawR & mask } : { modulus: m, remainder: modBig(rawR, m) };

    return KnownBitsValue.fromBits(kz, ko, w, nextCong);
  }

  add(other: KnownBitsValue): KnownBitsValue {
    return this.addSubCore(other, false);
  }

  sub(other: KnownBitsValue): KnownBitsValue {
    return this.addSubCore(other, true);
  }

  neg(): KnownBitsValue {
    if (this.isBottom()) return this;
    return KnownBitsValue.const(0n, this.width).sub(this);
  }

  // ---------------------------------------------------------------------------
  // Interval Reduction, Alignment & Bitmask Refinement
  // ---------------------------------------------------------------------------

  toNumericalInterval(signed: boolean = false): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    const mask = maskForWidth(this.width);
    const modulusWidth = 1n << BigInt(this.width);

    if (!signed) {
      let lo = this.knownOne & mask;
      let hi = ~this.knownZero & mask;
      if (this.congruence !== undefined) {
        const { modulus: m, remainder: r } = this.congruence;
        if (m === 0n) {
          if (r < lo || r > hi) return NumericalInterval.BOTTOM;
          lo = r;
          hi = r;
        } else if (m > 1n) {
          const remLo = modBig(lo - r, m);
          const tightLo = remLo === 0n ? lo : lo + (m - remLo);
          const remHi = modBig(hi - r, m);
          const tightHi = hi - remHi;
          if (tightLo > tightHi) return NumericalInterval.BOTTOM;
          lo = tightLo;
          hi = tightHi;
        }
      }
      return new NumericalInterval(Number(lo), Number(hi));
    }

    const signBit = 1n << BigInt(this.width - 1);
    const signZero = (this.knownZero & signBit) !== 0n;
    const signOne = (this.knownOne & signBit) !== 0n;

    let loS: bigint;
    let hiS: bigint;
    if (signZero) {
      loS = this.knownOne & mask;
      hiS = ~this.knownZero & mask;
    } else if (signOne) {
      loS = (this.knownOne & mask) - modulusWidth;
      hiS = (~this.knownZero & mask) - modulusWidth;
    } else {
      loS = ((this.knownOne & mask) | signBit) - modulusWidth;
      hiS = ~this.knownZero & (signBit - 1n);
    }
    return new NumericalInterval(Number(loS), Number(hiS));
  }

  private meetUnsignedInterval(uLo: bigint, uHi: bigint): KnownBitsValue {
    const mask = maskForWidth(this.width);
    const clampedLo = uLo < 0n ? 0n : uLo;
    const clampedHi = uHi > mask ? mask : uHi;
    if (clampedLo > clampedHi) {
      return KnownBitsValue.bottom(this.width);
    }

    const tightLo = minMatchingBits(clampedLo, this.knownZero, this.knownOne, this.width);
    const tightHi = maxMatchingBits(clampedHi, this.knownZero, this.knownOne, this.width);
    if (tightLo === null || tightHi === null || tightLo > tightHi) {
      return KnownBitsValue.bottom(this.width);
    }

    const diff = tightLo ^ tightHi;
    const topDiff = highestSetBitIndex(diff, this.width);
    const fixedPrefixMask = topDiff === this.width - 1 ? 0n : mask ^ ((1n << BigInt(topDiff + 1)) - 1n);

    const prefixOne = tightLo & fixedPrefixMask;
    const prefixZero = ~tightLo & fixedPrefixMask;
    const nextCong =
      tightLo === tightHi ? ({ modulus: 0n, remainder: tightLo } satisfies CongruenceConstraint) : this.congruence;

    return KnownBitsValue.fromBits(this.knownZero | prefixZero, this.knownOne | prefixOne, this.width, nextCong);
  }

  meetWithInterval(interval: NumericalInterval, signed: boolean = false): KnownBitsValue {
    if (this.isBottom() || interval.isBottom()) {
      return KnownBitsValue.bottom(this.width);
    }
    const mask = maskForWidth(this.width);
    const modulusWidth = 1n << BigInt(this.width);
    const maxSigned = (1n << BigInt(this.width - 1)) - 1n;
    const minSigned = -(1n << BigInt(this.width - 1));

    const loInt = Number.isFinite(interval.low) ? BigInt(Math.ceil(interval.low)) : signed ? minSigned : 0n;
    const hiInt = Number.isFinite(interval.high) ? BigInt(Math.floor(interval.high)) : signed ? maxSigned : mask;
    if (loInt > hiInt) {
      return KnownBitsValue.bottom(this.width);
    }

    if (!signed) {
      return this.meetUnsignedInterval(loInt, hiInt);
    }

    const sLo = loInt < minSigned ? minSigned : loInt;
    const sHi = hiInt > maxSigned ? maxSigned : hiInt;
    if (sLo > sHi) return KnownBitsValue.bottom(this.width);

    if (sLo >= 0n) {
      return this.meetUnsignedInterval(sLo, sHi);
    }
    if (sHi < 0n) {
      return this.meetUnsignedInterval(sLo + modulusWidth, sHi + modulusWidth);
    }

    const negPart = this.meetUnsignedInterval(sLo + modulusWidth, mask);
    const nonNegPart = this.meetUnsignedInterval(0n, sHi);
    return negPart.join(nonNegPart);
  }

  isAlignedTo(bytes: number | bigint): boolean {
    if (this.isBottom()) return false;
    const b = BigInt(bytes);
    if (b <= 0n) return false;
    if (b === 1n) return true;

    const isPow2 = (b & (b - 1n)) === 0n;
    if (isPow2 && b <= 1n << BigInt(this.width)) {
      const alignMask = b - 1n;
      if ((this.knownZero & alignMask) === alignMask) {
        return true;
      }
    }

    if (this.congruence !== undefined) {
      const { modulus: m, remainder: r } = this.congruence;
      if (m === 0n) {
        return modBig(r, b) === 0n;
      }
      return modBig(m, b) === 0n && modBig(r, b) === 0n;
    }

    return false;
  }

  canEqualConst(c: bigint | number): boolean {
    if (this.isBottom()) return false;
    const val = BigInt(c);
    const minSigned = -(1n << BigInt(this.width - 1));
    const maxUnsigned = (1n << BigInt(this.width)) - 1n;
    if (val < minSigned || val > maxUnsigned) {
      return false;
    }

    const mask = maskForWidth(this.width);
    const bits = val & mask;
    if ((bits & this.knownZero) !== 0n) return false;
    if ((~bits & this.knownOne) !== 0n) return false;

    if (this.congruence !== undefined) {
      const { modulus: m, remainder: r } = this.congruence;
      if (m === 0n) return bits === r;
      if (modBig(bits - r, m) !== 0n) return false;
    }
    return true;
  }

  /**
   * Refines `this` under the branch guard `(x & bitmask) == expected`.
   * Returns `bottom` if the guard is impossible (e.g., `(flags & 0x04) == 0x02`).
   */
  assumeBitmaskEqual(bitmask: bigint | number, expected: bigint | number): KnownBitsValue {
    if (this.isBottom()) return this;
    const mask = maskForWidth(this.width);
    const bmRaw = BigInt(bitmask);
    const expRaw = BigInt(expected);

    // If expected has bits set outside mask (or outside width), guard is impossible
    if ((expRaw & ~bmRaw) !== 0n) {
      return KnownBitsValue.bottom(this.width);
    }
    if ((expRaw & ~mask) !== 0n) {
      return KnownBitsValue.bottom(this.width);
    }

    const bm = bmRaw & mask;
    const exp = expRaw & mask;
    const kz = bm & (~exp & mask);
    const ko = bm & exp;
    return this.meet(KnownBitsValue.fromBits(kz, ko, this.width));
  }

  toString(): string {
    if (this.isBottom()) return `⊥(${this.width})`;
    let bits = "";
    for (let i = this.width - 1; i >= 0; i--) {
      const bit = 1n << BigInt(i);
      if ((this.knownOne & bit) !== 0n) bits += "1";
      else if ((this.knownZero & bit) !== 0n) bits += "0";
      else bits += "?";
    }
    if (this.congruence !== undefined) {
      return `0b${bits} (≡ ${this.congruence.remainder} mod ${this.congruence.modulus})`;
    }
    return `0b${bits}`;
  }
}

/**
 * Abstract environment mapping variable names to `KnownBitsValue`.
 */
export class KnownBitsEnv {
  private readonly vars: Map<string, KnownBitsValue> = new Map();
  public readonly isBottomState: boolean;
  public readonly defaultWidth: number;

  constructor(entries?: Iterable<[string, KnownBitsValue]>, isBottom: boolean = false, defaultWidth: number = 64) {
    this.isBottomState = isBottom;
    this.defaultWidth = defaultWidth;
    if (!isBottom && entries) {
      for (const [k, v] of entries) {
        if (v.isBottom()) {
          this.isBottomState = true;
          this.vars.clear();
          return;
        }
        if (!v.isTop() || v.width !== defaultWidth) {
          this.vars.set(k, v);
        }
      }
    }
  }

  static top(defaultWidth: number = 64): KnownBitsEnv {
    return new KnownBitsEnv(undefined, false, defaultWidth);
  }

  static bottom(defaultWidth: number = 64): KnownBitsEnv {
    return new KnownBitsEnv(undefined, true, defaultWidth);
  }

  get(name: string): KnownBitsValue {
    if (this.isBottomState) return KnownBitsValue.bottom(this.defaultWidth);
    return this.vars.get(name) ?? KnownBitsValue.top(this.defaultWidth);
  }

  set(name: string, value: KnownBitsValue): KnownBitsEnv {
    if (this.isBottomState || value.isBottom()) {
      return KnownBitsEnv.bottom(this.defaultWidth);
    }
    const next = new KnownBitsEnv(this.vars, false, this.defaultWidth);
    if (value.isTop() && value.width === this.defaultWidth) {
      next.vars.delete(name);
    } else {
      next.vars.set(name, value);
    }
    return next;
  }

  keys(): IterableIterator<string> {
    return this.vars.keys();
  }

  entries(): IterableIterator<[string, KnownBitsValue]> {
    return this.vars.entries();
  }

  clone(): KnownBitsEnv {
    return new KnownBitsEnv(this.vars, this.isBottomState, this.defaultWidth);
  }
}

export type KnownBitsBinaryOp = "&" | "|" | "^" | "<<" | ">>" | "+" | "-";

/**
 * Formal `AbstractDomain<KnownBitsEnv>` implementation with bitwise/arithmetic
 * transfer functions and bitmask/interval branch refinement.
 */
export class KnownBitsDomain implements AbstractDomain<KnownBitsEnv> {
  readonly name = "KnownBitsDomain";
  public readonly defaultWidth: number;

  constructor(defaultWidth: number = 64) {
    this.defaultWidth = defaultWidth;
  }

  top(): KnownBitsEnv {
    return KnownBitsEnv.top(this.defaultWidth);
  }

  bottom(): KnownBitsEnv {
    return KnownBitsEnv.bottom(this.defaultWidth);
  }

  isBottom(state: KnownBitsEnv): boolean {
    return state.isBottomState;
  }

  isTop(state: KnownBitsEnv): boolean {
    if (state.isBottomState) return false;
    for (const [, val] of state.entries()) {
      if (!val.isTop()) return false;
    }
    return true;
  }

  isLeq(a: KnownBitsEnv, b: KnownBitsEnv): boolean {
    if (a.isBottomState) return true;
    if (b.isBottomState) return false;
    for (const [k, bVal] of b.entries()) {
      if (!a.get(k).isLeq(bVal)) return false;
    }
    return true;
  }

  join(a: KnownBitsEnv, b: KnownBitsEnv): KnownBitsEnv {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    const w = Math.max(a.defaultWidth, b.defaultWidth);
    let res = KnownBitsEnv.top(w);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).join(b.get(k)));
    }
    return res;
  }

  meet(a: KnownBitsEnv, b: KnownBitsEnv): KnownBitsEnv {
    if (a.isBottomState || b.isBottomState) {
      return KnownBitsEnv.bottom(Math.max(a.defaultWidth, b.defaultWidth));
    }
    const w = Math.max(a.defaultWidth, b.defaultWidth);
    let res = KnownBitsEnv.top(w);
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      const m = a.get(k).meet(b.get(k));
      if (m.isBottom()) return KnownBitsEnv.bottom(w);
      res = res.set(k, m);
    }
    return res;
  }

  widen(a: KnownBitsEnv, b: KnownBitsEnv, _thresholds?: number[]): KnownBitsEnv {
    return this.join(a, b);
  }

  narrow(a: KnownBitsEnv, b: KnownBitsEnv): KnownBitsEnv {
    return this.meet(a, b);
  }

  clone(state: KnownBitsEnv): KnownBitsEnv {
    return state.clone();
  }

  equals(a: KnownBitsEnv, b: KnownBitsEnv): boolean {
    if (a.isBottomState && b.isBottomState) return true;
    if (a.isBottomState !== b.isBottomState) return false;
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      if (!a.get(k).equals(b.get(k))) return false;
    }
    return true;
  }

  private resolveOperand(env: KnownBitsEnv, op: string | bigint | number | KnownBitsValue): KnownBitsValue {
    if (op instanceof KnownBitsValue) return op;
    if (typeof op === "string") return env.get(op);
    return KnownBitsValue.const(op, env.defaultWidth);
  }

  assignConst(env: KnownBitsEnv, target: string, value: bigint | number, width?: number): KnownBitsEnv {
    if (env.isBottomState) return env;
    return env.set(target, KnownBitsValue.const(value, width ?? env.defaultWidth));
  }

  assignNot(env: KnownBitsEnv, target: string, operand: string | KnownBitsValue): KnownBitsEnv {
    if (env.isBottomState) return env;
    const val = this.resolveOperand(env, operand);
    return env.set(target, val.not());
  }

  assignBinary(
    env: KnownBitsEnv,
    target: string,
    op: KnownBitsBinaryOp,
    lhs: string | bigint | number | KnownBitsValue,
    rhs: string | bigint | number | KnownBitsValue,
    arithmeticShift: boolean = false,
  ): KnownBitsEnv {
    if (env.isBottomState) return env;
    const a = this.resolveOperand(env, lhs);
    const b = this.resolveOperand(env, rhs);
    let result: KnownBitsValue;
    switch (op) {
      case "&":
        result = a.and(b);
        break;
      case "|":
        result = a.or(b);
        break;
      case "^":
        result = a.xor(b);
        break;
      case "<<":
        result = a.shl(b);
        break;
      case ">>":
        result = a.shr(b, arithmeticShift);
        break;
      case "+":
        result = a.add(b);
        break;
      case "-":
        result = a.sub(b);
        break;
    }
    return env.set(target, result);
  }

  assumeEqualConst(env: KnownBitsEnv, name: string, c: bigint | number): KnownBitsEnv {
    if (env.isBottomState) return env;
    const cur = env.get(name);
    if (!cur.canEqualConst(c)) {
      return KnownBitsEnv.bottom(env.defaultWidth);
    }
    return env.set(name, cur.meet(KnownBitsValue.const(c, cur.width)));
  }

  assumeBitmaskEqual(
    env: KnownBitsEnv,
    name: string,
    bitmask: bigint | number,
    expected: bigint | number,
  ): KnownBitsEnv {
    if (env.isBottomState) return env;
    const cur = env.get(name);
    return env.set(name, cur.assumeBitmaskEqual(bitmask, expected));
  }

  assumeInterval(env: KnownBitsEnv, name: string, interval: NumericalInterval, signed: boolean = false): KnownBitsEnv {
    if (env.isBottomState) return env;
    const cur = env.get(name);
    return env.set(name, cur.meetWithInterval(interval, signed));
  }
}
