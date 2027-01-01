// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test for `jvp`, `vjp`, `hvp`, `jacobian`, `hessian`, and `vmap`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import {
  Dual,
  hessian,
  hvp,
  jacobian,
  jvp,
  vjp,
  vmap,
} from "@modelscript/std/math/autodiff";

function quarticDual(x: Dual): Dual {
  // f(x) = x^4 - 3*x^2 + 2*x
  // f'(x) = 4*x^3 - 6*x + 2
  // f''(x) = 12*x^2 - 6
  return x.powInt(4).sub(x.square().scale(3.0)).add(x.scale(2.0));
}

function squareScalar(x: f64): f64 {
  return x * x;
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_jvp_vjp_hvp_vmap(): i32 {
  arenaInit(16);

  let x = 2.0;
  // f(2) = 16 - 12 + 4 = 8
  // f'(2) = 32 - 12 + 2 = 22
  // f''(2) = 48 - 6 = 42

  // 1. Forward-mode JVP with tangent seed v = 3.0 -> tangent = 66.0
  let jRes = jvp(quarticDual, x, 3.0);
  if (!approxEq(jRes.primal, 8.0, 1e-12)) return 1;
  if (!approxEq(jRes.tangent, 66.0, 1e-12)) return 2;

  // 2. Reverse-mode VJP with cotangent seed dy = -0.5 -> -11.0
  let vRes = vjp(quarticDual, x, -0.5);
  if (!approxEq(vRes, -11.0, 1e-12)) return 3;

  // 3. Adjoint consistency: <jvp(f, x, v), dy> == <v, vjp(f, x, dy)>
  let v = 1.75;
  let dy = -2.25;
  let lhs = jvp(quarticDual, x, v).tangent * dy;
  let rhs = v * vjp(quarticDual, x, dy);
  if (!approxEq(lhs, rhs, 1e-11)) return 4;

  // 4. Jacobian (1x1 scalar)
  if (!approxEq(jacobian(quarticDual, x), 22.0, 1e-12)) return 5;

  // 5. Hessian & HVP: f''(2) = 42, HVP with v = 5 -> 210
  if (!approxEq(hessian(quarticDual, x), 42.0, 1e-4)) return 6;
  if (!approxEq(hvp(quarticDual, x, 5.0), 210.0, 1e-3)) return 7;

  // 6. Batched vmap over f64 array
  let n = 4;
  unsafe {
    let xs = alloc((n * 8) as usize) as f64*;
    let ys = alloc((n * 8) as usize) as f64*;
    xs[0] = 1.0;
    xs[1] = 2.0;
    xs[2] = 3.0;
    xs[3] = -4.0;
    vmap(squareScalar, xs, ys, n);
    if (!approxEq(ys[0], 1.0, 1e-12)) return 8;
    if (!approxEq(ys[1], 4.0, 1e-12)) return 9;
    if (!approxEq(ys[2], 9.0, 1e-12)) return 10;
    if (!approxEq(ys[3], 16.0, 1e-12)) return 11;
  }

  return 0;
}
