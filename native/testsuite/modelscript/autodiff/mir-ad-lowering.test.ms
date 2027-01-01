// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --verify-mir
// Verifies that `lowerAdIntrinsics` emits structurally valid, verified SSA-MIR
// specializations for `grad`, `valueAndGrad`, `jvp`, `vjp`, `hvp`, `jacobian`,
// `hessian`, `vmap`, and `enclose` without breaking `verifyMir`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import {
  Dual,
  Interval,
  enclose,
  grad,
  hessian,
  hvp,
  jacobian,
  jvp,
  valueAndGrad,
  vjp,
  vmap,
} from "@modelscript/std/math/autodiff";

// Pure scalar f64 function eligible for direct MIR AD/interval specialization.
export function energy(x: f64): f64 {
  return 0.5 * x * x + 2.0 * x;
}

function energyDual(x: Dual): Dual {
  return x.square().scale(0.5).add(x.scale(2.0));
}

function energyIv(x: Interval): Interval {
  return x.square().mul(Interval.point(0.5)).add(x.mul(Interval.point(2.0)));
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  return abs(a - b) <= tol;
}

export function test_mir_ad_lowering(): i32 {
  arenaInit(16);

  if (!approxEq(energy(4.0), 16.0, 1e-12)) return 1;
  if (!approxEq(grad(energyDual, 4.0), 6.0, 1e-12)) return 2;
  let vg = valueAndGrad(energyDual, 4.0);
  if (!approxEq(vg.value, 16.0, 1e-12)) return 3;
  if (!approxEq(vg.grad, 6.0, 1e-12)) return 4;
  let jv = jvp(energyDual, 4.0, 2.0);
  if (!approxEq(jv.tangent, 12.0, 1e-12)) return 5;
  if (!approxEq(vjp(energyDual, 4.0, 3.0), 18.0, 1e-12)) return 6;
  if (!approxEq(jacobian(energyDual, 4.0), 6.0, 1e-12)) return 7;
  if (!approxEq(hessian(energyDual, 4.0), 1.0, 1e-4)) return 8;
  if (!approxEq(hvp(energyDual, 4.0, 5.0), 5.0, 1e-4)) return 9;

  let iv = enclose(energyIv, 0.0, 2.0);
  if (!iv.isValid() || !iv.contains(0.0) || !iv.contains(6.0)) return 10;

  let xs: f64[2] = [1.0, 2.0];
  let ys: f64[2] = [0.0, 0.0];
  unsafe { vmap(energy, &xs[0], &ys[0], 2); }
  if (!approxEq(ys[0], 2.5, 1e-12)) return 11;
  if (!approxEq(ys[1], 6.0, 1e-12)) return 12;

  return 0;
}
