// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for native `.ms_stackmap` frame-pointer unwinding in the generational GC
// and re-entrant-safe deferred destructors in the RC cycle collector.

import { arenaInit } from "@modelscript/std/mem/arena";
import {
  gcAlloc,
  gcCollectMinor,
  gcInit,
  gcLookupStackMap,
  gcNurseryContains,
  gcRegisterStackMap,
  gcRegisterType,
  gcSetStackMapFramePtr,
  gcSetTextBase,
  gcStackMapFramePtr,
  gcTextBase,
  gcWalkStackMapFrames,
} from "@modelscript/std/mem/gc";
import {
  rcAlloc,
  rcCollectCycles,
  rcCycleVisitChild,
  rcRelease,
  rcRetain,
  rcSetCycleTracer,
  rcSetRawDtor,
  rcStrongCount,
} from "@modelscript/std/mem/rc";
import { assertEqual, assertNotEqual, assertTrue } from "@modelscript/std/test/assert";

const SCALAR_SIZE: usize = 16;
const SM_ENTRY_SIZE: usize = 24;

let gRawTestPage: usize = 0;

function getRawTestPage(): usize {
  if (gRawTestPage == 0) {
    let prev = memory.grow(1);
    if (prev >= 0) gRawTestPage = (prev as usize) << 16;
  }
  return gRawTestPage;
}

function writeStackMapEntry(entry: usize, pcOff: u64, frameSize: u32, calleeMask: u32, bitmap: u64): void {
  unsafe {
    (entry as u64*)[0] = pcOff;
    ((entry + 8) as u32*)[0] = frameSize;
    ((entry + 12) as u32*)[0] = calleeMask;
    ((entry + 16) as u64*)[0] = bitmap;
  }
}

let gVisitedCount: i32 = 0;
let gVisitedSlot0: usize = 0;
let gVisitedSlot1: usize = 0;

function recordVisitedSlot(slotAddr: usize): void {
  if (gVisitedCount == 0) gVisitedSlot0 = slotAddr;
  else if (gVisitedCount == 1) gVisitedSlot1 = slotAddr;
  gVisitedCount += 1;
}

