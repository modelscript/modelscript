// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: unknown Alloc variant 'Stak'
import { alloc } from "@modelscript/std/mem/arena";

export function main(): i32 {
  @alloc(Stak) let p = alloc(16);
  return 0 if p != 0 else 1;
}
