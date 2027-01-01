// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: requires an explicit type annotation at the ABI boundary
@external("c")
function extAnnBad(x): i32 {
  return 0;
}

export function test_err_external(): i32 {
  return extAnnBad(1);
}
