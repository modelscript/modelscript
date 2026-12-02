// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AbstractDomain } from "./domain.js";

/**
 * Single numerical interval [low, high].
 * Supports ±Infinity, IEEE-754 special-value flags (`canBeNaN`, `canBeInf`),
 * and precise integer / floating-point bounds.
 */
export class NumericalInterval {
  constructor(
    public readonly low: number,
    public readonly high: number,
    public readonly canBeNaN: boolean = false,
    public readonly canBeInf: boolean = !Number.isFinite(low) || !Number.isFinite(high),
  ) {}

  static readonly TOP = new NumericalInterval(-Infinity, Infinity);
  static readonly BOTTOM = new NumericalInterval(Infinity, -Infinity);
  static readonly ZERO = new NumericalInterval(0, 0);
  static readonly ONE = new NumericalInterval(1, 1);
  static readonly NON_NEGATIVE = new NumericalInterval(0, Infinity);
  static readonly POSITIVE = new NumericalInterval(1e-15, Infinity);

  static const(val: number): NumericalInterval {
    if (isNaN(val)) return NumericalInterval.BOTTOM;
    return new NumericalInterval(val, val);
  }

  isBottom(): boolean {
    return this.low > this.high || isNaN(this.low) || isNaN(this.high);
  }

  isTop(): boolean {
    return this.low === -Infinity && this.high === Infinity;
  }

  isConstant(): boolean {
    return !this.isBottom() && this.low === this.high;
  }

  canBeZero(): boolean {
    return !this.isBottom() && this.low <= 0 && this.high >= 0;
  }

  isDefiniteZero(): boolean {
    return !this.isBottom() && this.low === 0 && this.high === 0;
  }

  isDefinitePositive(): boolean {
    return !this.isBottom() && this.low > 0;
  }

  isDefiniteNonNegative(): boolean {
    return !this.isBottom() && this.low >= 0;
  }

  contains(val: number): boolean {
    if (this.isBottom()) return false;
    return val >= this.low && val <= this.high;
  }

