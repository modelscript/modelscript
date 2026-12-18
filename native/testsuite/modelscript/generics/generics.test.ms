// SPDX-License-Identifier: AGPL-3.0-or-later
function ident<T>(x: T): T { return x; }
export function test_generics(): i32 {
  if (ident<i32>(42) != 42) return 1;
  return 0;
}
