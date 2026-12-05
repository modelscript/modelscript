// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Linear Congruence Abstract Domain (`aℤ + b`).
 *
 * Implements Granger's linear congruence lattice over arbitrary-precision integers:
 *   - `⊥` (unreachable / empty set)
 *   - `0ℤ + b` (singleton constant `{b}`)
 *   - `aℤ + b` with `a > 0` and `0 ≤ b < a` (coset `{ a·k + b | k ∈ ℤ }`)
 *   - `⊤ = 1ℤ + 0` (all integers `ℤ`)
 *
 * Supports exact `join` via `gcd(a1, a2, |b1 - b2|)`, exact `meet` via Extended
 * Euclidean Algorithm / Chinese Remainder Theorem (returning `⊥` on contradiction),
 * arithmetic transformers (`add`, `sub`, `mul`, `rem`), and bidirectional interval
 * tightening for reduced-product analysis.
 */

import type { AbstractDomain } from "@modelscript/runtime";
import { NumericalInterval } from "@modelscript/runtime";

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
 * Extended Euclidean algorithm returning `[g, u, v]` such that `a * u + b * v = g = gcd(a, b) >= 0`.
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

function toBigInt(v: bigint | number): bigint {
  if (typeof v === "bigint") return v;
  if (!Number.isFinite(v) || !Number.isInteger(v)) {
    throw new RangeError(`CongruenceValue requires an integer value, got ${v}`);
  }
  return BigInt(v);
}

/**
 * Canonical element of the linear congruence lattice `aℤ + b`.
 */
export class CongruenceValue {
  private constructor(
    public readonly stride: bigint,
    public readonly offset: bigint,
    public readonly isBottomFlag: boolean = false,
  ) {}

  static readonly TOP: CongruenceValue = new CongruenceValue(1n, 0n, false);
  static readonly BOTTOM: CongruenceValue = new CongruenceValue(-1n, 0n, true);

  static top(): CongruenceValue {
    return CongruenceValue.TOP;
  }

  static bottom(): CongruenceValue {
    return CongruenceValue.BOTTOM;
  }

  static const(value: bigint | number): CongruenceValue {
    const b = toBigInt(value);
    return new CongruenceValue(0n, b, false);
  }

  static from(stride: bigint | number, offset: bigint | number = 0n): CongruenceValue {
    const a = absBig(toBigInt(stride));
    const b = toBigInt(offset);
    if (a === 0n) {
      return new CongruenceValue(0n, b, false);
    }
    if (a === 1n) {
      return CongruenceValue.TOP;
    }
    return new CongruenceValue(a, modBig(b, a), false);
  }

  isBottom(): boolean {
    return this.isBottomFlag || this.stride < 0n;
  }

  isTop(): boolean {
    return !this.isBottom() && this.stride === 1n && this.offset === 0n;
  }

  isConstant(): boolean {
    return !this.isBottom() && this.stride === 0n;
  }

  contains(value: bigint | number): boolean {
    if (this.isBottom()) return false;
    const x = toBigInt(value);
    if (this.stride === 0n) return x === this.offset;
    return modBig(x - this.offset, this.stride) === 0n;
  }

  equals(other: CongruenceValue): boolean {
    if (this.isBottom() && other.isBottom()) return true;
    if (this.isBottom() !== other.isBottom()) return false;
    return this.stride === other.stride && this.offset === other.offset;
  }

  /**
   * Partial order `this ⊑ other` (`a1ℤ + b1 ⊆ a2ℤ + b2`).
   */
  isLeq(other: CongruenceValue): boolean {
    if (this.isBottom()) return true;
    if (other.isBottom()) return false;
    if (other.stride === 0n) {
      return this.stride === 0n && this.offset === other.offset;
    }
    return this.stride % other.stride === 0n && modBig(this.offset - other.offset, other.stride) === 0n;
  }

  /**
   * Least upper bound `(a1ℤ + b1) ⊔ (a2ℤ + b2) = gcd(a1, a2, |b1 - b2|)ℤ + b1`.
   */
  join(other: CongruenceValue): CongruenceValue {
    if (this.isBottom()) return other;
    if (other.isBottom()) return this;
    const g = gcdBig(gcdBig(this.stride, other.stride), absBig(this.offset - other.offset));
    if (g === 0n) {
      return new CongruenceValue(0n, this.offset, false);
    }
    return CongruenceValue.from(g, this.offset);
  }

