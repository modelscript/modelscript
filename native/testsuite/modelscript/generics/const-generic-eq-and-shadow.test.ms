// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression tests for:
// 1. Element-wise `==` / `!=` on value structs containing inline fixed-size arrays (`T[N]`),
//    both for primitive elements (`i32[4]`) and nested value-struct elements (`Point[2]`).
// 2. Const-generic parameter shadowing by method parameters (`getAt(N: i32)`) and local `let N`.
// 3. `requires` / `ensures` contracts lowered on generic struct methods.

struct Point {
  x: i32;
  y: i32;
}

struct FixedBuf<T, const N: usize> {
  data: T[N];
  len: i32;

  capacity(): usize {
    return N;
  }

  push(v: T): bool {
    if ((this.len as usize) >= N) return false;
    this.data[this.len] = v;
    this.len += 1;
    return true;
  }

  getAt(N: i32): T
    requires(N >= 0 && N < this.len)
  {
    return this.data[N];
  }

  shadowLocal(): i32 {
    let cap = N as i32;
    let N = 10;
    return cap + N;
  }
}

export function test_inline_array_struct_equality(): i32 {
  let b1 = FixedBuf<i32, 4> { len: 0 };
  b1.push(10);
  b1.push(20);
  b1.push(30);
  b1.push(40);

  let b2 = b1;
  if (!(b1 == b2)) return 1;
  if (b1 != b2) return 2;

  b2.data[2] = 99;
  if (b1 == b2) return 3;
  if (!(b1 != b2)) return 4;

  // Verify `b1` was not aliased by `b2`
  if (b1.data[2] != 30) return 5;

  // Restoring element makes them equal again
  b2.data[2] = 30;
  if (!(b1 == b2)) return 6;

  // Nested value struct elements inside inline array
  let p1 = FixedBuf<Point, 2> { len: 0 };
  p1.push(Point { x: 1, y: 2 });
  p1.push(Point { x: 3, y: 4 });
  let p2 = p1;
  if (!(p1 == p2)) return 7;
  p2.data[1].y = 99;
  if (p1 == p2) return 8;
  if (p1.data[1].y != 4) return 9;

  return 0;
}

export function test_const_generic_param_and_local_shadowing(): i32 {
  let b = FixedBuf<i32, 4> { len: 0 };
  b.push(11);
  b.push(22);
  b.push(33);
  b.push(44);

  if (b.capacity() != 4) return 1;
  if (b.getAt(0) != 11) return 2;
  if (b.getAt(1) != 22) return 3;
  if (b.getAt(2) != 33) return 4;
  if (b.getAt(3) != 44) return 5;

  // `cap` uses const-generic `N` (4), then local `let N = 10` shadows it -> 14.
  if (b.shadowLocal() != 14) return 6;

  return 0;
}
