// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for constant integer division & modulo lowering (magic multiply + shifts).
// Verifies u32, u64, i32, i64 across positive/negative divisors and edge inputs.
import { alloc } from "@modelscript/std/mem/arena";

function refDivU32(x: u32, d: u32): u32 { return x / d; }
function refModU32(x: u32, d: u32): u32 { return x % d; }
function refDivU64(x: u64, d: u64): u64 { return x / d; }
function refModU64(x: u64, d: u64): u64 { return x % d; }
function refDivI32(x: i32, d: i32): i32 { return x / d; }
function refModI32(x: i32, d: i32): i32 { return x % d; }
function refDivI64(x: i64, d: i64): i64 { return x / d; }
function refModI64(x: i64, d: i64): i64 { return x % d; }

function checkU32(x: u32, baseErr: i32): i32 {
  if (x / (1 as u32) != refDivU32(x, 1 as u32)) return baseErr + 1;
  if (x % (1 as u32) != refModU32(x, 1 as u32)) return baseErr + 2;
  if (x / (2 as u32) != refDivU32(x, 2 as u32)) return baseErr + 3;
  if (x % (2 as u32) != refModU32(x, 2 as u32)) return baseErr + 4;
  if (x / (3 as u32) != refDivU32(x, 3 as u32)) return baseErr + 5;
  if (x % (3 as u32) != refModU32(x, 3 as u32)) return baseErr + 6;
  if (x / (5 as u32) != refDivU32(x, 5 as u32)) return baseErr + 7;
  if (x % (5 as u32) != refModU32(x, 5 as u32)) return baseErr + 8;
  if (x / (7 as u32) != refDivU32(x, 7 as u32)) return baseErr + 9;
  if (x % (7 as u32) != refModU32(x, 7 as u32)) return baseErr + 10;
  if (x / (9 as u32) != refDivU32(x, 9 as u32)) return baseErr + 11;
  if (x % (9 as u32) != refModU32(x, 9 as u32)) return baseErr + 12;
  if (x / (10 as u32) != refDivU32(x, 10 as u32)) return baseErr + 13;
  if (x % (10 as u32) != refModU32(x, 10 as u32)) return baseErr + 14;
  if (x / (13 as u32) != refDivU32(x, 13 as u32)) return baseErr + 15;
  if (x % (13 as u32) != refModU32(x, 13 as u32)) return baseErr + 16;
  if (x / (16 as u32) != refDivU32(x, 16 as u32)) return baseErr + 17;
  if (x % (16 as u32) != refModU32(x, 16 as u32)) return baseErr + 18;
  if (x / (100 as u32) != refDivU32(x, 100 as u32)) return baseErr + 19;
  if (x % (100 as u32) != refModU32(x, 100 as u32)) return baseErr + 20;
  if (x / (1000003 as u32) != refDivU32(x, 1000003 as u32)) return baseErr + 21;
  if (x % (1000003 as u32) != refModU32(x, 1000003 as u32)) return baseErr + 22;
  return 0;
}

function checkU64(x: u64, baseErr: i32): i32 {
  if (x / (1 as u64) != refDivU64(x, 1 as u64)) return baseErr + 1;
  if (x % (1 as u64) != refModU64(x, 1 as u64)) return baseErr + 2;
  if (x / (2 as u64) != refDivU64(x, 2 as u64)) return baseErr + 3;
  if (x % (2 as u64) != refModU64(x, 2 as u64)) return baseErr + 4;
  if (x / (3 as u64) != refDivU64(x, 3 as u64)) return baseErr + 5;
  if (x % (3 as u64) != refModU64(x, 3 as u64)) return baseErr + 6;
  if (x / (5 as u64) != refDivU64(x, 5 as u64)) return baseErr + 7;
  if (x % (5 as u64) != refModU64(x, 5 as u64)) return baseErr + 8;
  if (x / (7 as u64) != refDivU64(x, 7 as u64)) return baseErr + 9;
  if (x % (7 as u64) != refModU64(x, 7 as u64)) return baseErr + 10;
  if (x / (9 as u64) != refDivU64(x, 9 as u64)) return baseErr + 11;
  if (x % (9 as u64) != refModU64(x, 9 as u64)) return baseErr + 12;
  if (x / (10 as u64) != refDivU64(x, 10 as u64)) return baseErr + 13;
  if (x % (10 as u64) != refModU64(x, 10 as u64)) return baseErr + 14;
  if (x / (13 as u64) != refDivU64(x, 13 as u64)) return baseErr + 15;
  if (x % (13 as u64) != refModU64(x, 13 as u64)) return baseErr + 16;
  if (x / (16 as u64) != refDivU64(x, 16 as u64)) return baseErr + 17;
  if (x % (16 as u64) != refModU64(x, 16 as u64)) return baseErr + 18;
  if (x / (100 as u64) != refDivU64(x, 100 as u64)) return baseErr + 19;
  if (x % (100 as u64) != refModU64(x, 100 as u64)) return baseErr + 20;
  if (x / (1000003 as u64) != refDivU64(x, 1000003 as u64)) return baseErr + 21;
  if (x % (1000003 as u64) != refModU64(x, 1000003 as u64)) return baseErr + 22;
  return 0;
}

