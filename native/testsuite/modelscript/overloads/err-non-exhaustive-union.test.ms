// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: non-exhaustive overload dispatch

struct Circle { r: i32; }
struct Rect { w: i32; h: i32; }
struct Triangle { b: i32; h: i32; }

function area(c: Circle): i32 { return c.r; }
function area(r: Rect): i32 { return r.w * r.h; }

function compute(s: Circle | Rect | Triangle): i32 {
  return area(s);
}

export function test_err_non_exhaustive(): i32 {
  let c = Circle { r: 2 };
  return compute(c);
}
