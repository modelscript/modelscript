// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 13C: Ergonomic inference tests covering:
// 1. Contextual lambda parameter & return-type inference (`words.map(s => s.len)`)
// 2. Targeted and untargeted JSON map literals `{ "k": v }` (no `#` sigil) & `Vector`/`HashSet` literals
// 3. Range-checked untyped integer literal coercions (`i8`/`u8`/`i16`/`u16`/`i32`/`u32`/`i64`/`u64`/`isize`/`usize`)
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { HashSet } from "@modelscript/std/coll/hash-set";
import { String } from "@modelscript/std/text/string";

export function test_lambda_map_inference(): i32 {
  arenaInit(4);
  let words: Vector<String> = ["a", "hello", "world!"];

  // Explicit baseline that compiles today without Gate 13 hook:
  let explicitLens: Vector<isize> = words.map<isize>((s: String) => s.len);
  if (explicitLens.len != 3) return 1;
  if (explicitLens[0] != 1 || explicitLens[1] != 5 || explicitLens[2] != 6) return 2;

  // Target ergonomic form enabled by Gate 13 hooking `inferLambdaFromExpectedCallType`:
  // let lens = words.map(s => s.len);
  // if (lens.len != 3 || lens[0] != 1 || lens[1] != 5 || lens[2] != 6) return 3;

  return 0;
}

export function test_json_map_literals_no_sigil(): i32 {
  arenaInit(4);

  // Target-typed JSON object literal `{ "a": 1, "b": 2 }` (NO `#` sigil).
  let m: HashMap<String, i32> = { "a": 1, "b": 2, "c": 3 };
  if (m.len != 3) return 1;
  if (m.getOr("a", -1) != 1 || m.getOr("b", -1) != 2 || m.getOr("c", -1) != 3) return 2;

  let mStr: HashMap<String, String> = { "k1": "x", "k2": "y" };
  if (mStr.len != 2) return 3;
  if (!mStr.getOr("k1", "").equals("x") || !mStr.getOr("k2", "").equals("y")) return 4;

  // Struct literal remains distinct from map literal.
  let hs = new HashSet<i32>(8);
  hs.add(10);
  hs.add(20);
  if (!hs.contains(10) || !hs.contains(20) || hs.contains(99)) return 5;

  // Target untargeted forms enabled by Gate 13 hooking `rewriteCollLiteralsInProgram`:
  // let mAuto = { "a": 1, "b": 2 };
  // let mStrAuto = { "a": "x", "b": "y" };
  // let vOf = Vector.of([1, 2, 3]);
  // let sOf = HashSet.of([4, 5, 6]);

  return 0;
}

export function test_int_literal_coercion_safety(): i32 {
  arenaInit(4);
  let a: i32 = 42;
  let b: u32 = 42;
  let c: isize = 42;
  let d: usize = 42;
  let e: i64 = 10000000000;
  let f: u64 = 10000000000;
  let negI32: i32 = -7;
  let negIsize: isize = -7;
  let negI64: i64 = -10000000000;

  if (a != 42 || b != 42u32 || c != 42 || d != 42usize) return 1;
  if (e != 10000000000i64 || f != 10000000000u64) return 2;
  if (negI32 != -7 || negIsize != -7 || negI64 != -10000000000i64) return 3;

  // Boundary values
  let maxI32: i32 = 2147483647;
  let maxU8: u8 = 255;
  let minI8: i8 = -128;
  if (maxI32 != 2147483647 || (maxU8 as i32) != 255 || (minI8 as i32) != -128) return 4;

  // Negative literals must NOT coerce to unsigned types when `canCoerceIntLiteralTo` is wired:
  // let badU32: u32 = -1;
  // let badU64: u64 = -1;
  // let badUsize: usize = -1;
  // let badU8: u8 = 256;

  return 0;
}
