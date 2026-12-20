// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: expected Point, got Vec2
struct Point {
  x: i32;
  y: i32;
}

struct Vec2 {
  dx: f64;
  dy: f64;
}

function takePoint(p: Point): i32 {
  return p.x;
}

export function main(): i32 {
  let v = Vec2 { dx: 1.0, dy: 2.0 };
  return takePoint(v);
}
