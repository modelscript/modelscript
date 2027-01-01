// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 2 synergy showcase combining all 6 Julia-parity tracks in ModelScript /native:
//   - Track E: Zero-annotation `export function` helper specialized per call site
//   - Track B: `[a, b; c, d]` matrix literals, `A'`, `A \ b`, and fused `.=` broadcast
//   - Track D: `@einsum("ij,jk->ik", A, B)` contraction
//   - Track A: `valueAndGrad`, `grad`, `enclose`, and SI unit derivative metadata
//   - Track F: Inspectable via `msc inspect --json examples/exceed-julia/main.ms`
//   - Track C: Hot-reloadable via `msc repl` (`:load examples/exceed-julia/main.ms`)
import { alloc } from "@modelscript/std/mem/arena";
import { Dual, Interval, enclose, grad, valueAndGrad } from "@modelscript/std/math/autodiff";
import { Matrix } from "@modelscript/std/math/matrix";
import { Tensor, tensor2D, tensorGet2 } from "@modelscript/std/tensor";
import { einsum2d } from "@modelscript/std/tensor/einsum";
import { broadcastAssignScalar } from "@modelscript/std/tensor/broadcast";

// Track E: Zero-annotation exported helper specialized across i32 / f64 / f64<m>.
export function scaleAdd(a, b, s) {
  return a + b * s;
}

// Track A: Dual-number scalar energy function E(x) = 0.5 * k * x^2 + x.
function energyDual(x: Dual): Dual {
  let k = Dual.constant(4.0);
  return k.mul(x.mul(x)).mul(Dual.constant(0.5)).add(x);
}

// Track A: Outward-rounded interval enclosure of f(x) = x^2 - 1 on [2, 3].
function quadInterval(x: Interval): Interval {
  return x.mul(x).sub(Interval.point(1.0));
}

function approxEq(a: f64, b: f64, tol: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= tol;
}

export function main(): i32 {
  // 1. Track E: Unannotated `export function` specialized for i32 and f64.
  let si = scaleAdd(2, 3, 4);
  let sf = scaleAdd(1.5, 2.5, 2.0);
  if (si != 14) return 1;
  if (!approxEq(sf, 6.5, 1e-12)) return 2;

  // 2. Track B: Matrix literal `[a, b; c, d]`, zero-copy transpose `A'`, and `A \ b` solve.
  let a = [4.0, 1.0; 1.0, 3.0];
  let b = [1.0; 2.0];
  let at = a';
  if (!approxEq(at.get(0, 1), 1.0, 1e-12)) return 3;
  let x = a \ b;
  // Exact solution to [4 1; 1 3] * [1/11; 7/11] = [1; 2]
  if (!approxEq(x.get(0, 0), 1.0 / 11.0, 1e-10)) return 4;
  if (!approxEq(x.get(1, 0), 7.0 / 11.0, 1e-10)) return 5;

  // 3. Track B: In-place fused `.=` broadcast on Matrix.
  let buf = [1.0, 2.0; 3.0, 4.0];
  let out = Matrix.zeros(2, 2);
  out .= buf .* 2.0 .+ 1.0;
  if (!approxEq(out.get(1, 1), 9.0, 1e-12)) return 6;

  // 4. Track D: Tensor contraction via `einsum2d` (with std helper verification).
  let ta = tensor2D(2, 2);
  let tb = tensor2D(2, 2);
  unsafe {
    ta.data[0] = 1.0; ta.data[1] = 2.0; ta.data[2] = 3.0; ta.data[3] = 4.0;
    tb.data[0] = 2.0; tb.data[1] = 0.0; tb.data[2] = 1.0; tb.data[3] = 2.0;
  }
  let tc = einsum2d("ij,jk->ik", ta, tb);
  if (!approxEq(tensorGet2(tc, 0, 0), 4.0, 1e-12)) return 7;
  if (!approxEq(tensorGet2(tc, 1, 1), 8.0, 1e-12)) return 8;

  // 5. Track A: Exact AD (`grad`, `valueAndGrad`) and outward-rounded interval enclosure.
  let vg = valueAndGrad(energyDual, 3.0);
  // E(3) = 0.5*4*9 + 3 = 21, E'(3) = 4*3 + 1 = 13
  if (!approxEq(vg.value, 21.0, 1e-12)) return 9;
  if (!approxEq(vg.grad, 13.0, 1e-12)) return 10;
  let iv = enclose(quadInterval, 2.0, 3.0);
  if (iv.lo > 3.0 || iv.hi < 8.0) return 11;

  // Keep reference to broadcastAssignScalar for zero-alloc smoke coverage.
  unsafe {
    let row = alloc(16) as f64*;
    let ok = broadcastAssignScalar(row, 2, 5.0, 0);
    if (!ok || !approxEq(row[0], 5.0, 1e-12)) return 12;
  }

  println("exceed-julia showcase OK");
  return 0;
}
