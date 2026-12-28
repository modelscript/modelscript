// SPDX-License-Identifier: AGPL-3.0-or-later
// Precise generational GC runtime tests (`@modelscript/std/mem/gc`).

import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertFalse, assertNotEqual, assertTrue } from "@modelscript/std/test/assert";
import {
  GC_CARD_TABLE_PTR_ADDR,
  GC_FLAG_LARGE,
  GC_FLAG_OLD,
  GC_IN_MANAGED,
  GC_IN_NATIVE,
  GC_RUNTIME_PTR_ADDR,
  IMMIX_LARGE_THRESHOLD,
  __ms_gc_alloc,
  __ms_gc_enter_native,
  __ms_gc_leave_native,
  __ms_gc_pop_frame,
  __ms_gc_push_frame,
  __ms_gc_safepoint,
  __ms_gc_write_barrier,
  gcAlloc,
  gcCardTableBase,
  gcCardTableIsDirty,
  gcCollectMajor,
  gcCollectMinor,
  gcFrameInit,
  gcFrameSlotAddr,
  gcGetStats,
  gcHandleCount,
  gcHandleFree,
  gcHandleGet,
  gcHandleNew,
  gcInit,
  gcNurseryContains,
  gcObjAge,
  gcObjFlags,
  gcObjTypeId,
  gcPopFrame,
  gcPushFrame,
  gcRegisterStackMap,
  gcRegisterType,
  gcStackMapCount,
  gcStackMapStart,
  gcThreadState,
  gcTopFrame,
  gcWriteBarrier,
} from "@modelscript/std/mem/gc";

// Helper layout for a 24-byte Pair node:
//   slot 0 (offset  0): scalar tag (u64)
//   slot 1 (offset  8): ptr next   (usize, GC ref -> bitmap bit 1)
//   slot 2 (offset 16): ptr aux    (usize, GC ref -> bitmap bit 2)
const NODE_SIZE: usize = 24;
const NODE_BITMAP: u64 = 6 as u64; // bits 1 and 2

// Helper layout for a 16-byte scalar-only payload.
const SCALAR_SIZE: usize = 16;

// Helper layout for a 4-element ref array (32 bytes, every 8-byte slot is a GC ref).
const REF_ARRAY_SIZE: usize = 32;

// Allocate a small frame buffer using stack-like raw bytes (no GC involvement).
// We reuse `memory.grow(1)` once for shadow-stack test frames so arena isn't required.
let gTestFrameBuf: usize = 0;

function getTestFrameBuf(): usize {
  if (gTestFrameBuf == 0) {
    let prev = memory.grow(1);
    if (prev >= 0) gTestFrameBuf = (prev as usize) << 16;
  }
  return gTestFrameBuf;
}

function readU64(obj: usize, slot: usize): u64 {
  unsafe {
    return ((obj + (slot << 3)) as u64*)[0];
  }
}

function writeU64(obj: usize, slot: usize, val: u64): void {
  unsafe {
    ((obj + (slot << 3)) as u64*)[0] = val;
  }
}

function readPtr(obj: usize, slot: usize): usize {
  unsafe {
    return ((obj + (slot << 3)) as usize*)[0];
  }
}

function writePtr(obj: usize, slot: usize, val: usize): void {
  unsafe {
    ((obj + (slot << 3)) as usize*)[0] = val;
  }
}

