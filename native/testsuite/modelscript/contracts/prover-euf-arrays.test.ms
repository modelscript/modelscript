// SPDX-License-Identifier: AGPL-3.0-or-later
// EUF congruence closure (`x == y => f(x) == f(y)`) & McCarthy array read-over-write.
import { alloc } from "@modelscript/std/mem/arena";

function pureHash(x: i32): i32 {
  return x * 3 + 1;
}

function requireEq(a: i32, b: i32): i32 {
  require a == b;
  return a;
}

@verified
function testCongruence(x: i32, y: i32): i32 {
  require x == y;
  return requireEq(pureHash(x), pureHash(y));
}

@verified
function testArrayStoreRead(i: i32): i32 {
  unsafe {
    let buf = alloc(32 as usize) as i32*;
    buf[i] = 42;
    return requireEq(buf[i], 42);
  }
}

export function test_prover_euf_arrays(): i32 {
  if (testCongruence(7, 7) != 22) return 1;
  if (testArrayStoreRead(2) != 42) return 2;
  return 0;
}
