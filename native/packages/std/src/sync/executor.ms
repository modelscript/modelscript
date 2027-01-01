// SPDX-License-Identifier: AGPL-3.0-or-later
// Lightweight single-threaded cooperative executor and waker queue (`Executor`, `Waker`).
//
// Tasks match ModelScript's stackless `Future.poll(): bool` contract: a poll function
// returns `true` when complete and `false` when still pending.
//   - `spawn(pollFn, ctx)`: auto-requeued on `false` (cooperative round-robin polling).
//   - `spawnParked(pollFn, ctx)`: polled once and then parked until `waker.wake()` / `exec.wake(id)`.
//
// Uses arena-backed `Vector` and `Deque`; zero GC and zero manual scratch management.
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";
import { Allocator } from "@modelscript/std/mem/allocator";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { regionCreateDetached, regionDestroyDetached, regionSwapCurrent } from "@modelscript/std/mem/region";

const TASK_FLAG_QUEUED: i32 = 1;
const TASK_FLAG_DONE: i32 = 2;
const TASK_FLAG_AUTO_YIELD: i32 = 4;

class TaskEntry {
  pollFn: (usize) => bool;
  ctx: usize;
  flags: i32;
  regionPool: usize;
  frameAlloc: Allocator?;
  framePtr: usize;

  constructor(
    pollFn: (usize) => bool,
    ctx: usize,
    flags: i32,
    regionPool: usize,
    frameAlloc: Allocator?,
    framePtr: usize
  ) {
    this.pollFn = pollFn;
    this.ctx = ctx;
    this.flags = flags;
    this.regionPool = regionPool;
    this.frameAlloc = frameAlloc;
    this.framePtr = framePtr;
  }
}

export struct Waker {
  executor: Executor;
  taskId: u32;

  wake(): void {
    this.executor.wake(this.taskId);
  }

  equals(other: Waker): bool {
    return (this.executor as usize) == (other.executor as usize) && this.taskId == other.taskId;
  }
}

function invokeTaskPoll(pollFn: (usize) => bool, ctx: usize): bool {
  return pollFn(ctx);
}

export class Executor {
  private tasks: Vector<TaskEntry>;
  private ready: Deque<u32>;
  private liveCount: isize;

  constructor() {
    this.tasks = new Vector<TaskEntry>(16);
    this.ready = new Deque<u32>(16);
    this.liveCount = 0;
  }

  static withCapacity(initCap: isize): Executor {
    let exec = new Executor();
    let cap = initCap;
    if (cap < 8) cap = 8;
    exec.tasks = new Vector<TaskEntry>(cap);
    exec.ready = new Deque<u32>(cap);
    return exec;
  }

  private enqueue(
    pollFn: (usize) => bool,
    ctx: usize,
    autoYield: bool,
    regionPool: usize,
    frameAlloc: Allocator?,
    framePtr: usize
  ): u32 {
    let id = this.tasks.len as u32;
    let flags = TASK_FLAG_QUEUED;
    if (autoYield) flags = flags | TASK_FLAG_AUTO_YIELD;
    this.tasks.push(new TaskEntry(pollFn, ctx, flags, regionPool, frameAlloc, framePtr));
    this.ready.pushBack(id);
    this.liveCount += 1;
    return id;
  }

  private enqueueIn(
    allocator: Allocator,
    pollFn: (usize) => bool,
    ctx: usize,
    frameBytes: usize,
    autoYield: bool
  ): u32? {
    let slot = allocator.allocate(frameBytes);
    if (slot == 0) return null;
    if (ctx != 0 && frameBytes > 0) {
      copyBytes(slot, ctx, frameBytes);
    }
    return this.enqueue(pollFn, slot, autoYield, 0, allocator, slot);
  }

