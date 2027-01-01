// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 6A: Verifies RC write barriers are skipped for known non-RC Heap/Arena/Stack/Cast
// expressions and locals (preventing TLSF metadata corruption at ptr - 24), while genuine
// `new` (RC-inferred) field assignments and `= null` clears still retain/release properly.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { Heap } from "@modelscript/std/mem/heap";
import { rcAlloc, rcRelease, rcStrongCount } from "@modelscript/std/mem/rc";
import { StringBuffer } from "@modelscript/std/text/string-buffer";

let gRcDtorCount: i32 = 0;
let gRcLastId: i32 = 0;

class RawNode {
  val: i32;
  tag: i32;

  constructor(val: i32, tag: i32) {
    this.val = val;
    this.tag = tag;
  }

  @closes
  close(): void {
    this.val = 0;
    this.tag = 0;
  }
}

class Holder {
  nums: Vector<i32>;
  buf: StringBuffer;
  raw: RawNode?;

  constructor() {
    this.nums = Vector<i32>.withHeap(8);
    this.buf = StringBuffer.withHeap(16);
    this.raw = null;
  }

  resetNums(next: Vector<i32>): void {
    if ((this.nums as usize) != 0) {
      this.nums.free();
      Heap.deallocate(this.nums as usize);
    }
    this.nums = next;
  }

  @closes
  close(): void {
    if ((this.nums as usize) != 0) {
      this.nums.free();
      Heap.deallocate(this.nums as usize);
    }
    if ((this.buf as usize) != 0) {
      this.buf.free();
      Heap.deallocate(this.buf as usize);
    }
    if (this.raw != null) {
      let r = this.raw;
      Heap.deallocate(r as usize);
    }
  }
}

class RcBox {
  id: i32;

  constructor(id: i32) {
    this.id = id;
  }

  @closes
  close(): void {
    gRcDtorCount += 1;
    gRcLastId = this.id;
  }
}

class RcHolder {
  item: RcBox?;

  constructor() {
    this.item = null;
  }
}

function makeHeapVec(cap: isize): Vector<i32> {
  return Vector<i32>.withHeap(cap);
}

// Ensures Vector<i32>, StringBuffer, and RawNode have RC allocation sites in this
// compilation unit so `lowerRcWriteBarriers` treats their typed fields as RC-managed.
let gRcVecKeep: Vector<i32>? = null;
let gRcBufKeep: StringBuffer? = null;
let gRcRawKeep: RawNode? = null;

export function test_rc_runtime_present(): i32 {
  arenaInit(4);
  let p = rcAlloc(16);
  if (p == 0) return 1;
  unsafe { (p as i32*)[0] = 42; }
  if (rcStrongCount(p) != 1) return 2;
  rcRelease(p);
  return 0;
}

export function test_rc_sites_present(): i32 {
  arenaInit(4);
  gRcVecKeep = new Vector<i32>(4);
  gRcBufKeep = new StringBuffer(8);
  gRcRawKeep = new RawNode(1, 2);
  let v = gRcVecKeep;
  let b = gRcBufKeep;
  let r = gRcRawKeep;
  if (v == null || b == null || r == null) return 1;
  if (rcStrongCount(v as usize) != 1) return 2;
  if (rcStrongCount(b as usize) != 1) return 3;
  if (rcStrongCount(r as usize) != 1) return 4;
  gRcVecKeep = null;
  gRcBufKeep = null;
  gRcRawKeep = null;
  return 0;
}

