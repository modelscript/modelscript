// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: strengthen precondition
interface AnyIntOp(x: i32): i32
  ensure {
    result >= 0;
  };

function badStrengthen(x: i32): i32 implements AnyIntOp {
  require x > 0;
  return x;
}

export function main(): i32 {
  return badStrengthen(1);
}
