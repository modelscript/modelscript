// SPDX-License-Identifier: AGPL-3.0-or-later
// Physical units (f64<m>, f64<s>, f64<m/s>, f64<kg>, f64<J>) and in-body require/ensure contracts.

function distanceTraveled(v0: f64<m/s>, a: f64<m/s^2>, t: f64<s>): f64<m> {
  require t >= 0.0 s;
  ensure result == v0 * t + 0.5 * a * t * t;
  return v0 * t + 0.5 * a * t * t;
}

function velocityAfter(v0: f64<m/s>, a: f64<m/s^2>, t: f64<s>): f64<m/s> {
  require t >= 0.0 s;
  return v0 + a * t;
}

function kineticEnergy(mass: f64<kg>, speed: f64<m/s>): f64<J> {
  require mass >= 0.0 kg;
  ensure result >= 0.0 J;
  return 0.5 * mass * speed * speed;
}

export function main(): i32 {
  let mass: f64<kg> = 2.0 kg;
  let v0: f64<m/s> = 3.0 m / 1.0 s;
  let accel: f64<m/s^2> = 2.0 m / (1.0 s * 1.0 s);
  let dt: f64<s> = 4.0 s;

  let dist: f64<m> = distanceTraveled(v0, accel, dt);
  let vFinal: f64<m/s> = velocityAfter(v0, accel, dt);
  let ke: f64<J> = kineticEnergy(mass, vFinal);

  if (dist != 28.0 m) return 1;
  if (vFinal != 11.0 m / 1.0 s) return 2;
  if (ke != 121.0 J) return 3;

  println("d=" + format(dist as f64) + "m v=" + format(vFinal as f64) + "m/s KE=" + format(ke as f64) + "J");
  return 0;
}
