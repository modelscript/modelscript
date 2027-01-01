// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot write through readonly pointer

function badWrite(p: readonly i32*): void {
  unsafe {
    p[0] = 123;
  }
}

export function test_err_readonly_ptr_write(): i32 {
  return 0;
}