  equals(other: NumericalInterval): boolean {
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() !== other.isBottom()) return false;
    return this.low === other.low && this.high === other.high && this.canBeNaN === other.canBeNaN;
  }

  isLeq(other: NumericalInterval): boolean {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    if (this.canBeNaN && !other.canBeNaN) return false;
    return this.low >= other.low && this.high <= other.high;
  }

  join(other: NumericalInterval): NumericalInterval {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    return new NumericalInterval(
      Math.min(this.low, other.low),
      Math.max(this.high, other.high),
      this.canBeNaN || other.canBeNaN,
      this.canBeInf || other.canBeInf,
    );
  }

  meet(other: NumericalInterval): NumericalInterval {
    if (this.isBottom() || other.isBottom()) return NumericalInterval.BOTTOM;
    const l = Math.max(this.low, other.low);
    const h = Math.min(this.high, other.high);
    if (l > h) return NumericalInterval.BOTTOM;
    return new NumericalInterval(l, h, this.canBeNaN && other.canBeNaN, this.canBeInf && other.canBeInf);
  }

  widen(other: NumericalInterval, thresholds?: number[]): NumericalInterval {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;

    let newLow = this.low;
    let newHigh = this.high;

    if (other.low < this.low) {
      if (thresholds && thresholds.length > 0) {
        let tLow = -Infinity;
        for (let i = thresholds.length - 1; i >= 0; i--) {
          const t = thresholds[i]!;
          if (t <= other.low) {
            tLow = t;
            break;
          }
        }
        newLow = tLow;
      } else {
        newLow = -Infinity;
      }
    }

    if (other.high > this.high) {
      if (thresholds && thresholds.length > 0) {
        let tHigh = Infinity;
        for (let i = 0; i < thresholds.length; i++) {
          const t = thresholds[i]!;
          if (t >= other.high) {
            tHigh = t;
            break;
          }
        }
        newHigh = tHigh;
      } else {
        newHigh = Infinity;
      }
    }

    return new NumericalInterval(newLow, newHigh);
  }

  narrow(other: NumericalInterval): NumericalInterval {
    if (this.isBottom() || other.isBottom()) return NumericalInterval.BOTTOM;
    const newLow = this.low === -Infinity ? other.low : this.low;
    const newHigh = this.high === Infinity ? other.high : this.high;
    return new NumericalInterval(newLow, newHigh);
  }

  add(other: NumericalInterval): NumericalInterval {
    if (this.isBottom() || other.isBottom()) return NumericalInterval.BOTTOM;
    return new NumericalInterval(this.low + other.low, this.high + other.high);
  }

  sub(other: NumericalInterval): NumericalInterval {
    if (this.isBottom() || other.isBottom()) return NumericalInterval.BOTTOM;
    return new NumericalInterval(this.low - other.high, this.high - other.low);
  }

  neg(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    return new NumericalInterval(-this.high, -this.low);
  }

  mul(other: NumericalInterval): NumericalInterval {
    if (this.isBottom() || other.isBottom()) return NumericalInterval.BOTTOM;
    const safeMul = (a: number, b: number) => (a === 0 || b === 0 ? 0 : a * b);
    const p1 = safeMul(this.low, other.low);
    const p2 = safeMul(this.low, other.high);
    const p3 = safeMul(this.high, other.low);
    const p4 = safeMul(this.high, other.high);
    return new NumericalInterval(Math.min(p1, p2, p3, p4), Math.max(p1, p2, p3, p4));
  }

  sqr(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    if (this.low >= 0) {
      return new NumericalInterval(this.low * this.low, this.high * this.high);
    }
    if (this.high <= 0) {
      return new NumericalInterval(this.high * this.high, this.low * this.low);
    }
    return new NumericalInterval(0, Math.max(this.low * this.low, this.high * this.high));
  }

  div(other: NumericalInterval): { result: NumericalInterval; divisionByZero: "never" | "possible" | "definite" } {
    if (this.isBottom() || other.isBottom()) {
      return { result: NumericalInterval.BOTTOM, divisionByZero: "never" };
    }
    if (other.isDefiniteZero()) {
      return { result: NumericalInterval.BOTTOM, divisionByZero: "definite" };
    }
    const possibleZero = other.canBeZero();

    if (possibleZero) {
      if (other.low === 0 && other.high > 0) {
        if (this.low === 0 && this.high === 0) return { result: NumericalInterval.ZERO, divisionByZero: "possible" };
        if (this.low >= 0)
          return { result: new NumericalInterval(this.low / other.high, Infinity), divisionByZero: "possible" };
        if (this.high <= 0)
          return { result: new NumericalInterval(-Infinity, this.high / other.high), divisionByZero: "possible" };
        return { result: NumericalInterval.TOP, divisionByZero: "possible" };
      }
      if (other.high === 0 && other.low < 0) {
        if (this.low === 0 && this.high === 0) return { result: NumericalInterval.ZERO, divisionByZero: "possible" };
        if (this.low >= 0)
          return { result: new NumericalInterval(-Infinity, this.low / other.low), divisionByZero: "possible" };
        if (this.high <= 0)
          return { result: new NumericalInterval(this.high / other.low, Infinity), divisionByZero: "possible" };
        return { result: NumericalInterval.TOP, divisionByZero: "possible" };
      }
      return { result: NumericalInterval.TOP, divisionByZero: "possible" };
    }

    const safeDiv = (a: number, b: number) => (a === 0 ? 0 : !Number.isFinite(b) ? 0 : a / b);
    const d1 = safeDiv(this.low, other.low);
    const d2 = safeDiv(this.low, other.high);
    const d3 = safeDiv(this.high, other.low);
    const d4 = safeDiv(this.high, other.high);
    const res = new NumericalInterval(Math.min(d1, d2, d3, d4), Math.max(d1, d2, d3, d4));
    return { result: res, divisionByZero: "never" };
  }

  sqrt(): { result: NumericalInterval; domainViolation: "never" | "possible" | "definite" } {
    if (this.isBottom()) return { result: NumericalInterval.BOTTOM, domainViolation: "never" };
    if (this.high < 0) return { result: NumericalInterval.BOTTOM, domainViolation: "definite" };
    const possibleNeg = this.low < 0;
    const safeLow = Math.max(0, this.low);
    const res = new NumericalInterval(Math.sqrt(safeLow), Math.sqrt(this.high));
    return { result: res, domainViolation: possibleNeg ? "possible" : "never" };
  }

  abs(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    if (this.low >= 0) return this;
    if (this.high <= 0) return new NumericalInterval(-this.high, -this.low);
    return new NumericalInterval(0, Math.max(-this.low, this.high));
  }

  exp(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    const l = this.low === -Infinity ? 0 : Math.exp(this.low);
    const h = this.high === Infinity ? Infinity : Math.exp(this.high);
    return new NumericalInterval(l, h);
  }

  log(): { result: NumericalInterval; domainViolation: "never" | "possible" | "definite" } {
    if (this.isBottom()) return { result: NumericalInterval.BOTTOM, domainViolation: "never" };
    if (this.high <= 0) return { result: NumericalInterval.BOTTOM, domainViolation: "definite" };
    const possibleNonPos = this.low <= 0;
    const l = this.low <= 0 ? -Infinity : Math.log(this.low);
    const h = this.high === Infinity ? Infinity : Math.log(this.high);
    return {
      result: new NumericalInterval(l, h),
      domainViolation: possibleNonPos ? "possible" : "never",
    };
  }

  sin(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    if (this.high - this.low >= 2 * Math.PI) {
      return new NumericalInterval(-1, 1);
    }
    let minVal = Math.min(Math.sin(this.low), Math.sin(this.high));
    let maxVal = Math.max(Math.sin(this.low), Math.sin(this.high));

    const kMax = Math.ceil((this.low - Math.PI / 2) / (2 * Math.PI));
    if (Math.PI / 2 + kMax * 2 * Math.PI <= this.high) {
      maxVal = 1;
    }
    const kMin = Math.ceil((this.low - (3 * Math.PI) / 2) / (2 * Math.PI));
    if ((3 * Math.PI) / 2 + kMin * 2 * Math.PI <= this.high) {
      minVal = -1;
    }
    return new NumericalInterval(minVal, maxVal);
  }

  cos(): NumericalInterval {
    if (this.isBottom()) return NumericalInterval.BOTTOM;
    return this.add(new NumericalInterval(Math.PI / 2, Math.PI / 2)).sin();
  }

  tan(): { result: NumericalInterval; domainViolation: "never" | "possible" | "definite" } {
    if (this.isBottom()) return { result: NumericalInterval.BOTTOM, domainViolation: "never" };
    if (this.high - this.low >= Math.PI) {
      return { result: NumericalInterval.TOP, domainViolation: "possible" };
    }
    const k = Math.ceil((this.low - Math.PI / 2) / Math.PI);
    const crit = Math.PI / 2 + k * Math.PI;
    if (crit >= this.low - 1e-15 && crit <= this.high + 1e-15) {
      const isPointPole = this.low === this.high && Math.abs(this.low - crit) <= 1e-15;
      return { result: NumericalInterval.TOP, domainViolation: isPointPole ? "definite" : "possible" };
    }
    return {
      result: new NumericalInterval(Math.tan(this.low), Math.tan(this.high)),
      domainViolation: "never",
    };
  }

  pow(exponent: number): { result: NumericalInterval; domainViolation: "never" | "possible" | "definite" } {
    if (this.isBottom()) return { result: NumericalInterval.BOTTOM, domainViolation: "never" };
    if (exponent === 0) return { result: NumericalInterval.ONE, domainViolation: "never" };
    if (Number.isInteger(exponent)) {
      if (exponent > 0) {
        if (exponent % 2 === 0) {
          if (this.low >= 0) {
            return {
              result: new NumericalInterval(Math.pow(this.low, exponent), Math.pow(this.high, exponent)),
              domainViolation: "never",
            };
          }
          if (this.high <= 0) {
            return {
              result: new NumericalInterval(Math.pow(this.high, exponent), Math.pow(this.low, exponent)),
              domainViolation: "never",
            };
          }
          return {
            result: new NumericalInterval(0, Math.max(Math.pow(this.low, exponent), Math.pow(this.high, exponent))),
            domainViolation: "never",
          };
        } else {
          return {
            result: new NumericalInterval(Math.pow(this.low, exponent), Math.pow(this.high, exponent)),
            domainViolation: "never",
          };
        }
      } else {
        const posPow = this.pow(-exponent);
        if (posPow.result.isBottom()) return posPow;
        const divRes = NumericalInterval.ONE.div(posPow.result);
        return {
          result: divRes.result,
          domainViolation:
            divRes.divisionByZero === "never"
              ? "never"
              : divRes.divisionByZero === "definite"
                ? "definite"
                : "possible",
        };
      }
    }
    if (this.high < 0 || (exponent < 0 && this.high <= 0)) {
      return { result: NumericalInterval.BOTTOM, domainViolation: "definite" };
    }
    const possibleNeg = exponent < 0 ? this.low <= 0 : this.low < 0;
    const safeLow = Math.max(0, this.low);
    if (exponent < 0) {
      const lo = this.high === Infinity ? 0 : Math.pow(this.high, exponent);
      const hi = safeLow === 0 ? Infinity : Math.pow(safeLow, exponent);
      return {
        result: new NumericalInterval(lo, hi),
        domainViolation: possibleNeg ? "possible" : "never",
      };
    }
    return {
      result: new NumericalInterval(Math.pow(safeLow, exponent), Math.pow(this.high, exponent)),
      domainViolation: possibleNeg ? "possible" : "never",
    };
  }

  toString(): string {
    if (this.isBottom()) return "⊥";
    if (this.isTop()) return "[-∞, +∞]";
    return `[${this.low}, ${this.high}]`;
  }
}

