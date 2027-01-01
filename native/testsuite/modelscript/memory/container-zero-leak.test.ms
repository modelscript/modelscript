// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 2C: Compile-time type traits (`comptimeIsClass`, `comptimeIsRefType`, `comptimeHasDestructor`)
// and zero-leak Heap-backed containers (`Vector.withHeap`, `HashMap.withHeap`, `HashSet.withHeap`,
// `Deque.withHeap`, `StringBuffer.withHeap`).
import { Closeable } from "@modelscript/std/core/closeable";
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { rcAlloc, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { HashSet } from "@modelscript/std/coll/hash-set";
import { Deque } from "@modelscript/std/coll/deque";
import { StringBuffer } from "@modelscript/std/text/string-buffer";

struct ValuePoint {
  x: i32;
  y: i32;
}

class RefBox {
  val: i32;
}

class PlainClass {
  n: i32;

  constructor(n: i32) {
    this.n = n;
  }
}

class DtorClass implements Closeable {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  close(): void {
    let _ = this.id;
  }
}

class SubDtorClass extends DtorClass {
  extra: i32;

  constructor(id: i32, extra: i32) {
    super(id);
    this.extra = extra;
  }
}

enum Color {
  Red = 0,
  Green = 1,
}

function isClassHelper<T>(): bool {
  return comptimeIsClass<T>();
}

function isRefHelper<T>(): bool {
  return comptimeIsRefType<T>();
}

function hasDtorHelper<T>(): bool {
  return comptimeHasDestructor<T>();
}

export function test_comptime_type_traits(): i32 {
  // Direct concrete checks
  if (comptimeIsClass<i32>()) return 1;
  if (comptimeIsRefType<i32>()) return 2;
  if (comptimeHasDestructor<i32>()) return 3;

  if (comptimeIsClass<ValuePoint>()) return 4;
  if (comptimeIsRefType<ValuePoint>()) return 5;
  if (comptimeHasDestructor<ValuePoint>()) return 6;

  if (!comptimeIsClass<RefBox>()) return 7;
  if (!comptimeIsRefType<RefBox>()) return 8;
  if (comptimeHasDestructor<RefBox>()) return 9;

  if (!comptimeIsClass<PlainClass>()) return 10;
  if (!comptimeIsRefType<PlainClass>()) return 11;
  if (comptimeHasDestructor<PlainClass>()) return 12;

  if (!comptimeIsClass<DtorClass>()) return 13;
  if (!comptimeIsRefType<DtorClass>()) return 14;
  if (!comptimeHasDestructor<DtorClass>()) return 15;

  if (!comptimeIsClass<SubDtorClass>()) return 16;
  if (!comptimeIsRefType<SubDtorClass>()) return 17;
  if (!comptimeHasDestructor<SubDtorClass>()) return 18;

  if (comptimeIsClass<Color>()) return 19;
  if (comptimeIsRefType<Color>()) return 20;
  if (comptimeHasDestructor<Color>()) return 21;

  // Through generic functions
  if (isClassHelper<i32>()) return 22;
  if (isRefHelper<i32>()) return 23;
  if (hasDtorHelper<i32>()) return 24;

  if (isClassHelper<ValuePoint>()) return 25;
  if (isRefHelper<ValuePoint>()) return 26;
  if (hasDtorHelper<ValuePoint>()) return 27;

  if (!isClassHelper<RefBox>()) return 28;
  if (!isRefHelper<RefBox>()) return 29;
  if (hasDtorHelper<RefBox>()) return 30;

  if (!isClassHelper<PlainClass>()) return 31;
  if (!isRefHelper<PlainClass>()) return 32;
  if (hasDtorHelper<PlainClass>()) return 33;

  if (!isClassHelper<DtorClass>()) return 34;
  if (!isRefHelper<DtorClass>()) return 35;
  if (!hasDtorHelper<DtorClass>()) return 36;

  // Nullable class is a ref type, not directly a class
  if (comptimeIsClass<PlainClass?>()) return 37;
  if (!comptimeIsRefType<PlainClass?>()) return 38;

  return 0;
}

export function test_vector_with_heap_zero_arena_leak(): i32 {
  arenaInit(4);
  // Warmup once so TLSF control page is initialized before measuring page growth.
  {
    let w = Vector<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) w.push(j);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  for (let i: i32 = 0; i < 500; i += 1) {
    let v = Vector<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) {
      v.push(j + i);
    }
    if (v.len != 256) return 1;
    if (v.get(0) != i || v.get(255) != i + 255) return 2;
    v.free();
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (afterArena != beforeArena) return 3;
  // Without backing-buffer deallocation, 500 * ~2KB would grow memory by >15 pages.
  if (afterPages != beforePages) return 4;

  // Also test useHeapBacking() on a regular Vector<i32>
  let u = new Vector<i32>(4);
  u.push(10);
  u.push(20);
  u.useHeapBacking();
  let arenaAfterMigrate = arenaAllocatedBytes();
  for (let k: i32 = 0; k < 64; k += 1) {
    u.push(k);
  }
  if (arenaAllocatedBytes() != arenaAfterMigrate) return 5;
  if (u.get(0) != 10 || u.get(1) != 20 || u.get(65) != 63) return 6;
  return 0;
}

export function test_hashmap_with_heap_zero_arena_leak(): i32 {
  arenaInit(4);
  {
    let w = HashMap<i32, i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) w.put(j, j);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  for (let i: i32 = 0; i < 500; i += 1) {
    let m = HashMap<i32, i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) {
      m.put(j, j * 3 + i);
    }
    if (m.len != 64) return 1;
    if (m.getOr(0, -1) != i || m.getOr(63, -1) != 189 + i) return 2;
    m.free();
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (afterArena != beforeArena) return 3;
  if (afterPages != beforePages) return 4;
  return 0;
}

export function test_hashset_with_heap_zero_arena_leak(): i32 {
  arenaInit(4);
  {
    let w = HashSet<i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) w.add(j);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  for (let i: i32 = 0; i < 500; i += 1) {
    let s = HashSet<i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) {
      s.add(j + i);
    }
    if (s.len() != 64) return 1;
    if (!s.contains(i) || !s.contains(i + 63)) return 2;
    s.free();
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (afterArena != beforeArena) return 3;
  if (afterPages != beforePages) return 4;
  return 0;
}

export function test_deque_with_heap_zero_arena_leak(): i32 {
  arenaInit(4);
  {
    let w = Deque<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) w.pushBack(j);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  for (let i: i32 = 0; i < 500; i += 1) {
    let d = Deque<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) {
      if ((j & 1) == 0) d.pushBack(j);
      else d.pushFront(-j);
    }
    if (d.len != 256) return 1;
    if (d.get(0) != -255 || d.get(255) != 254) return 2;
    d.free();
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (afterArena != beforeArena) return 3;
  if (afterPages != beforePages) return 4;
  return 0;
}

export function test_string_buffer_with_heap_zero_arena_leak(): i32 {
  arenaInit(4);
  {
    let w = StringBuffer.withHeap(8);
    for (let j: i32 = 0; j < 20; j += 1) w.appendCString("abcdefghijklmnopqrstuvwxyz0123456789" as u8*);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  for (let i: i32 = 0; i < 500; i += 1) {
    let sb = StringBuffer.withHeap(8);
    sb.appendCString("hello-" as u8*);
    sb.appendI32(i);
    sb.appendByte(45);
    sb.appendBool((i & 1) == 0);
    for (let j: i32 = 0; j < 16; j += 1) {
      sb.appendCString("-abcdefghijklmnopqrstuvwxyz0123456789" as u8*);
    }
    if (sb.len() < 500) return 1;
    sb.free();
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (afterArena != beforeArena) return 2;
  if (afterPages != beforePages) return 3;
  return 0;
}

function allocHeapPlain(v: i32): PlainClass {
  let p = Heap.allocate(sizeof(PlainClass));
  unsafe {
    let obj = p as PlainClass;
    obj.n = v;
    return obj;
  }
}

function allocRcPlain(v: i32): PlainClass {
  let p = rcAlloc(sizeof(PlainClass));
  unsafe {
    let obj = p as PlainClass;
    obj.n = v;
    return obj;
  }
}

export function test_with_heap_elem_ownership_semantics(): i32 {
  arenaInit(4);
  // Vector.withHeap + ownRcElems
  let a = allocRcPlain(11);
  let b = allocRcPlain(22);
  {
    let v = Vector<PlainClass>.withHeap(4);
    v.ownRcElems();
    v.push(a);
    v.push(b);
    if (rcStrongCount(a as usize) != 2) return 1;
    if (rcStrongCount(b as usize) != 2) return 2;
    v.set(0, b);
    if (rcStrongCount(a as usize) != 1) return 3;
    if (rcStrongCount(b as usize) != 3) return 4;
    v.free();
  }
  if (rcStrongCount(b as usize) != 1) return 5;
  rcRelease(a as usize);
  rcRelease(b as usize);

  // Vector.withHeap + ownHeapElems
  let firstAddr: usize = 0;
  let reused = false;
  {
    let hv = Vector<PlainClass>.withHeap(4);
    hv.ownHeapElems();
    let x0 = allocHeapPlain(1);
    firstAddr = x0 as usize;
    hv.push(x0);
    for (let i: i32 = 0; i < 30; i += 1) {
      let nxt = allocHeapPlain(i);
      if ((nxt as usize) == firstAddr) reused = true;
      hv.set(0, nxt);
    }
    if (!reused) return 6;
    hv.free();
  }

  // HashMap.withHeap + ownRcValues
  let c = allocRcPlain(33);
  let d = allocRcPlain(44);
  {
    let m = HashMap<i32, PlainClass>.withHeap(4);
    m.ownRcValues();
    m.put(1, c);
    m.put(2, d);
    if (rcStrongCount(c as usize) != 2 || rcStrongCount(d as usize) != 2) return 7;
    m.put(1, d);
    if (rcStrongCount(c as usize) != 1 || rcStrongCount(d as usize) != 3) return 8;
    m.free();
  }
  if (rcStrongCount(d as usize) != 1) return 9;
  rcRelease(c as usize);
  rcRelease(d as usize);

  // HashMap.withHeap + ownHeapValues
  let mFirst: usize = 0;
  let mReused = false;
  {
    let hm = HashMap<i32, PlainClass>.withHeap(4);
    hm.ownHeapValues();
    let y0 = allocHeapPlain(10);
    mFirst = y0 as usize;
    hm.put(1, y0);
    for (let i: i32 = 0; i < 30; i += 1) {
      let ny = allocHeapPlain(i);
      if ((ny as usize) == mFirst) mReused = true;
      hm.put(1, ny);
    }
    if (!mReused) return 10;
    hm.free();
  }

  return 0;
}

// Track 4C: Automatic scope-exit RAII for `withHeap` containers
// (NO manual `.destructor()` and NO manual `Heap.deallocate(...)`).

export function test_auto_raii_vector_with_heap(): i32 {
  arenaInit(4);
  {
    let w = Vector<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) w.push(j);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let v = Vector<i32>.withHeap(8);
    if (i == 0) firstAddr = v as usize;
    else if ((v as usize) == firstAddr) reused = true;
    for (let j: i32 = 0; j < 256; j += 1) {
      v.push(j + i);
    }
    if (v.len != 256) return 1;
    if (v.get(0) != i || v.get(255) != i + 255) return 2;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 3;
  if (afterArena != beforeArena) return 4;
  if (afterPages != beforePages) return 5;
  return 0;
}

export function test_auto_raii_hashmap_with_heap(): i32 {
  arenaInit(4);
  {
    let w = HashMap<i32, i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) w.put(j, j);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let m = HashMap<i32, i32>.withHeap(8);
    if (i == 0) firstAddr = m as usize;
    else if ((m as usize) == firstAddr) reused = true;
    for (let j: i32 = 0; j < 64; j += 1) {
      m.put(j, j * 3 + i);
    }
    if (m.len != 64) return 1;
    if (m.getOr(0, -1) != i || m.getOr(63, -1) != 189 + i) return 2;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 3;
  if (afterArena != beforeArena) return 4;
  if (afterPages != beforePages) return 5;
  return 0;
}

export function test_auto_raii_hashset_with_heap(): i32 {
  arenaInit(4);
  {
    let w = HashSet<i32>.withHeap(8);
    for (let j: i32 = 0; j < 64; j += 1) w.add(j);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let s = HashSet<i32>.withHeap(8);
    if (i == 0) firstAddr = s as usize;
    else if ((s as usize) == firstAddr) reused = true;
    for (let j: i32 = 0; j < 64; j += 1) {
      s.add(j + i);
    }
    if (s.len() != 64) return 1;
    if (!s.contains(i) || !s.contains(i + 63)) return 2;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 3;
  if (afterArena != beforeArena) return 4;
  if (afterPages != beforePages) return 5;
  return 0;
}

export function test_auto_raii_deque_with_heap(): i32 {
  arenaInit(4);
  {
    let w = Deque<i32>.withHeap(8);
    for (let j: i32 = 0; j < 256; j += 1) w.pushBack(j);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let d = Deque<i32>.withHeap(8);
    if (i == 0) firstAddr = d as usize;
    else if ((d as usize) == firstAddr) reused = true;
    for (let j: i32 = 0; j < 256; j += 1) {
      if ((j & 1) == 0) d.pushBack(j);
      else d.pushFront(-j);
    }
    if (d.len != 256) return 1;
    if (d.get(0) != -255 || d.get(255) != 254) return 2;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 3;
  if (afterArena != beforeArena) return 4;
  if (afterPages != beforePages) return 5;
  return 0;
}

export function test_auto_raii_string_buffer_with_heap(): i32 {
  arenaInit(4);
  {
    let w = StringBuffer.withHeap(16);
    for (let j: i32 = 0; j < 20; j += 1) w.appendCString("abcdefghijklmnopqrstuvwxyz0123456789" as u8*);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let sb = StringBuffer.withHeap(16);
    if (i == 0) firstAddr = sb as usize;
    else if ((sb as usize) == firstAddr) reused = true;
    sb.appendCString("hello-" as u8*);
    sb.appendI32(i);
    sb.appendByte(45);
    sb.appendBool((i & 1) == 0);
    for (let j: i32 = 0; j < 16; j += 1) {
      sb.appendCString("-abcdefghijklmnopqrstuvwxyz0123456789" as u8*);
    }
    if (sb.len() < 500) return 1;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 2;
  if (afterArena != beforeArena) return 3;
  if (afterPages != beforePages) return 4;
  return 0;
}

function makeHeapVector(seed: i32): Vector<i32> {
  let v = Vector<i32>.withHeap(8);
  for (let j: i32 = 0; j < 256; j += 1) {
    v.push(j + seed);
  }
  return v;
}

export function test_auto_raii_returned_vector_with_heap(): i32 {
  arenaInit(4);
  {
    let w = makeHeapVector(0);
    if (w.len != 256) return 1;
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstAddr: usize = 0;
  let reused = false;
  for (let i: i32 = 0; i < 500; i += 1) {
    let v = makeHeapVector(i);
    if (i == 0) firstAddr = v as usize;
    else if ((v as usize) == firstAddr) reused = true;
    if (v.len != 256) return 2;
    if (v.get(0) != i || v.get(255) != i + 255) return 3;
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reused) return 4;
  if (afterArena != beforeArena) return 5;
  if (afterPages != beforePages) return 6;
  return 0;
}
