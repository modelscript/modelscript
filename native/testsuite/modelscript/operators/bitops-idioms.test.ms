// SPDX-License-Identifier: AGPL-3.0-or-later
// Correctness tests for bitops idiom recognition: Kernighan popcount (32/64-bit) and rotl/rotr (32/64-bit).
import { alloc } from "@modelscript/std/mem/arena";

function popcount32(x: u32): i32 {
  let v = x;
  let c = 0;
  while (v != (0 as u32)) {
    v = v & (v - (1 as u32));
    c += 1;
  }
  return c;
}

function popcount64(x: u64): i32 {
  let v = x;
  let c = 0;
  while (v != (0 as u64)) {
    v = v & (v - (1 as u64));
    c += 1;
  }
  return c;
}

function refPopcount32(x: u32): i32 {
  let c = 0;
  for (let i = 0; i < 32; i += 1) {
    if (((x >> (i as u32)) & (1 as u32)) != (0 as u32)) c += 1;
  }
  return c;
}

function refPopcount64(x: u64): i32 {
  let c = 0;
  for (let i = 0; i < 64; i += 1) {
    if (((x >> (i as u64)) & (1 as u64)) != (0 as u64)) c += 1;
  }
  return c;
}

function rotl32(x: u32, n: u32): u32 {
  let s = n & (31 as u32);
  if (s == (0 as u32)) return x;
  return (x << s) | (x >> ((32 as u32) - s));
}

function rotr32(x: u32, n: u32): u32 {
  let s = n & (31 as u32);
  if (s == (0 as u32)) return x;
  return (x >> s) | (x << ((32 as u32) - s));
}

function rotl64(x: u64, n: u64): u64 {
  let s = n & (63 as u64);
  if (s == (0 as u64)) return x;
  return (x << s) | (x >> ((64 as u64) - s));
}

function rotr64(x: u64, n: u64): u64 {
  let s = n & (63 as u64);
  if (s == (0 as u64)) return x;
  return (x >> s) | (x << ((64 as u64) - s));
}

export function test_popcount32_idiom(): i32 {
  unsafe {
    let vals = alloc(8 * 4) as u32*;
    vals[0] = 0 as u32;
    vals[1] = 1 as u32;
    vals[2] = 0xffffffff as u32;
    vals[3] = 0xaaaaaaaa as u32;
    vals[4] = 0x55555555 as u32;
    vals[5] = 0x80000000 as u32;
    vals[6] = 0x12345678 as u32;
    vals[7] = 0xdeadbeef as u32;
    for (let i = 0; i < 8; i += 1) {
      let got = popcount32(vals[i]);
      let want = refPopcount32(vals[i]);
      if (got != want) return i + 1;
    }
  }
  return 0;
}

export function test_popcount64_idiom(): i32 {
  let hiBit: u64 = (1 as u64) << (63 as u64);
  let allOnes: u64 = (0 as u64) - (1 as u64);
  let patA: u64 = ((0xaaaaaaaa as u64) << (32 as u64)) | (0xaaaaaaaa as u64);
  let pat5: u64 = ((0x55555555 as u64) << (32 as u64)) | (0x55555555 as u64);
  let mix: u64 = ((0x01234567 as u64) << (32 as u64)) | (0x89abcdef as u64);
  unsafe {
    let vals = alloc(8 * 8) as u64*;
    vals[0] = 0 as u64;
    vals[1] = 1 as u64;
    vals[2] = 0xffffffff as u64;
    vals[3] = patA;
    vals[4] = pat5;
    vals[5] = hiBit;
    vals[6] = allOnes;
    vals[7] = mix;
    for (let i = 0; i < 8; i += 1) {
      let got = popcount64(vals[i]);
      let want = refPopcount64(vals[i]);
      if (got != want) return i + 1;
    }
  }
  return 0;
}

