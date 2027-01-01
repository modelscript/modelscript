// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable stackful cooperative / M:N fibers (`FiberState`, `FiberContext`, `FiberTask`,
// `FiberHandle`, `FiberScheduler`).
// Each fiber executes on its own call stack (dedicated OS/Worker thread with a detached bump
// `Region` pool when threading is available) and hands control deterministically back to the
// scheduler via `ctx.yieldNow()`. Falls back to local run-to-completion when threading is
// unavailable (single-threaded WASI / baremetal MCU).
import { Vector } from "@modelscript/std/coll/vector";
import { Closeable } from "@modelscript/std/core/closeable";
import { Send, Sync } from "@modelscript/std/core/ops";
import { regionCreateDetached, regionDestroyDetached, regionSwapCurrent } from "@modelscript/std/mem/region";
import { Atomic } from "./atomic";
import { TaskRunner, spawnTaskRunner } from "./scope";

export enum FiberState {
  Ready = 0,
  Running = 1,
  Suspended = 2,
  Completed = 3,
  Cancelled = 4,
}

// Turn states coordinated between scheduler and fiber thread:
//   0 = scheduler's turn (fiber parked or not yet resumed)
//   1 = fiber's turn (fiber executing)
//   2 = fiber exited (terminal)
const FIBER_TURN_SCHED: i32 = 0;
const FIBER_TURN_RUN: i32 = 1;
const FIBER_TURN_DONE: i32 = 2;

export class FiberContext implements Send {
  id: i32;
  state: Atomic<i32>;
  turn: Atomic<i32>;
  cancelled: Atomic<i32>;
  yields: Atomic<i64>;
  threaded: bool;
  regionPool: usize;
  prevRegionPool: usize;

  constructor(id: i32) {
    this.id = id;
    this.state = new Atomic<i32>(FiberState.Ready as i32);
    this.turn = new Atomic<i32>(FIBER_TURN_SCHED);
    this.cancelled = new Atomic<i32>(0);
    this.yields = new Atomic<i64>(0);
    this.threaded = false;
    this.regionPool = 0;
    this.prevRegionPool = 0;
  }

  isCancelled(): bool {
    return this.cancelled.load() != 0;
  }

  yieldCount(): i64 {
    return this.yields.load();
  }

  yieldNow(): void {
    this.yields.fetchAdd(1);
    if (!this.threaded) return;
    if (this.regionPool != 0) {
      let _ = regionSwapCurrent(this.prevRegionPool);
    }
    this.state.store(FiberState.Suspended as i32);
    this.turn.store(FIBER_TURN_SCHED);
    unsafe {
      atomicNotify(this.turn.cell, 1);
      while (atomicLoad(this.turn.cell, 0) == FIBER_TURN_SCHED) {
        atomicWait32(this.turn.cell, FIBER_TURN_SCHED, -1);
      }
    }
    if (this.regionPool != 0) {
      this.prevRegionPool = regionSwapCurrent(this.regionPool);
    }
    this.state.store(FiberState.Running as i32);
  }
}

export class FiberTask {
  run(ctx: FiberContext): void {
    let _ = ctx;
  }
}

class ClosureFiberTask extends FiberTask {
  fn: (FiberContext) => void;

  constructor(fn: (FiberContext) => void) {
    this.fn = fn;
  }

  override run(ctx: FiberContext): void {
    let f = this.fn;
    f(ctx);
  }
}

export class FiberHandle implements Send {
  private ctx: FiberContext;

  constructor(ctx: FiberContext) {
    this.ctx = ctx;
  }

  id(): i32 {
    return this.ctx.id;
  }

  state(): FiberState {
    let s = this.ctx.state.load();
    if (s == (FiberState.Running as i32)) return FiberState.Running;
    if (s == (FiberState.Suspended as i32)) return FiberState.Suspended;
    if (s == (FiberState.Completed as i32)) return FiberState.Completed;
    if (s == (FiberState.Cancelled as i32)) return FiberState.Cancelled;
    return FiberState.Ready;
  }

  isDone(): bool {
    let s = this.ctx.state.load();
    return s == (FiberState.Completed as i32) || s == (FiberState.Cancelled as i32);
  }

  isCancelled(): bool {
    return this.ctx.isCancelled();
  }

  cancel(): void {
    this.ctx.cancelled.store(1);
  }

  yieldCount(): i64 {
    return this.ctx.yieldCount();
  }
}

class FiberRunner extends TaskRunner implements Send {
  task: FiberTask;
  ctx: FiberContext;

  constructor(task: FiberTask, ctx: FiberContext) {
    this.task = task;
    this.ctx = ctx;
  }

