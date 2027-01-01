// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end test for forward-mode Dual AD: `grad`, `gradFn`, `gradFiniteDiff`, `valueAndGrad`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs, cos, exp, sin } from "@modelscript/std/core/math";
import {
  Dual,
  grad,
  gradFiniteDiff,
  gradFn,
  valueAndGrad,
} from "@modelscript/std/math/autodiff";

function polyDual(x: Dual): Dual {
  // f(x) = x^3 - 2*x + 5, f'(x) = 3*x^2 - 2
  return x.cube().sub(x.scale(2.0)).addConst(5.0);
}

function polyScalar(x: f64): f64 {
  return x * x * x - 2.0 * x + 5.0;
}

function trigExpDual(x: Dual): Dual {
  // f(x) = sin(x) * exp(x), f'(x) = (cos(x) + sin(x)) * exp(x)
  return x.sin().mul(x.exp());
}

function quotientDual(x: Dual): Dual {
  // f(x) = (x^2 + 1) / (x + 2)
  return x.square().addConst(1.0).div(x.addConst(2.0));
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_grad_and_value_and_grad(): i32 {
  arenaInit(16);

  // 1. Polynomial: at x = 2, f(2) = 9, f'(2) = 10
  let g1 = grad(polyDual, 2.0);
  if (!approxEq(g1, 10.0, 1e-12)) return 1;

  let vg1 = valueAndGrad(polyDual, 2.0);
  if (!approxEq(vg1.value, 9.0, 1e-12)) return 2;
  if (!approxEq(vg1.grad, 10.0, 1e-12)) return 3;

  // 2. Curried higher-order derivative function
  let df = gradFn(polyDual);
  if (!approxEq(df(3.0), 25.0, 1e-12)) return 4;

  // 3. Finite-difference fallback agrees with exact dual AD
  let gfd = gradFiniteDiff(polyScalar, 2.0);
  if (!approxEq(gfd, 10.0, 1e-5)) return 5;

  // 4. Product rule with transcendental functions at x = 0.7
  let x = 0.7;
  let exact = (cos(x) + sin(x)) * exp(x);
  if (!approxEq(grad(trigExpDual, x), exact, 1e-12)) return 6;

  // 5. Quotient rule at x = 1.0: f(1) = 2/3, f'(1) = (2*3 - 2) / 9 = 4/9
  let vgQ = valueAndGrad(quotientDual, 1.0);
  if (!approxEq(vgQ.value, 2.0 / 3.0, 1e-12)) return 7;
  if (!approxEq(vgQ.grad, 4.0 / 9.0, 1e-12)) return 8;

  // 6. Square root rule at x = 9.0: d/dx sqrt(x) = 1 / 6
  let gSqrt = grad((t: Dual) => t.sqrt(), 9.0);
  if (!approxEq(gSqrt, 1.0 / 6.0, 1e-12)) return 9;

  // 7. Log rule at x = 4.0: d/dx log(x) = 0.25
  let gLog = grad((t: Dual) => t.log(), 4.0);
  if (!approxEq(gLog, 0.25, 1e-12)) return 10;

  return 0;
}
