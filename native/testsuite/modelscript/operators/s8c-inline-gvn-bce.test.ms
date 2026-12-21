// SPDX-License-Identifier: AGPL-3.0-or-later
// Track S8C tests: auto-inlining heuristics, GVN/commutative CSE, value-struct CSE safety,
// and extended loop bounds-check elision (len-alias and offset bounds).
import { Add } from "@modelscript/std/core/ops";

let gBase: i32 = 100;

function pureAdd(a: i32, b: i32): i32 {
  return a + b;
}

function pureSquare(x: i32): i32 {
  return x * x;
}

function pureQuad(x: i32): i32 {
  return pureSquare(pureSquare(x));
}

function pureClamp(x: i32, lo: i32, hi: i32): i32 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

@no_inline
function explicitNoInline(x: i32): i32 {
  return x * 3 + 1;
}

function readGlobalAdd(x: i32): i32 {
  return gBase + x;
}

function mutualEven(n: i32): i32 {
  if (n <= 0) return 1;
  return mutualOdd(n - 1);
}

function mutualOdd(n: i32): i32 {
  if (n <= 0) return 0;
  return mutualEven(n - 1);
}

function addrTakenHelper(x: i32): i32 {
  return x + 7;
}

struct Pair implements Add<Pair, Pair> {
  x: i32;
  y: i32;

  add(other: Pair): Pair {
    return Pair { x: this.x + other.x, y: this.y + other.y };
  }
}

class IntBuf {
  data: i32*;
  len: i32;

  constructor(data: i32*, len: i32) {
    this.data = data;
    this.len = len;
  }
}

struct IntSlice {
  data: i32*;
  len: i32;
}

@no_inline
function gvnKernel(a: i32, b: i32): i32 {
  let s = a + b;
  let p = a * b;
  let x = a ^ b;
  let lt = a < b;
  if (b + a != s) return 1;
  if (b * a != p) return 2;
  if ((b ^ a) != x) return 3;
  if ((b > a) != lt) return 4;
  if (lt) {
    let inner = b + a;
    if (inner != 18) return 5;
    // Shadow `a` inside block: must NOT reuse outer `s`.
    let a: i32 = 100;
    let shadowedSum = b + a;
    if (shadowedSum != 111) return 6;
  }
  // Outer `s` still dominates untouched.
  if (b + a != 18) return 7;
  return 0;
}

@no_inline
function gvn64Kernel(x: i64, y: i64): i32 {
  let s64 = x + y;
  if (y + x != s64) return 1;
  if (s64 != 30000000000) return 2;
  return 0;
}

export function test_auto_inline_basic(): i32 {
  if (pureAdd(19, 23) != 42) return 1;
  if (pureQuad(2) != 16) return 2;
  if (pureClamp(-5, 0, 10) != 0) return 3;
  if (pureClamp(5, 0, 10) != 5) return 4;
  if (pureClamp(99, 0, 10) != 10) return 5;
  if (explicitNoInline(4) != 13) return 6;
  return 0;
}

export function test_auto_inline_no_capture(): i32 {
  // Local `gBase` must NOT be captured by `readGlobalAdd`.
  let gBase: i32 = 9999;
  let r = readGlobalAdd(5);
  if (r != 105) return 1;
  if (gBase != 9999) return 2;
  return 0;
}

export function test_auto_inline_cycles_and_addr_taken(): i32 {
  if (mutualEven(6) != 1) return 1;
  if (mutualEven(7) != 0) return 2;
  if (mutualOdd(5) != 1) return 3;
  if (mutualOdd(4) != 0) return 4;
  let fp: (i32) => i32 = addrTakenHelper;
  if (fp(5) != 12) return 5;
  if (addrTakenHelper(10) != 17) return 6;
  return 0;
}

export function test_gvn_commutative_and_dom_if(): i32 {
  return gvnKernel(7, 11);
}

export function test_gvn_i64_and_value_struct_safe(): i32 {
  let rc = gvn64Kernel(10000000000, 20000000000);
  if (rc != 0) return rc;

  let p1 = Pair { x: 2, y: 5 };
  let p2 = Pair { x: 3, y: 7 };
  let r1 = p1 + p2;
  let r2 = p2 + p1;
  r1.x = 77;
  if (r1.x != 77) return 3;
  if (r2.x != 5 || r2.y != 12) return 4;
  return 0;
}

export function test_bce_len_alias_and_offsets(): i32 {
  let raw = [1, 2, 3, 4, 5, 6];
  unsafe {
    let arr = IntSlice { data: raw as i32*, len: 6 };
    let n = arr.len;

    // `let n = arr.len;` in for loop
    let sum1: i32 = 0;
    for (let i = 0; i < n; i += 1) {
      sum1 += arr[i];
    }
    if (sum1 != 21) return 1;

    // `i + 1 < n` accessing both `arr[i]` and `arr[i + 1]`
    let pairSum: i32 = 0;
    for (let i = 0; i + 1 < n; i += 1) {
      pairSum += arr[i] + arr[i + 1];
    }
    // (1+2)+(2+3)+(3+4)+(4+5)+(5+6) = 3+5+7+9+11 = 35
    if (pairSum != 35) return 2;

    // `i < arr.len - 2` accessing `arr[i + 2]` and `arr[i]`
    let tripleDiff: i32 = 0;
    for (let i = 0; i < arr.len - 2; i += 1) {
      tripleDiff += arr[i + 2] - arr[i];
    }
    // (3-1)+(4-2)+(5-3)+(6-4) = 8
    if (tripleDiff != 8) return 3;

    // `i = 1; i < n` accessing `arr[i - 1]` and `arr[i]`
    let stepSum: i32 = 0;
    for (let i = 1; i < n; i += 1) {
      stepSum += arr[i] - arr[i - 1];
    }
    if (stepSum != 5) return 4;
  }
  return 0;
}

export function test_bce_while_len_alias(): i32 {
  let raw = [1, 2, 3, 4, 5, 6];
  unsafe {
    let buf = new IntBuf(raw as i32*, 6);
    let m = buf.len;
    let sum2: i32 = 0;
    let k = 0;
    while (k < m) {
      sum2 += buf.data[k];
      k += 1;
    }
    if (sum2 != 21) return 1;
  }
  return 0;
}
