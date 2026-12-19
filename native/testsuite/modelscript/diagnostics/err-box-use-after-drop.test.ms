// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: Use of consumed value 'b'
// Phase 8: Calling `@closes drop()` on `Box<T>` prevents subsequent use-after-drop.
import { arenaInit } from "@modelscript/std/mem/arena";
import { HeapAllocator } from "@modelscript/std/mem/heap";
import { Box } from "@modelscript/std/mem/box";

export function main(): i32 {
  arenaInit(16);
  let heap = new HeapAllocator();
  let b: Box<i32> = new Box<i32>(heap, 7);
  b.drop();
  return b.get();
}
