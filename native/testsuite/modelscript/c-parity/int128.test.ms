// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

@repr(C)
struct WidePair {
  tag: i32;
  val: i128;
}

function addU128(a: u128, b: u128): u128 {
  return a + b;
}

function mulI128(a: i128, b: i128): i128 {
  return a * b;
}

function makeU128(hi: u64, lo: u64): u128 {
  return ((hi as u128) << 64) | (lo as u128);
}

function getU128Lo(v: u128): u64 {
  return v as u64;
}

function getU128Hi(v: u128): u64 {
  return (v >> 64) as u64;
}

export function test_int128(): i32 {
  arenaInit(4);

  if (sizeof(i128) != 16) return 1;
  if (sizeof(u128) != 16) return 2;
  if (alignof(i128) != 16) return 3;
  if (alignof(u128) != 16) return 4;
  if (offsetof(WidePair, val) != 16) return 5;
  if (sizeof(WidePair) != 32) return 6;

  // Construction via shift & or
  let a: u128 = makeU128(0x123456789abcdef0u64, 0xfedcba9876543210u64);
  if (getU128Hi(a) != 0x123456789abcdef0u64) return 7;
  if (getU128Lo(a) != 0xfedcba9876543210u64) return 8;

  // Add carry across 64-bit boundary
  let c1: u128 = makeU128(1u64, 0xffffffffffffffffu64);
  let c2: u128 = addU128(c1, 5 as u128);
  if (getU128Hi(c2) != 2u64) return 9;
  if (getU128Lo(c2) != 4u64) return 10;

  // Sub borrow across 64-bit boundary
  let b1: u128 = makeU128(3u64, 2u64);
  let b2: u128 = b1 - (5 as u128);
  if (getU128Hi(b2) != 2u64) return 11;
  if (getU128Lo(b2) != 0xfffffffffffffffdu64) return 12;

  // Unary minus on i128
  let negOne: i128 = -(1 as i128);
  if (getU128Lo(negOne as u128) != 0xffffffffffffffffu64) return 13;
  if (getU128Hi(negOne as u128) != 0xffffffffffffffffu64) return 14;
  if (-negOne != (1 as i128)) return 15;

  // Bitwise &, |, ^, ~
  let m1: u128 = makeU128(0x0f0f0f0f0f0f0f0fu64, 0xf0f0f0f0f0f0f0f0u64);
  let m2: u128 = makeU128(0x00ff00ff00ff00ffu64, 0xff00ff00ff00ff00u64);
  let mand: u128 = m1 & m2;
  if (getU128Hi(mand) != 0x000f000f000f000fu64) return 16;
  if (getU128Lo(mand) != 0xf000f000f000f000u64) return 17;
  let mor: u128 = m1 | m2;
  if (getU128Hi(mor) != 0x0fff0fff0fff0fffu64) return 18;
  let mxor: u128 = m1 ^ m2;
  if (getU128Hi(mxor) != 0x0ff00ff00ff00ff0u64) return 19;
  let mnot: u128 = ~m1;
  if (getU128Hi(mnot) != 0xf0f0f0f0f0f0f0f0u64) return 20;
  if (getU128Lo(mnot) != 0x0f0f0f0f0f0f0f0fu64) return 21;

  // Shifts: 0, 1, 63, 64, 65
  let sBase: u128 = makeU128(0x8000000000000001u64, 0x0000000000000003u64);
  if ((sBase << 0) != sBase) return 22;
  if (getU128Hi(sBase << 1) != 0x0000000000000002u64) return 23;
  if (getU128Lo(sBase << 1) != 0x0000000000000006u64) return 24;
  if (getU128Hi(sBase << 63) != 0x8000000000000001u64) return 25;
  if (getU128Lo(sBase << 63) != 0x8000000000000000u64) return 26;
  if (getU128Hi(sBase << 64) != 0x0000000000000003u64) return 27;
  if (getU128Lo(sBase << 64) != 0u64) return 28;
  if (getU128Hi(sBase << 65) != 0x0000000000000006u64) return 29;
  if (getU128Lo(sBase << 65) != 0u64) return 30;
  if (getU128Lo(sBase >> 64) != 0x8000000000000001u64) return 31;
  if (getU128Hi(sBase >> 64) != 0u64) return 32;
  if (getU128Lo(sBase >> 65) != 0x4000000000000000u64) return 33;

  // Arithmetic right shift on negative i128
  let negBig: i128 = -((1 as i128) << 70);
  let negSh: i128 = negBig >> 65;
  if (negSh != -(32 as i128)) return 34;

  // Full 128-bit multiplication
  let p1: u128 = (0x100000000u64 as u128) * (0x100000000u64 as u128);
  if (getU128Hi(p1) != 1u64) return 35;
  if (getU128Lo(p1) != 0u64) return 36;

  let t12: i128 = 1000000000000 as i128;
  let t24: i128 = mulI128(t12, t12);
  // 10^24 = 0xD3C2_1BCE_CCED_A100_0000 => hi = 0xD3C2, lo = 0x1BCECCEDA1000000
  if (getU128Hi(t24 as u128) != 0xd3c2u64) return 37;
  if (getU128Lo(t24 as u128) != 0x1bcecceda1000000u64) return 38;

  let maxU: u128 = (0 as u128) - (1 as u128);
  let sqMax: u128 = maxU * maxU;
  if (getU128Hi(sqMax) != 0u64) return 39;
  if (getU128Lo(sqMax) != 1u64) return 40;

  // Unsigned division & remainder
  let qU: u128 = t24 as u128 / (t12 as u128);
  if (qU != (t12 as u128)) return 41;
  let bigNum: u128 = makeU128(10u64, 7u64);
  let q2: u128 = bigNum / (3 as u128);
  let r2: u128 = bigNum % (3 as u128);
  if (q2 * (3 as u128) + r2 != bigNum) return 42;
  if (r2 != (2 as u128)) return 43;

  // Signed division & remainder (negative i128)
  let negT24: i128 = -t24;
  if (negT24 / t12 != -t12) return 44;
  if (negT24 / (-t12) != t12) return 45;
  let negSeven: i128 = -((1 as i128) << 70) - (4 as i128);
  let dq: i128 = negSeven / (3 as i128);
  let dr: i128 = negSeven % (3 as i128);
  if (dq * (3 as i128) + dr != negSeven) return 46;
  if (dr != -(2 as i128)) return 47;

  // Signed vs unsigned comparisons
  if (!(negOne < (1 as i128))) return 48;
  if (negOne >= (1 as i128)) return 49;
  if (!(maxU > (1 as u128))) return 50;
  if (maxU <= (1 as u128)) return 51;
  if (!(c1 < c2)) return 52;
  if (c1 == c2) return 53;

  // Compound assignments
  let acc: u128 = 1 as u128;
  acc <<= 65;
  acc += 9 as u128;
  if (getU128Hi(acc) != 2u64) return 54;
  if (getU128Lo(acc) != 9u64) return 55;

  // Little-endian [lo, hi] memory layout check
  unsafe {
    let p = alloc(sizeof(WidePair)) as WidePair*;
    p.tag = 42;
    p.val = makeU128(0x1122334455667788u64, 0x99aabbccddeeff00u64) as i128;
    let words = p as u64*;
    if (words[2] != 0x99aabbccddeeff00u64) return 56;
    if (words[3] != 0x1122334455667788u64) return 57;
  }

  return 0;
}
