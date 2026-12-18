// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: static_assert condition must be a compile-time constant
// Verifies INT64_MIN / -1 in static_assert does not trap the compiler.

static_assert((((1 as i64) << 63) / (-1 as i64)) == (0 as i64));

export function main(): i32 {
  return 0;
}