  // Spawn a cooperative round-robin task (re-queued automatically whenever `pollFn` returns `false`).
  spawn(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, true, 0, null, 0);
  }

  // Spawn a waker-driven task (stays parked after returning `false` until `wake(id)` / `waker.wake()`).
  spawnParked(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, false, 0, null, 0);
  }

  // Spawn a cooperative round-robin task storing its inline future/context frame in `allocator`
  // (e.g. a `SlabAllocator`). Copies `frameBytes` from `ctx` if `ctx != 0`, passes the pool slot
  // to `pollFn`, and releases the slot via `allocator.free(slot)` on task completion.
  // Returns `null` if `allocator.allocate(frameBytes)` returns `0`.
  spawnIn(allocator: Allocator, pollFn: (usize) => bool, ctx: usize, frameBytes: usize): u32? {
    return this.enqueueIn(allocator, pollFn, ctx, frameBytes, true);
  }

  // Spawn a waker-driven task storing its inline future/context frame in `allocator`.
  // The pool slot stays live across park/wake cycles and is released via `allocator.free(slot)`
  // when `pollFn` returns `true`. Returns `null` if allocation fails.
  spawnParkedIn(allocator: Allocator, pollFn: (usize) => bool, ctx: usize, frameBytes: usize): u32? {
    return this.enqueueIn(allocator, pollFn, ctx, frameBytes, false);
  }

  // Spawn a cooperative round-robin task with its own detached bump-region pool.
  // The region is swapped in during each poll, restored on yield, and destroyed on completion.
  spawnWithRegion(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, true, regionCreateDetached(), null, 0);
  }

  // Spawn a waker-driven task with its own detached bump-region pool.
  // The region stays isolated across park/wake cycles and is destroyed on completion.
  spawnParkedWithRegion(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, false, regionCreateDetached(), null, 0);
  }

  // Return the pool-allocated frame pointer attached to `taskId`, or `0` if none, completed, or invalid.
  taskFrame(taskId: u32): usize {
    let idx = taskId as isize;
    if (idx < 0 || idx >= this.tasks.len) return 0;
    let task = this.tasks.getUnchecked(idx);
    if ((task.flags & TASK_FLAG_DONE) != 0) return 0;
    return task.framePtr;
  }

  // Release pool-allocated frames attached to any unfinished tasks (e.g. when discarding an executor early).
  destroyTaskFrames(): void {
    let i: isize = 0;
    while (i < this.tasks.len) {
      let task = this.tasks.getUnchecked(i);
      let fa = task.frameAlloc;
      let fp = task.framePtr;
      if (fa != null && fp != 0) {
        task.frameAlloc = null;
        task.framePtr = 0;
        fa.free(fp);
      }
      i += 1;
    }
  }

  // Return the detached region pool pointer attached to `taskId`, or `0` if none, completed, or invalid.
  taskRegionPool(taskId: u32): usize {
    let idx = taskId as isize;
    if (idx < 0 || idx >= this.tasks.len) return 0;
    let task = this.tasks.getUnchecked(idx);
    if ((task.flags & TASK_FLAG_DONE) != 0) return 0;
    return task.regionPool;
  }

  // Destroy detached regions attached to any unfinished tasks (e.g. when discarding an executor early).
  destroyTaskRegions(): void {
    let i: isize = 0;
    while (i < this.tasks.len) {
      let task = this.tasks.getUnchecked(i);
      if (task.regionPool != 0) {
        regionDestroyDetached(task.regionPool);
        task.regionPool = 0;
      }
      i += 1;
    }
  }

  waker(taskId: u32): Waker {
    return Waker { executor: this, taskId: taskId };
  }

  // Mark a parked task ready to run; duplicate wakes before the next poll coalesce safely.
  wake(taskId: u32): void {
    let idx = taskId as isize;
    if (idx < 0 || idx >= this.tasks.len) return;
    let task = this.tasks.getUnchecked(idx);
    if ((task.flags & (TASK_FLAG_DONE | TASK_FLAG_QUEUED)) != 0) return;
    task.flags = task.flags | TASK_FLAG_QUEUED;
    this.ready.pushBack(taskId);
  }

  isDone(taskId: u32): bool {
    let idx = taskId as isize;
    if (idx < 0 || idx >= this.tasks.len) return true;
    return (this.tasks.getUnchecked(idx).flags & TASK_FLAG_DONE) != 0;
  }

  pendingCount(): isize {
    return this.liveCount;
  }

  readyCount(): isize {
    return this.ready.len;
  }

  hasReady(): bool {
    return this.ready.len > 0;
  }

  isIdle(): bool {
    return this.liveCount == 0;
  }

  // Poll at most one ready task. Returns `true` if a task was polled, `false` if the ready queue was empty.
  pollNext(): bool {
    let maybeId = this.ready.popFront();
    if (maybeId == null) return false;
    let taskId = maybeId;
    let idx = taskId as isize;
    if (idx < 0 || idx >= this.tasks.len) return false;
    let task = this.tasks.getUnchecked(idx);
    task.flags = task.flags & (~TASK_FLAG_QUEUED);
    if ((task.flags & TASK_FLAG_DONE) != 0) return true;

    let finished = false;
    let taskPool = task.regionPool;
    if (taskPool != 0) {
      let prevRegion = regionSwapCurrent(taskPool);
      finished = invokeTaskPoll(task.pollFn, task.ctx);
      regionSwapCurrent(prevRegion);
    } else {
      finished = invokeTaskPoll(task.pollFn, task.ctx);
    }
    if (finished) {
      task.flags = task.flags | TASK_FLAG_DONE;
      if (task.regionPool != 0) {
        regionDestroyDetached(task.regionPool);
        task.regionPool = 0;
      }
      let fa = task.frameAlloc;
      let fp = task.framePtr;
      if (fa != null && fp != 0) {
        task.frameAlloc = null;
        task.framePtr = 0;
        fa.free(fp);
      }
      this.liveCount -= 1;
    } else if ((task.flags & TASK_FLAG_AUTO_YIELD) != 0 && (task.flags & TASK_FLAG_QUEUED) == 0) {
      task.flags = task.flags | TASK_FLAG_QUEUED;
      this.ready.pushBack(taskId);
    }
    return true;
  }

  // Alias for `pollNext`: run at most one ready task.
  runOne(): bool {
    return this.pollNext();
  }

  // Run one cooperative round over the tasks currently queued at the start of the tick.
  runTick(): isize {
    let budget = this.ready.len;
    let polled: isize = 0;
    while (polled < budget) {
      if (!this.pollNext()) break;
      polled += 1;
    }
    return polled;
  }

  // Poll ready tasks until the ready queue is empty (parked tasks remain suspended).
  runUntilIdle(): isize {
    let polled: isize = 0;
    while (this.ready.len > 0) {
      if (!this.pollNext()) break;
      polled += 1;
    }
    return polled;
  }

  // Drive all ready/auto-yielding tasks until none are ready (returns total polls executed).
  runAll(): isize {
    return this.runUntilIdle();
  }
}
