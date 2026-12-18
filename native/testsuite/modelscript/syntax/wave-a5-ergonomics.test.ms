// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave A5 ergonomics: static on struct, default interface methods, multi-trait bounds,
// T | null unifying with T?, pipeline |>, inclusive ranges ..=, and structural destructuring.

struct Point {
  x: i32;
  y: i32;

  static origin(): Point {
    return Point { x: 0, y: 0 };
  }

  static make(x: i32, y: i32): Point {
    return Point { x: x, y: y };
  }

  sum(): i32 {
    return this.x + this.y;
  }
}

interface Scorable {
  base(): i32;
  doubled(): i32 {
    return this.base() * 2;
  }
}

struct DefaultItem implements Scorable {
  v: i32;
  base(): i32 {
    return this.v;
  }
}

struct OverrideItem implements Scorable {
  v: i32;
  base(): i32 {
    return this.v;
  }
  doubled(): i32 {
    return this.v * 3;
  }
}

function scoreViaInterface(s: Scorable): i32 {
  return s.doubled();
}

interface HasA {
  getA(): i32;
}

interface HasB {
  getB(): i32;
}

struct PairAB implements HasA, HasB {
  a: i32;
  b: i32;
  getA(): i32 { return this.a; }
  getB(): i32 { return this.b; }
}

function combineAB<T: HasA + HasB>(x: T): i32 {
  return x.getA() + x.getB();
}

class Boxed {
  val: i32;
}

function unwrapOpt(b: Boxed?): i32 {
  return b?.val ?? -1;
}

function unwrapUnion(b: Boxed | null): i32 {
  if (b != null) {
    return b.val;
  }
  return -2;
}

function dbl(n: i32): i32 {
  return n * 2;
}

function add(a: i32, b: i32): i32 {
  return a + b;
}

export function test_static_struct(): i32 {
  let o = Point.origin();
  if (o.x != 0 || o.y != 0) return 1;
  let p = Point.make(3, 4);
  if (p.sum() != 7) return 2;
  return 0;
}

export function test_default_interface_methods(): i32 {
  let d = DefaultItem { v: 10 };
  let o = OverrideItem { v: 10 };
  if (d.doubled() != 20) return 1;
  if (o.doubled() != 30) return 2;
  if (scoreViaInterface(d) != 20) return 3;
  if (scoreViaInterface(o) != 30) return 4;
  return 0;
}

export function test_multi_trait_bounds(): i32 {
  let p = PairAB { a: 17, b: 25 };
  if (combineAB<PairAB>(p) != 42) return 1;
  return 0;
}

export function test_nullable_union(): i32 {
  let a: Boxed | null = null;
  let b: Boxed? = a;
  if (unwrapOpt(a) != -1) return 1;
  if (unwrapUnion(b) != -2) return 2;
  let c: null | Boxed = Boxed { val: 99 };
  let d: Boxed? = c;
  if (unwrapOpt(c) != 99) return 3;
  if (unwrapUnion(d) != 99) return 4;
  return 0;
}

export function test_pipeline(): i32 {
  let r1 = 5 |> dbl |> add(3);
  if (r1 != 13) return 1;
  let r2 = (2 + 3) |> dbl |> add(10) |> dbl;
  if (r2 != 40) return 2;
  return 0;
}

export function test_inclusive_range(): i32 {
  let sum = 0;
  for (i in 1..=5) {
    sum += i;
  }
  if (sum != 15) return 1;
  let count = 0;
  for (j in 0..=0) {
    count += 1;
  }
  if (count != 1) return 2;
  let five = 5;
  if (!(five in 1..=5)) return 3;
  if (6 in 1..=5) return 4;
  return 0;
}

export function test_structural_destructuring(): i32 {
  let p = Point.make(11, 22);
  let Point { x: a, y: b } = p;
  if (a != 11 || b != 22) return 1;
  let Point { x, y } = p;
  if (x != 11 || y != 22) return 2;
  let Point { x: onlyX, y: _ } = Point.make(7, 9);
  if (onlyX != 7) return 3;
  return 0;
}
