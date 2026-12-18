// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { assertBytesEqual, assertTrue } from "@modelscript/std/test/assert";

struct Pair {
  a: i32;
  b: i32;
}

export function test_struct_and_arena(): i32 {
  arenaInit(16);
  let p: Pair = alloc(sizeof(Pair)) as Pair;
  p.a = 17;
  p.b = 25;
  if (assertTrue(p.a + p.b == 42) != 0) return 1;

  let b1: u8* = alloc(8) as u8*;
  let b2: u8* = alloc(8) as u8*;
  b1[0] = 10u8;
  b1[1] = 20u8;
  b2[0] = 10u8;
  b2[1] = 20u8;
  if (assertBytesEqual(b1 as usize, b2 as usize, 2) != 0) return 2;
  return 0;
}