/**
 * Mapping of variable names to NumericalIntervals.
 */
export class IntervalEnvironment {
  private vars: Map<string, NumericalInterval> = new Map();
  public isBottomState: boolean = false;

  constructor(entries?: Iterable<[string, NumericalInterval]>, isBottom: boolean = false) {
    if (entries) {
      for (const [k, v] of entries) {
        this.vars.set(k, v);
      }
    }
    this.isBottomState = isBottom;
  }

  static top(): IntervalEnvironment {
    return new IntervalEnvironment();
  }

  static bottom(): IntervalEnvironment {
    return new IntervalEnvironment(undefined, true);
  }

  get(name: string): NumericalInterval {
    if (this.isBottomState) return NumericalInterval.BOTTOM;
    return this.vars.get(name) ?? NumericalInterval.TOP;
  }

  set(name: string, interval: NumericalInterval): IntervalEnvironment {
    if (this.isBottomState || interval.isBottom()) {
      return IntervalEnvironment.bottom();
    }
    const next = new IntervalEnvironment(this.vars);
    next.vars.set(name, interval);
    return next;
  }

  keys(): IterableIterator<string> {
    return this.vars.keys();
  }

  entries(): IterableIterator<[string, NumericalInterval]> {
    return this.vars.entries();
  }

  clone(): IntervalEnvironment {
    return new IntervalEnvironment(this.vars, this.isBottomState);
  }
}

