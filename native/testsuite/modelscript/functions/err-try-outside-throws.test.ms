// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: 'try' without 'catch' is only allowed inside a 'throws' function
function f(): i32 throws i32 {
  throw 1;
}
export function main(): i32 {
  return try f();
}
