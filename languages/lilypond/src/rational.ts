// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Exact reduced rational number for GNU LilyPond duration and bar-check arithmetic.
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
 * Parses a LilyPond duration string (e.g., `"4"`, `"8."`, `"16.."`, `"1"`, `"2"`)
 * into an exact whole-note `Rational`.
 */
export function parseLilypondDuration(raw: string): Rational | null {
  const m = /^(\d+)(\.*)$/.exec(raw.trim());
  if (!m) return null;
  const baseDen = Number.parseInt(m[1]!, 10);
  if (!isPowerOfTwo(baseDen) || baseDen > 128) return null;

  const base = rational(1, baseDen);
  const dotCount = (m[2] ?? "").length;
  if (dotCount === 0) return base;

  const scaleNum = 2 ** (dotCount + 1) - 1;
  const scaleDen = 2 ** dotCount;
  return mulRational(base, rational(scaleNum, scaleDen));
}

/**
 * Parses a LilyPond `\time num/den` fraction into a whole-note `Rational`.
 */
export function parseLilypondTimeSignature(raw: string): Rational | null {
  const m = /^(\d+)\s*\/\s*(\d+)$/.exec(raw.trim());
  if (!m) return null;
  const num = Number.parseInt(m[1]!, 10);
  const den = Number.parseInt(m[2]!, 10);
  if (!Number.isInteger(num) || !Number.isInteger(den) || num <= 0 || den <= 0) {
    return null;
  }
  return rational(num, den);
}
