// phase: 5
import { Option, Result, optSome, optNone, resOk, resErr } from "../../../std/core/result";

function doubleSome(x: i32): Option<i32> {
  let o: Option<i32> = optSome<i32>(x) if x > 0 else optNone<i32>(0);
  let v: i32 = o?;
  return optSome<i32>(v * 2);
}

function doubleOk(x: i32): Result<i32> {
  let r: Result<i32> = resOk<i32>(x) if x > 0 else resErr<i32>(0, 7);
  let v: i32 = r?;
  return resOk<i32>(v * 2);
}

function toFloatResult(x: i32): Result<f64> {
  let r: Result<i32> = resOk<i32>(x) if x > 0 else resErr<i32>(0, 9);
  let v: i32 = r?;
  return resOk<f64>((v as f64) * 1.5);
}

export function main(): i32 {
  let a: Option<i32> = doubleSome(21);
  let b: Option<i32> = doubleSome(-1);
  if (!a.isSome() || a.unwrap() != 42) return 1;
  if (!b.isNone()) return 2;
  let r1: Result<i32> = doubleOk(15);
  let r2: Result<i32> = doubleOk(-1);
  if (!r1.isOk() || r1.val != 30) return 3;
  if (!r2.isErr() || r2.err != 7) return 4;
  let f1: Result<f64> = toFloatResult(10);
  let f2: Result<f64> = toFloatResult(-1);
  if (!f1.isOk() || f1.val < 14.9 || f1.val > 15.1) return 5;
  if (!f2.isErr() || f2.err != 9) return 6;
  return 0;
}