export function test_gc_stackmap_unwind_and_minor_forwarding(): i32 {
  arenaInit(4);
  gcInit(131072);

  let scalarType = gcRegisterType(SCALAR_SIZE as u32, 0 as u64, false, 0);
  let buf = getRawTestPage();
  if (assertNotEqual(buf, 0 as usize) != 0) return 1;

  // Synthetic `.ms_stackmap` table at `buf` (2 entries x 24 bytes):
  //   entry 0: pcOffset = 0x100, slot 0 live (bitmap = 1 << 0 -> fp - 8)
  //   entry 1: pcOffset = 0x240, slot 2 live (bitmap = 1 << 2 -> fp - 24)
  let smTable = buf;
  let textBase: usize = 0x400000;
  let offCallee: u64 = 0x100 as u64;
  let offCaller: u64 = 0x240 as u64;
  writeStackMapEntry(smTable, offCallee, 64u32, 0u32, (1 as u64) << (0 as u64));
  writeStackMapEntry(smTable + SM_ENTRY_SIZE, offCaller, 64u32, 0u32, (1 as u64) << (2 as u64));

  gcRegisterStackMap(smTable, 2);
  gcSetTextBase(textBase);
  if (assertEqual(gcTextBase(), textBase) != 0) return 2;

  // Verify `gcLookupStackMap` hits both entries and misses unknown offsets.
  if (assertEqual(gcLookupStackMap(offCallee), smTable) != 0) return 3;
  if (assertEqual(gcLookupStackMap(offCaller), smTable + SM_ENTRY_SIZE) != 0) return 4;
  if (assertEqual(gcLookupStackMap(0x999 as u64), 0 as usize) != 0) return 5;

  // Allocate two live young GC objects reachable ONLY through synthetic native frame slots.
  let objCallee = gcAlloc(SCALAR_SIZE, scalarType);
  let objCaller = gcAlloc(SCALAR_SIZE, scalarType);
  let oldCalleeAddr = objCallee;
  let oldCallerAddr = objCaller;
  unsafe {
    (objCallee as u64*)[0] = 0xCAFEBABE as u64;
    (objCaller as u64*)[0] = 0xDEADBEEF as u64;
  }

  // Construct a 2-frame downward-growing FP chain: caller (fp0 = buf + 2048), callee (fp1 = buf + 1024).
  let ptrSize = sizeof(usize) as usize;
  let fpCaller = buf + 2048;
  let fpCallee = buf + 1024;
  let slotCallee = fpCallee - 8;  // slot 0: fp - ((0 + 1) * 8)
  let slotCaller = fpCaller - 24; // slot 2: fp - ((2 + 1) * 8)
  unsafe {
    (fpCaller as usize*)[0] = 0;
    ((fpCaller + ptrSize) as usize*)[0] = textBase + (offCaller as usize);
    (slotCaller as usize*)[0] = objCaller;

    (fpCallee as usize*)[0] = fpCaller;
    ((fpCallee + ptrSize) as usize*)[0] = textBase + (offCallee as usize);
    (slotCallee as usize*)[0] = objCallee;
  }

  gcSetStackMapFramePtr(fpCallee);
  if (assertEqual(gcStackMapFramePtr(), fpCallee) != 0) return 6;

  // Verify `gcWalkStackMapFrames` unwinds both frames and visits the exact bitmap slots.
  gVisitedCount = 0;
  gVisitedSlot0 = 0;
  gVisitedSlot1 = 0;
  let walked = gcWalkStackMapFrames(fpCallee, textBase, recordVisitedSlot);
  if (assertEqual(walked, 2) != 0) return 7;
  if (assertEqual(gVisitedCount, 2) != 0) return 8;
  if (assertEqual(gVisitedSlot0, slotCallee) != 0) return 9;
  if (assertEqual(gVisitedSlot1, slotCaller) != 0) return 10;

  // Allocate unreachable garbage and trigger minor GC.
  for (let i: i32 = 0; i < 200; i += 1) {
    let trash = gcAlloc(48, scalarType);
    unsafe {
      (trash as u64*)[0] = i as u64;
    }
  }
  gcCollectMinor();

  // Both stackmap slots must have been evacuated & updated to the new semi-space addresses.
  let newCallee: usize = 0;
  let newCaller: usize = 0;
  unsafe {
    newCallee = (slotCallee as usize*)[0];
    newCaller = (slotCaller as usize*)[0];
  }
  if (assertNotEqual(newCallee, 0 as usize) != 0) return 11;
  if (assertNotEqual(newCaller, 0 as usize) != 0) return 12;
  if (assertNotEqual(newCallee, oldCalleeAddr) != 0) return 13;
  if (assertNotEqual(newCaller, oldCallerAddr) != 0) return 14;
  if (assertTrue(gcNurseryContains(newCallee)) != 0) return 15;
  if (assertTrue(gcNurseryContains(newCaller)) != 0) return 16;

  unsafe {
    if (assertEqual((newCallee as u64*)[0], 0xCAFEBABE as u64) != 0) return 17;
    if (assertEqual((newCaller as u64*)[0], 0xDEADBEEF as u64) != 0) return 18;
  }

  // Clear stackmap test hooks so subsequent tests start clean.
  gcSetStackMapFramePtr(0);
  gcRegisterStackMap(0, 0);
  gcSetTextBase(0);
  return 0;
}

// ---------------------------------------------------------------------------
// Re-entrant cyclic RC destructor tests
// ---------------------------------------------------------------------------

// Node layout: [0]: partner ptr (usize), [8]: tag (i64)
const RC_NODE_SIZE: usize = 16;

let gDtorCount: i32 = 0;
let gExternalRefC: usize = 0;
let gADtorReleasedC: i32 = 0;
let gPartnerReadable: i32 = 0;
let gNestedCollected: i32 = 0;
let gTriggerNestedCollect: bool = false;

function tracePairNode(ptr: usize): i32 {
  unsafe {
    let partner = (ptr as usize*)[0];
    if (partner != 0) {
      rcCycleVisitChild(partner);
    }
  }
  return 0;
}

function countPairDtor(ptr: usize): i32 {
  gDtorCount += 1;
  return 0;
}

