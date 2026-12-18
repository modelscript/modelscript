// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot place 'p' in Scratch: value escapes
import { alloc } from "@modelscript/std/mem/arena";

let gPtr: usize = 0;

export function main(): i32 {
  @alloc(Scratch) let p = alloc(64);
  gPtr = p;
  return 0;
}
