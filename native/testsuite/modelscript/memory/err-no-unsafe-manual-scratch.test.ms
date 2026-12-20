// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: uses unsafe operations
import { scratchMark, scratchReset } from "@modelscript/std/mem/arena";

@effects(no_unsafe)
@alloc(ManualScratch)
function badNoUnsafeScratch(): i32 {
  let m = scratchMark();
  scratchReset(m);
  return 0;
}

export function main(): i32 {
  return badNoUnsafeScratch();
}
