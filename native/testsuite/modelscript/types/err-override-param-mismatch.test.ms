// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: override

class Base {
  public compute(x: i32): i32 {
    return x + 1;
  }
}

class Derived extends Base {
  public override compute(x: f64): i32 {
    return 0;
  }
}

export function test_main(): i32 {
  let d = new Derived();
  return d.compute(1.0);
}
