// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time SI dimensional analysis / units as zero-cost types.

function kineticEnergy(m: f64<kg>, v: f64<m/s>): f64<J> {
  return 0.5 * m * v * v;
}

export function main(): i32 {
  // Basic distance, time, velocity
  let d: f64<m> = 10.0 m;
  let t: f64<s> = 2.0 s;
  let v: f64<m/s> = d / t;
  if (v != 5.0 m / 1.0 s) return 1;

  // Metric prefix scaling at compile time
  let t2: f64<s> = 500 ms;
  if (t2 != 0.5 s) return 2;
  let d2: f64<m> = 1.5 km;
  if (d2 != 1500.0 m) return 3;
  let m_g: f64<kg> = 500 g;
  if (m_g != 0.5 kg) return 4;

  // Derived SI algebra: V * A == W, kg * m/s^2 == N, 1/s == Hz
  let p: f64<W> = 5.0 V * 2.0 A;
  if (p != 10.0 W) return 5;

  let f: f64<N> = 2.0 kg * (3.0 m / (1.0 s * 1.0 s));
  if (f != 6.0 N) return 6;

  // Structural dimension equivalence: N == kg*m/s^2
  let f2: f64<kg*m/s^2> = f;
  if (f2 != 6.0 N) return 7;

  let a: f64<m/s^2> = 9.8 m / (1.0 s * 1.0 s);
  let f_grav: f64<N> = 10.0 kg * a;
  if (f_grav != 98.0 N) return 8;

  let freq: f64<1/s> = 1.0 / (0.25 s);
  if (freq != 4.0 Hz) return 9;

  // Dimension cancellation & scalar scaling
  let ratio: f64 = 10.0 m / 2.0 m;
  if (ratio != 5.0) return 10;

  let scaled: f64<m> = 2.0 * (5.0 m);
  if (scaled != 10.0 m) return 11;

  // Unary negation preserves dimension
  let negD: f64<m> = -d;
  if (negD + d != 0.0 m) return 12;

  // Function with unit parameter and return types
  let ke: f64<J> = kineticEnergy(2.0 kg, 3.0 m / 1.0 s);
  if (ke != 9.0 J) return 13;

  // Explicit boundary cast to/from plain f64
  let raw: f64 = d as f64;
  if (raw != 10.0) return 14;
  let back: f64<m> = raw as f64<m>;
  if (back != 10.0 m) return 15;

  return 0;
}