function checkI32(x: i32, baseErr: i32): i32 {
  let minI32 = -2147483647 - 1;
  if (x / 1 != refDivI32(x, 1)) return baseErr + 1;
  if (x % 1 != refModI32(x, 1)) return baseErr + 2;
  if (x / 2 != refDivI32(x, 2)) return baseErr + 3;
  if (x % 2 != refModI32(x, 2)) return baseErr + 4;
  if (x / 3 != refDivI32(x, 3)) return baseErr + 5;
  if (x % 3 != refModI32(x, 3)) return baseErr + 6;
  if (x / 5 != refDivI32(x, 5)) return baseErr + 7;
  if (x % 5 != refModI32(x, 5)) return baseErr + 8;
  if (x / 7 != refDivI32(x, 7)) return baseErr + 9;
  if (x % 7 != refModI32(x, 7)) return baseErr + 10;
  if (x / 9 != refDivI32(x, 9)) return baseErr + 11;
  if (x % 9 != refModI32(x, 9)) return baseErr + 12;
  if (x / 10 != refDivI32(x, 10)) return baseErr + 13;
  if (x % 10 != refModI32(x, 10)) return baseErr + 14;
  if (x / 13 != refDivI32(x, 13)) return baseErr + 15;
  if (x % 13 != refModI32(x, 13)) return baseErr + 16;
  if (x / 16 != refDivI32(x, 16)) return baseErr + 17;
  if (x % 16 != refModI32(x, 16)) return baseErr + 18;
  if (x / 100 != refDivI32(x, 100)) return baseErr + 19;
  if (x % 100 != refModI32(x, 100)) return baseErr + 20;
  if (x / 1000003 != refDivI32(x, 1000003)) return baseErr + 21;
  if (x % 1000003 != refModI32(x, 1000003)) return baseErr + 22;
  if (x != minI32) {
    if (x / -1 != refDivI32(x, -1)) return baseErr + 23;
    if (x % -1 != refModI32(x, -1)) return baseErr + 24;
  }
  if (x / -3 != refDivI32(x, -3)) return baseErr + 25;
  if (x % -3 != refModI32(x, -3)) return baseErr + 26;
  if (x / -7 != refDivI32(x, -7)) return baseErr + 27;
  if (x % -7 != refModI32(x, -7)) return baseErr + 28;
  if (x / -8 != refDivI32(x, -8)) return baseErr + 29;
  if (x % -8 != refModI32(x, -8)) return baseErr + 30;
  if (x / -16 != refDivI32(x, -16)) return baseErr + 31;
  if (x % -16 != refModI32(x, -16)) return baseErr + 32;
  return 0;
}

