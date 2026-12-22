// SPDX-License-Identifier: AGPL-3.0-or-later
// Regression test for Wave 11C: wrapper allocator returning `alloc(...)` directly must NOT be
// promoted to resettable scratch when callers store the returned pointer via:
//   - pointer-array indexing (`arr[i] = p`),
//   - `usize`-to-`i64` laundered slots (`storeI64(slot, val as i64)` and `cArr[i] = (p as usize) as i64`),
//   - struct/class fields (`holder.p = p`),
//   - aliased local pointer arrays returned to the caller.
// Non-escaping calls to the same wrapper must still optimize into scratch with 0 arena growth.
import { alloc, arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";

function wrapAlloc(bytes: i32): usize {
  let sz: i32 = bytes if bytes > 0 else 1;
  return alloc(sz as usize);
}

function wrapAllocI32(count: i32): i32* {
  let sz: i32 = count if count > 0 else 1;
  unsafe {
    return wrapAlloc(sz * 4) as i32*;
  }
}

function rawStoreI64(addr: usize, val: i64): void {
  unsafe {
    let p = addr as i64*;
    p[0] = val;
  }
}

function rawLoadI64(addr: usize): i64 {
  unsafe {
    let p = addr as i64*;
    return p[0];
  }
}

function setSlotPtrLaundered(arr: usize, idx: i32, val: usize): void {
  rawStoreI64(arr + ((idx * 8) as usize), val as i64);
}

function getSlotPtrLaundered(arr: usize, idx: i32): usize {
  return rawLoadI64(arr + ((idx * 8) as usize)) as usize;
}

class Holder {
  ptrA: usize;
  ptrB: usize;
  i64Slots: usize;
  rawSlots: usize;
  count: i32;
}

// Mirrors `ontoIntern`: copies bytes into `wrapAlloc(...)` and stores pointer via `usize -> i64` helper.
function internIntoLaunderedSlot(h: Holder, tag: u8, len: i32): i32 {
  let copy: usize = wrapAlloc(len + 1);
  unsafe {
    let bp = copy as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      bp[i] = (tag as i32 + i) as u8;
    }
    bp[len] = 0u8;
  }
  let id: i32 = h.count;
  h.count = id + 1;
  setSlotPtrLaundered(h.i64Slots, id, copy);
  return id;
}

// Mirrors `satAddClause`: allocates buffer via wrapper and stores `(dst as usize) as i64` into `i64*` array.
function storeDirectI64Cast(arr: i64*, idx: i32, seed: i32): void {
  unsafe {
    let dst: i32* = wrapAllocI32(4);
    dst[0] = seed;
    dst[1] = seed + 1;
    dst[2] = seed + 2;
    dst[3] = seed + 3;
    arr[idx] = (dst as usize) as i64;
  }
}

// Stores wrapper allocation into a direct `i64*` via `alloc(...)` cast to `i64` (tests direct site too).
function storeDirectAllocI64Cast(arr: i64*, idx: i32, seed: i32): void {
  unsafe {
    let dst: i32* = alloc(16) as i32*;
    dst[0] = seed * 10;
    dst[1] = seed * 10 + 1;
    arr[idx] = (dst as usize) as i64;
  }
}

// Stores wrapper allocations into raw `usize*` array and struct fields.
function storeIntoRawArrayAndFields(h: Holder, idx: i32, seed: u8): void {
  let p: usize = wrapAlloc(16);
  unsafe {
    let bp = p as u8*;
    bp[0] = seed;
    bp[1] = (seed as i32 + 5) as u8;
    let slots = h.rawSlots as usize*;
    slots[idx] = p;
  }
  if (idx == 0) h.ptrA = p;
  if (idx == 1) h.ptrB = p;
}

// Non-escaping caller using `wrapAlloc` directly: should still be promoted to scratch pool 1.
function consumeScratchTmp(seed: i32): i32 {
  let tmp: usize = wrapAlloc(64);
  unsafe {
    let bp = tmp as u8*;
    for (let i: i32 = 0; i < 64; i += 1) {
      bp[i] = ((seed + i) & 255) as u8;
    }
    return (bp[0] as i32) + (bp[63] as i32);
  }
}

// Aliased local pointer array returned to caller: stored child pointer must survive scratch resets.
function makeAliasedPtrArray(seedA: u8, seedB: u8): usize* {
  unsafe {
    let arr: usize* = alloc(16) as usize*;
    let alias: usize* = arr;
    let p0: usize = wrapAlloc(8);
    let p1: usize = wrapAlloc(8);
    (p0 as u8*)[0] = seedA;
    (p1 as u8*)[0] = seedB;
    alias[0] = p0;
    alias[1] = p1;
    return arr;
  }
}