  /**
   * Greatest lower bound via Extended Euclidean Algorithm / Chinese Remainder Theorem.
   * Returns `BOTTOM` if `b1 ≢ b2 (mod gcd(a1, a2))`.
   */
  meet(other: CongruenceValue): CongruenceValue {
    if (this.isBottom() || other.isBottom()) return CongruenceValue.BOTTOM;
    const a1 = this.stride;
    const b1 = this.offset;
    const a2 = other.stride;
    const b2 = other.offset;

    if (a1 === 0n && a2 === 0n) {
      return b1 === b2 ? this : CongruenceValue.BOTTOM;
    }
    if (a1 === 0n) {
      return modBig(b1 - b2, a2) === 0n ? this : CongruenceValue.BOTTOM;
    }
    if (a2 === 0n) {
      return modBig(b2 - b1, a1) === 0n ? other : CongruenceValue.BOTTOM;
    }

    const [g, u] = egcdBig(a1, a2);
    const diff = b2 - b1;
    if (modBig(diff, g) !== 0n) {
      return CongruenceValue.BOTTOM;
    }
    const lcm = (a1 / g) * a2;
    const k = (diff / g) * u;
    const b = modBig(b1 + a1 * k, lcm);
    return CongruenceValue.from(lcm, b);
  }

  /**
   * Widening: Granger's congruence lattice satisfies the Ascending Chain Condition
   * (every ascending chain from a non-constant divides its initial stride), so `join` terminates.
   */
  widen(other: CongruenceValue, _thresholds?: number[]): CongruenceValue {
    return this.join(other);
  }

  narrow(other: CongruenceValue): CongruenceValue {
    return this.meet(other);
  }

  neg(): CongruenceValue {
    if (this.isBottom()) return CongruenceValue.BOTTOM;
    return CongruenceValue.from(this.stride, -this.offset);
  }

  add(other: CongruenceValue): CongruenceValue {
    if (this.isBottom() || other.isBottom()) return CongruenceValue.BOTTOM;
    const g = gcdBig(this.stride, other.stride);
    return CongruenceValue.from(g, this.offset + other.offset);
  }

  sub(other: CongruenceValue): CongruenceValue {
    if (this.isBottom() || other.isBottom()) return CongruenceValue.BOTTOM;
    const g = gcdBig(this.stride, other.stride);
    return CongruenceValue.from(g, this.offset - other.offset);
  }

  mul(other: CongruenceValue): CongruenceValue {
    if (this.isBottom() || other.isBottom()) return CongruenceValue.BOTTOM;
    const a1 = this.stride;
    const b1 = this.offset;
    const a2 = other.stride;
    const b2 = other.offset;
    const g = gcdBig(gcdBig(a1 * a2, a1 * absBig(b2)), a2 * absBig(b1));
    return CongruenceValue.from(g, b1 * b2);
  }

  /**
   * Remainder `this % other` under C/JavaScript truncated integer remainder semantics.
   * For `x ∈ a1ℤ + b1` and divisor `y ∈ a2ℤ + b2`:
   *   - Divisor definite zero (`0ℤ + 0`) yields `BOTTOM`.
   *   - Constant `x` and constant `y != 0` yields exact `0ℤ + (b1 % b2)`.
   *   - Otherwise `x - q·y` preserves congruence modulo `gcd(a1, gcd(a2, b2))`.
   */
  rem(other: CongruenceValue): CongruenceValue {
    if (this.isBottom() || other.isBottom()) return CongruenceValue.BOTTOM;
    if (other.stride === 0n) {
      if (other.offset === 0n) return CongruenceValue.BOTTOM;
      const d = absBig(other.offset);
      if (this.stride === 0n) {
        return CongruenceValue.const(this.offset % other.offset);
      }
      if (this.stride % d === 0n && modBig(this.offset, d) === 0n) {
        return CongruenceValue.const(0n);
      }
      const g = gcdBig(this.stride, d);
      return CongruenceValue.from(g, this.offset);
    }
    const gDivisor = gcdBig(other.stride, absBig(other.offset));
    const g = gcdBig(this.stride, gDivisor);
    return CongruenceValue.from(g, this.offset);
  }

