// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: static_assert failed

static_assert(sizeof(i32) == 8);

export function main(): i32 {
  return 0;
}
