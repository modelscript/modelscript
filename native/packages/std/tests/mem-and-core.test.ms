// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, allocAligned, arenaInit, arenaMark, arenaReset, scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Allocator, ArenaAllocator } from "@modelscript/std/mem/allocator";
import { HeapAllocator } from "@modelscript/std/mem/heap";
import { Box } from "@modelscript/std/mem/box";
import { rcAlloc, rcRelease, rcRetain, rcStrongCount } from "@modelscript/std/mem/rc";
import { compareBytes, fillBytes, findByte, swapBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { abs, growCapacity, isPowerOfTwo, nextPowerOfTwo } from "@modelscript/std/core/num";
import { E, LN2, PI, ceil, cos, exp, floor, log, powInteger, round, sin, sqrt, tan } from "@modelscript/std/core/math";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { FnvHasher, hashBytes, hashInteger } from "@modelscript/std/core/hash";
import { assertEqual, assertFalse, assertNearF64, assertNotEqual, assertTrue } from "@modelscript/std/test/assert";

export function test_bytes_extended(): i32 {
  arenaInit(16);
  let a: u8*;
  unsafe { a = alloc(16) as u8*; }
  let b: u8*;
  unsafe { b = alloc(16) as u8*; }
  fillBytes(a as usize, 7u8, 16);
  unsafe { if (assertEqual(a[15], 7u8) != 0) return 1; }
  zeroBytes(a as usize, 16);
  unsafe {
    if (assertEqual(a[3], 0u8) != 0) return 2;
    a[0] = 1u8;
    b[0] = 2u8;
  }
  if (assertTrue(compareBytes(a as usize, 1, b as usize, 1) < 0) != 0) return 3;
  if (assertEqual(compareBytes(a as usize, 1, a as usize, 1), 0) != 0) return 4;
  if (assertTrue(compareBytes(a as usize, 1, a as usize, 2) < 0) != 0) return 5;
  unsafe { a[5] = 9u8; }
  if (assertEqual(findByte(a as usize, 16, 9u8), 5 as isize) != 0) return 6;
  if (assertEqual(findByte(a as usize, 16, 200u8), -1 as isize) != 0) return 7;
  swapBytes(a as usize, b as usize, 1);
  unsafe {
    if (assertEqual(a[0], 2u8) != 0) return 8;
    if (assertEqual(b[0], 1u8) != 0) return 9;
  }
  return 0;
}

@alloc(ManualScratch)
export function test_arena_growth_and_reset(): i32 {
  arenaInit(1);
  let mark = arenaMark();
  let first: u8*;
  unsafe { first = alloc(1000) as u8*; }
  unsafe { first[999] = 5u8; }
  for (let i = 0; i < 12; i += 1) {
    let big: u8*;
    unsafe { big = alloc(300000) as u8*; }
    unsafe {
      big[299999] = 1u8;
      if (assertEqual(big[0], 0u8) != 0) return 1;
    }
  }
  unsafe { if (assertEqual(first[999], 5u8) != 0) return 2; }
  arenaReset(mark);
  if (assertTrue(arenaMark() == mark) != 0) return 3;
  let again: u8*;
  unsafe { again = alloc(1000) as u8*; }
  unsafe { if (assertEqual(again[999], 0u8) != 0) return 4; }

  let smark = scratchMark();
  unsafe {
    let s = scratchAlloc(5000) as u8*;
    s[4999] = 3u8;
  }
  scratchReset(smark);
  if (assertTrue(scratchMark() == smark) != 0) return 5;

  let allocator = new ArenaAllocator();
  if (assertTrue(allocator.allocate(64) != 0) != 0) return 6;
  return 0;
}

export function test_num_and_math(): i32 {
  arenaInit(16);
  if (assertEqual(nextPowerOfTwo(1), 1) != 0) return 1;
  if (assertEqual(nextPowerOfTwo(3), 4) != 0) return 2;
  if (assertEqual(nextPowerOfTwo(64), 64) != 0) return 3;
  if (assertTrue(isPowerOfTwo(64)) != 0) return 4;
  if (assertFalse(isPowerOfTwo(65)) != 0) return 5;
  if (assertEqual(growCapacity(16, 17, 8), 32) != 0) return 6;
  if (assertEqual(growCapacity(0, 1, 8), 8) != 0) return 7;
  if (assertEqual(abs<i32>(-5), 5) != 0) return 8;
  if (assertNearF64(abs<f64>(-2.5), 2.5, 0.0) != 0) return 9;
  if (assertNearF64(floor(2.7), 2.0, 0.0) != 0) return 10;
  if (assertNearF64(ceil(2.1), 3.0, 0.0) != 0) return 11;
  if (assertNearF64(ceil(-2.1), -2.0, 0.0) != 0) return 12;
  if (assertNearF64(round(2.5), 3.0, 0.0) != 0) return 13;
  if (assertNearF64(sqrt(2.0), 1.4142135623730951, 0.000000001) != 0) return 14;
  if (assertNearF64(powInteger(2.0, -2), 0.25, 0.0) != 0) return 15;
  return 0;
}

export function test_error_result_option_hash(): i32 {
  arenaInit(16);
  if (assertEqual(Error.fromErrno(44).kind, ErrorKind.NotFound as i32) != 0) return 1;
  if (assertEqual(Error.fromErrno(2).kind, ErrorKind.PermissionDenied as i32) != 0) return 2;
  if (assertEqual(Error.fromErrno(9999).kind, ErrorKind.Other as i32) != 0) return 3;
  if (assertEqual(Error.fromNegativeErrno(-44).code, 44) != 0) return 4;


  let s: i32? = 1;
  let n: i32? = null;
  if (assertTrue(n == null) != 0) return 8;
  if (assertEqual(s ?? 0, 1) != 0) return 9;

  let h: FnvHasher = FnvHasher.new();
  h.write("abc" as u8*, 3);
  if (assertTrue(h.finish() == hashBytes("abc" as u8*, 3)) != 0) return 10;
  h.reset();
  if (assertTrue(h.finish() == hashBytes("" as u8*, 0)) != 0) return 11;
  if (assertTrue(hashInteger(1 as i64) != hashInteger(2 as i64)) != 0) return 12;
  return 0;
}

export function test_small_types_are_value_types(): i32 {
  arenaInit(16);
  let e1 = Error.new(ErrorKind.NotFound, 44);
  let e2 = e1;
  e2.code = 7;
  if (assertEqual(e1.code, 44) != 0) return 2;
  if (assertFalse(e1.equals(e2)) != 0) return 3;

  return 0;
}

export function test_transcendental_math(): i32 {
  if (assertNearF64(sin(0.0), 0.0, 0.0000000001) != 0) return 1;
  if (assertNearF64(sin(PI * 0.5), 1.0, 0.0000000001) != 0) return 2;
  if (assertNearF64(sin(PI), 0.0, 0.0000000001) != 0) return 3;
  if (assertNearF64(cos(0.0), 1.0, 0.0000000001) != 0) return 4;
  if (assertNearF64(cos(PI), -1.0, 0.0000000001) != 0) return 5;
  if (assertNearF64(tan(PI * 0.25), 1.0, 0.0000000001) != 0) return 6;
  if (assertNearF64(exp(0.0), 1.0, 0.0000000001) != 0) return 7;
  if (assertNearF64(exp(1.0), E, 0.0000000001) != 0) return 8;
  if (assertNearF64(exp(-2.0), 0.1353352832366127, 0.0000000001) != 0) return 9;
  if (assertNearF64(log(1.0), 0.0, 0.0000000001) != 0) return 10;
  if (assertNearF64(log(E), 1.0, 0.0000000001) != 0) return 11;
  if (assertNearF64(log(2.0), LN2, 0.0000000001) != 0) return 12;
  if (assertNearF64(log(exp(5.5)), 5.5, 0.0000000001) != 0) return 13;
  return 0;
}

export function test_heap_allocator_and_aligned(): i32 {
  arenaInit(16);
  let aligned = allocAligned(24, 64);
  if (assertEqual(aligned & 63usize, 0usize) != 0) return 1;

  let heap = new HeapAllocator();
  let a = heap.allocate(32);
  let b = heap.allocate(32);
  if (assertTrue(a != 0 && b != 0 && a != b) != 0) return 2;
  unsafe { (a as i32*)[0] = 12345; }
  heap.free(a);
  // Freed block should be reused on next 32-byte allocation.
  let c = heap.allocate(32);
  if (assertTrue(c == a) != 0) return 3;
  // Zeroed on re-allocation.
  unsafe {
    if (assertEqual((c as i32*)[0], 0) != 0) return 4;
    (c as i32*)[0] = 77;
  }
  let grown = heap.reallocate(c, 128);
  unsafe { if (assertEqual((grown as i32*)[0], 77) != 0) return 5; }
  heap.free(b);
  heap.free(grown);
  return 0;
}

export function test_box_and_rc(): i32 {
  arenaInit(16);
  let heap = new HeapAllocator();
  let b: Box<i32> = new Box<i32>(heap, 42);
  if (assertEqual(b.get(), 42) != 0) return 1;
  b.set(99);
  if (assertEqual(b.get(), 99) != 0) return 2;
  b.drop();

  let rcPtr = rcAlloc(4);
  unsafe { (rcPtr as i32*)[0] = 7; }
  if (assertEqual(rcStrongCount(rcPtr), 1) != 0) return 3;
  rcRetain(rcPtr);
  if (assertEqual(rcStrongCount(rcPtr), 2) != 0) return 4;
  unsafe {
    (rcPtr as i32*)[0] = 15;
    if (assertEqual((rcPtr as i32*)[0], 15) != 0) return 5;
  }
  rcRelease(rcPtr);
  if (assertEqual(rcStrongCount(rcPtr), 1) != 0) return 6;
  rcRelease(rcPtr);
  return 0;
}

@alloc(ManualScratch)
export function test_arena_tail_zeroing_and_invalid_reset(): i32 {
  arenaInit(16);
  unsafe {
    let a1 = alloc(1) as u8*;
    let a3 = alloc(3) as u8*;
    let a5 = alloc(5) as u8*;
    let a13 = alloc(13) as u8*;
    if (assertEqual(a1[0], 0u8) != 0) return 1;
    if (assertEqual(a3[2], 0u8) != 0) return 2;
    if (assertEqual(a5[4], 0u8) != 0) return 3;
    if (assertEqual(a13[12], 0u8) != 0) return 4;
  }

  let sm = scratchMark();
  unsafe {
    let s3 = scratchAlloc(3) as u8*;
    let s11 = scratchAlloc(11) as u8*;
    if (assertEqual(s3[2], 0u8) != 0) return 5;
    if (assertEqual(s11[10], 0u8) != 0) return 6;
  }
  scratchReset(sm);

  // Invalid / wrong-pool marks must be ignored without corrupting the pool.
  let beforeArena = arenaMark();
  arenaReset(0);
  arenaReset(scratchMark());
  if (assertTrue(arenaMark() == beforeArena) != 0) return 7;
  unsafe {
    let afterArena = alloc(16) as u8*;
    if (assertTrue((afterArena as usize) != 0) != 0) return 8;
  }

  let beforeScratch = scratchMark();
  scratchReset(0);
  scratchReset(arenaMark());
  if (assertTrue(scratchMark() == beforeScratch) != 0) return 9;
  return 0;
}

export function test_math_and_num_edge_cases(): i32 {
  let inf = 1.0 / 0.0;
  if (assertTrue(sqrt(inf) == inf) != 0) return 1;
  if (assertTrue(log(inf) == inf) != 0) return 2;
  if (assertNearF64(powInteger(2.0, -2147483648), 0.0, 0.0) != 0) return 3;
  if (assertNearF64(powInteger(1.0, -2147483648), 1.0, 0.0) != 0) return 4;
  if (assertNearF64(powInteger(-1.0, -2147483648), 1.0, 0.0) != 0) return 5;

  let big: usize = 0x80000001 as usize;
  if (assertEqual(nextPowerOfTwo(big), big) != 0) return 6;
  if (assertEqual(growCapacity(0, 5, 0), 8 as usize) != 0) return 7;
  if (assertEqual(growCapacity(16, big, 8), big) != 0) return 8;
  return 0;
}
