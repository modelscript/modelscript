// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  regionActiveDepth,
  regionAlloc,
  regionAllocatedBytes,
  regionEnter,
  regionExit,
} from "@modelscript/std/mem/region";
import { Executor } from "@modelscript/std/sync";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

class CooperativeRegionTask {
  step: i32;
  seed: u64;
  allocSize: usize;
  ptr1: usize;
  ptr2: usize;
  bytesAfterStep1: usize;
  bytesAfterStep2: usize;
  failed: i32;

  constructor(seed: u64, allocSize: usize) {
    this.step = 0;
    this.seed = seed;
    this.allocSize = allocSize;
    this.ptr1 = 0;
    this.ptr2 = 0;
    this.bytesAfterStep1 = 0;
    this.bytesAfterStep2 = 0;
    this.failed = 0;
  }
}

function pollCooperativeRegionTask(ctx: usize): bool {
  let t: CooperativeRegionTask;
  unsafe { t = ctx as CooperativeRegionTask; }
  t.step += 1;

  if (t.step == 1) {
    if (regionAllocatedBytes() != 0 || regionActiveDepth() != 0) {
      t.failed = 1;
      return true;
    }
    let p = regionAlloc(t.allocSize);
    if (p == 0) {
      t.failed = 2;
      return true;
    }
    t.ptr1 = p;
    unsafe {
      (p as u64*)[0] = t.seed;
      (p as u64*)[1] = t.seed ^ 0x5555AAAA5555AAAAu64;
    }
    t.bytesAfterStep1 = regionAllocatedBytes();
    if (t.bytesAfterStep1 < t.allocSize) {
      t.failed = 3;
      return true;
    }
    return false;
  }

  if (t.step == 2) {
    if (regionAllocatedBytes() != t.bytesAfterStep1) {
      t.failed = 4;
      return true;
    }
    unsafe {
      if ((t.ptr1 as u64*)[0] != t.seed || (t.ptr1 as u64*)[1] != (t.seed ^ 0x5555AAAA5555AAAAu64)) {
        t.failed = 5;
        return true;
      }
    }
    let p2 = regionAlloc(t.allocSize * 2);
    if (p2 == 0 || p2 == t.ptr1) {
      t.failed = 6;
      return true;
    }
    t.ptr2 = p2;
    unsafe {
      (p2 as u64*)[0] = t.seed + 1u64;
    }
    t.bytesAfterStep2 = regionAllocatedBytes();
    if (t.bytesAfterStep2 < t.bytesAfterStep1 + (t.allocSize * 2)) {
      t.failed = 7;
      return true;
    }
    return false;
  }

  if (regionAllocatedBytes() != t.bytesAfterStep2) {
    t.failed = 8;
    return true;
  }
  unsafe {
    if ((t.ptr1 as u64*)[0] != t.seed || (t.ptr1 as u64*)[1] != (t.seed ^ 0x5555AAAA5555AAAAu64)) {
      t.failed = 9;
      return true;
    }
    if ((t.ptr2 as u64*)[0] != (t.seed + 1u64)) {
      t.failed = 10;
      return true;
    }
  }
  return true;
}

class ParkedRegionTask {
  step: i32;
  mark: usize;
  ptr: usize;
  savedBytes: usize;
  failed: i32;

  constructor() {
    this.step = 0;
    this.mark = 0;
    this.ptr = 0;
    this.savedBytes = 0;
    this.failed = 0;
  }
}

function pollParkedRegionTask(ctx: usize): bool {
  let t: ParkedRegionTask;
  unsafe { t = ctx as ParkedRegionTask; }
  t.step += 1;

  if (t.step == 1) {
    if (regionActiveDepth() != 0 || regionAllocatedBytes() != 0) {
      t.failed = 1;
      return true;
    }
    t.mark = regionEnter();
    let p = regionAlloc(256);
    if (p == 0) {
      t.failed = 2;
      return true;
    }
    t.ptr = p;
    unsafe {
      (p as u64*)[0] = 0xCAFEBABE12345678u64;
    }
    t.savedBytes = regionAllocatedBytes();
    if (regionActiveDepth() != 1 || t.savedBytes < 256) {
      t.failed = 3;
      return true;
    }
    return false;
  }

  if (regionActiveDepth() != 1 || regionAllocatedBytes() != t.savedBytes) {
    t.failed = 4;
    return true;
  }
  unsafe {
    if ((t.ptr as u64*)[0] != 0xCAFEBABE12345678u64) {
      t.failed = 5;
      return true;
    }
  }
  regionExit(t.mark);
  if (regionActiveDepth() != 0 || regionAllocatedBytes() != 0) {
    t.failed = 6;
    return true;
  }
  return true;
}

