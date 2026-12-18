// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Missing return

function bad(x: i32): i32 {
  if (x > 0) {
    return 1;
  }
}

export function test_main(): i32 {
  return bad(1);
}
