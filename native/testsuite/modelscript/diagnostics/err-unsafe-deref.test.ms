// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: raw pointer dereference requires an 'unsafe' block or 'unsafe function'
function readPtr(p: i32*): i32 {
  return *p;
}

export function main(): i32 {
  let x = 42;
  return readPtr(&x);
}
