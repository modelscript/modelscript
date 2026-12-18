// SPDX-License-Identifier: AGPL-3.0-or-later
// `case Kind.Alpha:` parses and matches enum variants in `switch`.
enum Kind { None = 0, Alpha = 1, Gamma = 7 }
function f(k: i32): i32 {
  switch (k) {
    case Kind.Alpha: return 1;
    default: return 0;
  }
}
export function test_enum_case(): i32 { return f(Kind.Alpha) - 1; }
