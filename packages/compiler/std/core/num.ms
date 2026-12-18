// SPDX-License-Identifier: AGPL-3.0-or-later
// Core numeric helpers: min, max, clamp, alignment, and power-of-two rounding.

@no_gc @no_alloc
export function minI32(a: i32, b: i32): i32 {
  return a if a < b else b;
}

@no_gc @no_alloc
export function maxI32(a: i32, b: i32): i32 {
  return a if a > b else b;
}

@no_gc @no_alloc
export function clampI32(x: i32, lo: i32, hi: i32): i32 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

@no_gc @no_alloc
export function minF64(a: f64, b: f64): f64 {
  return a if a < b else b;
}

@no_gc @no_alloc
export function maxF64(a: f64, b: f64): f64 {
  return a if a > b else b;
}

@no_gc @no_alloc
export function clampF64(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

@no_gc @no_alloc
export function clamp01F64(x: f64): f64 {
  if (x < 0.0) return 0.0;
  if (x > 1.0) return 1.0;
  return x;
}

@no_gc @no_alloc
export function minF32(a: f32, b: f32): f32 {
  return a if a < b else b;
}

@no_gc @no_alloc
export function maxF32(a: f32, b: f32): f32 {
  return a if a > b else b;
}

@no_gc @no_alloc
export function clamp01F32(x: f32): f32 {
  if (x < (0.0f32)) return 0.0f32;
  if (x > (1.0f32)) return 1.0f32;
  return x;
}

@no_gc @no_alloc
export function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return 8 if a < 8 else a;
}

@no_gc @no_alloc
export function alignUp64(v: i32): i32 {
  return (v + 63) & ~63;
}

@no_gc @no_alloc
export function alignUpPow2(v: i32, align: i32): i32 {
  let mask: i32 = align - 1;
  return (v + mask) & ~mask;
}

@no_gc @no_alloc
export function nextPow2(n: i32): i32 {
  let c: i32 = 16;
  while (c < n) c *= 2;
  return c;
}

@no_gc @no_alloc
export function nextPow2Clamped(v: i32, minPow: i32, maxPow: i32): i32 {
  let p: i32 = minPow;
  while (p < v && p < maxPow) {
    p = p * 2;
  }
  return p;
}
