// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 6 tests: deterministic Loom concurrency checker (`LoomScheduler`, `LoomAtomic`,
// `LoomMutex`, `LoomExploreResult`, `loomExplore`).
import { arenaInit } from "@modelscript/std/mem/arena";
import { FiberContext, FiberTask } from "@modelscript/std/sync/fiber";
import {
  LoomAtomic,
  LoomExploreResult,
  LoomMutex,
  LoomScheduler,
  loomExplore,
} from "@modelscript/std/sync/loom";

class AtomicAddFiber extends FiberTask {
  counter: LoomAtomic<i32>;
  iters: i32;

  constructor(counter: LoomAtomic<i32>, iters: i32) {
    this.counter = counter;
    this.iters = iters;
  }

  override run(ctx: FiberContext): void {
    let i: i32 = 0;
    while (i < this.iters) {
      let _ = this.counter.fetchAdd(ctx, 1);
      i += 1;
    }
  }
}

class RacyIncFiber extends FiberTask {
  cell: LoomAtomic<i32>;
  iters: i32;

  constructor(cell: LoomAtomic<i32>, iters: i32) {
    this.cell = cell;
    this.iters = iters;
  }

  override run(ctx: FiberContext): void {
    let i: i32 = 0;
    while (i < this.iters) {
      let v = this.cell.load(ctx);
      this.cell.store(ctx, v + 1);
      i += 1;
    }
  }
}

class MutexIncFiber extends FiberTask {
  cell: LoomAtomic<i32>;
  mu: LoomMutex;
  iters: i32;

  constructor(cell: LoomAtomic<i32>, mu: LoomMutex, iters: i32) {
    this.cell = cell;
    this.mu = mu;
    this.iters = iters;
  }

  override run(ctx: FiberContext): void {
    let i: i32 = 0;
    while (i < this.iters) {
      this.mu.lock(ctx);
      let v = this.cell.load(ctx);
      this.cell.store(ctx, v + 1);
      this.mu.unlock(ctx);
      i += 1;
    }
  }
}

function checkAtomicCounter(loom: LoomScheduler): bool {
  let counter = new LoomAtomic<i32>(0, loom);
  let _h1 = loom.spawn(new AtomicAddFiber(counter, 10));
  let _h2 = loom.spawn(new AtomicAddFiber(counter, 10));
  let _ = loom.runUntilComplete();
  return counter.loadRaw() == 20;
}

function checkRacyCounter(loom: LoomScheduler): bool {
  let cell = new LoomAtomic<i32>(0, loom);
  let _h1 = loom.spawn(new RacyIncFiber(cell, 5));
  let _h2 = loom.spawn(new RacyIncFiber(cell, 5));
  let _ = loom.runUntilComplete();
  return cell.loadRaw() == 10;
}

function checkMutexCounter(loom: LoomScheduler): bool {
  let cell = new LoomAtomic<i32>(0, loom);
  let mu = new LoomMutex(loom);
  let _h1 = loom.spawn(new MutexIncFiber(cell, mu, 5));
  let _h2 = loom.spawn(new MutexIncFiber(cell, mu, 5));
  let _ = loom.runUntilComplete();
  return cell.loadRaw() == 10;
}

export function test_loom_atomic_counter_all_schedules(): i32 {
  arenaInit(16);
  let res: LoomExploreResult = loomExplore(1, 8, checkAtomicCounter);
  if (!res.passed) return 1;
  if (res.seedsRun != 8) return 2;
  if (res.failedSeed != -1) return 3;
  if (res.totalPreemptions <= (0 as i64)) return 4;
  return 0;
}

export function test_loom_detects_race_and_replays_seed(): i32 {
  arenaInit(16);
  let res: LoomExploreResult = loomExplore(100, 16, checkRacyCounter);
  if (res.passed) return 1;
  if (res.failedSeed < 100 || res.failedSeed >= 116) return 2;
  let replay: LoomExploreResult = loomExplore(res.failedSeed, 1, checkRacyCounter);
  if (replay.passed) return 3;
  if (replay.failedSeed != res.failedSeed) return 4;
  if (replay.seedsRun != 1) return 5;
  return 0;
}

export function test_loom_mutex_fixes_race(): i32 {
  arenaInit(16);
  let res: LoomExploreResult = loomExplore(100, 16, checkMutexCounter);
  if (!res.passed) return 1;
  if (res.seedsRun != 16) return 2;
  if (res.failedSeed != -1) return 3;
  if (res.totalPreemptions <= (0 as i64)) return 4;
  return 0;
}
