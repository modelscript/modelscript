// SPDX-License-Identifier: AGPL-3.0-or-later
// Checked postfix `!` non-null assertion with Kotlin-style narrowing.
import { arenaInit } from "@modelscript/std/mem/arena";

class Node {
  val: i32;
  next: Node?;
  constructor(val: i32, next: Node? = null) {
    this.val = val;
    this.next = next;
  }
}

struct Point {
  x: i32;
  y: i32;
}

function maybeNum(flag: bool): i32? {
  return 42 if flag else null;
}

export function test_nonnull_basic(): i32 {
  arenaInit(4);
  let a: i32? = 10;
  let b: i32 = a!;
  if (b != 10) return 1;

  // Inequality operators unaffected
  if (a! != 10) return 2;
  if (!(a! == 10)) return 3;
  let c: i32? = 20;
  if (a == c) return 4;
  if (!(a != c)) return 5;

  // Function call result unwrap
  if (maybeNum(true)! != 42) return 6;

  // Template string interpolation
  let s = `val=${a!}`;
  if (s != "val=10") return 7;

  // Value-struct optional
  let p: Point? = Point { x: 3, y: 4 };
  let pv: Point = p!;
  if (pv.x != 3 || pv.y != 4) return 8;

  // Slice optional
  let arr: i32[] = [7, 8, 9];
  let optArr: i32[]? = arr;
  if (optArr![1] != 8) return 9;

  return 0;
}

export function test_nonnull_chain_and_narrow(): i32 {
  arenaInit(4);
  let n3 = new Node(30, null);
  let n2 = new Node(20, n3);
  let n1: Node? = new Node(10, n2);

  // Narrowing after standalone `n1!`
  let v0 = n1!.val;
  if (v0 != 10) return 1;
  let v1 = n1.val;
  if (v1 != 10) return 2;

  // Chained `!`
  if (n1.next!.next!.val != 30) return 3;

  // Narrowing of member path `holder.next!`
  let holder = new Node(1, new Node(99, null));
  let hVal = holder.next!.val;
  if (hVal != 99) return 4;
  if (holder.next.val != 99) return 5;

  return 0;
}
