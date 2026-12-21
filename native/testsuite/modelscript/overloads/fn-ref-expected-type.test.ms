// SPDX-License-Identifier: AGPL-3.0-or-later
// First-class function reference disambiguated by expected function type annotation.

function inc(x: i32): i32 { return x + 1; }
function inc(x: f64): f64 { return x + 1.0; }

export function test_fn_ref_expected_type(): i32 {
  let f: (x: i32) => i32 = inc;
  let g: (x: f64) => f64 = inc;
  if (f(41) != 42) return 1;
  if (g(2.0) != 3.0) return 2;
  return 0;
}
