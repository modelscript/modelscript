// SPDX-License-Identifier: AGPL-3.0-or-later
// Positive borrow-exclusivity & aliasing test:
// disjoint field borrows (&p.x, &p.y), disjoint constant array index borrows (&arr[0], &arr[1]),
// valid view read before owner mutation, and overlapping borrows inside `unsafe { ... }`.
import { Vector } from "@modelscript/std/coll/vector";

struct Pair {
  x: i32;
  y: i32;
}

function swapValues(a: i32*, b: i32*): void {
  unsafe {
    let tmp = *a;
    *a = *b;
    *b = tmp;
  }
}

export function main(): i32 {
  let p = Pair { x: 10, y: 20 };
  swapValues(&p.x, &p.y);
  if (p.x != 20 || p.y != 10) return 1;

  let arr: i32[2] = [1, 2];
  swapValues(&arr[0], &arr[1]);
  if (arr[0] != 2 || arr[1] != 1) return 2;

  unsafe {
    swapValues(&p.x, &p.x);
  }

  let v = new Vector<i32>(4);
  v.push(7);
  let sl = v.asSlice();
  let n = sl.len;
  v.push(8);
  if (n != 1 || v.len != 2) return 3;

  return 0;
}
