// SPDX-License-Identifier: AGPL-3.0-or-later
// Closed-world 1-arg and 2-arg union multi-dispatch (`collide(Circle | Rect, Circle | Rect)`).

struct Circle {
  r: i32;
}

struct Rect {
  w: i32;
  h: i32;
}

function area(c: Circle): i32 {
  return c.r * c.r * 3;
}

function area(r: Rect): i32 {
  return r.w * r.h;
}

function collide(a: Circle, b: Circle): i32 {
  return 1;
}

function collide(a: Circle, b: Rect): i32 {
  return 2;
}

function collide(a: Rect, b: Circle): i32 {
  return 3;
}

function collide(a: Rect, b: Rect): i32 {
  return 4;
}

function dispatchArea(s: Circle | Rect): i32 {
  return area(s);
}

function dispatchCollide(a: Circle | Rect, b: Circle | Rect): i32 {
  return collide(a, b);
}

export function test_union_multidispatch(): i32 {
  let c = Circle { r: 2 };
  let r = Rect { w: 4, h: 5 };
  if (area(c) != 12) return 1;
  if (area(r) != 20) return 2;
  if (dispatchArea(c) != 12) return 3;
  if (dispatchArea(r) != 20) return 4;
  if (collide(c, c) != 1) return 5;
  if (collide(c, r) != 2) return 6;
  if (collide(r, c) != 3) return 7;
  if (collide(r, r) != 4) return 8;
  if (dispatchCollide(c, c) != 1) return 9;
  if (dispatchCollide(c, r) != 2) return 10;
  if (dispatchCollide(r, c) != 3) return 11;
  if (dispatchCollide(r, r) != 4) return 12;
  return 0;
}
