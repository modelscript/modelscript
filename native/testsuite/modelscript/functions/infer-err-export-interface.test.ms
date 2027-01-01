// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: requires an explicit type annotation at the ABI boundary
export interface Greeter {
  greet(name): i32;
}

export function test_err_export_interface(): i32 {
  return 0;
}
