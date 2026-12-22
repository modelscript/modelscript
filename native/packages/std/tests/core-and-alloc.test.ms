// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc, arenaInit, arenaMark, arenaReset } from "@modelscript/std/mem/arena";
import { bytesEqual, copyBytes, moveBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { alignUpPowerOfTwo, clamp, max, min, nextPowerOfTwo } from "@modelscript/std/core/num";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

export function test_generic_num(): i32 {
  if (assertEqual(min(3, 9), 3) != 0) return 1;
  if (assertEqual(max(3, 9), 9) != 0) return 2;
  if (assertEqual(clamp(15, 0, 10), 10) != 0) return 3;
  if (assertEqual(clamp(-5, 0, 10), 0) != 0) return 4;
  if (assertEqual(min(1.5, 2.5), 1.5) != 0) return 5;
  if (assertEqual(max(1.5, 2.5), 2.5) != 0) return 6;
  if (assertEqual(clamp(3.5, 0.0, 2.0), 2.0) != 0) return 7;
  if (assertEqual(alignUpPowerOfTwo(13, 8), 16) != 0) return 8;
  if (assertEqual(nextPowerOfTwo(20), 32) != 0) return 9;
  return 0;
}

export function test_core_mem_and_arena(): i32 {
  arenaInit(16);
  let mark: usize = arenaMark();
  let a: u8*;
  unsafe { a = alloc(16) as u8*; }
  let b: u8*;
  unsafe { b = alloc(16) as u8*; }
  zeroBytes(a as usize, 16);
  unsafe {
    a[0] = 0x5au8;
    a[15] = 0xa5u8;
  }
  copyBytes(b as usize, a as usize, 16);
  if (assertTrue(bytesEqual(a as usize, b as usize, 16)) != 0) return 1;
  // Overlap-safe move (shift right by 2)
  moveBytes((a as usize) + 2, a as usize, 4);
  unsafe { if (assertEqual(a[2] as i32, 0x5a) != 0) return 2; }
  arenaReset(mark);
  return 0;
}
