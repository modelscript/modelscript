// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests pool-aware `Executor.spawnIn` and `Executor.spawnParkedIn` backed by `SlabAllocator`:
// - Inline future/context frame copied into slab slot and mutated in place across yields
// - Slot released via `allocator.free(ptr)` immediately upon task completion
// - Slot reuse across many sequential spawns without growing slab capacity
// - `CountingAllocator` parity (`allocCount == freeCount`)
// - `spawnParkedIn` keeps slot allocated while parked and releases after wake + completion
// - Fallible `null` return when `frameBytes > slab.blockSize`
// - `destroyTaskFrames` releases slots of unfinished tasks

import { CountingAllocator } from "@modelscript/std/mem/allocator";
import { SlabAllocator } from "@modelscript/std/mem/slab";
import { Executor } from "@modelscript/std/sync/executor";

class ResultBox {
  total: i32;

  constructor() {
    this.total = 0;
  }
}

struct StepFrame {
  remaining: i32;
  value: i32;
  outAddr: usize;
}

function pollStepFrame(raw: usize): bool {
  unsafe {
    let f = raw as StepFrame*;
    if (f[0].remaining > 0) {
      f[0].remaining = f[0].remaining - 1;
      f[0].value = f[0].value + 10;
      return false;
    }
    if (f[0].outAddr != 0) {
      let box = f[0].outAddr as ResultBox;
      box.total = box.total + f[0].value;
    }
    return true;
  }
}

export function test_spawn_in_alloc_and_free(): i32 {
  let slab = new SlabAllocator(sizeof(StepFrame) as usize, 4);
  let exec = new Executor();
  let box = new ResultBox();

  let init = StepFrame { remaining: 2, value: 5, outAddr: box as usize };
  let maybeId: u32? = null;
  unsafe { maybeId = exec.spawnIn(slab, pollStepFrame, init as usize, sizeof(StepFrame) as usize); }
  if (maybeId == null) return 1;
  let id = maybeId;

  // Frame must be live in the slab before completion
  if (slab.usedCount() != 1) return 2;
  if (exec.taskFrame(id) == 0) return 3;

  // First two polls return false; slot must remain occupied
  if (!exec.pollNext()) return 4;
  if (exec.isDone(id)) return 5;
  if (slab.usedCount() != 1) return 6;

  if (!exec.pollNext()) return 7;
  if (exec.isDone(id)) return 8;
  if (slab.usedCount() != 1) return 9;

  // Third poll completes task and frees slot immediately
  if (!exec.pollNext()) return 10;
  if (!exec.isDone(id)) return 11;
  if (exec.taskFrame(id) != 0) return 12;
  if (slab.usedCount() != 0) return 13;
  // value started at 5, incremented by 10 twice -> 25
  if (box.total != 25) return 14;
  return 0;
}

export function test_spawn_in_slot_reuse_and_counting(): i32 {
  let slab = new SlabAllocator(sizeof(StepFrame) as usize, 4);
  let counting = new CountingAllocator(slab);
  let exec = new Executor();
  let box = new ResultBox();
  let firstSlot: usize = 0;
  let reused = false;

  let i = 0;
  while (i < 64) {
    let init = StepFrame { remaining: 1, value: i, outAddr: box as usize };
    let maybeId: u32? = null;
    unsafe { maybeId = exec.spawnIn(counting, pollStepFrame, init as usize, sizeof(StepFrame) as usize); }
    if (maybeId == null) return 1;
    let id = maybeId;
    let slot = exec.taskFrame(id);
    if (slot == 0) return 2;
    if (i == 0) {
      firstSlot = slot;
    } else if (slot == firstSlot) {
      reused = true;
    }
    exec.runAll();
    if (!exec.isDone(id)) return 3;
    if (slab.usedCount() != 0) return 4;
    i += 1;
  }

  if (!reused) return 5;
  if (slab.capacity() != 4) return 6;
  if (counting.allocCount != 64) return 7;
  if (counting.freeCount != 64) return 8;
  // Sum_{i=0..63} (i + 10) = 2016 + 640 = 2656
  if (box.total != 2656) return 9;
  return 0;
}

export function test_spawn_parked_in_and_fallible(): i32 {
  let slab = new SlabAllocator(sizeof(StepFrame) as usize, 4);
  let exec = new Executor();
  let box = new ResultBox();

  let init = StepFrame { remaining: 1, value: 7, outAddr: box as usize };
  let maybeId: u32? = null;
  unsafe { maybeId = exec.spawnParkedIn(slab, pollStepFrame, init as usize, sizeof(StepFrame) as usize); }
  if (maybeId == null) return 1;
  let id = maybeId;

  // First poll yields false -> parked, slot stays allocated
  exec.runUntilIdle();
  if (exec.isDone(id)) return 2;
  if (slab.usedCount() != 1) return 3;

  // Wake and run to completion -> slot released
  exec.waker(id).wake();
  exec.runUntilIdle();
  if (!exec.isDone(id)) return 4;
  if (slab.usedCount() != 0) return 5;
  if (box.total != 17) return 6;

  // Oversized frame must return null without enqueuing a task
  let smallSlab = new SlabAllocator(8, 2);
  let tooBig: u32? = null;
  let tooBigParked: u32? = null;
  unsafe {
    tooBig = exec.spawnIn(smallSlab, pollStepFrame, init as usize, sizeof(StepFrame) as usize);
    tooBigParked = exec.spawnParkedIn(smallSlab, pollStepFrame, init as usize, sizeof(StepFrame) as usize);
  }
  if (tooBig != null) return 7;
  if (tooBigParked != null) return 8;
  if (exec.pendingCount() != 0) return 9;

  // destroyTaskFrames frees unfinished parked task slots
  let unfinished: u32? = null;
  unsafe { unfinished = exec.spawnParkedIn(slab, pollStepFrame, init as usize, sizeof(StepFrame) as usize); }
  if (unfinished == null) return 10;
  if (slab.usedCount() != 1) return 11;
  exec.destroyTaskFrames();
  if (slab.usedCount() != 0) return 12;
  return 0;
}
