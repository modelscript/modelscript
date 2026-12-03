// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Exact Arbitrary-Precision Rational Arithmetic (`BigInt`).
 *
 * Used by `ExactLraSimplexSolver` for zero-drift Dutertre–de Moura Simplex solving
 * on ill-conditioned linear systems and exact Gomory Mixed-Integer (GMI) cut generation.
 */

function gcdBigInt(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a;
  let y = b < 0n ? -b : b;
  while (y !== 0n) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0n ? 1n : x;
}

export type RationalFormatMode = "exact" | "decimal" | "approx" | "mixed" | "parens" | "overline" | "unicode";

const SUPERSCRIPT_DIGITS = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"] as const;
const SUBSCRIPT_DIGITS = ["₀", "₁", "₂", "₃", "₄", "₅", "₆", "₇", "₈", "₉"] as const;

function toSuper(n: bigint): string {
  return n
    .toString()
    .split("")
    .map((c) => SUPERSCRIPT_DIGITS[Number(c)] ?? c)
    .join("");
}

function toSub(n: bigint): string {
  return n
    .toString()
    .split("")
    .map((c) => SUBSCRIPT_DIGITS[Number(c)] ?? c)
    .join("");
}

export class Rational {
  public readonly num: bigint;
  public readonly den: bigint;

  public static readonly ZERO = new Rational(0n, 1n, true);
  public static readonly ONE = new Rational(1n, 1n, true);
  public static readonly NEG_ONE = new Rational(-1n, 1n, true);

  constructor(num: bigint, den: bigint = 1n, alreadyReduced = false) {
    if (den === 0n) {
      throw new RangeError("Rational denominator cannot be zero");
    }
    if (alreadyReduced) {
      this.num = num;
      this.den = den;
      return;
    }
    if (num === 0n) {
      this.num = 0n;
      this.den = 1n;
      return;
    }
    let n = num;
    let d = den;
    if (d < 0n) {
      n = -n;
      d = -d;
    }
    const g = gcdBigInt(n, d);
    this.num = n / g;
    this.den = d / g;
  }

  /**
   * Converts a finite JS number to an exact Rational using its shortest decimal representation
   * (so `0.1` -> `1/10`, `1.5` -> `3/2`, integers -> `BigInt(n)/1n`).
   */
  public static fromNumber(val: number): Rational {
    if (!Number.isFinite(val)) {
      throw new RangeError(`Cannot convert non-finite number ${val} to Rational`);
    }
    if (val === 0) return Rational.ZERO;
    if (Number.isInteger(val) && Math.abs(val) <= Number.MAX_SAFE_INTEGER) {
      return new Rational(BigInt(val), 1n, true);
    }
    const s = val.toString();
    const expIdx = s.indexOf("e") !== -1 ? s.indexOf("e") : s.indexOf("E");
    let mantissa = expIdx !== -1 ? s.slice(0, expIdx) : s;
    const exp = expIdx !== -1 ? parseInt(s.slice(expIdx + 1), 10) : 0;

    let neg = false;
    if (mantissa.startsWith("-")) {
      neg = true;
      mantissa = mantissa.slice(1);
    } else if (mantissa.startsWith("+")) {
      mantissa = mantissa.slice(1);
    }

    const dotIdx = mantissa.indexOf(".");
    let digits: string;
    let fracDigits = 0;
    if (dotIdx !== -1) {
      digits = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
      fracDigits = mantissa.length - dotIdx - 1;
    } else {
      digits = mantissa;
    }

    const totalExp = exp - fracDigits;
    let num = BigInt(digits);
    if (neg) num = -num;

    if (totalExp >= 0) {
      return new Rational(num * 10n ** BigInt(totalExp), 1n, true);
    }
    return new Rational(num, 10n ** BigInt(-totalExp));
  }

  /**
   * Parses an exact decimal, integer, fraction (`p/q`), or scientific-notation string
   * directly into a `Rational` without passing through IEEE 754 floating point.
   */
  public static fromDecimalString(raw: string): Rational {
    const s = raw.trim().replaceAll("_", "");
    if (!s) {
      throw new RangeError("Empty string cannot be parsed as Rational");
    }
    const slashIdx = s.indexOf("/");
    if (slashIdx !== -1) {
      const p = BigInt(s.slice(0, slashIdx).trim());
      const q = BigInt(s.slice(slashIdx + 1).trim());
      return new Rational(p, q);
    }

    const expIdx = s.indexOf("e") !== -1 ? s.indexOf("e") : s.indexOf("E");
    let mantissa = expIdx !== -1 ? s.slice(0, expIdx) : s;
    const exp = expIdx !== -1 ? parseInt(s.slice(expIdx + 1), 10) : 0;
    if (Number.isNaN(exp)) {
      throw new RangeError(`Invalid exponent in Rational string: '${raw}'`);
    }

    let neg = false;
    if (mantissa.startsWith("-")) {
      neg = true;
      mantissa = mantissa.slice(1);
    } else if (mantissa.startsWith("+")) {
      mantissa = mantissa.slice(1);
    }

    const dotIdx = mantissa.indexOf(".");
    let digits: string;
    let fracDigits = 0;
    if (dotIdx !== -1) {
      digits = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
      fracDigits = mantissa.length - dotIdx - 1;
    } else {
      digits = mantissa;
    }

    if (!/^\d+$/.test(digits)) {
      throw new RangeError(`Invalid Rational string: '${raw}'`);
    }

    let num = BigInt(digits);
    if (neg) num = -num;
    if (num === 0n) return Rational.ZERO;

    const totalExp = exp - fracDigits;
    if (totalExp >= 0) {
      return new Rational(num * 10n ** BigInt(totalExp), 1n, true);
    }
    return new Rational(num, 10n ** BigInt(-totalExp));
  }