function checkI64(x: i64, baseErr: i32): i32 {
  let minI64: i64 = (-9223372036854775807 as i64) - (1 as i64);
  if (x / (1 as i64) != refDivI64(x, 1 as i64)) return baseErr + 1;
  if (x % (1 as i64) != refModI64(x, 1 as i64)) return baseErr + 2;
  if (x / (2 as i64) != refDivI64(x, 2 as i64)) return baseErr + 3;
  if (x % (2 as i64) != refModI64(x, 2 as i64)) return baseErr + 4;
  if (x / (3 as i64) != refDivI64(x, 3 as i64)) return baseErr + 5;
  if (x % (3 as i64) != refModI64(x, 3 as i64)) return baseErr + 6;
  if (x / (5 as i64) != refDivI64(x, 5 as i64)) return baseErr + 7;
  if (x % (5 as i64) != refModI64(x, 5 as i64)) return baseErr + 8;
  if (x / (7 as i64) != refDivI64(x, 7 as i64)) return baseErr + 9;
  if (x % (7 as i64) != refModI64(x, 7 as i64)) return baseErr + 10;
  if (x / (9 as i64) != refDivI64(x, 9 as i64)) return baseErr + 11;
  if (x % (9 as i64) != refModI64(x, 9 as i64)) return baseErr + 12;
  if (x / (10 as i64) != refDivI64(x, 10 as i64)) return baseErr + 13;
  if (x % (10 as i64) != refModI64(x, 10 as i64)) return baseErr + 14;
  if (x / (13 as i64) != refDivI64(x, 13 as i64)) return baseErr + 15;
  if (x % (13 as i64) != refModI64(x, 13 as i64)) return baseErr + 16;
  if (x / (16 as i64) != refDivI64(x, 16 as i64)) return baseErr + 17;
  if (x % (16 as i64) != refModI64(x, 16 as i64)) return baseErr + 18;
  if (x / (100 as i64) != refDivI64(x, 100 as i64)) return baseErr + 19;
  if (x % (100 as i64) != refModI64(x, 100 as i64)) return baseErr + 20;
  if (x / (1000003 as i64) != refDivI64(x, 1000003 as i64)) return baseErr + 21;
  if (x % (1000003 as i64) != refModI64(x, 1000003 as i64)) return baseErr + 22;
  if (x != minI64) {
    if (x / (-1 as i64) != refDivI64(x, -1 as i64)) return baseErr + 23;
    if (x % (-1 as i64) != refModI64(x, -1 as i64)) return baseErr + 24;
  }
  if (x / (-3 as i64) != refDivI64(x, -3 as i64)) return baseErr + 25;
  if (x % (-3 as i64) != refModI64(x, -3 as i64)) return baseErr + 26;
  if (x / (-7 as i64) != refDivI64(x, -7 as i64)) return baseErr + 27;
  if (x % (-7 as i64) != refModI64(x, -7 as i64)) return baseErr + 28;
  if (x / (-8 as i64) != refDivI64(x, -8 as i64)) return baseErr + 29;
  if (x % (-8 as i64) != refModI64(x, -8 as i64)) return baseErr + 30;
  if (x / (-16 as i64) != refDivI64(x, -16 as i64)) return baseErr + 31;
  if (x % (-16 as i64) != refModI64(x, -16 as i64)) return baseErr + 32;
  return 0;
}

export function test_const_divmod_u32(): i32 {
  unsafe {
    let vals = alloc(8 * 4) as u32*;
    vals[0] = 0 as u32;
    vals[1] = 1 as u32;
    vals[2] = 2 as u32;
    vals[3] = 7 as u32;
    vals[4] = 1000003 as u32;
    vals[5] = 0x7fffffff as u32;
    vals[6] = 0x80000000 as u32;
    vals[7] = 0xffffffff as u32;
    for (let i = 0; i < 8; i += 1) {
      let rc = checkU32(vals[i], i * 32);
      if (rc != 0) return rc;
    }
  }
  return 0;
}

export function test_const_divmod_u64(): i32 {
  let maxU64: u64 = (0 as u64) - (1 as u64);
  let maxI64U: u64 = ((1 as u64) << (63 as u64)) - (1 as u64);
  let minI64U: u64 = (1 as u64) << (63 as u64);
  unsafe {
    let vals = alloc(9 * 8) as u64*;
    vals[0] = 0 as u64;
    vals[1] = 1 as u64;
    vals[2] = 2 as u64;
    vals[3] = 7 as u64;
    vals[4] = 0x7fffffff as u64;
    vals[5] = 0xffffffff as u64;
    vals[6] = maxI64U;
    vals[7] = minI64U;
    vals[8] = maxU64;
    for (let i = 0; i < 9; i += 1) {
      let rc = checkU64(vals[i], i * 32);
      if (rc != 0) return rc;
    }
  }
  return 0;
}

export function test_const_divmod_i32(): i32 {
  let minI32 = -2147483647 - 1;
  unsafe {
    let vals = alloc(9 * 4) as i32*;
    vals[0] = 0;
    vals[1] = 1;
    vals[2] = 2;
    vals[3] = 7;
    vals[4] = -1;
    vals[5] = -7;
    vals[6] = 1000003;
    vals[7] = 0x7fffffff;
    vals[8] = minI32;
    for (let i = 0; i < 9; i += 1) {
      let rc = checkI32(vals[i], i * 40);
      if (rc != 0) return rc;
    }
  }
  return 0;
}

export function test_const_divmod_i64(): i32 {
  let maxI64: i64 = (((1 as u64) << (63 as u64)) - (1 as u64)) as i64;
  let minI64: i64 = (-9223372036854775807 as i64) - (1 as i64);
  unsafe {
    let vals = alloc(10 * 8) as i64*;
    vals[0] = 0 as i64;
    vals[1] = 1 as i64;
    vals[2] = 2 as i64;
    vals[3] = 7 as i64;
    vals[4] = -1 as i64;
    vals[5] = -7 as i64;
    vals[6] = 0x7fffffff as i64;
    vals[7] = -2147483648 as i64;
    vals[8] = maxI64;
    vals[9] = minI64;
    for (let i = 0; i < 10; i += 1) {
      let rc = checkI64(vals[i], i * 40);
      if (rc != 0) return rc;
    }
  }
  return 0;
}
