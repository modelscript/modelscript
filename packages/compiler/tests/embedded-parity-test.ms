// SPDX-License-Identifier: AGPL-3.0-or-later
// Verification test for exact-width types (i8, i16, u16, u64), NVIC @interrupt(32), and atomics.
import { nvicEnableIrq } from "../std/platform/sys/hal/nvic";

let gIrqHits: i32 = 0;

@interrupt(32)
function uart0IrqHandler(): void {
  gIrqHits = gIrqHits + 1;
}

export function testExactWidths(p: usize): i32 {
  volatileStore<u16>(p, 0x1234 as u16);
  let v16: u16 = volatileLoad<u16>(p);
  volatileStore<i8>(p + 4, (-42) as i8);
  let v8: i8 = volatileLoad<i8>(p + 4);
  volatileStore<i16>(p + 8, (-1234) as i16);
  let s16: i16 = volatileLoad<i16>(p + 8);
  let big: u64 = 0x100000001 as u64;
  if ((v16 as i32) != 0x1234) return 1;
  if ((v8 as i32) != -42) return 2;
  if ((s16 as i32) != -1234) return 3;
  if (big == (0u64)) return 4;
  return 0;
}

export function main(): i32 {
  nvicEnableIrq(16);
  let lockPtr: usize = 0x20001040 as usize;
  atomicStore<i32>(lockPtr, 0, 3);
  let old: i32 = atomicCas<i32>(lockPtr, 0, 1, 3);
  if (old != 0) return 10;
  return testExactWidths(0x20001000 as usize);
}