  public isZero(): boolean {
    return this.num === 0n;
  }

  public isPositive(): boolean {
    return this.num > 0n;
  }

  public isNegative(): boolean {
    return this.num < 0n;
  }

  public isInteger(): boolean {
    return this.den === 1n;
  }

  public neg(): Rational {
    if (this.num === 0n) return Rational.ZERO;
    return new Rational(-this.num, this.den, true);
  }

  public abs(): Rational {
    if (this.num >= 0n) return this;
    return new Rational(-this.num, this.den, true);
  }

  public add(other: Rational): Rational {
    if (this.num === 0n) return other;
    if (other.num === 0n) return this;
    if (this.den === other.den) {
      return new Rational(this.num + other.num, this.den);
    }
    return new Rational(this.num * other.den + other.num * this.den, this.den * other.den);
  }

  public sub(other: Rational): Rational {
    if (other.num === 0n) return this;
    if (this.num === 0n) return other.neg();
    if (this.den === other.den) {
      return new Rational(this.num - other.num, this.den);
    }
    return new Rational(this.num * other.den - other.num * this.den, this.den * other.den);
  }

  public mul(other: Rational): Rational {
    if (this.num === 0n || other.num === 0n) return Rational.ZERO;
    if (this.den === 1n && other.den === 1n) {
      return new Rational(this.num * other.num, 1n, true);
    }
    return new Rational(this.num * other.num, this.den * other.den);
  }

  public div(other: Rational): Rational {
    if (other.num === 0n) {
      throw new RangeError("Division by zero Rational");
    }
    if (this.num === 0n) return Rational.ZERO;
    return new Rational(this.num * other.den, this.den * other.num);
  }

  public cmp(other: Rational): number {
    if (this.num === other.num && this.den === other.den) return 0;
    const lhs = this.num * other.den;
    const rhs = other.num * this.den;
    return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
  }

  public equals(other: Rational): boolean {
    return this.num === other.num && this.den === other.den;
  }

  /** Largest integer <= this rational. */
  public floor(): bigint {
    if (this.den === 1n) return this.num;
    const q = this.num / this.den;
    const r = this.num % this.den;
    if (r < 0n) return q - 1n;
    return q;
  }

  /** Smallest integer >= this rational. */
  public ceil(): bigint {
    if (this.den === 1n) return this.num;
    const q = this.num / this.den;
    const r = this.num % this.den;
    if (r > 0n) return q + 1n;
    return q;
  }

  /** Fractional part `this - floor(this)` in `[0, 1)`. */
  public frac(): Rational {
    if (this.den === 1n) return Rational.ZERO;
    const fl = this.floor();
    return new Rational(this.num - fl * this.den, this.den, true);
  }

  public toNumber(): number {
    if (this.num === 0n) return 0;
    if (this.den === 1n) return Number(this.num);
    // Avoid BigInt -> Number overflow when numerator and denominator are both huge
    const nStr = (this.num < 0n ? -this.num : this.num).toString();
    const dStr = this.den.toString();
    if (nStr.length > 300 || dStr.length > 300) {
      const scale = Math.min(nStr.length, dStr.length) - 18;
      if (scale > 0) {
        const divPow = 10n ** BigInt(scale);
        return Number(this.num / divPow) / Number(this.den / divPow);
      }
    }
    return Number(this.num) / Number(this.den);
  }

  public toString(): string {
    return this.den === 1n ? this.num.toString() : `${this.num}/${this.den}`;
  }

  /** Raises this rational to an integer power (positive, zero, or negative). */
  public pow(exp: number): Rational {
    if (!Number.isInteger(exp)) {
      throw new RangeError(`Rational.pow requires an integer exponent, got ${exp}`);
    }
    if (exp === 0) return Rational.ONE;
    if (this.num === 0n) {
      if (exp < 0) throw new RangeError("Division by zero in Rational.pow with negative exponent");
      return Rational.ZERO;
    }
    if (exp < 0) {
      const e = BigInt(-exp);
      const invNum = this.num < 0n ? (e % 2n === 1n ? -this.den : this.den) : this.den;
      const absNum = this.num < 0n ? -this.num : this.num;
      return new Rational(invNum ** e, absNum ** e, true);
    }
    const e = BigInt(exp);
    return new Rational(this.num ** e, this.den ** e, true);
  }

