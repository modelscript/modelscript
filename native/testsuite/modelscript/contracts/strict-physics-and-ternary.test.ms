// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for strict verification of physical unit literals, float casts,
// syntactic identity postconditions, paired-square interval products, and ternary bounds.

@verified
function distanceTraveled(v0: f64<m/s>, a: f64<m/s^2>, t: f64<s>): f64<m> {
  require t >= 0.0 s;
  ensure result == v0 * t + 0.5 * a * t * t;
  return v0 * t + 0.5 * a * t * t;
}

@verified
function kineticEnergy(mass: f64<kg>, speed: f64<m/s>): f64<J> {
  require mass >= 0.0 kg;
  ensure result >= 0.0 J;
  return 0.5 * mass * speed * speed;
}

@verified
function castNonNeg(x: f64): f64 {
  require x >= 0.0 f64;
  ensure result >= 0.0 f64;
  return x * x * 0.5 f64;
}

@verified
function cmpSign(a: i32, b: i32): i32 {
  ensure result >= -1 && result <= 1;
  if (a != b) return -1 if a < b else 1;
  return 0;
}

@verified
function cmpSignLet(a: i32, b: i32): i32 {
  ensure result >= -2 && result <= 2;
  let s = -2 if a < b else 2;
  return s;
}

@verified
function floatTernaryBound(flag: bool): f64 {
  ensure result >= 1.0 && result <= 5.0;
  let v = 1.5 if flag else 4.5;
  return v;
}

@verified
function nonAdjSquare(a: f64, b: f64): f64 {
  require b >= 0.0;
  ensure result >= 0.0;
  return a * b * a;
}

@verified
function callPhysics(): f64<J> {
  let mass: f64<kg> = 2.0 kg;
  let v0: f64<m/s> = 3.0 m / 1.0 s;
  let accel: f64<m/s^2> = 2.0 m / (1.0 s * 1.0 s);
  let dt: f64<s> = 4.0 s;
  let dist: f64<m> = distanceTraveled(v0, accel, dt);
  if (dist != 28.0 m) return 0.0 J;
  return kineticEnergy(mass, 11.0 m / 1.0 s);
}

export function test_strict_physics_and_ternary(): i32 {
  if (callPhysics() != 121.0 J) return 1;
  if (castNonNeg(2.0 f64) != 2.0 f64) return 2;
  if (cmpSign(1, 2) != -1) return 3;
  if (cmpSign(3, 2) != 1) return 4;
  if (cmpSign(5, 5) != 0) return 5;
  if (cmpSignLet(1, 2) != -2) return 6;
  if (cmpSignLet(3, 2) != 2) return 7;
  if (floatTernaryBound(true) != 1.5) return 8;
  if (floatTernaryBound(false) != 4.5) return 9;
  if (nonAdjSquare(-3.0, 2.0) != 18.0) return 10;
  return 0;
}
