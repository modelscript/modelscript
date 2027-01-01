// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

@repr(C)
struct HalfPair {
  a: f16;
  b: bf16;
  c: i32;
}

function widenF16(x: f16): f32 {
  return x;
}

function widenBf16(x: bf16): f32 {
  return x;
}

export function test_half_floats(): i32 {
  arenaInit(4);

  if (sizeof(f16) != 2) return 1;
  if (sizeof(bf16) != 2) return 2;
  if (sizeof(HalfPair) != 8) return 3;
  if (offsetof(HalfPair, b) != 2) return 4;
  if (offsetof(HalfPair, c) != 4) return 5;

  // Literals & arithmetic
  let a: f16 = 1.5;
  let b: f16 = 2.0;
  let c: f16 = a + b;
  if (widenF16(c) != 3.5) return 6;
  let d: f16 = -b;
  if (widenF16(d) != -2.0) return 7;
  let e: f16 = a * b;
  if (widenF16(e) != 3.0) return 8;
  let q: f16 = e / b;
  if (widenF16(q) != 1.5) return 9;
  if (!(a < b)) return 10;
  if (a == b) return 11;

  // Compound assignment
  a += b;
  if (widenF16(a) != 3.5) return 12;

  // bfloat16 literals & arithmetic
  let x: bf16 = 1.5;
  let y: bf16 = -2.0;
  let z: bf16 = x + y;
  if (widenBf16(z) != -0.5) return 13;
  if (x < y) return 14;

  // Implicit widening to f64 & mixed f16 + bf16 -> f32
  let wf64: f64 = b;
  if (wf64 != 2.0) return 15;
  let mix: f32 = b + x;
  if (mix != 3.5) return 16;

  // Explicit casts: f32 <-> f16 <-> bf16 <-> i32
  let i: i32 = (7.0 as f16) as i32;
  if (i != 7) return 17;
  let bfFromF16: bf16 = (1.5 as f16) as bf16;
  if ((bfFromF16 as f32) != 1.5) return 18;

  // Exact IEEE 754 binary16 and bfloat16 bit patterns
  unsafe {
    let hp = alloc(sizeof(HalfPair)) as HalfPair*;
    hp.a = 1.0;
    hp.b = 1.0;
    let raw = hp as u16*;
    if (raw[0] != 0x3c00u16) return 19; // f16 1.0
    if (raw[1] != 0x3f80u16) return 20; // bf16 1.0

    hp.a = -2.0;
    hp.b = -2.0;
    if (raw[0] != 0xc000u16) return 21; // f16 -2.0
    if (raw[1] != 0xc000u16) return 22; // bf16 -2.0

    hp.a = 1.5;
    hp.b = 1.5;
    if (raw[0] != 0x3e00u16) return 23; // f16 1.5
    if (raw[1] != 0x3fc0u16) return 24; // bf16 1.5

    // f16 subnormal 2^-15 == 0x0200
    let subBits: u16 = 0x0200u16;
    let subPtr = alloc(2) as u16*;
    subPtr[0] = subBits;
    let subF16 = (subPtr as f16*)[0];
    let backSub: f16 = (subF16 as f32) as f16;
    let backPtr = alloc(2) as f16*;
    backPtr[0] = backSub;
    if ((backPtr as u16*)[0] != 0x0200u16) return 25;

    // Arrays/pointers of f16 and bf16
    let f16Arr = alloc(4) as f16*;
    f16Arr[0] = 0.5;
    f16Arr[1] = 4.0;
    if (((f16Arr[0] + f16Arr[1]) as f32) != 4.5) return 26;

    let bf16Arr = alloc(4) as bf16*;
    bf16Arr[0] = 0.25;
    bf16Arr[1] = 2.0;
    if (((bf16Arr[0] * bf16Arr[1]) as f32) != 0.5) return 27;
  }

  return 0;
}
