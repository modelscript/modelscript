// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Exact reduced rational number for ABC Music Notation meter and duration arithmetic.
 */
export interface Rational {
  readonly num: number;
  readonly den: number;
}

export function gcd(a: number, b: number): number {
  let x = Math.abs(a);
  let y = Math.abs(b);
  while (y !== 0) {
    const t = x % y;
    x = y;
    y = t;
  }
  return x === 0 ? 1 : x;
}

export function rational(num: number, den = 1): Rational {
  if (den === 0) throw new RangeError("Rational denominator cannot be zero.");
  if (num === 0) return { num: 0, den: 1 };
  const sign = den < 0 ? -1 : 1;
  const g = gcd(num, den);
  return { num: (sign * num) / g, den: Math.abs(den) / g };
}

export const RATIONAL_ZERO: Rational = { num: 0, den: 1 };

export function addRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function mulRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.num, a.den * b.den);
}

export function compareRational(a: Rational, b: Rational): number {
  const diff = a.num * b.den - b.num * a.den;
  return diff < 0 ? -1 : diff > 0 ? 1 : 0;
}

export function equalsRational(a: Rational, b: Rational): boolean {
  return a.num * b.den === b.num * a.den;
}

export function formatRational(r: Rational): string {
  return r.den === 1 ? String(r.num) : `${r.num}/${r.den}`;
}

export function isPowerOfTwo(n: number): boolean {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

/**
 * Parses an ABC `M:` meter value (`C`, `C|`, `none`, `4/4`, `6/8`, etc.).
 * Returns `null` for invalid meters; returns `"free"` for `M:none`.
 */
export function parseAbcMeter(raw: string): Rational | "free" | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed === "C") return rational(4, 4);
  if (trimmed === "C|") return rational(2, 2);
  if (trimmed.toLowerCase() === "none") return "free";

  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(trimmed);
  if (!m) return null;
  const num = Number.parseInt(m[1]!, 10);
  const den = Number.parseInt(m[2]!, 10);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return null;
  }
  return rational(num, den);
}

/**
 * Parses an ABC `L:` unit note length (`1/4`, `1/8`, `1/16`, etc.).
 */
export function parseAbcUnitLength(raw: string): Rational | null {
  const trimmed = raw.trim();
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(trimmed);
  if (!m) return null;
  const num = Number.parseInt(m[1]!, 10);
  const den = Number.parseInt(m[2]!, 10);
  if (num !== 1 || !isPowerOfTwo(den)) return null;
  return rational(num, den);
}

/**
 * Computes the default ABC unit note length `L:` derived from meter `M:`
 * per ABC 2.1 specification (`< 3/4` => `1/16`, `>= 3/4` => `1/8`).
 */
export function defaultAbcUnitLength(meter: Rational | "free" | null): Rational {
  if (!meter || meter === "free") return rational(1, 8);
  return compareRational(meter, rational(3, 4)) < 0 ? rational(1, 16) : rational(1, 8);
}

/**
 * Parses an ABC length multiplier suffix (e.g., `""`, `"2"`, `"/2"`, `"/"`, `"//"`, `"3/2"`, `"3/"`).
 */
export function parseAbcLengthMultiplier(suffix: string): Rational | null {
  if (suffix === "") return rational(1, 1);
  if (/^\d+$/.test(suffix)) {
    const n = Number.parseInt(suffix, 10);
    return n > 0 ? rational(n, 1) : null;
  }
  if (/^\/+$/.test(suffix)) {
    return rational(1, 2 ** suffix.length);
  }
  const fracMatch = /^(\d*)\/(\d*)$/.exec(suffix);
  if (fracMatch) {
    const num = fracMatch[1] ? Number.parseInt(fracMatch[1], 10) : 1;
    const den = fracMatch[2] ? Number.parseInt(fracMatch[2], 10) : 2;
    if (num <= 0 || den <= 0) return null;
    return rational(num, den);
  }
  return null;
}
