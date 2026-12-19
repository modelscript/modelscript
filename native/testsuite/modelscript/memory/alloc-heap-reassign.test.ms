// SPDX-License-Identifier: AGPL-3.0-or-later
// M2: Tests Heap RAII free-before-overwrite on reassignment, self-assignment guard, and custom destructor count.
import { arenaInit } from "@modelscript/std/mem/arena";

let gFreed: i32 = 0;

class BoxedItem {
  val: i32;

  constructor(v: i32) {
    this.val = v;
  }

  @closes
  close(): void {
    gFreed += 1;
  }
}

export function test_heap_raii_reassignment(): i32 {
  arenaInit(4);
  gFreed = 0;
  let lastVal = 0;
  {
    @alloc(Heap) let item = new BoxedItem(0);
    // Self-assignment must NOT destroy or free `item`
    item = item;
    if (gFreed != 0) return 1;
    for (let i = 1; i <= 100; i += 1) {
      item = new BoxedItem(i);
    }
    // 100 previous allocations freed before overwrite; 1 still live in `item`
    if (gFreed != 100) return 2;
    lastVal = item.val;
  }
  // Final `item` destroyed & freed at block exit
  if (lastVal != 100) return 3;
  if (gFreed != 101) return 4;
  return 0;
}
