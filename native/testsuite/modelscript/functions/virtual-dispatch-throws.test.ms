// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test: virtual dispatch on throwing methods (value-returning and void throws E).
import { Error, ERROR_KIND_INVALID_INPUT, ERROR_KIND_NOT_FOUND } from "@modelscript/std/core/error";

class Base {
  val: i32;

  compute(x: i32): i32 throws Error {
    if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 1);
    return this.val + x;
  }

  check(x: i32): void throws Error {
    if (x < 0) throw Error.new(ERROR_KIND_INVALID_INPUT, 2);
  }
}

class Derived extends Base {
  override compute(x: i32): i32 throws Error {
    if (x == 0) throw Error.new(ERROR_KIND_NOT_FOUND, 10);
    return this.val * x;
  }

  override check(x: i32): void throws Error {
    if (x == 0) throw Error.new(ERROR_KIND_NOT_FOUND, 20);
  }
}

function callCompute(b: Base, x: i32): i32 throws Error {
  return try b.compute(x);
}

function callCheck(b: Base, x: i32): void throws Error {
  try b.check(x);
}

export function test_virtual_dispatch_throws_value(): i32 {
  let d = new Derived();
  d.val = 5;
  let b: Base = d;
  let ok = try callCompute(b, 4) catch -1;
  if (ok != 20) return 1;
  let caughtCode = 0;
  let errVal = try callCompute(b, 0) catch (e) {
    caughtCode = e.code;
  };
  if (caughtCode != 10) return 2 + errVal;
  return 0;
}

export function test_virtual_dispatch_throws_void(): i32 {
  let d = new Derived();
  let b: Base = d;
  let caughtCode = 0;
  try callCheck(b, 1) catch (e) {
    caughtCode = e.code;
  };
  if (caughtCode != 0) return 1;
  try callCheck(b, 0) catch (e) {
    caughtCode = e.code;
  };
  if (caughtCode != 20) return 2;
  return 0;
}