  override run(): void {
    let c = this.ctx;
    unsafe {
      while (atomicLoad(c.turn.cell, 0) == FIBER_TURN_SCHED) {
        atomicWait32(c.turn.cell, FIBER_TURN_SCHED, -1);
      }
    }
    if (c.turn.load() == FIBER_TURN_DONE) {
      c.state.store(FiberState.Cancelled as i32);
      return;
    }
    let pool = regionCreateDetached();
    c.regionPool = pool;
    c.prevRegionPool = regionSwapCurrent(pool);
    c.state.store(FiberState.Running as i32);
    if (!c.isCancelled()) {
      this.task.run(c);
    }
    let _ = regionSwapCurrent(c.prevRegionPool);
    c.regionPool = 0;
    regionDestroyDetached(pool);
    if (c.isCancelled()) {
      c.state.store(FiberState.Cancelled as i32);
    } else {
      c.state.store(FiberState.Completed as i32);
    }
    c.turn.store(FIBER_TURN_DONE);
    unsafe {
      atomicNotify(c.turn.cell, 1);
    }
  }
}

class FiberEntry {
  ctx: FiberContext;
  task: FiberTask;
  tid: i32;
  joined: bool;

  constructor(ctx: FiberContext, task: FiberTask, tid: i32) {
    this.ctx = ctx;
    this.task = task;
    this.tid = tid;
    this.joined = false;
  }
}

export class FiberScheduler implements Closeable, Send, Sync {
  private entries: Vector<FiberEntry>;
  private nextId: i32;
  private cursor: i32;
  private closed: bool;

  constructor() {
    this.entries = new Vector<FiberEntry>(8);
    this.nextId = 1;
    this.cursor = 0;
    this.closed = false;
  }

  spawn(task: FiberTask): FiberHandle {
    let id = this.nextId;
    this.nextId += 1;
    let ctx = new FiberContext(id);
    let runner = new FiberRunner(task, ctx);
    ctx.threaded = true;
    let tid = spawnTaskRunner(runner);
    if (tid <= 0) {
      ctx.threaded = false;
      tid = 0;
    }
    this.entries.push(new FiberEntry(ctx, task, tid));
    return new FiberHandle(ctx);
  }

  spawnClosure(fn: (FiberContext) => void): FiberHandle {
    return this.spawn(new ClosureFiberTask(fn));
  }

  step(): bool {
    let n = this.entries.len as i32;
    if (n <= 0) return false;
    let checked: i32 = 0;
    while (checked < n) {
      let idx = (this.cursor + checked) % n;
      let entry = this.entries.getUnchecked(idx as isize);
      let c = entry.ctx;
      let st = c.state.load();
      if (st != (FiberState.Completed as i32) && st != (FiberState.Cancelled as i32)) {
        this.cursor = (idx + 1) % n;
        if (c.threaded) {
          c.turn.store(FIBER_TURN_RUN);
          unsafe {
            atomicNotify(c.turn.cell, 1);
            while (atomicLoad(c.turn.cell, 0) == FIBER_TURN_RUN) {
              atomicWait32(c.turn.cell, FIBER_TURN_RUN, -1);
            }
          }
          if (c.turn.load() == FIBER_TURN_DONE && entry.tid > 0 && !entry.joined) {
            let _ = threadJoin(entry.tid);
            entry.joined = true;
          }
        } else {
          c.state.store(FiberState.Running as i32);
          if (!c.isCancelled()) {
            entry.task.run(c);
          }
          if (c.isCancelled()) {
            c.state.store(FiberState.Cancelled as i32);
          } else {
            c.state.store(FiberState.Completed as i32);
          }
          c.turn.store(FIBER_TURN_DONE);
        }
        return true;
      }
      checked += 1;
    }
    return false;
  }

  runUntilComplete(): i32 {
    let steps: i32 = 0;
    while (this.step()) {
      steps += 1;
    }
    return steps;
  }

  activeCount(): i32 {
    let count: i32 = 0;
    let i: isize = 0;
    while (i < this.entries.len) {
      let st = this.entries.getUnchecked(i).ctx.state.load();
      if (st != (FiberState.Completed as i32) && st != (FiberState.Cancelled as i32)) {
        count += 1;
      }
      i += 1;
    }
    return count;
  }

  totalYields(): i64 {
    let total: i64 = 0;
    let i: isize = 0;
    while (i < this.entries.len) {
      total += this.entries.getUnchecked(i).ctx.yields.load();
      i += 1;
    }
    return total;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let i: isize = 0;
    while (i < this.entries.len) {
      let entry = this.entries.getUnchecked(i);
      let c = entry.ctx;
      if (c.threaded && !entry.joined && entry.tid > 0) {
        let curTurn = c.turn.load();
        if (curTurn != FIBER_TURN_DONE) {
          c.cancelled.store(1);
          c.turn.store(FIBER_TURN_DONE);
          unsafe {
            atomicNotify(c.turn.cell, 1);
          }
        }
        let _ = threadJoin(entry.tid);
        entry.joined = true;
      }
      i += 1;
    }
    this.entries.clear();
  }
}
