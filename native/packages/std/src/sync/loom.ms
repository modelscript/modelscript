// SPDX-License-Identifier: AGPL-3.0-or-later
// Deterministic concurrency model checker ("Loom") layered on `FiberScheduler`.
// Explores reproducible fiber interleavings seeded by a deterministic atomic `xorshift32` PRNG.
import { Send, Sync } from "@modelscript/std/core/ops";
import { Atomic } from "./atomic";
import { FiberContext, FiberHandle, FiberScheduler, FiberTask } from "./fiber";
import { Mutex } from "./mutex";

const LOOM_NONZERO_FALLBACK: u32 = 0x6d2b79f5 as u32;

export class LoomScheduler implements Send, Sync {
  sched: FiberScheduler;
  seed: Atomic<u32>;
  preemptions: Atomic<i64>;
  enabled: bool;

  constructor(seed: i32 = 1337, enabled: bool = true) {
    this.sched = new FiberScheduler();
    let s = seed as u32;
    if (s == (0 as u32)) {
      s = LOOM_NONZERO_FALLBACK;
    }
    this.seed = new Atomic<u32>(s);
    this.preemptions = new Atomic<i64>(0 as i64);
    this.enabled = enabled;
  }

  nextRand(): u32 {
    while (true) {
      let x = this.seed.load();
      let n = x;
      n = n ^ (n << (13 as u32));
      n = n ^ (n >> (17 as u32));
      n = n ^ (n << (5 as u32));
      if (this.seed.compareExchange(x, n)) {
        return n;
      }
    }
    return 0 as u32;
  }

  spawn(task: FiberTask): FiberHandle {
    return this.sched.spawn(task);
  }

  spawnClosure(fn: (FiberContext) => void): FiberHandle {
    return this.sched.spawnClosure(fn);
  }

  maybePreempt(ctx: FiberContext): void {
    if (!this.enabled) return;
    let r = this.nextRand();
    if ((r & (1 as u32)) != (0 as u32)) {
      this.preemptions.fetchAdd(1 as i64);
      ctx.yieldNow();
    }
  }

  runUntilComplete(): i32 {
    return this.sched.runUntilComplete();
  }

  preemptionCount(): i64 {
    return this.preemptions.load();
  }

  seedValue(): i32 {
    return this.seed.load() as i32;
  }

  close(): void {
    this.sched.close();
  }
}

export class LoomAtomic<T> implements Send {
  inner: Atomic<T>;
  loom: LoomScheduler;

  constructor(initial: T, loom: LoomScheduler) {
    this.inner = new Atomic<T>(initial);
    this.loom = loom;
  }

  load(ctx: FiberContext): T {
    this.loom.maybePreempt(ctx);
    let v = this.inner.load();
    this.loom.maybePreempt(ctx);
    return v;
  }

  store(ctx: FiberContext, val: T): void {
    this.loom.maybePreempt(ctx);
    this.inner.store(val);
    this.loom.maybePreempt(ctx);
  }

  fetchAdd(ctx: FiberContext, delta: T): T {
    this.loom.maybePreempt(ctx);
    let prev = this.inner.fetchAdd(delta);
    this.loom.maybePreempt(ctx);
    return prev;
  }

  compareExchange(ctx: FiberContext, expected: T, desired: T): bool {
    this.loom.maybePreempt(ctx);
    let ok = this.inner.compareExchange(expected, desired);
    this.loom.maybePreempt(ctx);
    return ok;
  }

  loadRaw(): T {
    return this.inner.load();
  }
}

export class LoomMutex implements Send {
  inner: Mutex;
  loom: LoomScheduler;

  constructor(loom: LoomScheduler) {
    this.inner = new Mutex();
    this.loom = loom;
  }

  lock(ctx: FiberContext): void {
    // Preempt only before acquiring the lock, and cooperatively yield on contention
    // so yielding inside a critical section can never deadlock the fiber scheduler.
    this.loom.maybePreempt(ctx);
    while (!this.inner.tryLock()) {
      ctx.yieldNow();
    }
  }

  unlock(ctx: FiberContext): void {
    this.inner.unlock();
    // Preempt only after releasing the lock so yielding never stalls another fiber on this mutex.
    this.loom.maybePreempt(ctx);
  }
}

export struct LoomExploreResult {
  passed: bool;
  seedsRun: i32;
  failedSeed: i32;
  totalPreemptions: i64;
}

export function loomExplore(
  baseSeed: i32,
  iterations: i32,
  checkFn: (LoomScheduler) => bool,
): LoomExploreResult {
  let totalPreemptions: i64 = 0 as i64;
  let i: i32 = 0;
  while (i < iterations) {
    let curSeed = baseSeed + i;
    let loom = new LoomScheduler(curSeed, true);
    let ok = checkFn(loom);
    let p = loom.preemptionCount();
    loom.close();
    totalPreemptions = totalPreemptions + p;
    if (!ok) {
      return LoomExploreResult {
        passed: false,
        seedsRun: i + 1,
        failedSeed: curSeed,
        totalPreemptions: totalPreemptions,
      };
    }
    i += 1;
  }
  return LoomExploreResult {
    passed: true,
    seedsRun: iterations,
    failedSeed: -1,
    totalPreemptions: totalPreemptions,
  };
}
