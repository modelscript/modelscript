// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: override
import { Error, ERROR_KIND_INVALID_INPUT } from "@modelscript/std/core/error";

class Base {
  public compute(x: i32): i32 {
    return x + 1;
  }
}

class Derived extends Base {
  public override compute(x: i32): i32 throws Error {
    if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 1);
    return x * 2;
  }
}

export function test_main(): i32 {
  let b: Base = new Derived();
  return b.compute(5);
}
