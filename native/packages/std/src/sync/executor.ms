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

const TASK_FLAG_QUEUED: i32 = 1;
const TASK_FLAG_DONE: i32 = 2;
const TASK_FLAG_AUTO_YIELD: i32 = 4;

class TaskEntry {
  pollFn: (usize) => bool;
  ctx: usize;
  flags: i32;

  constructor(pollFn: (usize) => bool, ctx: usize, flags: i32) {
    this.pollFn = pollFn;
    this.ctx = ctx;
    this.flags = flags;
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

  private enqueue(pollFn: (usize) => bool, ctx: usize, autoYield: bool): u32 {
    let id = this.tasks.len as u32;
    let flags = TASK_FLAG_QUEUED;
    if (autoYield) flags = flags | TASK_FLAG_AUTO_YIELD;
    this.tasks.push(new TaskEntry(pollFn, ctx, flags));
    this.ready.pushBack(id);
    this.liveCount += 1;
    return id;
  }

  // Spawn a cooperative round-robin task (re-queued automatically whenever `pollFn` returns `false`).
  spawn(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, true);
  }

  // Spawn a waker-driven task (stays parked after returning `false` until `wake(id)` / `waker.wake()`).
  spawnParked(pollFn: (usize) => bool, ctx: usize): u32 {
    return this.enqueue(pollFn, ctx, false);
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

    let finished = invokeTaskPoll(task.pollFn, task.ctx);
    if (finished) {
      task.flags = task.flags | TASK_FLAG_DONE;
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
