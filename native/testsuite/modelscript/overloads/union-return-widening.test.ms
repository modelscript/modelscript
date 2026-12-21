// SPDX-License-Identifier: AGPL-3.0-or-later
// Synthesized dispatcher widens heterogeneous non-void branch return types into a canonical union.

struct A { v: i32; }
struct B { f: f64; }

function extract(a: A): i32 { return a.v; }
function extract(b: B): f64 { return b.f; }

function getVal(x: A | B): i32 | f64 {
  return extract(x);
}

export function test_union_return_widening(): i32 {
  let r1 = getVal(A { v: 42 });
  if (!(r1 is i32)) return 1;
  if (r1 != 42) return 2;
  let r2 = getVal(B { f: 3.5 });
  if (!(r2 is f64)) return 3;
  if (r2 != 3.5) return 4;
  return 0;
}
