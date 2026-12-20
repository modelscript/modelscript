// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 Round 2: parenthesized compound unit annotations and affine temperature literals.
function approxEq(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

function specificHeatTest(cp: f64<J/(kg*K)>, m: f64<kg>, dt: f64<K>): f64<J> {
  return cp * m * dt;
}

function kineticPerMass(v: f64<m/s>): f64<(m/s)^2> {
  return v * v;
}

function invAreaTime(a: f64<1/(s*m)>): f64<1/(s*m)> {
  return a;
}

export function test_units_parens_and_affine(): i32 {
  let cp: f64<J/(kg*K)> = 4184.0 J / (1.0 kg * 1.0 K);
  let q: f64<J> = specificHeatTest(cp, 2.0 kg, 10.0 K);
  if (!approxEq(q as f64, 83680.0, 1.0e-9)) return 1;

  let v2: f64<(m/s)^2> = kineticPerMass(3.0 m / 1.0 s);
  if (!approxEq(v2 as f64, 9.0, 1.0e-9)) return 2;

  let w: f64<1/(s*m)> = invAreaTime(1.0 / (2.0 s * 2.0 m));
  if (!approxEq(w as f64, 0.25, 1.0e-9)) return 3;

  let boilC: f64<K> = 100.0 degC;
  if (!approxEq(boilC as f64, 373.15, 1.0e-9)) return 4;

  let freezeF: f64<K> = 32.0 degF;
  if (!approxEq(freezeF as f64, 273.15, 1.0e-6)) return 5;

  return 0;
}
