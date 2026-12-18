// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: override

class Base {
  public compute(x: i32): i32 {
    return x + 1;
  }
}

class Derived extends Base {
  public override compute(x: i32): f64 {
    return 1.5;
  }
}

export function test_main(): i32 {
  let d = new Derived();
  return d.compute(1) as i32;
}
