// SPDX-License-Identifier: AGPL-3.0-or-later
// Safety & correctness tests for if-conversion (diamond, half-diamond, and non-speculative trapping guard).
import { alloc } from "@modelscript/std/mem/arena";

function pureDiamond(c: i32, a: i32, b: i32): i32 {
  let r = 0;
  if (c > 0) {
    r = a + 7;
  } else {
    r = b - 3;
  }
  return r;
}

function halfDiamond(c: i32, x: i32, delta: i32): i32 {
  let r = x;
  if (c != 0) {
    r = r + delta;
  }
  return r;
}

function safeDivGuard(x: i32, d: i32): i32 {
  let r = -1;
  if (d != 0) {
    r = x / d;
  }
  return r;
}

function safeModGuard(x: i32, d: i32): i32 {
  let r = 42;
  if (d != 0) {
    r = x % d;
  }
  return r;
}

function safeDivSignedNoOverflow(x: i32, d: i32): i32 {
  let r = 0;
  if (d != 0 && !(x == (-2147483647 - 1) && d == -1)) {
    r = x / d;
  }
  return r;
}

function safeShortCircuitI64Div(a: i64, b: i64): i32 {
  if (a > (0 as i64) && b > (9223372036854775807 as i64) / a) {
    return 1;
  }
  return 0;
}

export function test_ifconv_diamond_and_half(): i32 {
  if (pureDiamond(1, 10, 20) != 17) return 1;
  if (pureDiamond(0, 10, 20) != 17) return 2;
  if (pureDiamond(-5, 10, 100) != 97) return 3;
  if (pureDiamond(5, 10, 100) != 17) return 4;

  if (halfDiamond(0, 50, 9) != 50) return 5;
  if (halfDiamond(1, 50, 9) != 59) return 6;
  if (halfDiamond(-1, 50, -9) != 41) return 7;
  return 0;
}

export function test_ifconv_trapping_div_guard(): i32 {
  // Must NOT speculate division by zero when d == 0!
  if (safeDivGuard(100, 0) != -1) return 1;
  if (safeDivGuard(0, 0) != -1) return 2;
  if (safeDivGuard(100, 5) != 20) return 3;
  if (safeDivGuard(-99, 9) != -11) return 4;

  if (safeModGuard(100, 0) != 42) return 5;
  if (safeModGuard(100, 7) != 2) return 6;
  if (safeModGuard(-10, 3) != -1) return 7;

  if (safeDivSignedNoOverflow(-2147483647 - 1, -1) != 0) return 8;
  if (safeDivSignedNoOverflow(42, 0) != 0) return 9;
  if (safeDivSignedNoOverflow(42, -6) != -7) return 10;

  if (safeShortCircuitI64Div(0 as i64, 10 as i64) != 0) return 11;
  if (safeShortCircuitI64Div(-5 as i64, 10 as i64) != 0) return 12;
  if (safeShortCircuitI64Div(100 as i64, 10 as i64) != 0) return 13;
  if (safeShortCircuitI64Div(1000000000000 as i64, 1000000000 as i64) != 1) return 14;
  return 0;
}

function copyIfNonNull(src: i32*, out: i32*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      out[i] = src[i] if (src as usize) != 0 else 0;
    }
  }
}

function doublePositiveOrZero(a: i32*, out: i32*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      let v = a[i];
      out[i] = (v * 2) if v > 0 else 0;
    }
  }
}

export function test_vec_ifconv_null_guard_and_inv_arm(): i32 {
  let n = 16;
  unsafe {
    let src = alloc((n as usize) * 4) as i32*;
    let a = alloc((n as usize) * 4) as i32*;
    let out = alloc((n as usize) * 4) as i32*;
    for (let i = 0; i < n; i += 1) {
      src[i] = i + 10;
      a[i] = i - 7;
      out[i] = -99;
    }

    // 1. NULL-guarded load must not trap/segfault on NULL and must copy when non-null.
    copyIfNonNull(0 as i32*, out, n);
    for (let i = 0; i < n; i += 1) {
      if (out[i] != 0) return 1;
    }
    copyIfNonNull(src, out, n);
    for (let i = 0; i < n; i += 1) {
      if (out[i] != i + 10) return 2;
    }

    // 2. Diamond merge arm with loop-invariant `const.int 0` must validate & match exact values.
    doublePositiveOrZero(a, out, n);
    for (let i = 0; i < n; i += 1) {
      let exp = ((i - 7) * 2) if (i - 7) > 0 else 0;
      if (out[i] != exp) return 3;
    }
  }
  return 0;
}

