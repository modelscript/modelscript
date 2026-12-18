// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot place 'buf' in Stack: value escapes
import { alloc } from "@modelscript/std/mem/arena";

function badReturn(): u8* {
  @alloc(Stack) let buf = alloc(32) as u8*;
  buf[0] = 1u8;
  return buf;
}

export function main(): i32 {
  return badReturn()[0] as i32;
}
