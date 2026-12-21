// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot export multiple overloads

export function exported_dup(x: i32): i32 { return x; }
export function exported_dup(x: f64): f64 { return x; }

export function test_err_export_overload(): i32 {
  return exported_dup(1);
}
