// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: @alloc(ManualScratch) is only valid on functions
import { alloc } from "@modelscript/std/mem/arena";

export function main(): i32 {
  @alloc(ManualScratch) let p = alloc(16);
  return 0 if p != 0 else 1;
}
