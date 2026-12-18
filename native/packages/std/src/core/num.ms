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
