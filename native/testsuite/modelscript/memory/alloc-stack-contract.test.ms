// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=x86_64-linux
// Verify multi-architecture `BUILTIN_STACK_ALLOC` contract:
// Under `--target=x86_64-linux`, `getStackAlignment()` is 16 bytes, so consecutive small
// non-escaping stack allocations are 16-byte aligned (stride >= 16 and multiple of 16).
import { alloc, arenaInit, arenaAllocatedBytes } from "@modelscript/std/mem/arena";

export function test_x86_64_16byte_stack_alignment(): i32 {
  arenaInit(4);
  let before = arenaAllocatedBytes();
  unsafe {
    let a = alloc(5) as u8*;
    let b = alloc(5) as u8*;
    a[0] = 11 as u8;
    b[0] = 22 as u8;
    let after = arenaAllocatedBytes();
    if (after != before) return 1;
    let pa = a as usize;
    let pb = b as usize;
    let diff = (pb - pa) if pb >= pa else (pa - pb);
    if (diff < 16 || (diff & 15) != 0) return 2;
    if (a[0] != 11u8 || b[0] != 22u8) return 3;
    return 0;
  }
}