export function test_gc_minor_collect_and_forwarding(): i32 {
  arenaInit(4);
  gcInit(131072); // 128 KB per half-space

  // Verify low-memory control slots were published.
  unsafe {
    if (assertNotEqual((GC_RUNTIME_PTR_ADDR as usize*)[0], 0 as usize) != 0) return 1;
    if (assertNotEqual((GC_CARD_TABLE_PTR_ADDR as usize*)[0], 0 as usize) != 0) return 2;
  }
  if (assertNotEqual(gcCardTableBase(), 0 as usize) != 0) return 3;

  let scalarType = gcRegisterType(SCALAR_SIZE as u32, 0 as u64, false, 0);
  let nodeType = gcRegisterType(NODE_SIZE as u32, NODE_BITMAP, false, 0);
  let refArrType = gcRegisterType(REF_ARRAY_SIZE as u32, 0 as u64, true, 0);

  // Set up a Henderson shadow-stack frame with 2 root slots.
  let frame = getTestFrameBuf();
  gcFrameInit(frame, 2u32);
  let root0 = gcFrameSlotAddr(frame, 0);
  let root1 = gcFrameSlotAddr(frame, 1);
  gcPushFrame(frame);
  if (assertEqual(gcTopFrame(), frame) != 0) return 4;

  // Allocate live chain: root0 -> parent -> child, plus a ref array holding a leaf.
  let child = gcAlloc(SCALAR_SIZE, scalarType);
  let parent = gcAlloc(NODE_SIZE, nodeType);
  let arr = gcAlloc(REF_ARRAY_SIZE, refArrType);
  let elem = gcAlloc(SCALAR_SIZE, scalarType);

  writeU64(child, 0, 12345 as u64);
  writeU64(child, 1, 67890 as u64);
  writeU64(parent, 0, 42 as u64);
  writePtr(parent, 1, child);
  writeU64(elem, 0, 9999 as u64);
  writePtr(arr, 0, elem);
  writePtr(arr, 2, child);

  let oldParentAddr = parent;
  let oldArrAddr = arr;

  unsafe {
    (root0 as usize*)[0] = parent;
    (root1 as usize*)[0] = arr;
  }

  // Allocate lots of unreachable garbage in the nursery.
  for (let i: i32 = 0; i < 500; i += 1) {
    let trash = gcAlloc(64, scalarType);
    writeU64(trash, 0, i as u64);
  }

  gcCollectMinor();
  let stats = gcGetStats();
  if (assertTrue(stats.minorCount >= 1) != 0) return 5;
  // Only 4 live small objects (~128 B total) should survive instead of >32 KB of garbage.
  if (assertTrue(stats.nurseryLiveBytes < 1024) != 0) return 6;

  // Verify GcFrame roots were forwarded to the new semi-space!
  let newParent: usize = 0;
  let newArr: usize = 0;
  unsafe {
    newParent = (root0 as usize*)[0];
    newArr = (root1 as usize*)[0];
  }
  if (assertNotEqual(newParent, oldParentAddr) != 0) return 7;
  if (assertNotEqual(newArr, oldArrAddr) != 0) return 8;
  if (assertTrue(gcNurseryContains(newParent)) != 0) return 9;
  if (assertTrue(gcNurseryContains(newArr)) != 0) return 10;

  // Verify payload integrity and transitive forwarding of child & elem.
  if (assertEqual(readU64(newParent, 0), 42 as u64) != 0) return 11;
  let newChild = readPtr(newParent, 1);
  if (assertEqual(readU64(newChild, 0), 12345 as u64) != 0) return 12;
  if (assertEqual(readU64(newChild, 1), 67890 as u64) != 0) return 13;

  let newElem = readPtr(newArr, 0);
  if (assertEqual(readU64(newElem, 0), 9999 as u64) != 0) return 14;
  // Shared ref to `child` in arr[2] must forward to the exact same object!
  if (assertEqual(readPtr(newArr, 2), newChild) != 0) return 15;
  if (assertEqual(gcObjAge(newParent), 1u8) != 0) return 16;

  gcPopFrame(frame);
  return 0;
}

