// SPDX-License-Identifier: AGPL-3.0-or-later
// Core numeric helpers: generic min/max/clamp, absolute value, power-of-two alignment and capacity growth.

export function min<T>(a: T, b: T): T {
  return a if a < b else b;
}

export function max<T>(a: T, b: T): T {
  return a if a > b else b;
}

export function clamp<T>(x: T, lo: T, hi: T): T {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

export function abs<T>(x: T): T {
  return -x if x < (0 as T) else x;
}

// Rounds `value` up to a multiple of `align`, which must be a power of two.
export function alignUpPowerOfTwo(value: usize, align: usize): usize {
  let mask = align - 1;
  return (value + mask) & ~mask;
}

export function isPowerOfTwo(value: usize): bool {
  return value != 0 && (value & (value - 1)) == 0;
}

// Smallest power of two that is >= `n` (1 for `n <= 1`; saturates to `n` on overflow).
export function nextPowerOfTwo(n: usize): usize {
  let c: usize = 1;
  while (c < n) {
    let doubled = c << 1;
    if (doubled <= c) return n;
    c = doubled;
  }
  return c;
}

// Geometric growth policy shared by growable containers: doubles from `minimum` until `needed` fits.
export function growCapacity(current: usize, needed: usize, minimum: usize): usize {
  let next = current << 1;
  if (next < current) next = needed;
  if (next < minimum) next = minimum;
  if (next < needed && next == 0) next = 1;
  while (next < needed) {
    let doubled = next << 1;
    if (doubled <= next) return needed;
    next = doubled;
  }
  return next;
}

// ─── 32-bit and 64-bit portable bit manipulation ─────────────────────────────

export function clz32(x: u32): i32 {
  if (x == (0 as u32)) return 32;
  let n = 0;
  let v = x;
  if ((v & (0xFFFF0000 as u32)) == (0 as u32)) {
    n += 16;
    v = v << 16;
  }
  if ((v & (0xFF000000 as u32)) == (0 as u32)) {
    n += 8;
    v = v << 8;
  }
  if ((v & (0xF0000000 as u32)) == (0 as u32)) {
    n += 4;
    v = v << 4;
  }
  if ((v & (0xC0000000 as u32)) == (0 as u32)) {
    n += 2;
    v = v << 2;
  }
  if ((v & (0x80000000 as u32)) == (0 as u32)) {
    n += 1;
  }
  return n;
}

export function ctz32(x: u32): i32 {
  if (x == (0 as u32)) return 32;
  let n = 0;
  let v = x;
  if ((v & (0x0000FFFF as u32)) == (0 as u32)) {
    n += 16;
    v = v >> 16;
  }
  if ((v & (0x000000FF as u32)) == (0 as u32)) {
    n += 8;
    v = v >> 8;
  }
  if ((v & (0x0000000F as u32)) == (0 as u32)) {
    n += 4;
    v = v >> 4;
  }
  if ((v & (0x00000003 as u32)) == (0 as u32)) {
    n += 2;
    v = v >> 2;
  }
  if ((v & (0x00000001 as u32)) == (0 as u32)) {
    n += 1;
  }
  return n;
}

export function popcount32(x: u32): i32 {
  let v = x - ((x >> 1) & (0x55555555 as u32));
  v = (v & (0x33333333 as u32)) + ((v >> 2) & (0x33333333 as u32));
  v = (v + (v >> 4)) & (0x0F0F0F0F as u32);
  return ((v * (0x01010101 as u32)) >> 24) as i32;
}

export function rotl32(x: u32, n: u32): u32 {
  let s = n & (31 as u32);
  if (s == (0 as u32)) return x;
  return (x << s) | (x >> ((32 as u32) - s));
}

export function rotr32(x: u32, n: u32): u32 {
  let s = n & (31 as u32);
  if (s == (0 as u32)) return x;
  return (x >> s) | (x << ((32 as u32) - s));
}

export function clz64(x: u64): i32 {
  let hi = (x >> (32 as u64)) as u32;
  if (hi != (0 as u32)) return clz32(hi);
  return 32 + clz32(x as u32);
}

export function ctz64(x: u64): i32 {
  let lo = x as u32;
  if (lo != (0 as u32)) return ctz32(lo);
  return 32 + ctz32((x >> (32 as u64)) as u32);
}

export function popcount64(x: u64): i32 {
  return popcount32(x as u32) + popcount32((x >> (32 as u64)) as u32);
}

export function rotl64(x: u64, n: u64): u64 {
  let s = n & (63 as u64);
  if (s == (0 as u64)) return x;
  return (x << s) | (x >> ((64 as u64) - s));
}

export function rotr64(x: u64, n: u64): u64 {
  let s = n & (63 as u64);
  if (s == (0 as u64)) return x;
  return (x >> s) | (x << ((64 as u64) - s));
}

// ─── Checked and saturating 32-bit signed arithmetic ─────────────────────────

const NUM_I32_MAX: i32 = 2147483647;
const NUM_I32_MIN: i32 = -2147483647 - 1;

export function checkedAddI32(a: i32, b: i32): i32? {
  if (b > 0 && a > NUM_I32_MAX - b) return null;
  if (b < 0 && a < NUM_I32_MIN - b) return null;
  return a + b;
}

export function checkedSubI32(a: i32, b: i32): i32? {
  if (b < 0 && a > NUM_I32_MAX + b) return null;
  if (b > 0 && a < NUM_I32_MIN + b) return null;
  return a - b;
}

export function checkedMulI32(a: i32, b: i32): i32? {
  let p = (a as i64) * (b as i64);
  if (p < (NUM_I32_MIN as i64) || p > (NUM_I32_MAX as i64)) return null;
  return p as i32;
}

export function saturatingAddI32(a: i32, b: i32): i32 {
  if (b > 0 && a > NUM_I32_MAX - b) return NUM_I32_MAX;
  if (b < 0 && a < NUM_I32_MIN - b) return NUM_I32_MIN;
  return a + b;
}

export function saturatingSubI32(a: i32, b: i32): i32 {
  if (b < 0 && a > NUM_I32_MAX + b) return NUM_I32_MAX;
  if (b > 0 && a < NUM_I32_MIN + b) return NUM_I32_MIN;
  return a - b;
}

// ─── Checked and saturating 64-bit unsigned arithmetic ───────────────────────

const NUM_U64_MAX: u64 = 0xFFFFFFFFFFFFFFFF as u64;

export function checkedAddU64(a: u64, b: u64): u64? {
  if (a > NUM_U64_MAX - b) return null;
  return a + b;
}

export function checkedSubU64(a: u64, b: u64): u64? {
  if (a < b) return null;
  return a - b;
}

export function checkedMulU64(a: u64, b: u64): u64? {
  if (a == (0 as u64) || b == (0 as u64)) return 0 as u64;
  if (a > NUM_U64_MAX / b) return null;
  return a * b;
}

export function saturatingAddU64(a: u64, b: u64): u64 {
  if (a > NUM_U64_MAX - b) return NUM_U64_MAX;
  return a + b;
}

export function saturatingSubU64(a: u64, b: u64): u64 {
  if (a < b) return 0 as u64;
  return a - b;
}

// ─── Checked and saturating 64-bit signed arithmetic ─────────────────────────

const NUM_I64_MAX: i64 = 9223372036854775807 as i64;
const NUM_I64_MIN: i64 = (-9223372036854775807 as i64) - (1 as i64);

export function checkedAddI64(a: i64, b: i64): i64? {
  if (b > (0 as i64) && a > NUM_I64_MAX - b) return null;
  if (b < (0 as i64) && a < NUM_I64_MIN - b) return null;
  return a + b;
}

export function checkedSubI64(a: i64, b: i64): i64? {
  if (b < (0 as i64) && a > NUM_I64_MAX + b) return null;
  if (b > (0 as i64) && a < NUM_I64_MIN + b) return null;
  return a - b;
}

export function checkedMulI64(a: i64, b: i64): i64? {
  if (a == (0 as i64) || b == (0 as i64)) return 0 as i64;
  if (a == (-1 as i64) && b == NUM_I64_MIN) return null;
  if (b == (-1 as i64) && a == NUM_I64_MIN) return null;
  let p = a * b;
  if (p / a != b) return null;
  return p;
}

export function saturatingAddI64(a: i64, b: i64): i64 {
  if (b > (0 as i64) && a > NUM_I64_MAX - b) return NUM_I64_MAX;
  if (b < (0 as i64) && a < NUM_I64_MIN - b) return NUM_I64_MIN;
  return a + b;
}

export function saturatingSubI64(a: i64, b: i64): i64 {
  if (b < (0 as i64) && a > NUM_I64_MAX + b) return NUM_I64_MAX;
  if (b > (0 as i64) && a < NUM_I64_MIN + b) return NUM_I64_MIN;
  return a - b;
}