/**
 * Formal AbstractDomain implementation over IntervalEnvironment.
 */
export class IntervalDomain implements AbstractDomain<IntervalEnvironment> {
  readonly name = "IntervalDomain";

  top(): IntervalEnvironment {
    return IntervalEnvironment.top();
  }

  bottom(): IntervalEnvironment {
    return IntervalEnvironment.bottom();
  }

  isBottom(state: IntervalEnvironment): boolean {
    return state.isBottomState;
  }

  isTop(state: IntervalEnvironment): boolean {
    if (state.isBottomState) return false;
    for (const [_, ival] of state.entries()) {
      if (!ival.isTop()) return false;
    }
    return true;
  }

  isLeq(a: IntervalEnvironment, b: IntervalEnvironment): boolean {
    if (a.isBottomState) return true;
    if (b.isBottomState) return false;

    for (const [k, bIval] of b.entries()) {
      const aIval = a.get(k);
      if (!aIval.isLeq(bIval)) return false;
    }
    return true;
  }

  join(a: IntervalEnvironment, b: IntervalEnvironment): IntervalEnvironment {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();

    let res = new IntervalEnvironment();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).join(b.get(k)));
    }
    return res;
  }

  meet(a: IntervalEnvironment, b: IntervalEnvironment): IntervalEnvironment {
    if (a.isBottomState || b.isBottomState) return IntervalEnvironment.bottom();

    let res = new IntervalEnvironment();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      const m = a.get(k).meet(b.get(k));
      if (m.isBottom()) return IntervalEnvironment.bottom();
      res = res.set(k, m);
    }
    return res;
  }

  widen(a: IntervalEnvironment, b: IntervalEnvironment, thresholds?: number[]): IntervalEnvironment {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();

    let res = new IntervalEnvironment();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).widen(b.get(k), thresholds));
    }
    return res;
  }

  narrow(a: IntervalEnvironment, b: IntervalEnvironment): IntervalEnvironment {
    if (a.isBottomState || b.isBottomState) return IntervalEnvironment.bottom();

    let res = new IntervalEnvironment();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).narrow(b.get(k)));
    }
    return res;
  }

  clone(state: IntervalEnvironment): IntervalEnvironment {
    return state.clone();
  }

  equals(a: IntervalEnvironment, b: IntervalEnvironment): boolean {
    if (a.isBottomState && b.isBottomState) return true;
    if (a.isBottomState !== b.isBottomState) return false;

    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      if (!a.get(k).equals(b.get(k))) return false;
    }
    return true;
  }
}

