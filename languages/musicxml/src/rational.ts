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

export function addRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den + b.num * a.den, a.den * b.den);
}

export function subRational(a: Rational, b: Rational): Rational {
  return rational(a.num * b.den - b.num * a.den, a.den * b.den);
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

/**
 * Computes expected MusicXML measure duration in division ticks:
 * `divisions * beats * 4 / beatType` as an exact reduced `Rational`.
 */
export function expectedMusicXmlMeasureDuration(divisions: number, beats: number, beatType: number): Rational | null {
  if (
    !Number.isInteger(divisions) ||
    !Number.isInteger(beats) ||
    !Number.isInteger(beatType) ||
    divisions <= 0 ||
    beats <= 0 ||
    beatType <= 0
  ) {
    return null;
  }
  return rational(divisions * beats * 4, beatType);
}