function triggerReleaseCDtor(ptr: usize): i32 {
  gDtorCount += 1;
  // Verify partner `B` is still readable (all dtors run before any header is freed).
  unsafe {
    let partner = (ptr as usize*)[0];
    if (partner != 0 && ((partner + 8) as i64*)[0] == 222) {
      gPartnerReadable = 1;
    }
  }
  if (gExternalRefC != 0) {
    let target = gExternalRefC;
    gExternalRefC = 0;
    // Drops external ref on cyclic node C -> invokes `rcPossibleRoot(C)` needing `RC_CYCLE_LOCK_ADDR`.
    rcRelease(target);
    gADtorReleasedC = 1;
    if (gTriggerNestedCollect) {
      gNestedCollected = rcCollectCycles();
    }
  }
  return 0;
}

function allocPairNode(tag: i64, dtorFn: usize): usize {
  let node = rcAlloc(RC_NODE_SIZE);
  if (node != 0) {
    unsafe {
      (node as usize*)[0] = 0;
      ((node + 8) as i64*)[0] = tag;
    }
    rcSetCycleTracer(node, fnAddr(tracePairNode) as usize);
    rcSetRawDtor(node, dtorFn);
  }
  return node;
}

function linkPairNode(src: usize, dst: usize): void {
  rcRetain(dst);
  unsafe {
    (src as usize*)[0] = dst;
  }
}

export function test_rc_cycle_reentrant_destructor_release(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gExternalRefC = 0;
  gADtorReleasedC = 0;
  gPartnerReadable = 0;
  gNestedCollected = 0;
  gTriggerNestedCollect = false;

  // Cyclic pair (A, B) whose collection runs A's destructor releasing external ref to C.
  let a = allocPairNode(111, fnAddr(triggerReleaseCDtor) as usize);
  let b = allocPairNode(222, fnAddr(countPairDtor) as usize);
  if (assertTrue(a != 0 && b != 0) != 0) return 1;
  linkPairNode(a, b);
  linkPairNode(b, a);

  // Cyclic pair (C, D) kept alive by one external ref to C (`gExternalRefC`).
  let c = allocPairNode(333, fnAddr(countPairDtor) as usize);
  let d = allocPairNode(444, fnAddr(countPairDtor) as usize);
  if (assertTrue(c != 0 && d != 0) != 0) return 2;
  linkPairNode(c, d);
  linkPairNode(d, c);
  rcRelease(d);
  if (assertEqual(rcStrongCount(c), 2) != 0) return 3;
  gExternalRefC = c;

  // Drop external refs to (A, B) so it is queued for cycle collection.
  rcRelease(a);
  rcRelease(b);

  // Must NOT deadlock when A's dtor calls `rcRelease(c)` -> `rcPossibleRoot(c)`.
  let collected = rcCollectCycles();
  if (assertEqual(gADtorReleasedC, 1) != 0) return 4;
  if (assertEqual(gPartnerReadable, 1) != 0) return 5;
  if (assertEqual(collected, 4) != 0) return 6;
  if (assertEqual(gDtorCount, 4) != 0) return 7;
  if (assertEqual(rcCollectCycles(), 0) != 0) return 8;
  return 0;
}

export function test_rc_cycle_reentrant_nested_collect(): i32 {
  arenaInit(4);
  gDtorCount = 0;
  gExternalRefC = 0;
  gADtorReleasedC = 0;
  gPartnerReadable = 0;
  gNestedCollected = 0;
  gTriggerNestedCollect = true;

  let e = allocPairNode(111, fnAddr(triggerReleaseCDtor) as usize);
  let f = allocPairNode(222, fnAddr(countPairDtor) as usize);
  if (assertTrue(e != 0 && f != 0) != 0) return 1;
  linkPairNode(e, f);
  linkPairNode(f, e);

  let g = allocPairNode(333, fnAddr(countPairDtor) as usize);
  let h = allocPairNode(444, fnAddr(countPairDtor) as usize);
  if (assertTrue(g != 0 && h != 0) != 0) return 2;
  linkPairNode(g, h);
  linkPairNode(h, g);
  rcRelease(h);
  gExternalRefC = g;

  rcRelease(e);
  rcRelease(f);

  let collected = rcCollectCycles();
  if (assertEqual(gADtorReleasedC, 1) != 0) return 3;
  if (assertEqual(gNestedCollected, 2) != 0) return 4;
  if (assertEqual(collected, 2) != 0) return 5;
  if (assertEqual(gDtorCount, 4) != 0) return 6;
  if (assertEqual(rcCollectCycles(), 0) != 0) return 7;
  return 0;
}