  /**
   * Tightens a `NumericalInterval` `[low, high]` to integers satisfying `this` congruence.
   * Returns `NumericalInterval.BOTTOM` if no integer in `[low, high]` matches `aℤ + b`.
   */
  tightenInterval(low: number, high: number): NumericalInterval {
    if (this.isBottom() || low > high || Number.isNaN(low) || Number.isNaN(high)) {
      return NumericalInterval.BOTTOM;
    }
    if (this.isTop()) {
      return new NumericalInterval(low, high);
    }
    if (this.stride === 0n) {
      const c = Number(this.offset);
      if (!Number.isSafeInteger(c)) {
        return new NumericalInterval(low, high);
      }
      if (c < low || c > high) return NumericalInterval.BOTTOM;
      return new NumericalInterval(c, c);
    }

    let newLow = low;
    let newHigh = high;

    if (Number.isFinite(low)) {
      const ceilLo = Math.ceil(low);
      if (Number.isSafeInteger(ceilLo)) {
        const loBig = BigInt(ceilLo);
        const delta = modBig(this.offset - loBig, this.stride);
        const tightened = Number(loBig + delta);
        if (Number.isSafeInteger(tightened)) {
          newLow = tightened;
        }
      }
    }

    if (Number.isFinite(high)) {
      const floorHi = Math.floor(high);
      if (Number.isSafeInteger(floorHi)) {
        const hiBig = BigInt(floorHi);
        const delta = modBig(hiBig - this.offset, this.stride);
        const tightened = Number(hiBig - delta);
        if (Number.isSafeInteger(tightened)) {
          newHigh = tightened;
        }
      }
    }

    if (newLow > newHigh) return NumericalInterval.BOTTOM;
    return new NumericalInterval(newLow, newHigh);
  }

  toString(): string {
    if (this.isBottom()) return "⊥";
    return `${this.stride}ℤ + ${this.offset}`;
  }
}

/**
 * Per-variable environment mapping variable names to `CongruenceValue`.
 */
export class CongruenceEnv {
  private readonly vars: Map<string, CongruenceValue>;
  public readonly isBottomState: boolean;

  constructor(entries?: Iterable<[string, CongruenceValue]>, isBottom: boolean = false) {
    this.vars = new Map();
    this.isBottomState = isBottom;
    if (!isBottom && entries) {
      for (const [k, v] of entries) {
        if (v.isBottom()) {
          this.isBottomState = true;
          this.vars.clear();
          return;
        }
        if (!v.isTop()) {
          this.vars.set(k, v);
        }
      }
    }
  }

  static top(): CongruenceEnv {
    return new CongruenceEnv(undefined, false);
  }

  static bottom(): CongruenceEnv {
    return new CongruenceEnv(undefined, true);
  }

  has(name: string): boolean {
    return !this.isBottomState && this.vars.has(name);
  }

  get(name: string): CongruenceValue {
    if (this.isBottomState) return CongruenceValue.BOTTOM;
    return this.vars.get(name) ?? CongruenceValue.TOP;
  }

  set(name: string, value: CongruenceValue): CongruenceEnv {
    if (this.isBottomState || value.isBottom()) {
      return CongruenceEnv.bottom();
    }
    const next = new CongruenceEnv(this.vars, false);
    if (value.isTop()) {
      next.vars.delete(name);
    } else {
      next.vars.set(name, value);
    }
    return next;
  }

  keys(): IterableIterator<string> {
    return this.vars.keys();
  }

  entries(): IterableIterator<[string, CongruenceValue]> {
    return this.vars.entries();
  }

  clone(): CongruenceEnv {
    return new CongruenceEnv(this.vars, this.isBottomState);
  }
}

/**
 * Formal `AbstractDomain<CongruenceEnv>` implementation over linear congruences `aℤ + b`.
 */
export class CongruenceDomain implements AbstractDomain<CongruenceEnv> {
  readonly name = "CongruenceDomain";

  top(): CongruenceEnv {
    return CongruenceEnv.top();
  }