  /** Maximum bit length of |num| and den, used to bound fixpoint fraction growth. */
  public bitLength(): number {
    const absNum = this.num < 0n ? -this.num : this.num;
    const nBits = absNum === 0n ? 1 : absNum.toString(2).length;
    const dBits = this.den.toString(2).length;
    return nBits > dBits ? nBits : dBits;
  }

  /**
   * Formats this rational:
   * - `"exact"` (default): terminating decimals print as decimals (`0.3`), non-terminating as `p/q` (`1/3`).
   * - `"decimal"`: terminating decimals print as decimals, non-terminating rounded to `digits` fractional digits.
   * - `"approx"`: prints rounded decimal approximation prefixed with `≈` when non-terminating.
   * - `"mixed"`: prints non-terminating improper fractions as `2 1/3`.
   * - `"parens"`: prints repeating decimal expansion as `2.(3)`.
   * - `"overline"`: prints repeating decimal expansion with U+0305 combining overline (`2.3̅`).
   * - `"unicode"`: prints non-terminating fractions with Unicode super/subscripts (`2¹/₃`).
   */
  public format(mode: RationalFormatMode = "exact", digits = 12): string {
    if (this.den === 1n) return this.num.toString();

    let d = this.den;
    let pow2 = 0;
    let pow5 = 0;
    while (d % 2n === 0n) {
      d /= 2n;
      pow2++;
    }
    while (d % 5n === 0n) {
      d /= 5n;
      pow5++;
    }

    if (d === 1n) {
      const k = Math.max(pow2, pow5);
      const factor = 2n ** BigInt(k - pow2) * 5n ** BigInt(k - pow5);
      const sign = this.num < 0n ? "-" : "";
      const absScaled = ((this.num < 0n ? -this.num : this.num) * factor).toString();
      if (absScaled.length <= k) {
        return `${sign}0.${"0".repeat(k - absScaled.length)}${absScaled}`;
      }
      const intPart = absScaled.slice(0, absScaled.length - k);
      const fracPart = absScaled.slice(absScaled.length - k);
      return `${sign}${intPart}.${fracPart}`;
    }

    const sign = this.num < 0n ? "-" : "";
    const absNum = this.num < 0n ? -this.num : this.num;

    if (mode === "exact") {
      return `${this.num}/${this.den}`;
    }

    if (mode === "mixed") {
      const whole = absNum / this.den;
      const rem = absNum % this.den;
      return whole === 0n ? `${sign}${rem}/${this.den}` : `${sign}${whole} ${rem}/${this.den}`;
    }

    if (mode === "unicode") {
      const whole = absNum / this.den;
      const rem = absNum % this.den;
      const frac = `${toSuper(rem)}/${toSub(this.den)}`;
      return whole === 0n ? `${sign}${frac}` : `${sign}${whole}${frac}`;
    }

    if (mode === "parens" || mode === "overline") {
      const whole = absNum / this.den;
      let rem = absNum % this.den;
      const seen = new Map<bigint, number>();
      const decDigits: string[] = [];
      const maxPeriod = 128;
      let repeatStart = -1;
      while (rem !== 0n && decDigits.length < maxPeriod) {
        if (seen.has(rem)) {
          repeatStart = seen.get(rem)!;
          break;
        }
        seen.set(rem, decDigits.length);
        rem *= 10n;
        decDigits.push((rem / this.den).toString());
        rem %= this.den;
      }
      if (repeatStart !== -1) {
        const prefix = decDigits.slice(0, repeatStart).join("");
        const rep = decDigits.slice(repeatStart).join("");
        if (mode === "parens") {
          return `${sign}${whole}.${prefix}(${rep})`;
        }
        const overlined = rep
          .split("")
          .map((ch) => `${ch}\u0305`)
          .join("");
        return `${sign}${whole}.${prefix}${overlined}`;
      }
    }

    const scale = 10n ** BigInt(Math.max(1, digits));
    let q = (absNum * scale) / this.den;
    const rem = (absNum * scale) % this.den;
    if (rem * 2n >= this.den) q += 1n;
    const qStr = q.toString().padStart(digits + 1, "0");
    const intPart = qStr.slice(0, qStr.length - digits);
    const fracPart = qStr.slice(qStr.length - digits).replace(/0+$/, "");
    const body = fracPart.length > 0 ? `${sign}${intPart}.${fracPart}` : `${sign}${intPart}`;
    return mode === "approx" || mode === "parens" || mode === "overline" ? `≈${body}` : body;
  }
}
