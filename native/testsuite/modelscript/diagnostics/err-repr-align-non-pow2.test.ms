// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Alignment must be a power of two
// Verifies `@repr(align(N))` rejects non-power-of-two alignments.

@repr(align(3))
struct BadAlign {
  x: i32;
}

export function main(): i32 {
  return sizeof(BadAlign);
}
