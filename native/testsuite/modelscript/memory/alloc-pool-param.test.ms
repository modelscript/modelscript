// SPDX-License-Identifier: AGPL-3.0-or-later
// Verify hidden `__allocPool: i32` specialization (`fn__ms_pool`) for:
// 1. Large fresh-allocating functions (> MAX_CLONE_BODY_STMTS = 80 statements)
// 2. Recursive & multi-return-site fresh-allocating functions
// Non-escaping loop callers allocate 0 bytes in persistent Arena; escaping callers keep Arena persistence.
import { alloc, arenaInit, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";

let gSavedLarge: String = String.new(0, 0);
let gSavedRec: String = String.new(0, 0);

// Intentionally > 85 statements to exceed MAX_CLONE_BODY_STMTS (80) and trigger `__ms_pool`
function buildLargeTag(seed: i32): String {
  let acc = seed;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  acc += 1; acc += 2; acc += 3; acc += 4; acc += 5;
  unsafe {
    let out = alloc(16) as u8*;
    out[0] = (65 + (acc % 26)) as u8;
    out[1] = (48 + (seed % 10)) as u8;
    out[2] = 0 as u8;
    return String.fromBytes(out, 2);
  }
}

// Recursive fresh-allocating function with 2 distinct return allocation sites
function buildRecursive(depth: i32): String {
  if (depth <= 0) {
    unsafe {
      let base = alloc(4) as u8*;
      base[0] = 88 as u8; // 'X'
      base[1] = 0 as u8;
      return String.fromBytes(base, 1);
    }
  }
  let sub = buildRecursive(depth - 1);
  let total = sub.len + 2;
  unsafe {
    let out = alloc((total + 1) as usize) as u8*;
    out[0] = 91 as u8; // '['
    copyBytes((out as usize) + 1, sub.data as usize, sub.len);
    out[sub.len + 1] = 93 as u8; // ']'
    out[total] = 0 as u8;
    return String.fromBytes(out, total);
  }
}

export function test_large_and_recursive_pool_specialization(): i32 {
  arenaInit(4);
  // Warm up scratch pool 1 and measure persistent arena before hot loops
  let warm = buildLargeTag(0);
  if (warm.len != 2) return 1;

  let arenaBefore = arenaAllocatedBytes();
  let sum: isize = 0;
  for (let i: i32 = 0; i < 300; i += 1) {
    let tag = buildLargeTag(i);
    unsafe { sum += tag.len + (tag.data[0] as isize); }
  }
  for (let i: i32 = 0; i < 200; i += 1) {
    let nested = buildRecursive(4); // "[[[[X]]]]" -> len 9
    if (nested.len != 9) return 2;
    unsafe {
      if (nested.data[0] != 91u8 || nested.data[4] != 88u8 || nested.data[8] != 93u8) return 3;
    }
    sum += nested.len;
  }
  let arenaAfter = arenaAllocatedBytes();
  // Both hot loops must allocate 0 persistent arena bytes!
  if (arenaAfter != arenaBefore) return 4;
  if (sum <= 0) return 5;

  // Escaping calls must still allocate in persistent Arena and survive subsequent scratch resets
  gSavedLarge = buildLargeTag(7);
  gSavedRec = buildRecursive(3); // "[[[X]]]" -> len 7
  let arenaAfterEscape = arenaAllocatedBytes();
  if (arenaAfterEscape <= arenaAfter) return 6;

  // Clobber scratch pool 1 via non-escaping calls and verify saved Arena values are intact
  for (let i: i32 = 0; i < 50; i += 1) {
    let tmp = buildRecursive(5);
    if (tmp.len != 11) return 7;
  }
  unsafe {
    if (gSavedLarge.len != 2 || gSavedLarge.data[1] != 55u8) return 8;
    if (gSavedRec.len != 7 || gSavedRec.data[3] != 88u8) return 9;
  }
  return 0;
}
