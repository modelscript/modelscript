// SPDX-License-Identifier: AGPL-3.0-or-later
// Track D tests: compile-time type metadata queries `typeOf<T>()`, `rankOf<T>()`,
// `shapeOf<T>()`, and `unitOf<T>()` in consts, functions, and macros.
import { String } from "@modelscript/std/text/string";

const R_SCALAR: i32 = rankOf<f64>();
const R_VEC: i32 = rankOf<f64[4]>();
const R_MAT: i32 = rankOf<f64[3][5]>();
const R_T3: i32 = rankOf<f32[2][3][4]>();
const S_MAT: i32[2] = shapeOf<f64[3][5]>();

macro function doubleRankOfMat(): i32 {
  let r = rankOf<f64[3][5]>();
  return quote { ${r * 2}; };
}

export function test_type_metadata_queries(): i32 {
  if (R_SCALAR != 0) return 1;
  if (R_VEC != 1) return 2;
  if (R_MAT != 2) return 3;
  if (R_T3 != 3) return 4;

  // `f64[3][5]` is `(f64[3])[5]`: outer dim 5, inner dim 3.
  if (S_MAT[0] != 5 || S_MAT[1] != 3) return 5;

  let tInt = String.fromCString(typeOf<i32>() as usize);
  if (!tInt.equals("i32")) return 6;

  let tArr = String.fromCString(typeOf<f64[3][5]>() as usize);
  if (!tArr.equals("f64[3][5]")) return 7;

  let tPtr = String.fromCString(typeOf<u8*>() as usize);
  if (!tPtr.equals("u8*")) return 8;

  let uEmpty = String.fromCString(unitOf<f64>() as usize);
  if (uEmpty.len != 0) return 9;

  if (doubleRankOfMat() != 4) return 10;

  return 0;
}
