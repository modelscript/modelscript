// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: signed i32 overflow
@verified
function alwaysOverflows(a: i32, b: i32): i32 {
  require {
    a >= 2000000000;
    b >= 2000000000;
  }
  return a + b;
}

export function main(): i32 {
  return alwaysOverflows(2000000000, 2000000000);
}
