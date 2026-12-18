// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error
function foo(): i32 {
  return 1;
}

export function main(): i32 {
  return foo()?;
}
