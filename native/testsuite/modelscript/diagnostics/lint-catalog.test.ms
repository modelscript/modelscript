// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --warn --warn-strict
// expect-stderr: [MSW002]
// expect-stderr: [MSW003]
// expect-stderr: [MSW004]
// expect-stderr: [MSW005]
// expect-stderr: [MSW006]
// expect-stderr: [MSW007]
// expect-stderr: [MSW008]
// expect-stderr: [MSW009]
// expect-stderr: [MSW010]
// expect-stderr: [MSW011]
// expect-stderr: [MSW012]
// expect-stderr: [MSW013]
// expect-stderr: [MSW015]
// expect-stderr: [MSW016]
// expect-stderr: [MSW017]
// expect-stderr: [MSW018]
// Note: MSW014 (`a & b == 0`) parses as `a & (b == 0)` which is also rejected by the type checker;
// it is verified directly via `msc lint` in `tools/host/test-lint-fix.mjs`.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

class CatalogSample {
  private deadField: i32;
  private liveField: i32;

  constructor(v: i32) {
    this.liveField = v;
  }

  private deadMethod(): i32 {
    return 1;
  }

  get(): i32 {
    return this.liveField;
  }
}

function pureHelper(n: i32): i32 {
  return n;
}

function abs(x: i32): i32 {
  return -x if x < 0 else x;
}

function msw002Dead(x: i32): i32 {
  return x;
  let dead = 1;
  return dead;
}

function msw003EmptyCatch(flag: bool): i32 {
  try {
    if (flag) return 1;
  } catch (err) {
  }
  return 0;
}

function msw004FloatEq(a: f64, b: f64): bool {
  return a == b;
}

function msw006RedundantCast(n: i32): i32 {
  return n as i32;
}

function msw008ShadowAnd009Self(): i32 {
  let x = 1;
  let out = 0;
  {
    let x = 2;
    out = x;
  }
  out = out;
  return out + x;
}

function msw010IdenticalAnd011Const(flag: bool): i32 {
  if (true) {
    let a = 1;
    if (flag) {
      return a;
    } else {
      return a;
    }
  }
  return 0;
}

function msw012Bool(flag: bool): bool {
  if (flag == true) {
    return !!flag;
  }
  return false;
}

function msw013Unsigned(u: u32): bool {
  return u >= 0;
}

function msw015EmptyBody(flag: bool): void {
  if (flag) {
  }
}

function msw016Narrow(v: i64): i32 {
  return v as i32;
}

function msw017Ignored(x: i32): void {
  abs(x);
}

function msw018Needless(s: String): i32 {
  let t = s.toString();
  return t.len as i32;
}

function cleanFunction(a: i32, b: i32): i32 {
  const sum = a + b;
  const masked = (sum as i64) & 255i64;
  const narrowed = masked as i32;
  return pureHelper(narrowed);
}

export function main(): i32 {
  let neverMut = 5;
  const sample = new CatalogSample(neverMut);
  msw015EmptyBody(false);
  msw017Ignored(-3);
  const s: String = "ok";
  let acc = sample.get() + msw002Dead(1) + msw003EmptyCatch(false);
  acc = acc + msw006RedundantCast(neverMut) + msw008ShadowAnd009Self();
  acc = acc + msw010IdenticalAnd011Const(true);
  acc = acc + msw016Narrow(10i64) + msw018Needless(s) + cleanFunction(1, 2);
  if (msw004FloatEq(1.5, 2.5) || msw012Bool(false) || msw013Unsigned(0u32)) {
    return acc - acc;
  }
  return 0;
}
