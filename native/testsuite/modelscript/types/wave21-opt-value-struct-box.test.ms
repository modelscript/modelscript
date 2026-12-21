// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 21 regression test: copying a value struct containing an optional nested value struct
// (`struct Outer { inner: Inner?; }`) must emit `Inner__vbox` (and transitive `Leaf__vbox`)
// via the clone/boxClone fixpoint loop without any code constructing `Inner?` or `Leaf?` explicitly.

struct Leaf {
  value: i32;
}

struct Inner {
  leaf: Leaf?;
  tag: i32;
}

struct Outer {
  inner: Inner?;
  id: i32;
}

function copyOuter(a: Outer): Outer {
  let b = a;
  return b;
}

export function test_opt_value_struct_box_emitted(): i32 {
  let a = Outer { inner: null, id: 5 };
  let b = copyOuter(a);
  b.id = 6;
  if (a.id != 5) return 1;
  if (b.id != 6) return 2;
  if (a.inner != null) return 3;
  if (b.inner != null) return 4;
  return 0;
}

export function test_opt_value_struct_chained_copy(): i32 {
  let x = Outer { inner: null, id: 42 };
  let y = x;
  let z = y;
  y.id = 99;
  if (x.id != 42) return 1;
  if (y.id != 99) return 2;
  if (z.id != 42) return 3;
  return 0;
}