class OuterCheckTask {
  expectedDepth: i32;
  expectedBytes: usize;
  seenOk: bool;

  constructor(expectedDepth: i32, expectedBytes: usize) {
    this.expectedDepth = expectedDepth;
    this.expectedBytes = expectedBytes;
    this.seenOk = false;
  }
}

function pollOuterCheckTask(ctx: usize): bool {
  let t: OuterCheckTask;
  unsafe { t = ctx as OuterCheckTask; }
  t.seenOk = regionActiveDepth() == t.expectedDepth && regionAllocatedBytes() == t.expectedBytes;
  return true;
}

export function test_interleaved_spawn_with_region(): i32 {
  arenaInit(8);
  let outerBaseBytes = regionAllocatedBytes();
  let outerBaseDepth = regionActiveDepth();
  let outerMark = regionEnter();
  let outerPtr = regionAlloc(64);
  if (assertTrue(outerPtr != 0) != 0) return 1;
  unsafe {
    (outerPtr as u64*)[0] = 0xDEAD0000BEEF1111u64;
  }
  let outerBytes = regionAllocatedBytes();
  let outerDepth = regionActiveDepth();

  let exec = new Executor();
  let taskA = new CooperativeRegionTask(0x1111222233334444u64, 128);
  let taskB = new CooperativeRegionTask(0x9999888877776666u64, 256);

  let idA = exec.spawnWithRegion(pollCooperativeRegionTask, taskA as usize);
  let idB = exec.spawnWithRegion(pollCooperativeRegionTask, taskB as usize);

  let poolA = exec.taskRegionPool(idA);
  let poolB = exec.taskRegionPool(idB);
  if (assertTrue(poolA != 0 && poolB != 0 && poolA != poolB) != 0) return 2;

  // Poll 1: A runs and yields; outer region must remain intact.
  if (assertTrue(exec.pollNext()) != 0) return 3;
  if (assertEqual(taskA.failed, 0) != 0) return 4;
  if (assertEqual(regionAllocatedBytes(), outerBytes) != 0) return 5;
  if (assertEqual(regionActiveDepth(), outerDepth) != 0) return 6;
  if (assertEqual(exec.taskRegionPool(idA), poolA) != 0) return 7;

  // Poll 1: B runs and yields; A and B must have distinct backing addresses.
  if (assertTrue(exec.pollNext()) != 0) return 8;
  if (assertEqual(taskB.failed, 0) != 0) return 9;
  if (assertTrue(taskA.ptr1 != taskB.ptr1 && taskA.ptr1 != outerPtr && taskB.ptr1 != outerPtr) != 0) return 10;
  if (assertEqual(regionAllocatedBytes(), outerBytes) != 0) return 11;
  if (assertEqual(regionActiveDepth(), outerDepth) != 0) return 12;

  // Remaining interleaved ticks complete both tasks.
  let polled = exec.runAll();
  if (assertEqual(polled, 4 as isize) != 0) return 13;
  if (assertEqual(taskA.failed, 0) != 0) return 14;
  if (assertEqual(taskB.failed, 0) != 0) return 15;
  if (assertTrue(exec.isDone(idA) && exec.isDone(idB)) != 0) return 16;
  if (assertEqual(exec.taskRegionPool(idA), 0) != 0) return 17;
  if (assertEqual(exec.taskRegionPool(idB), 0) != 0) return 18;
  if (assertEqual(exec.taskRegionPool(999 as u32), 0) != 0) return 19;

  // Outer region data, bytes, and depth are untouched.
  if (assertEqual(regionAllocatedBytes(), outerBytes) != 0) return 20;
  if (assertEqual(regionActiveDepth(), outerDepth) != 0) return 21;
  unsafe {
    if (assertEqual((outerPtr as u64*)[0], 0xDEAD0000BEEF1111u64) != 0) return 22;
  }
  regionExit(outerMark);
  if (assertEqual(regionAllocatedBytes(), outerBaseBytes) != 0) return 23;
  if (assertEqual(regionActiveDepth(), outerBaseDepth) != 0) return 24;
  return 0;
}

