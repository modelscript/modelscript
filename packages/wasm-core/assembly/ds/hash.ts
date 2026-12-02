// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared bit-twiddling and hash helpers.
 */

@inline
export function nextPow2Bounded(v: i32, minPow: i32 = 1, maxPow: i32 = 0x40000000): i32 {
  let p: i32 = minPow;
  while (p < v && p < maxPow) {
    p <<= 1;
  }
  return p;
}