  bottom(): CongruenceEnv {
    return CongruenceEnv.bottom();
  }

  isBottom(state: CongruenceEnv): boolean {
    return state.isBottomState;
  }

  isTop(state: CongruenceEnv): boolean {
    if (state.isBottomState) return false;
    for (const [, v] of state.entries()) {
      if (!v.isTop()) return false;
    }
    return true;
  }

  isLeq(a: CongruenceEnv, b: CongruenceEnv): boolean {
    if (a.isBottomState) return true;
    if (b.isBottomState) return false;
    for (const [k, bVal] of b.entries()) {
      if (!a.get(k).isLeq(bVal)) return false;
    }
    return true;
  }

  join(a: CongruenceEnv, b: CongruenceEnv): CongruenceEnv {
    if (a.isBottomState) return b.clone();
    if (b.isBottomState) return a.clone();
    let res = CongruenceEnv.top();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      res = res.set(k, a.get(k).join(b.get(k)));
    }
    return res;
  }

  meet(a: CongruenceEnv, b: CongruenceEnv): CongruenceEnv {
    if (a.isBottomState || b.isBottomState) return CongruenceEnv.bottom();
    let res = CongruenceEnv.top();
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      const m = a.get(k).meet(b.get(k));
      if (m.isBottom()) return CongruenceEnv.bottom();
      res = res.set(k, m);
    }
    return res;
  }

  widen(a: CongruenceEnv, b: CongruenceEnv, _thresholds?: number[]): CongruenceEnv {
    return this.join(a, b);
  }

  narrow(a: CongruenceEnv, b: CongruenceEnv): CongruenceEnv {
    return this.meet(a, b);
  }

  clone(state: CongruenceEnv): CongruenceEnv {
    return state.clone();
  }

  equals(a: CongruenceEnv, b: CongruenceEnv): boolean {
    if (a.isBottomState && b.isBottomState) return true;
    if (a.isBottomState !== b.isBottomState) return false;
    const allKeys = new Set<string>([...a.keys(), ...b.keys()]);
    for (const k of allKeys) {
      if (!a.get(k).equals(b.get(k))) return false;
    }
    return true;
  }

  private resolveOperand(env: CongruenceEnv, op: string | bigint | number | CongruenceValue): CongruenceValue {
    if (op instanceof CongruenceValue) return op;
    if (typeof op === "string") return env.get(op);
    return CongruenceValue.const(op);
  }

  assignConst(env: CongruenceEnv, target: string, value: bigint | number): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, CongruenceValue.const(value));
  }

  assignCongruence(
    env: CongruenceEnv,
    target: string,
    stride: bigint | number,
    offset: bigint | number = 0n,
  ): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, CongruenceValue.from(stride, offset));
  }

  assignAdd(
    env: CongruenceEnv,
    target: string,
    lhs: string | bigint | number | CongruenceValue,
    rhs: string | bigint | number | CongruenceValue,
  ): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolveOperand(env, lhs).add(this.resolveOperand(env, rhs)));
  }

  assignSub(
    env: CongruenceEnv,
    target: string,
    lhs: string | bigint | number | CongruenceValue,
    rhs: string | bigint | number | CongruenceValue,
  ): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolveOperand(env, lhs).sub(this.resolveOperand(env, rhs)));
  }

  assignMul(
    env: CongruenceEnv,
    target: string,
    lhs: string | bigint | number | CongruenceValue,
    rhs: string | bigint | number | CongruenceValue,
  ): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolveOperand(env, lhs).mul(this.resolveOperand(env, rhs)));
  }

  assignRem(
    env: CongruenceEnv,
    target: string,
    lhs: string | bigint | number | CongruenceValue,
    rhs: string | bigint | number | CongruenceValue,
  ): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(target, this.resolveOperand(env, lhs).rem(this.resolveOperand(env, rhs)));
  }

  assumeEqualConst(env: CongruenceEnv, name: string, value: bigint | number): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(name, env.get(name).meet(CongruenceValue.const(value)));
  }

  assumeCongruence(env: CongruenceEnv, name: string, constraint: CongruenceValue): CongruenceEnv {
    if (env.isBottomState) return env;
    return env.set(name, env.get(name).meet(constraint));
  }
}
