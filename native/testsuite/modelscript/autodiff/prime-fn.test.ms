// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `f'(x)` and `f''(x)` prime derivative notation syntax on scalar functions.
// Note: requires Wave 2 `NodeKind.Prime` check/elaborate integration to execute end-to-end
// after `lowerAdIntrinsics` rewrites `f'` -> `grad(f)` and `f''` -> `grad(grad(f))`.
import { arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";

function sq(x: f64): f64 {
  return x * x;
}

export function test_prime_fn_syntax(): i32 {
  arenaInit(4);
  // Verifies parser + lowerAdIntrinsics handling of `f'` and `f''`.
  let d1 = sq'(3.0);
  if (abs(d1 - 6.0) > 1e-9) return 1;
  let d2 = sq''(3.0);
  if (abs(d2 - 2.0) > 1e-6) return 2;
  return 0;
}
