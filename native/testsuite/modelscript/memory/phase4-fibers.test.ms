// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 4 tests: portable stackful Fibers (`FiberScheduler`, `FiberContext`, `FiberHandle`, `FiberTask`).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { regionAlloc } from "@modelscript/std/mem/region";
import { FiberContext, FiberScheduler, FiberState, FiberTask } from "@modelscript/std/sync";

class RecordingFiber extends FiberTask {
  base: i32;
  logPtr: i32*;
  logLenPtr: i32*;

  constructor(base: i32, logPtr: i32*, logLenPtr: i32*) {
    this.base = base;
    this.logPtr = logPtr;
    this.logLenPtr = logLenPtr;
  }

  private emitAndYield(ctx: FiberContext, val: i32): void {
    unsafe {
      let idx = atomicAdd(this.logLenPtr, 1, 0);
      if (idx < 16) {
        this.logPtr[idx] = val;
      }
    }
    ctx.yieldNow();
  }

  override run(ctx: FiberContext): void {
    let i: i32 = 1;
    while (i <= 3) {
      this.emitAndYield(ctx, this.base * i);
      i += 1;
    }
  }
}

class LoopCancelFiber extends FiberTask {
  override run(ctx: FiberContext): void {
    let i: i32 = 0;
    while (!ctx.isCancelled() && i < 100) {
      ctx.yieldNow();
      i += 1;
    }
  }
}

class RegionFiber extends FiberTask {
  outPtr: i32*;

  constructor(outPtr: i32*) {
    this.outPtr = outPtr;
  }

  override run(ctx: FiberContext): void {
    unsafe {
      let p = regionAlloc(16) as i32*;
      p[0] = 17;
      ctx.yieldNow();
      p[1] = 25;
      ctx.yieldNow();
      this.outPtr[0] = p[0] + p[1];
    }
  }
}

export function test_fiber_nested_stackful_yield_interleaving(): i32 {
  arenaInit(16);
  let logPtr: i32* = 0 as i32*;
  let logLenPtr: i32* = 0 as i32*;
  unsafe {
    logPtr = alloc(64) as i32*;
    logLenPtr = alloc(4) as i32*;
    atomicStore(logLenPtr, 0, 0);
  }
  let sched = new FiberScheduler();
  let h1 = sched.spawn(new RecordingFiber(1, logPtr, logLenPtr));
  let h2 = sched.spawn(new RecordingFiber(10, logPtr, logLenPtr));
  let steps = sched.runUntilComplete();
  let totalYields = sched.totalYields();
  let count = 0;
  let v0 = 0;
  let v1 = 0;
  let v2 = 0;
  let v3 = 0;
  let v4 = 0;
  let v5 = 0;
  unsafe {
    count = atomicLoad(logLenPtr, 0);
    v0 = logPtr[0];
    v1 = logPtr[1];
    v2 = logPtr[2];
    v3 = logPtr[3];
    v4 = logPtr[4];
    v5 = logPtr[5];
  }
  let ok1 = h1.state() == FiberState.Completed;
  let ok2 = h2.state() == FiberState.Completed;
  sched.close();
  if (!ok1 || !ok2) return 1;
  if (steps < 6) return 2;
  if (totalYields != (6 as i64)) return 3;
  if (count != 6) return 4;
  if (v0 != 1 || v1 != 10 || v2 != 2 || v3 != 20 || v4 != 3 || v5 != 30) return 5;
  return 0;
}

export function test_fiber_cancellation_and_cleanup(): i32 {
  arenaInit(16);
  let sched = new FiberScheduler();
  let h = sched.spawn(new LoopCancelFiber());
  let s1 = sched.step();
  let s2 = sched.step();
  if (!s1 || !s2) {
    sched.close();
    return 1;
  }
  h.cancel();
  let _ = sched.runUntilComplete();
  let cancelled = h.isCancelled();
  let isDone = h.isDone();
  let st = h.state();
  let yields = h.yieldCount();
  sched.close();
  if (!cancelled || !isDone) return 2;
  if (st != FiberState.Cancelled) return 3;
  if (yields < (2 as i64)) return 4;
  return 0;
}

export function test_fiber_region_isolation(): i32 {
  arenaInit(16);
  let outA: i32* = 0 as i32*;
  let outB: i32* = 0 as i32*;
  unsafe {
    outA = alloc(4) as i32*;
    outB = alloc(4) as i32*;
    outA[0] = 0;
    outB[0] = 0;
  }
  let sched = new FiberScheduler();
  let hA = sched.spawn(new RegionFiber(outA));
  let hB = sched.spawn(new RegionFiber(outB));
  let _ = sched.runUntilComplete();
  let done = hA.isDone() && hB.isDone();
  let resA = 0;
  let resB = 0;
  unsafe {
    resA = outA[0];
    resB = outB[0];
  }
  sched.close();
  if (!done) return 1;
  if (resA != 42 || resB != 42) return 2;
  return 0;
}