// =============================================================================
// Integer Bit-Width Overflow, Shift UB & IEEE-754 Float Special-Value Helpers
// =============================================================================

export interface IntegerBitWidthSpec {
  readonly bits: 8 | 16 | 32 | 64;
  readonly signed: boolean;
}

export const INTEGER_TYPE_SPECS: Record<string, IntegerBitWidthSpec> = {
  char: { bits: 8, signed: true },
  int8_t: { bits: 8, signed: true },
  "signed char": { bits: 8, signed: true },
  uint8_t: { bits: 8, signed: false },
  "unsigned char": { bits: 8, signed: false },
  short: { bits: 16, signed: true },
  int16_t: { bits: 16, signed: true },
  uint16_t: { bits: 16, signed: false },
  "unsigned short": { bits: 16, signed: false },
  int: { bits: 32, signed: true },
  int32_t: { bits: 32, signed: true },
  signed: { bits: 32, signed: true },
  "signed int": { bits: 32, signed: true },
  uint32_t: { bits: 32, signed: false },
  "unsigned int": { bits: 32, signed: false },
  unsigned: { bits: 32, signed: false },
  long: { bits: 64, signed: true },
  int64_t: { bits: 64, signed: true },
  size_t: { bits: 64, signed: false },
  uint64_t: { bits: 64, signed: false },
  "unsigned long": { bits: 64, signed: false },
};

export interface IntegerOverflowCheck {
  readonly mayOverflow: boolean;
  readonly definiteOverflow: boolean;
  readonly minAllowed: number;
  readonly maxAllowed: number;
  readonly clamped: NumericalInterval;
}

