// SPDX-License-Identifier: AGPL-3.0-or-later
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

enum Color {
  Red = 1,
  Green = 2,
  Blue = 3,
}

type Count = i32;

function classify(c: i32): i32 {
  switch (c) {
    case 1: return 10;
    case 2: return 20;
    default: return 30;
  }
}

export function test_enum_and_switch(): i32 {
  let n: Count = classify(Color.Green);
  if (assertEqual(n, 20) != 0) return 1;
  if (assertEqual(classify(Color.Blue), 30) != 0) return 2;
  return 0;
}

export function test_loops_and_bitwise(): i32 {
  let sum: i32 = 0;
  for (let i: i32 = 0; i < 10; i += 1) {
    if ((i & 1) == 0) continue;
    sum += i;
  }
  // 1 + 3 + 5 + 7 + 9 = 25
  if (assertEqual(sum, 25) != 0) return 1;
  if (assertTrue((1 << 4) == 16) != 0) return 2;
  return 0;
}
