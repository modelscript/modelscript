// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: inline assembly requires an 'unsafe' block

export function test_err_asm_outside_unsafe(): i32 {
  asm("nop");
  return 0;
}
