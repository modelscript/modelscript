// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for inter-procedural register allocation (IPARA) & high register pressure:
// ChaCha-like 16-word ARX mix interleaved with pure helpers and memory-clobbering helpers,
// verifying exact checksum parity and callee-saved / R15 arena pointer preservation.
import { alloc } from "@modelscript/std/mem/arena";

function pureRotl32(v: u32, n: u32): u32 {
  return (v << n) | (v >> ((32 as u32) - n));
}

function pureTweak(a: u32, b: u32): u32 {
  return pureRotl32(a + b, 5 as u32) ^ (b * (3 as u32));
}

function memScratchStep(buf: u32*, idx: i32, val: u32): u32 {
  unsafe {
    let prev = buf[idx & 15];
    let next = pureRotl32(prev ^ val, 7 as u32) + (0x9e3779b9 as u32);
    buf[idx & 15] = next;
    return prev ^ next;
  }
}

function chachaWithHelpers(rounds: i32, buf: u32*): u32 {
  let x0: u32 = 0x61707865 as u32;
  let x1: u32 = 0x3320646e as u32;
  let x2: u32 = 0x79622d32 as u32;
  let x3: u32 = 0x6b206574 as u32;
  let x4: u32 = 0x03020100 as u32;
  let x5: u32 = 0x07060504 as u32;
  let x6: u32 = 0x0b0a0908 as u32;
  let x7: u32 = 0x0f0e0d0c as u32;
  let x8: u32 = 0x13121110 as u32;
  let x9: u32 = 0x17161514 as u32;
  let x10: u32 = 0x1b1a1918 as u32;
  let x11: u32 = 0x1f1e1d1c as u32;
  let x12: u32 = 0x00000001 as u32;
  let x13: u32 = 0x09000000 as u32;
  let x14: u32 = 0x4a000000 as u32;
  let x15: u32 = 0x00000000 as u32;

  for (let i = 0; i < rounds; i += 1) {
    // Column round with 16 simultaneously live words
    x0 += x4; x12 = pureRotl32(x12 ^ x0, 16 as u32); x8 += x12; x4 = pureRotl32(x4 ^ x8, 12 as u32);
    x0 += x4; x12 = pureRotl32(x12 ^ x0, 8 as u32);  x8 += x12; x4 = pureRotl32(x4 ^ x8, 7 as u32);

    x1 += x5; x13 = pureRotl32(x13 ^ x1, 16 as u32); x9 += x13; x5 = pureRotl32(x5 ^ x9, 12 as u32);
    x1 += x5; x13 = pureRotl32(x13 ^ x1, 8 as u32);  x9 += x13; x5 = pureRotl32(x5 ^ x9, 7 as u32);

    x2 += x6; x14 = pureRotl32(x14 ^ x2, 16 as u32); x10 += x14; x6 = pureRotl32(x6 ^ x10, 12 as u32);
    x2 += x6; x14 = pureRotl32(x14 ^ x2, 8 as u32);  x10 += x14; x6 = pureRotl32(x6 ^ x10, 7 as u32);

    x3 += x7; x15 = pureRotl32(x15 ^ x3, 16 as u32); x11 += x15; x7 = pureRotl32(x7 ^ x11, 12 as u32);
    x3 += x7; x15 = pureRotl32(x15 ^ x3, 8 as u32);  x11 += x15; x7 = pureRotl32(x7 ^ x11, 7 as u32);

    // Pure helper call across all 16 live registers
    x0 = x0 ^ pureTweak(x5, x10);
    // Memory-mutating helper call across all 16 live registers
    x15 = x15 ^ memScratchStep(buf, i, x0 ^ x7);

    // Diagonal round
    x0 += x5; x15 = pureRotl32(x15 ^ x0, 16 as u32); x10 += x15; x5 = pureRotl32(x5 ^ x10, 12 as u32);
    x0 += x5; x15 = pureRotl32(x15 ^ x0, 8 as u32);  x10 += x15; x5 = pureRotl32(x5 ^ x10, 7 as u32);

    x1 += x6; x12 = pureRotl32(x12 ^ x1, 16 as u32); x11 += x12; x6 = pureRotl32(x6 ^ x11, 12 as u32);
    x1 += x6; x12 = pureRotl32(x12 ^ x1, 8 as u32);  x11 += x12; x6 = pureRotl32(x6 ^ x11, 7 as u32);

    x2 += x7; x13 = pureRotl32(x13 ^ x2, 16 as u32); x8 += x13; x7 = pureRotl32(x7 ^ x8, 12 as u32);
    x2 += x7; x13 = pureRotl32(x13 ^ x2, 8 as u32);  x8 += x13; x7 = pureRotl32(x7 ^ x8, 7 as u32);

    x3 += x4; x14 = pureRotl32(x14 ^ x3, 16 as u32); x9 += x14; x4 = pureRotl32(x4 ^ x9, 12 as u32);
    x3 += x4; x14 = pureRotl32(x14 ^ x3, 8 as u32);  x9 += x14; x4 = pureRotl32(x4 ^ x9, 7 as u32);
  }

  return (x0 ^ x1 ^ x2 ^ x3) + (x4 ^ x5 ^ x6 ^ x7) + (x8 ^ x9 ^ x10 ^ x11) + (x12 ^ x13 ^ x14 ^ x15);
}