export function test_gc_promotion_and_write_barrier(): i32 {
  arenaInit(4);
  gcInit(131072);

  let scalarType = gcRegisterType(SCALAR_SIZE as u32, 0 as u64, false, 0);
  let nodeType = gcRegisterType(NODE_SIZE as u32, NODE_BITMAP, false, 0);

  let frame = getTestFrameBuf() + 256;
  gcFrameInit(frame, 1u32);
  let root0 = gcFrameSlotAddr(frame, 0);
  gcPushFrame(frame);

  let obj = gcAlloc(NODE_SIZE, nodeType);
  writeU64(obj, 0, 777 as u64);
  unsafe {
    (root0 as usize*)[0] = obj;
  }

  // Two minor GCs must promote `obj` (age 0 -> 1 -> 2 >= GC_PROMOTE_AGE) into Immix old gen.
  gcCollectMinor();
  gcCollectMinor();

  let oldObj: usize = 0;
  unsafe {
    oldObj = (root0 as usize*)[0];
  }
  if (assertTrue((gcObjFlags(oldObj) & GC_FLAG_OLD) != 0u8) != 0) return 1;
  if (assertFalse(gcNurseryContains(oldObj)) != 0) return 2;
  if (assertEqual(readU64(oldObj, 0), 777 as u64) != 0) return 3;
  if (assertEqual(gcObjTypeId(oldObj), nodeType) != 0) return 4;

  let statsAfterPromo = gcGetStats();
  if (assertTrue(statsAfterPromo.promotedBytes > 0) != 0) return 5;
  if (assertTrue(statsAfterPromo.oldLiveBytes > 0) != 0) return 6;

  // Allocate a fresh young-gen object and store it ONLY in `oldObj.next` via write barrier.
  let youngTarget = gcAlloc(SCALAR_SIZE, scalarType);
  let oldYoungAddr = youngTarget;
  writeU64(youngTarget, 0, 55555 as u64);
  if (assertTrue(gcNurseryContains(youngTarget)) != 0) return 7;

  writePtr(oldObj, 1, youngTarget);
  gcWriteBarrier(oldObj, youngTarget);
  if (assertTrue(gcCardTableIsDirty(oldObj)) != 0) return 8;

  // Allocate garbage and run minor GC. `youngTarget` is reachable ONLY via dirty card!
  for (let i: i32 = 0; i < 100; i += 1) {
    let g = gcAlloc(32, scalarType);
    writeU64(g, 0, i as u64);
  }
  gcCollectMinor();

  // Verify youngTarget survived, moved, and oldObj.next was updated!
  let updatedYoung = readPtr(oldObj, 1);
  if (assertNotEqual(updatedYoung, 0 as usize) != 0) return 9;
  if (assertNotEqual(updatedYoung, oldYoungAddr) != 0) return 10;
  if (assertEqual(readU64(updatedYoung, 0), 55555 as u64) != 0) return 11;

  // Verify second minor GC promotes `youngTarget` to old gen and cleans the card.
  gcCollectMinor();
  let promotedYoung = readPtr(oldObj, 1);
  if (assertTrue((gcObjFlags(promotedYoung) & GC_FLAG_OLD) != 0u8) != 0) return 12;
  if (assertEqual(readU64(promotedYoung, 0), 55555 as u64) != 0) return 13;

  gcPopFrame(frame);
  return 0;
}

export function test_gc_major_reclaims_old_cycles_and_large(): i32 {
  arenaInit(4);
  gcInit(131072);

  let nodeType = gcRegisterType(NODE_SIZE as u32, NODE_BITMAP, false, 0);
  let bigType = gcRegisterType(32768u32, 0 as u64, false, 0);

  let frame = getTestFrameBuf() + 512;
  gcFrameInit(frame, 1u32);
  let root0 = gcFrameSlotAddr(frame, 0);
  gcPushFrame(frame);

  // Create a reachable old-gen cycle (keepA <-> keepB).
  let keepA = gcAlloc(NODE_SIZE, nodeType);
  let keepB = gcAlloc(NODE_SIZE, nodeType);
  writeU64(keepA, 0, 101 as u64);
  writeU64(keepB, 0, 202 as u64);
  writePtr(keepA, 1, keepB);
  writePtr(keepB, 1, keepA);
  unsafe { (root0 as usize*)[0] = keepA; }
  gcCollectMinor();
  gcCollectMinor();

  // Create a reachable old-gen object, and then drop a separate unreachable old-gen cycle.
  let liveBefore = gcGetStats().oldLiveBytes;

  let deadFrame = getTestFrameBuf() + 768;
  gcFrameInit(deadFrame, 1u32);
  let deadRoot = gcFrameSlotAddr(deadFrame, 0);
  gcPushFrame(deadFrame);

  let deadHead = gcAlloc(NODE_SIZE, nodeType);
  let cur = deadHead;
  for (let i: i32 = 0; i < 40; i += 1) {
    let nxt = gcAlloc(NODE_SIZE, nodeType);
    writeU64(nxt, 0, i as u64);
    writePtr(cur, 1, nxt);
    cur = nxt;
  }
  // Close the cycle!
  writePtr(cur, 1, deadHead);
  unsafe { (deadRoot as usize*)[0] = deadHead; }

  // Promote the entire cycle into Immix old gen.
  gcCollectMinor();
  gcCollectMinor();

  // Also allocate an unreachable large object straight into Immix.
  let bigTrash = gcAlloc(IMMIX_LARGE_THRESHOLD + 4096, bigType);
  if (assertTrue((gcObjFlags(bigTrash) & GC_FLAG_LARGE) != 0u8) != 0) return 1;
  writeU64(bigTrash, 0, 8888 as u64);

  let liveWithGarbage = gcGetStats().oldLiveBytes;
  if (assertTrue(liveWithGarbage > liveBefore) != 0) return 2;

  // Unlink deadFrame so the entire 41-node old cycle and large object become unreachable.
  gcPopFrame(deadFrame);

  gcCollectMajor();
  let statsAfter = gcGetStats();
  if (assertTrue(statsAfter.majorCount >= 1) != 0) return 3;
  if (assertTrue(statsAfter.oldLiveBytes < liveWithGarbage) != 0) return 4;

  // Verify the reachable old-gen cycle survived intact!
  let survivedA: usize = 0;
  unsafe { survivedA = (root0 as usize*)[0]; }
  if (assertEqual(readU64(survivedA, 0), 101 as u64) != 0) return 5;
  let survivedB = readPtr(survivedA, 1);
  if (assertEqual(readU64(survivedB, 0), 202 as u64) != 0) return 6;
  if (assertEqual(readPtr(survivedB, 1), survivedA) != 0) return 7;

  gcPopFrame(frame);
  return 0;
}

