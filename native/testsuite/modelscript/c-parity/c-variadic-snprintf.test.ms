// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

@external("libc", "snprintf")
declare function cSnprintf(buf: u8*, size: usize, fmt: readonly u8*, ...): i32;

export function test_c_variadic_snprintf(): i32 {
  if (targetMode() != 1) return 0;
  arenaInit(4);
  unsafe {
    let buf = alloc(64) as u8*;
    let n = cSnprintf(buf, 64 as usize, "%s=%d %.1f", "val", 42, 3.5);
    if (n != 10) return 1;
    // "val=42 3.5"
    if (buf[0] != 118u8) return 2; // v
    if (buf[1] != 97u8) return 3;  // a
    if (buf[2] != 108u8) return 4; // l
    if (buf[3] != 61u8) return 5;  // =
    if (buf[4] != 52u8) return 6;  // 4
    if (buf[5] != 50u8) return 7;  // 2
    if (buf[6] != 32u8) return 8;  // ' '
    if (buf[7] != 51u8) return 9;  // 3
    if (buf[8] != 46u8) return 10; // .
    if (buf[9] != 53u8) return 11; // 5
    if (buf[10] != 0u8) return 12; // \0
  }
  return 0;
}
