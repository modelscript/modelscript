// SPDX-License-Identifier: AGPL-3.0-or-later
// Interfaces are usable as value types: parameters, locals, fields and return types, with dynamic dispatch.

interface Sink {
  put(v: i32): i32;
}

interface Shape {
  area(): i32;
  scale(k: i32): void;
}

class Counter implements Sink {
  total: i32;
  put(v: i32): i32 {
    this.total += v;
    return this.total;
  }
}

class Doubler implements Sink {
  seen: i32;
  put(v: i32): i32 {
    this.seen += 1;
    return v * 2;
  }
}

class Square implements Shape {
  side: i32;
  area(): i32 { return this.side * this.side; }
  scale(k: i32): void { this.side = this.side * k; }
}

class Rect implements Shape {
  w: i32;
  h: i32;
  area(): i32 { return this.w * this.h; }
  scale(k: i32): void {
    this.w = this.w * k;
    this.h = this.h * k;
  }
}

// A value struct implementor is boxed (copied) on conversion.
struct Tally implements Sink {
  n: i32;
  put(v: i32): i32 {
    this.n += v;
    return this.n;
  }
}

class Pipeline {
  first: Sink;
  second: Sink;
}

function feed(s: Sink, n: i32): i32 {
  return s.put(n);
}

function pick(useDoubler: bool): Sink {
  if (useDoubler) return Doubler { seen: 0 };
  return Counter { total: 100 };
}

function totalArea(a: Shape, b: Shape): i32 {
  return a.area() + b.area();
}

export function test_interface_param(): i32 {
  let c = Counter { total: 0 };
  feed(c, 3);
  if (feed(c, 4) != 7) return 1;
  if (c.total != 7) return 2;
  return 0;
}

export function test_two_implementors_one_variable(): i32 {
  let s: Sink = Counter { total: 10 };
  if (s.put(5) != 15) return 1;
  s = Doubler { seen: 0 };
  if (s.put(5) != 10) return 2;
  return 0;
}

export function test_interface_return_type(): i32 {
  let a = pick(true);
  let b = pick(false);
  if (a.put(4) != 8) return 1;
  if (b.put(1) != 101) return 2;
  return 0;
}

export function test_interface_fields(): i32 {
  let p = Pipeline { first: Counter { total: 0 }, second: Doubler { seen: 0 } };
  if (p.first.put(2) != 2) return 1;
  if (p.second.put(2) != 4) return 2;
  if (p.first.put(3) != 5) return 3;
  return 0;
}

export function test_void_and_multiple_methods(): i32 {
  let sq = Square { side: 3 };
  let r = Rect { w: 2, h: 5 };
  if (totalArea(sq, r) != 19) return 1;
  let shape: Shape = sq;
  shape.scale(2);
  if (shape.area() != 36) return 2;
  if (sq.side != 6) return 3;
  return 0;
}

function makeTallySink(init: i32): Sink {
  let t = Tally { n: init };
  return t;
}

function clobberShadowStack(): i32 {
  let a = Tally { n: 111111 };
  let b = Tally { n: 222222 };
  let c = Tally { n: 333333 };
  return a.n + b.n + c.n;
}

export function test_value_struct_is_boxed(): i32 {
  let t = Tally { n: 0 };
  let boxed: Sink = t;
  boxed.put(5);
  if (boxed.put(1) != 6) return 1;
  if (t.n != 0) return 2;
  return 0;
}

export function test_returned_boxed_value_struct_survives_stack_unwind(): i32 {
  let s = makeTallySink(40);
  if (clobberShadowStack() != 666666) return 1;
  if (s.put(2) != 42) return 2;
  if (clobberShadowStack() != 666666) return 3;
  if (s.put(8) != 50) return 4;
  return 0;
}