export function test_gc_handles_and_c_abi_hooks(): i32 {
  arenaInit(4);
  gcInit(131072);

  let scalarType = gcRegisterType(SCALAR_SIZE as u32, 0 as u64, false, 0);

  let obj = __ms_gc_alloc(SCALAR_SIZE, scalarType);
  writeU64(obj, 0, 314159 as u64);
  let handle = gcHandleNew(obj);
  if (assertNotEqual(handle, 0 as usize) != 0) return 1;
  let countBefore = gcHandleCount();
  if (assertTrue(countBefore >= 1) != 0) return 2;

  // Survive 2 minor GCs (moves & promotes) solely via GcHandle!
  gcCollectMinor();
  let afterFirst = gcHandleGet(handle);
  if (assertEqual(readU64(afterFirst, 0), 314159 as u64) != 0) return 3;

  gcCollectMinor();
  let afterSecond = gcHandleGet(handle);
  if (assertTrue((gcObjFlags(afterSecond) & GC_FLAG_OLD) != 0u8) != 0) return 4;
  if (assertEqual(readU64(afterSecond, 0), 314159 as u64) != 0) return 5;

  // Survive major GC solely via GcHandle!
  gcCollectMajor();
  let afterMajor = gcHandleGet(handle);
  if (assertEqual(readU64(afterMajor, 0), 314159 as u64) != 0) return 6;

  // Free handle and verify count decrements.
  gcHandleFree(handle);
  if (assertEqual(gcHandleCount(), countBefore - 1) != 0) return 7;

  // Verify C-ABI native state transitions, safepoints, and stackmap registration.
  __ms_gc_enter_native();
  if (assertEqual(gcThreadState(), GC_IN_NATIVE) != 0) return 8;
  __ms_gc_leave_native();
  if (assertEqual(gcThreadState(), GC_IN_MANAGED) != 0) return 9;
  __ms_gc_safepoint();

  let frame = getTestFrameBuf() + 1024;
  gcFrameInit(frame, 1u32);
  __ms_gc_push_frame(frame);
  if (assertEqual(gcTopFrame(), frame) != 0) return 10;
  __ms_gc_write_barrier(afterMajor, 0);
  __ms_gc_pop_frame(frame);

  gcRegisterStackMap(0x10000 as usize, 12);
  if (assertEqual(gcStackMapStart(), 0x10000 as usize) != 0) return 11;
  if (assertEqual(gcStackMapCount(), 12) != 0) return 12;

  return 0;
}
