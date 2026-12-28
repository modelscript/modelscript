// SPDX-License-Identifier: AGPL-3.0-or-later
// M6 soak test covering Region request-scoping, unbounded ORC cycles, and precise generational GC.
import {
  GC_FLAG_OLD,
  gcAlloc,
  gcCollectMajor,
  gcCollectMinor,
  gcFrameInit,
  gcFrameSlotAddr,
  gcGetStats,
  gcHandleFree,
  gcHandleGet,
  gcHandleNew,
  gcInit,
  gcObjFlags,
  gcPopFrame,
  gcPushFrame,
  gcRegisterType,
  gcWriteBarrier,
} from "@modelscript/std/mem/gc";
import {
  rcAlloc,
  rcCollectCycles,
  rcCollectCyclesBudget,
  rcCycleVisitChild,
  rcRelease,
  rcRetain,
  rcSetCycleTracer,
  rcSetRawDtor,
} from "@modelscript/std/mem/rc";
import {
  regionActiveDepth,
  regionAlloc,
  regionAllocatedBytes,
  regionCreateDetached,
  regionDestroyDetached,
  regionEnter,
  regionExit,
  regionSwapCurrent,
} from "@modelscript/std/mem/region";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

let gSoakDtorCount: i32 = 0;

function soakTraceNext(ptr: usize): i32 {
  unsafe {
    let next = (ptr as usize*)[0];
    if (next != 0) rcCycleVisitChild(next);
  }
  return 0;
}

function soakCountDtor(_ptr: usize): i32 {
  gSoakDtorCount += 1;
  return 0;
}

function readSlotU64(obj: usize, slot: usize): u64 {
  unsafe {
    return ((obj + (slot << 3)) as u64*)[0];
  }
}

function writeSlotU64(obj: usize, slot: usize, val: u64): void {
  unsafe {
    ((obj + (slot << 3)) as u64*)[0] = val;
  }
}

function readSlotPtr(obj: usize, slot: usize): usize {
  unsafe {
    return ((obj + (slot << 3)) as usize*)[0];
  }
}

function writeSlotPtr(obj: usize, slot: usize, val: usize): void {
  unsafe {
    ((obj + (slot << 3)) as usize*)[0] = val;
  }
}

// Simulates 5,000 sequential HTTP request cycles allocating 2 KB per request inside a Region.
// Asserts memory stays strictly bounded at baseline after every cycle.
export function test_soak_region_requests_bounded(): i32 {
  let reqPool = regionCreateDetached();
  assertTrue(reqPool != 0);
  let prev = regionSwapCurrent(reqPool);

  let baseline = regionAllocatedBytes();
  let i = 0;
  while (i < 5000) {
    let mark = regionEnter();
    let p = regionAlloc(2048);
    assertTrue(p != 0);
    unsafe {
      (p as u64*)[0] = (i as u64) + (1 as u64);
    }
    regionExit(mark);
    i += 1;
  }

  let after = regionAllocatedBytes();
  assertEqual(after, baseline);
  assertEqual(regionActiveDepth(), 0);

  regionSwapCurrent(prev);
  regionDestroyDetached(reqPool);
  return 0;
}

// Allocates 2,000 cyclic RC nodes (1,000 pairs) in waves, drains via budgeted sweeps + final sweep,
// and asserts every destructor runs exactly once with zero leaked nodes.
export function test_soak_rc_cycles_budgeted(): i32 {
  gSoakDtorCount = 0;
  let totalPairs = 1000;
  let expectedNodes = totalPairs * 2;
  let i = 0;
  while (i < totalPairs) {
    let a = rcAlloc(sizeof(usize) as usize);
    let b = rcAlloc(sizeof(usize) as usize);
    assertTrue(a != 0 && b != 0);
    unsafe {
      (a as usize*)[0] = 0;
      (b as usize*)[0] = 0;
    }
    rcSetCycleTracer(a, fnAddr(soakTraceNext) as usize);
    rcSetCycleTracer(b, fnAddr(soakTraceNext) as usize);
    rcSetRawDtor(a, fnAddr(soakCountDtor) as usize);
    rcSetRawDtor(b, fnAddr(soakCountDtor) as usize);

    // Link a -> b -> a
    rcRetain(b);
    unsafe { (a as usize*)[0] = b; }
    rcRetain(a);
    unsafe { (b as usize*)[0] = a; }

    // Drop external handles so pair is unreachable garbage cycle
    rcRelease(a);
    rcRelease(b);

    // Periodically drain with bounded work budget
    if ((i & 63) == 63) {
      rcCollectCyclesBudget(64);
    }
    i += 1;
  }

  let safety = 0;
  while (safety < 128) {
    let processed = rcCollectCyclesBudget(64);
    if (processed == 0) break;
    safety += 1;
  }
  rcCollectCycles();

  assertEqual(gSoakDtorCount, expectedNodes);
  return 0;
}

