// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 1 Round 2: transparent `type` aliases vs nominal `newtype` and multi-interface `extend T implements A, B`.
type MeterA = i32;
type MeterB = i32;

interface HasVal {
  getVal(): i32;
}

interface HasDouble {
  getDouble(): i32;
}

struct Boxed {
  v: i32;
}

extend Boxed implements HasVal, HasDouble {
  getVal(): i32 {
    return this.v;
  }

  getDouble(): i32 {
    return this.v * 2;
  }
}

function takeA(a: HasVal): i32 {
  return a.getVal();
}

function takeB(b: HasDouble): i32 {
  return b.getDouble();
}

export function test_alias_and_multi_extend(): i32 {
  let x: MeterA = 10;
  let y: MeterB = x;
  let z: i32 = y + 5;
  if (z != 15) return 1;

  let b = Boxed { v: 21 };
  if (takeA(b) != 21) return 2;
  if (takeB(b) != 42) return 3;
  return 0;
}
