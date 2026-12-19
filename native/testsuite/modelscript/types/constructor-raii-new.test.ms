// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests `static` methods, `constructor(...)`, RAII `destructor()` (with move/return elision),
// and `new Type(args)` / `new<Allocator> Type(args)`.
import { alloc, Arena, Scratch, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";

let gDestroyedCount: i32 = 0;
let gLastDestroyedId: i32 = 0;
let gCustomAllocCalls: i32 = 0;
let gCustomAllocBytes: usize = 0;

class CustomKernelAlloc {
  static allocate(bytes: usize): usize {
    gCustomAllocCalls += 1;
    gCustomAllocBytes = bytes;
    return alloc(bytes);
  }
}

class Resource {
  id: i32;
  val: i32;

  constructor(id: i32, val: i32) {
    this.id = id;
    this.val = val;
  }

  @closes
  close(): void {
    gDestroyedCount += 1;
    gLastDestroyedId = this.id;
  }

  static defaultVal(): i32 {
    return 99;
  }
}

class PlainPair {
  a: i32;
  b: i32;

  constructor(a: i32, b: i32) {
    this.a = a;
    this.b = b;
  }
}

function makeResource(id: i32, fail: bool): Resource throws i32 {
  let r = new Resource(id, id * 10);
  if (fail) {
    throw 1; // `r` is NOT returned -> destructor MUST run!
  }
  return r;  // `r` IS returned -> move/return elision skips destructor here!
}

function makeResourceDirect(id: i32): Resource {
  let r = new Resource(id, id * 2);
  return r; // move/return elision!
}

export function test_static_and_new_default(): i32 {
  if (Resource.defaultVal() != 99) return 1;
  let p = new PlainPair(3, 4);
  if (p.a != 3 || p.b != 4) return 2;
  return 0;
}

@alloc(ManualScratch)
export function test_new_with_allocators(): i32 {
  // 1. Custom static allocator policy (`new<CustomKernelAlloc>`)
  gCustomAllocCalls = 0;
  gCustomAllocBytes = 0;
  let k = new<CustomKernelAlloc> PlainPair(10, 20);
  if (k.a != 10 || k.b != 20) return 1;
  if (gCustomAllocCalls != 1) return 2;
  if (gCustomAllocBytes != sizeof(PlainPair)) return 3;

  // 2. Scratch pool allocator (`new<Scratch>`)
  let m0 = scratchMark();
  let s = new<Scratch> PlainPair(7, 8);
  let m1 = scratchMark();
  if (s.a != 7 || s.b != 8) return 4;
  if (m1 <= m0) return 5;
  scratchReset(m0);

  // 3. Persistent arena & free-list heap policies (`new<Arena>`, `new<Heap>`)
  let a = new<Arena> PlainPair(11, 22);
  let h = new<Heap> PlainPair(33, 44);
  if (a.a + a.b != 33) return 6;
  if (h.a + h.b != 77) return 7;
  Heap.deallocate(h as usize);
  return 0;
}

export function test_raii_scope_exit_and_return_elision(): i32 {
  gDestroyedCount = 0;
  gLastDestroyedId = 0;

  // Normal scope exit destroys local `r1`
  {
    let r1 = new Resource(1, 10);
    if (r1.val != 10) return 1;
    if (gDestroyedCount != 0) return 2;
  }
  if (gDestroyedCount != 1 || gLastDestroyedId != 1) return 3;

  // Return elision from direct factory: not destroyed inside `makeResourceDirect`, destroyed when `r2` leaves scope
  {
    let r2 = makeResourceDirect(2);
    if (r2.val != 4) return 4;
    if (gDestroyedCount != 1) return 5;
  }
  if (gDestroyedCount != 2 || gLastDestroyedId != 2) return 6;

  // Throwing factory: on throw, `r` IS destroyed inside `makeResource`
  let caught = 0;
  let _ = makeResource(3, true) catch (e) {
    caught = e;
  };
  if (caught != 1) return 7;
  if (gDestroyedCount != 3 || gLastDestroyedId != 3) return 8;

  // Throwing factory: on ok return, return elision keeps `r4` alive until this block exits
  {
    let r4 = makeResource(4, false) catch new Resource(99, 0);
    if (r4.val != 40) return 9;
    if (gDestroyedCount != 3) return 10;
  }
  if (gDestroyedCount != 4 || gLastDestroyedId != 4) return 11;

  return 0;
}

let gDeallocCalls: i32 = 0;

class TrackingAlloc {
  static allocate(bytes: usize): usize {
    return alloc(bytes);
  }

  static deallocate(ptr: usize): void {
    if (ptr != 0) gDeallocCalls += 1;
  }
}

export function test_delete_with_allocator(): i32 {
  gDestroyedCount = 0;
  gLastDestroyedId = 0;
  gDeallocCalls = 0;
  let h = new<Heap> PlainPair(5, 6);
  if (h.a + h.b != 11) return 1;
  delete<Heap> h;

  // Custom allocator with `delete<TrackingAlloc>`: calls destructor AND deallocate!
  let r = new<TrackingAlloc> Resource(77, 770);
  delete<TrackingAlloc> r;
  if (gDestroyedCount != 1 || gLastDestroyedId != 77) return 2;
  if (gDeallocCalls != 1) return 3;
  return 0;
}

struct SmallVal {
  x: i32;
  y: i32;
}

function stepOrThrow(i: i32): i32 throws i32 {
  if (i < 0) throw -1;
  return i & 7;
}

export function test_loop_shadow_stack_reclamation(): i32 {
  // 50,000 direct `try` + value-struct iterations in one function: would overflow the
  // 256 KiB shadow stack (>800 KiB) without per-iteration `__sp` reclamation!
  let outer = SmallVal { x: 1, y: 2 };
  let uninitOuter: SmallVal;
  let sum = 0;
  for (let i = 0; i < 50000; i += 1) {
    let v = stepOrThrow(i) catch 0;
    let tmp = SmallVal { x: v, y: i };
    sum += tmp.x;
    if (i == 49999) {
      outer = SmallVal { x: 123, y: 456 };
      uninitOuter = SmallVal { x: 789, y: 321 };
    }
  }
  if (sum != 175000) return 1;
  // Outer value structs (both initialized and uninitialized) reassigned inside the loop must survive!
  if (outer.x != 123 || outer.y != 456) return 2;
  if (uninitOuter.x != 789 || uninitOuter.y != 321) return 3;
  return 0;
}

class GenericBox<T> {
  val: T;
  constructor(val: T) {
    this.val = val;
  }
  @closes
  close(): void {
    gDestroyedCount += 1;
  }
}

export function test_generic_new_and_delete(): i32 {
  gDestroyedCount = 0;
  gDeallocCalls = 0;
  let b1 = new GenericBox<i32>(42);
  if (b1.val != 42) return 1;
  let b2 = new<TrackingAlloc> GenericBox<i32>(99);
  if (b2.val != 99) return 2;
  delete<TrackingAlloc> b2;
  if (gDestroyedCount != 1 || gDeallocCalls != 1) return 3;
  return 0;
}