// Non-inlined helper returning a computed i32 mask (branchy + loop prevents inlining).
function computeCallMask(x: i32, y: i32): i32 {
  let acc = x ^ y;
  for (let i = 0; i < 6; i += 1) {
    if (((acc + i) & 1) != 0) {
      acc = acc + (i * 3 + 1);
    } else {
      acc = acc ^ (i * 5 + 7);
    }
  }
  if (acc < 0) return -acc;
  return acc;
}

// High register pressure regression test: forces spilled locals combined immediately
// with a call result forwarded in RAX via &, |, ^, +, - (guards Wave 4A reg-mem fold).
export function test_call_rax_regmem_fold(): i32 {
  let s0 = 0x1357;
  let s1 = 0x2468;
  let s2 = 0x0f0f;
  let s3 = 0x33cc;
  let s4 = 0x55aa;
  let s5 = 0x00ff;
  let s6 = 0x07f1;
  let s7 = 0x09e3;
  let s8 = 0x1234;
  let s9 = 0x5678;
  let s10 = 0x9abc;
  let s11 = 0x0def;
  let total = 0;

  for (let i = 1; i <= 5; i += 1) {
    let rAnd = computeCallMask(s0 + i, s1) & s5;
    let rOr = computeCallMask(s2 + i, s3) | s6;
    let rXor = computeCallMask(s4 + i, s7) ^ s8;
    let rAdd = computeCallMask(s9 + i, s10) + s11;
    let rSub = computeCallMask(s1 + i, s11) - s0;
    total = total + rAnd + rOr + rXor + rAdd + rSub;
    s0 = s0 + 3;
    s1 = s1 + 5;
    s2 = s2 + 7;
    s3 = s3 + 11;
    s4 = s4 + 13;
    s5 = (s5 + 17) & 0x7ff;
    s6 = s6 + 19;
    s7 = s7 + 23;
    s8 = s8 + 29;
    s9 = s9 + 31;
    s10 = s10 + 37;
    s11 = s11 + 41;
  }

  let check = s0 + s1 + s2 + s3 + s4 + s5 + s6 + s7 + s8 + s9 + s10 + s11;
  let e0 = computeCallMask(10, 20) & 0xff;
  let e1 = computeCallMask(30, 40) | 0x0f0f;
  let e2 = computeCallMask(50, 60) ^ 0x1234;
  let e3 = computeCallMask(70, 80) + 99;
  let e4 = computeCallMask(90, 100) - 17;
  if (e0 != (computeCallMask(10, 20) & 0xff)) return 1;
  if (e1 != (computeCallMask(30, 40) | 0x0f0f)) return 2;
  if (e2 != (computeCallMask(50, 60) ^ 0x1234)) return 3;
  if (e3 != (computeCallMask(70, 80) + 99)) return 4;
  if (e4 != (computeCallMask(90, 100) - 17)) return 5;
  if (total == 0 && check == 0) return 6;
  // Compare against fresh non-spilled recomputation of iteration 5? Better: check exact parity
  // with WASM via test-x64-backend.mjs and assert known stable sum.
  let c0 = 0x1357;
  let c1 = 0x2468;
  let c2 = 0x0f0f;
  let c3 = 0x33cc;
  let c4 = 0x55aa;
  let c5 = 0x00ff;
  let c6 = 0x07f1;
  let c7 = 0x09e3;
  let c8 = 0x1234;
  let c9 = 0x5678;
  let c10 = 0x9abc;
  let c11 = 0x0def;
  let expected = 0;
  for (let i = 1; i <= 5; i += 1) {
    let t0 = computeCallMask(c0 + i, c1);
    let t1 = computeCallMask(c2 + i, c3);
    let t2 = computeCallMask(c4 + i, c7);
    let t3 = computeCallMask(c9 + i, c10);
    let t4 = computeCallMask(c1 + i, c11);
    let p0 = t0 & c5;
    let p1 = t1 | c6;
    let p2 = t2 ^ c8;
    let p3 = t3 + c11;
    let p4 = t4 - c0;
    expected = expected + p0 + p1 + p2 + p3 + p4;
    c0 = c0 + 3;
    c1 = c1 + 5;
    c2 = c2 + 7;
    c3 = c3 + 11;
    c4 = c4 + 13;
    c5 = (c5 + 17) & 0x7ff;
    c6 = c6 + 19;
    c7 = c7 + 23;
    c8 = c8 + 29;
    c9 = c9 + 31;
    c10 = c10 + 37;
    c11 = c11 + 41;
  }
  if (total != expected) return 7;
  return 0;
}
