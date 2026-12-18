// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Type mismatch: expected i32, got i32[4]
// Verifies `eprintTypeName` formats inline array types as `T[N]` rather than `unknown`.

struct Buf4 {
  data: i32[4];
}

export function main(): i32 {
  let b = Buf4 {};
  let x: i32 = b.data;
  return x;
}