export function test_rotates_const_and_var(): i32 {
  let v32: u32 = 0x9e3779b9 as u32;
  // Constant shifts 1, 7, 8, 12, 16, 31
  if (rotr32(rotl32(v32, 1 as u32), 1 as u32) != v32) return 1;
  if (rotr32(rotl32(v32, 7 as u32), 7 as u32) != v32) return 2;
  if (rotr32(rotl32(v32, 8 as u32), 8 as u32) != v32) return 3;
  if (rotr32(rotl32(v32, 12 as u32), 12 as u32) != v32) return 4;
  if (rotr32(rotl32(v32, 16 as u32), 16 as u32) != v32) return 5;
  if (rotr32(rotl32(v32, 31 as u32), 31 as u32) != v32) return 6;
  if (rotl32(0x12345678 as u32, 8 as u32) != (0x34567812 as u32)) return 7;
  if (rotr32(0x12345678 as u32, 8 as u32) != (0x78123456 as u32)) return 8;
  if (rotl32(0x80000001 as u32, 1 as u32) != (0x00000003 as u32)) return 9;
  if (rotr32(0x80000001 as u32, 1 as u32) != (0xc0000000 as u32)) return 10;

  // Variable shifts 1, 7, 8, 12, 16, 31, 63
  let v64: u64 = ((0x01234567 as u64) << (32 as u64)) | (0x89abcdef as u64);
  if (rotr64(rotl64(v64, 1 as u64), 1 as u64) != v64) return 11;
  if (rotr64(rotl64(v64, 7 as u64), 7 as u64) != v64) return 12;
  if (rotr64(rotl64(v64, 8 as u64), 8 as u64) != v64) return 13;
  if (rotr64(rotl64(v64, 12 as u64), 12 as u64) != v64) return 14;
  if (rotr64(rotl64(v64, 16 as u64), 16 as u64) != v64) return 15;
  if (rotr64(rotl64(v64, 31 as u64), 31 as u64) != v64) return 16;
  if (rotr64(rotl64(v64, 63 as u64), 63 as u64) != v64) return 17;

  unsafe {
    let shifts = alloc(7 * 4) as i32*;
    shifts[0] = 1;
    shifts[1] = 7;
    shifts[2] = 8;
    shifts[3] = 12;
    shifts[4] = 16;
    shifts[5] = 31;
    shifts[6] = 63;
    for (let i = 0; i < 7; i += 1) {
      let s32 = (shifts[i] & 31) as u32;
      let s64 = shifts[i] as u64;
      let l32 = rotl32(v32, s32);
      let r32 = rotr32(l32, s32);
      if (r32 != v32) return 20 + i;
      let l64 = rotl64(v64, s64);
      let r64 = rotr64(l64, s64);
      if (r64 != v64) return 30 + i;
      // Direct inline rotate expression for peephole pattern coverage
      if (s32 != (0 as u32)) {
        let dl = (v32 << s32) | (v32 >> ((32 as u32) - s32));
        if (dl != l32) return 40 + i;
      }
      let dl64 = (v64 << s64) | (v64 >> ((64 as u64) - s64));
      if (dl64 != l64) return 50 + i;
    }
  }
  return 0;
}

function copyBytesLoop(dst: u8*, src: u8*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      dst[i] = src[i];
    }
  }
}

function copyI32Loop(dst: i32*, src: i32*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      dst[i] = src[i];
    }
  }
}

function copyF64Loop(dst: f64*, src: f64*, n: i32): void {
  unsafe {
    for (let i = 0; i < n; i += 1) {
      dst[i] = src[i];
    }
  }
}

export function test_memcopy_idiom_and_overlap_safety(): i32 {
  unsafe {
    // Disjoint u8 copy
    let s8 = alloc(32) as u8*;
    let d8 = alloc(32) as u8*;
    for (let i = 0; i < 32; i += 1) {
      s8[i] = (i * 5 + 3) as u8;
      d8[i] = 0 as u8;
    }
    copyBytesLoop(d8, s8, 25);
    for (let i = 0; i < 25; i += 1) {
      if (d8[i] != ((i * 5 + 3) as u8)) return 1 + i;
    }
    if (d8[25] != (0 as u8)) return 30;

    // Disjoint i32 copy
    let s32 = alloc(16 * 4) as i32*;
    let d32 = alloc(16 * 4) as i32*;
    for (let i = 0; i < 16; i += 1) {
      s32[i] = i * 100 - 500;
      d32[i] = 0;
    }
    copyI32Loop(d32, s32, 16);
    for (let i = 0; i < 16; i += 1) {
      if (d32[i] != i * 100 - 500) return 40 + i;
    }

    // Disjoint f64 copy
    let s64 = alloc(8 * 8) as f64*;
    let d64 = alloc(8 * 8) as f64*;
    for (let i = 0; i < 8; i += 1) {
      s64[i] = (i as f64) * 1.5 + 0.25;
      d64[i] = 0.0;
    }
    copyF64Loop(d64, s64, 8);
    for (let i = 0; i < 8; i += 1) {
      if (d64[i] != (i as f64) * 1.5 + 0.25) return 60 + i;
    }

    // Backward overlap (dst < src): safe to use memmove/mem.copy
    let ovB = alloc(16) as u8*;
    for (let i = 0; i < 16; i += 1) ovB[i] = (10 + i) as u8;
    let ovBDst = ovB;
    let ovBSrc = (&ovB[2]) as u8*;
    copyBytesLoop(ovBDst, ovBSrc, 10);
    for (let i = 0; i < 10; i += 1) {
      if (ovB[i] != (12 + i) as u8) return 70 + i;
    }

    // Forward overlap (src < dst < src + len): MUST preserve forward-propagating scalar behavior!
    // `for (i = 0; i < 10; i++) buf[i + 1] = buf[i]` fills buf[1..10] with buf[0] (99).
    let ovF = alloc(16) as u8*;
    ovF[0] = 99 as u8;
    for (let i = 1; i < 16; i += 1) ovF[i] = i as u8;
    let ovFDst = (&ovF[1]) as u8*;
    copyBytesLoop(ovFDst, ovF, 10);
    for (let i = 0; i <= 10; i += 1) {
      if (ovF[i] != (99 as u8)) return 80 + i;
    }
    if (ovF[11] != (11 as u8)) return 95;
  }
  return 0;
}
