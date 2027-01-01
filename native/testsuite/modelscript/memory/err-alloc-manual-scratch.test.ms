// SPDX-License-Identifier: AGPL-3.0-or-later
// Manual scratch calls are now inferred transitively without `@alloc(ManualScratch)`.
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";

function unannotatedManualScratch(): i32 {
  let m = scratchMark();
  let v = 0;
  unsafe {
    let p = scratchAlloc(16) as i32*;
    p[0] = 42;
    v = p[0];
  }
  scratchReset(m);
  return v;
}

export function main(): i32 {
  return 0 if unannotatedManualScratch() == 42 else 1;
}
