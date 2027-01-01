// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: requires an explicit type annotation at the ABI boundary
declare function extBad(x): i32;

export function test_err_declare(): i32 {
  return extBad(1);
}
