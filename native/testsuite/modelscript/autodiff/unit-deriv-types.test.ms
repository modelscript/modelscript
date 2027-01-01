// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests SI unit-annotated physical functions differentiated via AD intrinsics:
//   x(t) : m  ->  v(t) = dx/dt : m/s  ->  a(t) = d^2x/dt^2 : m/s^2
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import { Dual, grad, hessian, valueAndGrad } from "@modelscript/std/math/autodiff";

// Position under constant acceleration: x(t) = 0.5 * g * t^2 + v0 * t
function projectilePos(t: f64<s>): f64<m> {
  let tRaw = t as f64;
  return (4.9 * tRaw * tRaw + 3.0 * tRaw) as f64<m>;
}

function projectilePosDual(t: Dual): Dual {
  return t.square().scale(4.9).add(t.scale(3.0));
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_unit_derivative_types(): i32 {
  arenaInit(16);

  // Verify SI-typed primal evaluates identically to dual primal at t = 2s.
  let t: f64<s> = 2.0 as f64<s>;
  let pos: f64<m> = projectilePos(t);
  let posRaw = pos as f64;
  if (!approxEq(posRaw, 25.6, 1e-12)) return 1;

  // First derivative: velocity in m/s at t = 2s -> 9.8 * 2 + 3 = 22.6 m/s
  let vg = valueAndGrad(projectilePosDual, 2.0);
  if (!approxEq(vg.value, posRaw, 1e-12)) return 2;
  let vel: f64<m/s> = vg.grad as f64<m/s>;
  if (!approxEq(vel as f64, 22.6, 1e-12)) return 3;

  // Second derivative: acceleration in m/s^2 -> 9.8 m/s^2
  let acc: f64<m/s^2> = hessian(projectilePosDual, 2.0) as f64<m/s^2>;
  if (!approxEq(acc as f64, 9.8, 1e-4)) return 4;

  // Direct grad on unit-aware function value matches velocity
  let g = grad(projectilePosDual, 0.0);
  if (!approxEq(g, 3.0, 1e-12)) return 5;

  return 0;
}
