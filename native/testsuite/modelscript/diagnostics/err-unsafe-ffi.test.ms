// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: call to '@external' FFI function requires an 'unsafe' block or 'unsafe function'
@external("env", "ext_add")
declare function ext_add(a: i32, b: i32): i32;

export function main(): i32 {
  return ext_add(20, 22);
}
