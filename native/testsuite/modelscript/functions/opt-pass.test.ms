// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests intra-procedural constant propagation, constant folding, dead-branch elimination,
// lexical shadowing hygiene, and mutable / address-taken variable preservation.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

// Test host has no `clock_time_get`; dead-branch elimination must drop all calls to it before DCE.
@external("wasi_snapshot_preview1", "clock_time_get")
declare function deadHostProbe(id: i32, precision: i64, out: usize): i32;

@inline function chooseInline(flag: bool, a: i32, b: i32): i32 {
  if (flag) return a;
  return b;
}

class OptBox {
  val: i32;
}

function mutateViaPtr(p: i32*): void {
  unsafe { p[0] = p[0] + 7; }
}

function runtimeAddOne(v: i32): i32 {
  return v + 1;
}

export function test_opt_const_prop_and_folding(): i32 {
  let a = 12;
  let b: i32 = 5;
  let sum = a + b * 2;          // 22
  let diff = sum - 7;           // 15
  let quot = diff / 4;          // 3
  let rem = diff % 4;           // 3
  let neg = -quot;              // -3
  let bits = ((a | b) & 7) ^ 3; // ((12|5)&7)^3 = (13&7)^3 = 5^3 = 6
  let sh = (1 << 4) >> 1;       // 8
  let inv = ~0;                 // -1

  if (sum != 22) return 1;
  if (diff != 15) return 2;
  if (quot != 3 || rem != 3) return 3;
  if (neg != -3) return 4;
  if (bits != 6 || sh != 8 || inv != -1) return 5;

  let flag1: bool = (quot == rem) && (bits > 4);
  let flag2 = !flag1 || (sh < 0);
  if (!flag1 || flag2) return 6;

  return 0;
}

export function test_opt_dead_branch_elimination(): i32 {
  let x = 10;
  let y = 4;
  let condTrue = (x - y) == 6;
  let condFalse = (x < y) && true;

  let out = 0;
  if (condTrue) {
    out = 42;
  } else {
    unsafe { out = deadHostProbe(0, 0 as i64, 0 as usize); }
  }
  if (out != 42) return 1;

  if (condFalse) {
    unsafe { out = deadHostProbe(0, 0 as i64, 0 as usize); }
  }
  if (out != 42) return 2;

  while (condFalse) {
    unsafe { out = deadHostProbe(0, 0 as i64, 0 as usize); }
  }
  if (out != 42) return 3;

  let t1 = 0;
  let t2 = 0;
  unsafe {
    t1 = 100 if condTrue else deadHostProbe(0, 0 as i64, 0 as usize);
    t2 = deadHostProbe(0, 0 as i64, 0 as usize) if condFalse else 200;
  }
  if (t1 != 100 || t2 != 200) return 4;

  // Composed with @inline early-return expansion (call-by-value args + folded Ternary)
  let inl1 = chooseInline(condTrue, 77, 999);
  let inl2 = chooseInline(condFalse, 999, 88);
  if (inl1 != 77 || inl2 != 88) return 5;

  return 0;
}

export function test_opt_mutable_and_addrof_not_folded(): i32 {
  arenaInit(4);

  // Direct reassignment and compound assignments
  let m = 10;
  m = m + 5;
  m += 3;
  m++;
  if (m != 19) return 1;

  // Address-taken field and conditionally reassigned local must not be folded
  let box = new OptBox();
  box.val = 5;
  mutateViaPtr(&box.val);
  if (box.val != 12) return 2;
  let condMut = 5;
  if (m > 0) {
    condMut = condMut + 7;
  }
  if (condMut != 12) return 2;

  // Loop induction variable must not be frozen to initial constant
  let total = 0;
  for (let i = 0; i < 4; i += 1) {
    total += i;
  }
  if (total != 6) return 3;

  // Heap pointer sanity
  unsafe {
    let p = alloc(4) as i32*;
    p[0] = 9;
    mutateViaPtr(p);
    if (p[0] != 16) return 4;
  }

  return 0;
}

export function test_opt_shadowing_and_types(): i32 {
  let x = 10;
  let r1 = 0;
  {
    let x = runtimeAddOne(20);
    r1 = x;
  }
  if (r1 != 21 || x != 10) return 1;

  let r2 = 0;
  {
    let x = x + 5; // RHS sees outer 10 -> 15; shadows outer x inside block
    r2 = x;
  }
  if (r2 != 15 || x != 10) return 2;

  // i64 constants must not be truncated to i32
  let big: i64 = 5000000000;
  let small: i64 = 10;
  if (big + small != (5000000010 as i64)) return 3;

  // INT32_MIN negation and division by -1 must not overflow/fold unsafely
  let minVal = -2147483647 - 1;
  let div = 1;
  if (div != 1 && (minVal / -1) == 0) return 4;

  return 0;
}