export function test_non_rc_heap_field_write_barriers(): i32 {
  arenaInit(4);

  // Warm up TLSF heap and capture baseline arena bytes & WASM pages.
  {
    let warm = new Holder();
    for (let j: i32 = 0; j < 64; j += 1) {
      warm.nums.push(j);
    }
    warm.buf.appendCString("warmup-payload-0123456789" as u8*);
  }
  let beforeArena = arenaAllocatedBytes();
  let beforePages = memory.grow(0);

  let firstHolderAddr: usize = 0;
  let reusedHolder = false;

  for (let i: i32 = 0; i < 200; i += 1) {
    @alloc(Heap) let h = new Holder();
    if (i == 0) firstHolderAddr = h as usize;
    else if ((h as usize) == firstHolderAddr) reusedHolder = true;

    // 1. Direct `this.nums = Vector<i32>.withHeap(8)` / `this.buf = StringBuffer.withHeap(16)` ran in constructor.
    for (let j: i32 = 0; j < 64; j += 1) {
      h.nums.push(j + i);
    }
    if (h.nums.len != 64) return 1;
    if (h.nums.get(0) != i || h.nums.get(63) != i + 63) return 2;

    // 2. Local `let v = Vector<i32>.withHeap(8); h.nums = v;`
    h.nums.free();
    Heap.deallocate(h.nums as usize);
    let v = Vector<i32>.withHeap(8);
    for (let j: i32 = 0; j < 32; j += 1) {
      v.push(j * 2 + i);
    }
    h.nums = v;
    if (h.nums.len != 32) return 3;
    if (h.nums.get(0) != i || h.nums.get(31) != 62 + i) return 4;

    // 3. Call returning `retHeapOwned`: `h.nums = makeHeapVec(8);`
    h.nums.free();
    Heap.deallocate(h.nums as usize);
    h.nums = makeHeapVec(8);
    for (let j: i32 = 0; j < 16; j += 1) {
      h.nums.push(j + 100);
    }
    if (h.nums.len != 16 || h.nums.get(15) != 115) return 5;

    // 4. Direct cast of `Heap.allocate(...) as RawNode`
    unsafe { h.raw = Heap.allocate(sizeof(RawNode)) as RawNode; }
    let r1 = h.raw;
    if (r1 == null) return 6;
    r1.val = i;
    r1.tag = 77;
    if (r1.val != i || r1.tag != 77) return 7;
    Heap.deallocate(r1 as usize);

    // 5. Local `let p = Heap.allocate(...); h.raw = p as RawNode;`
    let p = Heap.allocate(sizeof(RawNode));
    unsafe { h.raw = p as RawNode; }
    let r2 = h.raw;
    if (r2 == null) return 8;
    r2.val = i + 5;
    r2.tag = 88;
    if (r2.val != i + 5 || r2.tag != 88) return 9;

    // 6. StringBuffer growth & readback
    h.buf.appendCString("alpha-" as u8*);
    h.buf.appendI32(i);
    h.buf.appendCString("-beta-0123456789abcdefghijklmnopqrstuvwxyz" as u8*);
    if (h.buf.len() < 48) return 10;

    // `@alloc(Heap)` RAII automatically runs `h.destructor()` and `Heap.deallocate(h)` on loop exit.
  }

  let afterArena = arenaAllocatedBytes();
  let afterPages = memory.grow(0);
  if (!reusedHolder) return 11;
  if (afterArena != beforeArena) return 12;
  if (afterPages != beforePages) return 13;
  return 0;
}

export function test_genuine_rc_field_barrier_still_works(): i32 {
  arenaInit(4);
  gRcDtorCount = 0;
  gRcLastId = 0;

  let box = new RcHolder();
  {
    let a = new RcBox(101);
    let b = new RcBox(202);
    if (rcStrongCount(a as usize) != 1) return 1;
    if (rcStrongCount(b as usize) != 1) return 2;

    box.item = a;
    if (rcStrongCount(a as usize) != 2) return 3;

    // Overwrite releases `a` (2 -> 1) and retains `b` (1 -> 2)
    box.item = b;
    if (rcStrongCount(a as usize) != 1) return 4;
    if (rcStrongCount(b as usize) != 2) return 5;
  }
  // `a` was destroyed on inner scope exit; `b` stays alive in `box.item`
  if (gRcDtorCount != 1) return 6;
  if (gRcLastId != 101) return 7;
  let held = box.item;
  if (held == null || held.id != 202) return 8;
  if (rcStrongCount(held as usize) != 1) return 9;

  // Assigning null must still rcRelease(old) and destroy `b`
  box.item = null;
  if (gRcDtorCount != 2) return 10;
  if (gRcLastId != 202) return 11;
  return 0;
}