export function test_wrapper_alloc_no_aliasing(): i32 {
  arenaInit(16);
  let h = new Holder();
  h.i64Slots = wrapAlloc(8 * 8);
  h.rawSlots = wrapAlloc(8 * 8);
  h.ptrA = 0;
  h.ptrB = 0;
  h.count = 0;

  let id0: i32 = internIntoLaunderedSlot(h, 65u8, 4);  // "ABCD"
  let id1: i32 = internIntoLaunderedSlot(h, 77u8, 14); // "MNOP..."
  let id2: i32 = internIntoLaunderedSlot(h, 97u8, 6);  // "abcdef"
  if (id0 != 0 || id1 != 1 || id2 != 2) return 1;

  let cArr: i64* = 0 as i64*;
  unsafe {
    cArr = wrapAlloc(8 * 8) as i64*;
  }
  storeDirectI64Cast(cArr, 0, 100);
  storeDirectI64Cast(cArr, 1, 200);
  storeDirectAllocI64Cast(cArr, 2, 3);
  storeDirectAllocI64Cast(cArr, 3, 7);

  storeIntoRawArrayAndFields(h, 0, 11u8);
  storeIntoRawArrayAndFields(h, 1, 22u8);

  let aliased: usize* = makeAliasedPtrArray(44u8, 55u8);

  // Hammer scratch pool 1 via non-escaping calls to `wrapAlloc`.
  let acc: i32 = 0;
  for (let i: i32 = 0; i < 200; i += 1) {
    acc += consumeScratchTmp(i);
  }
  if (acc <= 0) return 2;

  // Verify laundered `i64` interned slots do not alias and retained exact contents.
  let p0: usize = getSlotPtrLaundered(h.i64Slots, 0);
  let p1: usize = getSlotPtrLaundered(h.i64Slots, 1);
  let p2: usize = getSlotPtrLaundered(h.i64Slots, 2);
  if (p0 == 0 || p1 == 0 || p2 == 0) return 3;
  if (p0 == p1 || p0 == p2 || p1 == p2) return 4;
  unsafe {
    let b0 = p0 as u8*;
    let b1 = p1 as u8*;
    let b2 = p2 as u8*;
    if (b0[0] != 65u8 || b0[3] != 68u8 || b0[4] != 0u8) return 5;
    if (b1[0] != 77u8 || b1[13] != 90u8 || b1[14] != 0u8) return 6;
    if (b2[0] != 97u8 || b2[5] != 102u8 || b2[6] != 0u8) return 7;
  }

  // Verify direct `(dst as usize) as i64` clause slots do not alias and retained exact values.
  unsafe {
    let d0 = (cArr[0] as usize) as i32*;
    let d1 = (cArr[1] as usize) as i32*;
    let d2 = (cArr[2] as usize) as i32*;
    let d3 = (cArr[3] as usize) as i32*;
    if ((d0 as usize) == (d1 as usize) || (d2 as usize) == (d3 as usize)) return 8;
    if (d0[0] != 100 || d0[3] != 103) return 9;
    if (d1[0] != 200 || d1[3] != 203) return 10;
    if (d2[0] != 30 || d2[1] != 31) return 11;
    if (d3[0] != 70 || d3[1] != 71) return 12;
  }

  // Verify raw `usize*` array and struct fields do not alias and retained exact contents.
  if (h.ptrA == 0 || h.ptrB == 0 || h.ptrA == h.ptrB) return 13;
  unsafe {
    let slots = h.rawSlots as usize*;
    if (slots[0] != h.ptrA || slots[1] != h.ptrB) return 14;
    if ((h.ptrA as u8*)[0] != 11u8 || (h.ptrA as u8*)[1] != 16u8) return 15;
    if ((h.ptrB as u8*)[0] != 22u8 || (h.ptrB as u8*)[1] != 27u8) return 16;
  }

  // Verify aliased local pointer array kept distinct, intact child pointers.
  unsafe {
    let ap0 = aliased[0];
    let ap1 = aliased[1];
    if (ap0 == 0 || ap1 == 0 || ap0 == ap1) return 17;
    if ((ap0 as u8*)[0] != 44u8 || (ap1 as u8*)[0] != 55u8) return 18;
  }

  return 0;
}

export function test_wrapper_alloc_non_escaping_uses_scratch(): i32 {
  arenaInit(16);
  // Warm up scratch pool 1 once.
  let warm: i32 = consumeScratchTmp(0);
  if (warm <= 0) return 1;

  let before = arenaAllocatedBytes();
  let total: i32 = 0;
  for (let i: i32 = 0; i < 500; i += 1) {
    total += consumeScratchTmp(i);
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 2;
  if (total <= 0) return 3;
  return 0;
}