export function integerBoundsForSpec(spec: IntegerBitWidthSpec): { min: number; max: number } {
  if (spec.bits === 64) {
    return spec.signed
      ? { min: -Number.MAX_SAFE_INTEGER, max: Number.MAX_SAFE_INTEGER }
      : { min: 0, max: Number.MAX_SAFE_INTEGER };
  }
  if (spec.signed) {
    const half = 2 ** (spec.bits - 1);
    return { min: -half, max: half - 1 };
  }
  return { min: 0, max: 2 ** spec.bits - 1 };
}

/**
 * Checks whether an abstract interval can overflow or underflow a fixed-width integer type.
 */
export function checkIntegerOverflow(interval: NumericalInterval, spec: IntegerBitWidthSpec): IntegerOverflowCheck {
  const { min: minAllowed, max: maxAllowed } = integerBoundsForSpec(spec);
  if (interval.isBottom()) {
    return { mayOverflow: false, definiteOverflow: false, minAllowed, maxAllowed, clamped: NumericalInterval.BOTTOM };
  }
  const mayOverflow = interval.low < minAllowed || interval.high > maxAllowed;
  const definiteOverflow = interval.high < minAllowed || interval.low > maxAllowed;
  const clamped = mayOverflow
    ? new NumericalInterval(minAllowed, maxAllowed)
    : new NumericalInterval(Math.max(minAllowed, interval.low), Math.min(maxAllowed, interval.high));
  return { mayOverflow, definiteOverflow, minAllowed, maxAllowed, clamped };
}

/**
 * Checks C/Fortran/HDL bit-shift undefined behavior:
 * negative shift count, shift count >= bitwidth, or left-shifting negative signed values.
 */
export function checkShiftUB(
  lhs: NumericalInterval,
  rhs: NumericalInterval,
  bits: number = 32,
  isLeftShift: boolean = true,
  signed: boolean = true,
): { mayBeUB: boolean; reason?: string } {
  if (rhs.isBottom() || lhs.isBottom()) return { mayBeUB: false };
  if (rhs.low < 0) {
    return { mayBeUB: true, reason: `shift count interval [${rhs.low}, ${rhs.high}] may be negative` };
  }
  if (rhs.high >= bits) {
    return { mayBeUB: true, reason: `shift count interval [${rhs.low}, ${rhs.high}] >= bit-width ${bits}` };
  }
  if (isLeftShift && signed && lhs.low < 0) {
    return { mayBeUB: true, reason: `left-shifting potentially negative signed value [${lhs.low}, ${lhs.high}]` };
  }
  return { mayBeUB: false };
}

/**
 * Checks for potential IEEE-754 NaN or ±Inf propagation (e.g., 0/0, Inf - Inf, sqrt(<0)).
 */
export function checkFloatSpecial(interval: NumericalInterval): { mayBeNaN: boolean; mayBeInf: boolean } {
  if (interval.isBottom()) return { mayBeNaN: false, mayBeInf: false };
  return {
    mayBeNaN: interval.canBeNaN,
    mayBeInf: interval.canBeInf || !Number.isFinite(interval.low) || !Number.isFinite(interval.high),
  };
}

/**
 * Detects potential catastrophic cancellation in `a - b` when both operands have large
 * overlapping magnitudes relative to their difference width.
 */
export function checkCatastrophicCancellation(
  a: NumericalInterval,
  b: NumericalInterval,
  magnitudeThreshold = 1e6,
): boolean {
  if (a.isBottom() || b.isBottom()) return false;
  if (!Number.isFinite(a.low) || !Number.isFinite(a.high) || !Number.isFinite(b.low) || !Number.isFinite(b.high)) {
    return false;
  }
  const magA = Math.min(Math.abs(a.low), Math.abs(a.high));
  const magB = Math.min(Math.abs(b.low), Math.abs(b.high));
  const overlap = a.meet(b);
  return !overlap.isBottom() && magA >= magnitudeThreshold && magB >= magnitudeThreshold;
}
