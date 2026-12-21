// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: overlapping mutable borrows
struct Pair {
  x: i32;
  y: i32;
}

function mutateBoth(a: i32*, b: i32*): void {
  unsafe {
    *a = *a + 1;
    *b = *b + 2;
  }
}

export function main(): i32 {
  let p = Pair { x: 1, y: 2 };
  mutateBoth(&p.x, &p.x);
  return p.x;
}
