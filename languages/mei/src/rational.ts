// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Exact reduced rational number for musical duration and meter arithmetic.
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
export const RATIONAL_ONE: Rational = { num: 1, den: 1 };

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

const VALID_MEI_DURATIONS: Readonly<Record<string, Rational>> = {
  long: { num: 4, den: 1 },
  breve: { num: 2, den: 1 },
  "1": { num: 1, den: 1 },
  "2": { num: 1, den: 2 },
  "4": { num: 1, den: 4 },
  "8": { num: 1, den: 8 },
  "16": { num: 1, den: 16 },
  "32": { num: 1, den: 32 },
  "64": { num: 1, den: 64 },
};

/**
 * Parses MEI `@dur` (`1`, `2`, `4`, `8`, `16`, `32`, `64`, `breve`, `long`)
 * and optional `@dots` into an exact whole-note fraction `Rational`.
 */
export function parseMeiDuration(dur: string | undefined, dots?: string | undefined): Rational | null {
  if (!dur) return null;
  const base = VALID_MEI_DURATIONS[dur.trim()];
  if (!base) return null;

  if (!dots || dots.trim() === "") return base;
  if (!/^\d+$/.test(dots.trim())) return null;
  const dotCount = Number.parseInt(dots.trim(), 10);
  if (dotCount === 0) return base;

  const scaleDen = 2 ** dotCount;
  const scaleNum = 2 ** (dotCount + 1) - 1;
  return mulRational(base, rational(scaleNum, scaleDen));
}
