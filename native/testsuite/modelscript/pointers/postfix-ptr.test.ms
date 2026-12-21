// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";

function writeI32(p: i32*, v: i32): void {
  unsafe { *p = v; }
}

function readI32(p: i32*): i32 {
  let out: i32 = 0;
  unsafe { out = *p; }
  return out;
}

export function test_postfix_ptr_deref(): i32 {
  unsafe {
    let p: i32* = alloc(16) as i32*;
    writeI32(p, 41);
    if (readI32(p) != 41) return 1;
    *p = *p + 1;
    if (*p != 42) return 2;

    let b: u8* = alloc(8) as u8*;
    *b = 97u8;
    b[1] = 98u8;
    if (*b != 97u8) return 3;
    if (((*b) as i32) != 97) return 30;
    if ((b[1] as i32) != 98) return 4;

    let d: f64* = alloc(16) as f64*;
    *d = 3.5;
    d[1] = 2.0;
    if (*d + d[1] != 5.5) return 5;

    let q: i64* = alloc(16) as i64*;
    *q = 5000000000;
    if (*q != 5000000000) return 6;
  }
  return 0;
}

export function test_postfix_ptr_vs_mul_cast(): i32 {
  let x: f64 = 7.0;
  // Must still parse `x as i32 * 2` as `(x as i32) * 2`, not a pointer cast.
  let y: i32 = x as i32 * 2;
  if (y != 14) return 1;
  return 0;
}