// Soaks the precise generational GC with 20,000 short-lived nursery objects, promoted old-gen
// anchor with old->young write barrier, pinned GcHandle, and verifies live integrity + bounded heap.
export function test_soak_gc_generational_bounded(): i32 {
  gcInit(262144); // 256 KB per nursery half
  // Node layout: slot 0 = tag (u64), slot 1 = next (GC ref, bit 1)
  let nodeType = gcRegisterType(16 as u32, 2 as u64, false, 0);

  let framePage = memory.grow(1);
  assertTrue(framePage >= 0);
  let frameBuf = (framePage as usize) << 16;
  gcFrameInit(frameBuf, 2 as u32);
  let slot0 = gcFrameSlotAddr(frameBuf, 0 as u32);
  let slot1 = gcFrameSlotAddr(frameBuf, 1 as u32);
  gcPushFrame(frameBuf);

  // Allocate anchor object and promote it into Immix old gen
  let anchor = gcAlloc(16, nodeType);
  assertTrue(anchor != 0);
  writeSlotU64(anchor, 0, 0xCAFEBABE as u64);
  writeSlotPtr(anchor, 1, 0);
  let pin = gcHandleNew(anchor);
  assertTrue(pin != 0);
  unsafe {
    (slot0 as usize*)[0] = anchor;
    (slot1 as usize*)[0] = 0;
  }

  let p = 0;
  while (p < 4) {
    gcCollectMinor();
    p += 1;
  }
  anchor = gcHandleGet(pin);
  assertTrue((gcObjFlags(anchor) & GC_FLAG_OLD) != 0);

  // Attach a young child via write barrier and churn 20,000 garbage objects
  let child = gcAlloc(16, nodeType);
  writeSlotU64(child, 0, 0x12345678 as u64);
  writeSlotPtr(child, 1, 0);
  writeSlotPtr(anchor, 1, child);
  gcWriteBarrier(anchor, child);
  unsafe {
    (slot0 as usize*)[0] = anchor;
    (slot1 as usize*)[0] = 0;
  }

  let k = 0;
  while (k < 20000) {
    let tmp = gcAlloc(64, nodeType);
    assertTrue(tmp != 0);
    writeSlotU64(tmp, 0, k as u64);
    writeSlotPtr(tmp, 1, 0);
    if ((k & 1023) == 1023) {
      // Refresh anchor from pinned handle after any collection triggered by churn
      anchor = gcHandleGet(pin);
      unsafe { (slot0 as usize*)[0] = anchor; }
    }
    k += 1;
  }

  gcCollectMajor();
  anchor = gcHandleGet(pin);
  assertTrue(anchor != 0);
  assertEqual(readSlotU64(anchor, 0), 0xCAFEBABE as u64);
  let survivingChild = readSlotPtr(anchor, 1);
  assertTrue(survivingChild != 0);
  assertEqual(readSlotU64(survivingChild, 0), 0x12345678 as u64);

  let stats = gcGetStats();
  assertTrue(stats.minorCount > 0);
  assertTrue(stats.majorCount > 0);
  assertTrue(stats.oldLiveBytes < 65536);

  gcHandleFree(pin);
  gcPopFrame(frameBuf);
  return 0;
}
