// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --warn-ptr-launder
// expect-stderr: warning: pointer cast to usize stored in memory at line 12; consider typed pointers
// M5: Verifies `--warn-ptr-launder` detects pointer-derived `usize` stored into globals/fields.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

let gRawPtr: usize = 0;

export function test_ptr_launder_warning(): i32 { unsafe {
  arenaInit(4);
  let buf = alloc(32) as u8*;
  gRawPtr = buf as usize;
  return 0 if gRawPtr != 0 else 1;
}}