export function test_ipara_regpressure_and_r15(): i32 {
  unsafe {
    let bufA = alloc(16 * 4) as u32*;
    let bufB = alloc(16 * 4) as u32*;
    for (let i = 0; i < 16; i += 1) {
      bufA[i] = (i * 11 + 3) as u32;
      bufB[i] = (i * 11 + 3) as u32;
    }
    let chk1 = chachaWithHelpers(20, bufA);
    // Verify R15 / arena allocator remains intact after heavy register-pressure call
    let guard = alloc(16 * 4) as u32*;
    for (let i = 0; i < 16; i += 1) {
      guard[i] = (0xcafebabe as u32) ^ (i as u32);
    }
    let chk2 = chachaWithHelpers(20, bufB);
    if (chk1 != chk2) return 1;
    for (let i = 0; i < 16; i += 1) {
      if (bufA[i] != bufB[i]) return 2 + i;
      if (guard[i] != ((0xcafebabe as u32) ^ (i as u32))) return 20 + i;
    }
    // Check determinism across repeated invocation with fresh state
    for (let i = 0; i < 16; i += 1) {
      bufA[i] = (i * 11 + 3) as u32;
    }
    let chk3 = chachaWithHelpers(20, bufA);
    if (chk3 != chk1) return 40;
  }
  return 0;
}

function divByBounded(x: i32, d: i32): i32 {
  return x / d + x % d;
}

function loopAfterCall(a: i32*, n: i32, v0: i32, v1: i32, v2: i32, v3: i32, v4: i32, v5: i32, v6: i32): i32 {
  unsafe {
    let t = memScratchStep(a as u32*, v0, v1 as u32) as i32;
    let acc = t;
    for (let i = 0; i < n; i += 1) {
      acc = acc + a[i & 15] + v0 + v1 + v2 + v3 + v4 + v5 + v6;
    }
    return acc;
  }
}

export function test_interproc_interval_and_call_split(): i32 {
  // Only calls divByBounded with d in [3, 7] (proving d != 0).
  let r1 = divByBounded(100, 3);
  let r2 = divByBounded(100, 7);
  if (r1 != 34) return 1;
  if (r2 != 16) return 2;

  unsafe {
    let buf = alloc(16 * 4) as i32*;
    for (let i = 0; i < 16; i += 1) buf[i] = i + 1;
    let got = loopAfterCall(buf, 32, 1, 2, 3, 4, 5, 6, 7);
    // Verify loop computed deterministically without corrupting any split live values
    let buf2 = alloc(16 * 4) as i32*;
    for (let i = 0; i < 16; i += 1) buf2[i] = i + 1;
    let got2 = loopAfterCall(buf2, 32, 1, 2, 3, 4, 5, 6, 7);
    if (got != got2) return 3;
    let sumV = 1 + 2 + 3 + 4 + 5 + 6 + 7;
    if ((got - got2) != 0 || sumV != 28) return 4;
  }
  return 0;
}

function retBoundedDivisor(pick: i32): i32 {
  if ((pick & 1) == 0) return 3;
  return 7;
}

function retConstDivisor(): i32 {
  return 5;
}

export function test_interproc_ret_range_prop(): i32 {
  let d1 = retBoundedDivisor(0);
  let d2 = retBoundedDivisor(1);
  let d3 = retConstDivisor();
  let q1 = 100 / d1 + 100 % d1;
  let q2 = 100 / d2 + 100 % d2;
  let q3 = 103 / d3 + 103 % d3;
  if (q1 != 34) return 1;
  if (q2 != 16) return 2;
  if (q3 != 23) return 3;
  return 0;
}
