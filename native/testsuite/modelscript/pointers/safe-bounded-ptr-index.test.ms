// SPDX-License-Identifier: AGPL-3.0-or-later
// Verifies proof-discharged safe pointer indexing when extent and index are statically proven in bounds.

export function test_safe_bounded_ptr_index(): i32 {
  let buf: i32* = [10, 20, 30, 40];
  let sum = buf[0] + buf[1] + buf[2] + buf[3];
  if (sum != 100) return 1;
  return 0;
}
