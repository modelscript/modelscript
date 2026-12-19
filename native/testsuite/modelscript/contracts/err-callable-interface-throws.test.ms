// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: throws
interface PureOp(x: i32): i32
  ensure {
    result >= x;
  };

function badThrows(x: i32): i32 throws i32 implements PureOp {
  if (x < 0) throw 1;
  return x;
}

export function main(): i32 {
  return 0;
}
