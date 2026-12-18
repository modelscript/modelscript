// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Cannot assign to derived value 'doubled'
export function test_derived_assign_err(): i32 {
  signal count = 1;
  derived doubled = count * 2;
  doubled = 99;
  return doubled;
}
