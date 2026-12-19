// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

interface PositiveOp(x: i32, y: i32): i32
  require {
    x >= 0;
    y >= 0;
  }
  ensure {
    result >= 0;
  };

function addNonNeg(a: i32, b: i32): i32 implements PositiveOp {
  return a + b;
}

function mulNonNeg(a: i32, b: i32): i32 implements PositiveOp {
  return a * b;
}

function applyOp(op: PositiveOp, u: i32, v: i32): i32 {
  return op(u, v);
}

interface IntBinOp(a: i32, b: i32): i32
  ensure {
    result >= 0;
  };

function diffAbs(x: i32, y: i32): i32 implements IntBinOp {
  if (x >= y) return x - y;
  return y - x;
}

export function test_callable_interface(): i32 {
  if (addNonNeg(3, 4) != 7) return 1;
  if (mulNonNeg(3, 4) != 12) return 2;
  if (applyOp(addNonNeg, 10, 5) != 15) return 3;
  if (applyOp(mulNonNeg, 6, 7) != 42) return 4;
  if (diffAbs(3, 10) != 7) return 5;
  if (diffAbs(10, 3) != 7) return 6;
  return 0;
}