export function test_parked_spawn_with_region_and_wake(): i32 {
  arenaInit(8);
  let outerMark = regionEnter();
  let outerPtr = regionAlloc(64);
  unsafe {
    (outerPtr as u64*)[0] = 0x0F0E0D0C0B0A0908u64;
  }
  let outerBytesBefore = regionAllocatedBytes();
  let outerDepth = regionActiveDepth();

  let exec = new Executor();
  let task = new ParkedRegionTask();
  let id = exec.spawnParkedWithRegion(pollParkedRegionTask, task as usize);
  let waker = exec.waker(id);

  let pool = exec.taskRegionPool(id);
  if (assertTrue(pool != 0) != 0) return 1;

  // Initial poll enters a nested region, allocates, and parks.
  if (assertEqual(exec.runUntilIdle(), 1 as isize) != 0) return 2;
  if (assertEqual(task.failed, 0) != 0) return 3;
  if (assertFalse(exec.isDone(id)) != 0) return 4;
  if (assertEqual(exec.taskRegionPool(id), pool) != 0) return 5;
  if (assertEqual(regionActiveDepth(), outerDepth) != 0) return 6;
  if (assertEqual(regionAllocatedBytes(), outerBytesBefore) != 0) return 7;

  // Allocate in outer region while parked task holds its own active region.
  let outerPtr2 = regionAlloc(128);
  if (assertTrue(outerPtr2 != 0 && outerPtr2 != task.ptr) != 0) return 8;
  unsafe {
    (outerPtr2 as u64*)[0] = 0xABCDEF0123456789u64;
  }
  let outerBytesAfter = regionAllocatedBytes();

  // Wake and resume to completion.
  waker.wake();
  if (assertEqual(exec.runUntilIdle(), 1 as isize) != 0) return 9;
  if (assertEqual(task.failed, 0) != 0) return 10;
  if (assertTrue(exec.isDone(id)) != 0) return 11;
  if (assertEqual(exec.taskRegionPool(id), 0) != 0) return 12;

  // Outer region remained completely isolated and intact.
  if (assertEqual(regionActiveDepth(), outerDepth) != 0) return 13;
  if (assertEqual(regionAllocatedBytes(), outerBytesAfter) != 0) return 14;
  unsafe {
    if (assertEqual((outerPtr as u64*)[0], 0x0F0E0D0C0B0A0908u64) != 0) return 15;
    if (assertEqual((outerPtr2 as u64*)[0], 0xABCDEF0123456789u64) != 0) return 16;
  }
  regionExit(outerMark);
  return 0;
}

export function test_plain_spawn_and_destroy_task_regions(): i32 {
  arenaInit(8);
  let outerMark = regionEnter();
  let _p = regionAlloc(32);
  let expectedDepth = regionActiveDepth();
  let expectedBytes = regionAllocatedBytes();

  let exec = new Executor();
  let plain = new OuterCheckTask(expectedDepth, expectedBytes);
  let plainId = exec.spawn(pollOuterCheckTask, plain as usize);
  if (assertEqual(exec.taskRegionPool(plainId), 0) != 0) return 1;

  let parkedPlain = new OuterCheckTask(expectedDepth, expectedBytes);
  let parkedPlainId = exec.spawnParked(pollOuterCheckTask, parkedPlain as usize);
  if (assertEqual(exec.taskRegionPool(parkedPlainId), 0) != 0) return 2;

  if (assertEqual(exec.runAll(), 2 as isize) != 0) return 3;
  if (assertTrue(plain.seenOk && parkedPlain.seenOk) != 0) return 4;
  if (assertEqual(exec.taskRegionPool(plainId), 0) != 0) return 5;
  if (assertEqual(exec.taskRegionPool(parkedPlainId), 0) != 0) return 6;
  if (assertEqual(exec.taskRegionPool(42 as u32), 0) != 0) return 7;

  // Verify early cleanup of unfinished task regions.
  let unfinished = new ParkedRegionTask();
  let unfinishedId = exec.spawnParkedWithRegion(pollParkedRegionTask, unfinished as usize);
  if (assertTrue(exec.taskRegionPool(unfinishedId) != 0) != 0) return 8;
  exec.destroyTaskRegions();
  if (assertEqual(exec.taskRegionPool(unfinishedId), 0) != 0) return 9;
  exec.destroyTaskRegions();
  if (assertEqual(exec.taskRegionPool(unfinishedId), 0) != 0) return 10;

  regionExit(outerMark);
  return 0;
}
