// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 3 Round 2: Direct MIR -> WASM and MIR -> C23 backend parity test.
// Covers tail recursion, SROA/Mem2Reg value structs, SCCP/strength reduction,
// GVN/LICM, inlining, f32/f64, signed/unsigned/i64/narrow ints, casts,
// bitwise ops, &&/||, ternary, switch, loops, globals, strings, and heap RecordLit.

let gCounter: i32 = 10;
let gNeg: i32 = -7;
let gFloat: f64 = 2.5;

struct Pair {
  a: i32;
  b: i32;
}

class HeapNode {
  val: i32;
  tag: i32;
}

function sumTail(n: i32, acc: i32): i32 {
  if (n <= 0) return acc;
  return sumTail(n - 1, acc + n);
}

function addInline(x: i32, y: i32): i32 {
  return x + y;
}

function gvnLicmKernel(n: i32, x: i32, y: i32): i32 {
  let acc = 0;
  let i = 0;
  while (i < n) {
    let k1 = x * 8 + y;
    let k2 = x * 8 + y;
    acc += k1 + k2 + i;
    i += 1;
  }
  return acc;
}

function switchFn(x: i32): i32 {
  switch (x) {
    case 0: return 10;
    case 1: return 20;
    case 2: return 30;
    default: return -1;
  }
}

export function test_tailrec_and_inline(): i32 {
  let s = sumTail(100, 0);
  if (s != 5050) return 1;
  let r = addInline(20, 22);
  if (r != 42) return 2;
  return 0;
}

export function test_sroa_value_struct(): i32 {
  let p = Pair { a: 17, b: 25 };
  let q = Pair { a: p.a + 3, b: p.b - 5 };
  if (q.a + q.b != 40) return 1;
  return 0;
}

export function test_sccp_gvn_licm(): i32 {
  let a = 3 * 16; // strength-reducible / foldable
  let b = 48;
  if (a != b) return 1;
  let total = gvnLicmKernel(5, 2, 3);
  // k = 19, per iter 38 + i -> 5*38 + (0+1+2+3+4) = 190 + 10 = 200
  if (total != 200) return 2;
  return 0;
}

export function test_floats_and_casts(): i32 {
  let x: f64 = 1.5;
  let y: f64 = 2.25;
  let z: f64 = x * y + 0.625; // 3.375 + 0.625 = 4.0
  if (z != 4.0) return 1;
  let f: f32 = 3.5 as f32;
  let fd: f64 = f as f64;
  if (fd != 3.5) return 2;
  let truncI: i32 = (7.9 as f64) as i32;
  if (truncI != 7) return 3;
  return 0;
}

export function test_signed_unsigned_i64_narrow(): i32 {
  let u: u32 = 0xfffffffe as u32;
  let uShr: u32 = u >> 1;
  if (uShr != (0x7fffffff as u32)) return 1;
  let s: i32 = -8;
  let sShr: i32 = s >> 2;
  if (sShr != -2) return 2;
  let b: u8 = 250 as u8;
  let bw: u8 = (b + (10 as u8)) as u8;
  if ((bw as i32) != 4) return 3;
  let x64: i64 = 10000000000 as i64;
  let y64: i64 = 2345678901 as i64;
  if (x64 + y64 != (12345678901 as i64)) return 4;
  return 0;
}

export function test_bitwise_shortcircuit_ternary_switch(): i32 {
  let mask = (0x5a & 0x3f) | 0x80;
  mask = mask ^ 0x0f;
  if (mask != 0x95) return 1;
  let hit = false;
  let sc = false && (hit = true);
  if (sc || hit) return 2;
  let sc2 = true || (hit = true);
  if (!sc2 || hit) return 3;
  let tv = 100 if (mask == 0x95) else 200;
  if (tv != 100) return 4;
  if (switchFn(0) != 10 || switchFn(2) != 30 || switchFn(9) != -1) return 5;
  return 0;
}

export function test_globals_strings_and_heap_record(): i32 {
  if (gCounter != 10) return 1;
  if (gNeg != -7) return 2;
  if (gFloat != 2.5) return 3;
  gCounter += 5;
  if (gCounter != 15) return 4;
  let msg = "mir";
  if ((msg[0] as i32) != 109 || (msg[1] as i32) != 105 || (msg[2] as i32) != 114 || (msg[3] as i32) != 0) return 5;
  let hn = HeapNode { val: 77, tag: 9 };
  if (hn.val + hn.tag != 86) return 6;
  return 0;
}
