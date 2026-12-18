// SPDX-License-Identifier: AGPL-3.0-or-later
import { alloc } from "@modelscript/std/mem/arena";
// Closures lower to `alloc(...)` calls, so the program must have `alloc` in scope.
export function test_lambda(): i32 {
  let inc = (x: i32) => x + 1;
  if (inc(41) != 42) return 1;
  return 0;
}
