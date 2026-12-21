// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `@alloc(Heap)` automatic RAII deallocation (`Heap.deallocate`), custom `destructor()` chaining,
// return-move elision, and qualified `@alloc(Alloc.Heap)` syntax without explicit `Heap` import.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";

let gDestroyedCount: i32 = 0;

class Resource {
  id: i32;
  payload: i32;

  constructor(id: i32, payload: i32) {
    this.id = id;
    this.payload = payload;
  }

  @closes
  close(): void {
    gDestroyedCount += 1;
  }
}

class PlainNode {
  x: i32;
  y: i32;

  constructor(x: i32, y: i32) {
    this.x = x;
    this.y = y;
  }
}

function makeMovedResource(id: i32): Resource {
  @alloc(Alloc.Heap) let r = new Resource(id, id * 10);
  return r; // move elision: must NOT destroy or deallocate on return!
}

export function test_heap_raii_auto_free_and_dtor(): i32 {
  arenaInit(4);
  gDestroyedCount = 0;
  let sum = 0;
  for (let i = 0; i < 200; i += 1) {
    @alloc(Heap) let r = new Resource(i, i + 5);
    @alloc(Heap) let n = new PlainNode(i, i + 1);
    sum += r.payload + n.y;
  }
  if (gDestroyedCount != 200) return 1;
  if (sum <= 0) return 2;

  // Test return-move elision: destructor runs 0 times inside `makeMovedResource`,
  // and once when `moved` leaves scope!
  gDestroyedCount = 0;
  let movedVal = 0;
  {
    let moved = makeMovedResource(7);
    if (gDestroyedCount != 0) return 3;
    movedVal = moved.payload;
  }
  if (movedVal != 70) return 4;
  if (gDestroyedCount != 1) return 5;
  return 0;
}

export function test_heap_raw_alloc_raii(): i32 {
  arenaInit(4);
  let acc = 0;
  for (let i = 0; i < 100; i += 1) {
    unsafe {
      @alloc(Heap) let buf = alloc(32) as i32*;
      buf[0] = i;
      buf[1] = i * 2;
      acc += buf[0] + buf[1];
    }
  }
  if (acc != 14850) return 1;
  return 0;
}
