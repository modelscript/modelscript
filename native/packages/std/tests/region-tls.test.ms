// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  regionActiveDepth,
  regionAlloc,
  regionAllocUninit,
  regionAllocatedBytes,
  regionCreateDetached,
  regionDestroyDetached,
  regionEnter,
  regionExit,
  regionSwapCurrent,
} from "@modelscript/std/mem/region";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";

export function test_region_nested_enter_exit(): i32 {
  arenaInit(4);
  let baseDepth = regionActiveDepth();
  let baseBytes = regionAllocatedBytes();

  let outer = regionEnter();
  if (assertEqual(regionActiveDepth(), baseDepth + 1) != 0) return 1;
  let p1 = regionAlloc(128);
  if (assertTrue(p1 != 0) != 0) return 2;
  unsafe {
    (p1 as u64*)[0] = 0x1122334455667788u64;
  }
  let afterOuter = regionAllocatedBytes();
  if (assertTrue(afterOuter >= baseBytes + 128) != 0) return 3;

  let inner = regionEnter();
  if (assertEqual(regionActiveDepth(), baseDepth + 2) != 0) return 4;
  // Allocate more than a single default chunk to exercise chunk growth and free-chunk recycling.
  let big = regionAllocUninit(128 * 1024);
  if (assertTrue(big != 0) != 0) return 5;
  if (assertTrue(regionAllocatedBytes() >= afterOuter + (128 * 1024)) != 0) return 6;

  regionExit(inner);
  if (assertEqual(regionActiveDepth(), baseDepth + 1) != 0) return 7;
  if (assertEqual(regionAllocatedBytes(), afterOuter) != 0) return 8;
  unsafe {
    if (assertEqual((p1 as u64*)[0], 0x1122334455667788u64) != 0) return 9;
  }

  regionExit(outer);
  if (assertEqual(regionActiveDepth(), baseDepth) != 0) return 10;
  if (assertEqual(regionAllocatedBytes(), baseBytes) != 0) return 11;
  return 0;
}

export function test_region_detached_swap_isolation(): i32 {
  arenaInit(4);
  let mainMark = regionEnter();
  let mainBaseBytes = regionAllocatedBytes();
  let mainPtr = regionAlloc(64);
  unsafe {
    (mainPtr as u64*)[0] = 0xAAAABBBBCCCCDDDDu64;
  }
  let mainAfterAlloc = regionAllocatedBytes();
  let mainDepth = regionActiveDepth();

  // Create two independent detached regions and verify swap/restore isolation.
  let taskA = regionCreateDetached();
  let taskB = regionCreateDetached();
  if (assertTrue(taskA != 0 && taskB != 0 && taskA != taskB) != 0) return 1;

  let prevMain = regionSwapCurrent(taskA);
  if (assertTrue(prevMain != 0 && prevMain != taskA) != 0) return 2;
  if (assertEqual(regionActiveDepth(), 0) != 0) return 3;
  if (assertEqual(regionAllocatedBytes(), 0) != 0) return 4;

  let markA = regionEnter();
  let ptrA = regionAlloc(256);
  unsafe {
    (ptrA as u64*)[0] = 0x0102030405060708u64;
  }
  let bytesA = regionAllocatedBytes();
  if (assertTrue(bytesA >= 256) != 0) return 5;
  if (assertEqual(regionActiveDepth(), 1) != 0) return 6;

  // Swap to taskB while taskA stays suspended with its active region depth and live bytes.
  let savedA = regionSwapCurrent(taskB);
  if (assertEqual(savedA, taskA) != 0) return 7;
  if (assertEqual(regionActiveDepth(), 0) != 0) return 8;
  if (assertEqual(regionAllocatedBytes(), 0) != 0) return 9;

  let markB = regionEnter();
  let ptrB = regionAlloc(512);
  unsafe {
    (ptrB as u64*)[0] = 0xF0E0D0C0B0A09080u64;
  }
  if (assertTrue(ptrB != ptrA) != 0) return 10;
  if (assertTrue(regionAllocatedBytes() >= 512) != 0) return 11;
  regionExit(markB);
  if (assertEqual(regionAllocatedBytes(), 0) != 0) return 12;

  // Resume taskA and verify its live allocation and byte counter survived intact.
  let savedB = regionSwapCurrent(taskA);
  if (assertEqual(savedB, taskB) != 0) return 13;
  if (assertEqual(regionActiveDepth(), 1) != 0) return 14;
  if (assertEqual(regionAllocatedBytes(), bytesA) != 0) return 15;
  unsafe {
    if (assertEqual((ptrA as u64*)[0], 0x0102030405060708u64) != 0) return 16;
  }
  regionExit(markA);
  if (assertEqual(regionAllocatedBytes(), 0) != 0) return 17;

  // Restore main thread region and verify it was untouched.
  let restoredA = regionSwapCurrent(prevMain);
  if (assertEqual(restoredA, taskA) != 0) return 18;
  if (assertEqual(regionActiveDepth(), mainDepth) != 0) return 19;
  if (assertEqual(regionAllocatedBytes(), mainAfterAlloc) != 0) return 20;
  unsafe {
    if (assertEqual((mainPtr as u64*)[0], 0xAAAABBBBCCCCDDDDu64) != 0) return 21;
  }
  regionExit(mainMark);
  if (assertEqual(regionAllocatedBytes(), mainBaseBytes) != 0) return 22;

  // Destroy detached regions (and confirm repeated destroy + 0 are safe no-ops).
  regionDestroyDetached(taskA);
  regionDestroyDetached(taskA);
  regionDestroyDetached(taskB);
  regionDestroyDetached(0);

  // Repeated create/destroy cycles should reuse freed chunks cleanly.
  for (let i: i32 = 0; i < 16; i += 1) {
    let tmp = regionCreateDetached();
    if (assertTrue(tmp != 0) != 0) return 23;
    let prev = regionSwapCurrent(tmp);
    let m = regionEnter();
    let p = regionAlloc(1024);
    if (assertTrue(p != 0) != 0) return 24;
    regionExit(m);
    regionSwapCurrent(prev);
    regionDestroyDetached(tmp);
  }
  return 0;
}
