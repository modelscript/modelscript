// SPDX-License-Identifier: AGPL-3.0-or-later
// Verify prefix `try expr` is rejected (use implicit propagation, `expr catch ...`, or `try { ... } catch`).
// expect-error: error
function f(): i32 throws i32 {
  throw 1;
}
export function main(): i32 {
  return try f();
}
