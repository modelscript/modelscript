// SPDX-License-Identifier: AGPL-3.0-or-later
// OS/worker thread wrapper (`Thread`) and cooperative / worker task pool queue (`TaskPool`).
import { Deque } from "@modelscript/std/coll/deque";
import { Vector } from "@modelscript/std/coll/vector";
import { Send } from "@modelscript/std/core/ops";
import { Atomic } from "./atomic";
import { Condvar } from "./condvar";
import { Locked, MutexGuard } from "./mutex";

class ClosurePoolEntry implements Send {
  fn: () => void;

  constructor(fn: () => void) {
    this.fn = fn;
  }
}

function invokeZeroArgClosure(fn: () => void): void {
  fn();
}

function closurePoolTrampoline(ctx: usize): void {
  unsafe {
    let entry = ctx as ClosurePoolEntry;
    invokeZeroArgClosure(entry.fn);
  }
}

class PoolTask {
  fn: (usize) => void;
  ctx: usize;

  constructor(fn: (usize) => void, ctx: usize) {
    this.fn = fn;
    this.ctx = ctx;
  }
}

class ThreadStart {
  fn: (usize) => void;
  arg: usize;

  constructor(fn: (usize) => void, arg: usize) {
    this.fn = fn;
    this.arg = arg;
  }
}

class PoolShared {
  queue: Locked<Deque<PoolTask>>;
  cv: Condvar;
  completedCount: Atomic<i64>;
  stopped: Atomic<i32>;

  constructor() {
    this.queue = new Locked<Deque<PoolTask>>(new Deque<PoolTask>(16));
    this.cv = new Condvar();
    this.completedCount = new Atomic<i64>(0);
    this.stopped = new Atomic<i32>(0);
  }

  waitAndPop(): PoolTask? {
    this.queue.mutex.lock();
    while (this.queue.value.len == 0 && !this.isShutdown()) {
      this.cv.wait(this.queue.mutex);
    }
    let maybeTask = this.queue.value.popFront();
    this.queue.mutex.unlock();
    return maybeTask;
  }

  runNext(): bool {
    let maybeTask: PoolTask? = null;
    {
      let _guard = new MutexGuard(this.queue.mutex);
      maybeTask = this.queue.value.popFront();
    }
    if (maybeTask == null) return false;
    let task = maybeTask;
    invokePoolTask(task.fn, task.ctx);
    this.completedCount.fetchAdd(1);
    return true;
  }

  isShutdown(): bool {
    return this.stopped.load() != 0;
  }
}

function invokePoolTask(fn: (usize) => void, ctx: usize): void {
  fn(ctx);
}

function threadEntry(ctx: usize): void {
  unsafe {
    let st = ctx as ThreadStart;
    invokePoolTask(st.fn, st.arg);
  }
}

function poolWorkerEntry(arg: usize): void {
  unsafe {
    let shared = arg as PoolShared;
    while (true) {
      let maybeTask = shared.waitAndPop();
      if (maybeTask == null) break;
      invokePoolTask(maybeTask.fn, maybeTask.ctx);
      shared.completedCount.fetchAdd(1);
    }
  }
}

// Portable handle over ModelScript's thread intrinsics (`threadSpawn`, `threadJoin`,
// `threadYield`, `threadId`). On single-threaded WASI builds without shared-memory workers,
// `Thread.spawn` gracefully yields an invalid handle with `id() == -1` and `join() == -1`.
export class Thread {
  private tid: i32;
  private joined: bool;

  constructor(tid: i32) {
    this.tid = tid if tid > 0 else -1;
    this.joined = this.tid <= 0;
  }

  static spawn(fn: (usize) => void, arg: usize): Thread {
    let start = new ThreadStart(fn, arg);
    let tid = threadSpawn(threadEntry, 0, start as usize);
    if (tid <= 0) return new Thread(-1);
    return new Thread(tid);
  }

  static spawnClosure(fn: () => void): Thread {
    let entry = new ClosurePoolEntry(fn);
    let tid = threadSpawn(closurePoolTrampoline, 0, entry as usize);
    if (tid <= 0) return new Thread(-1);
    return new Thread(tid);
  }

  join(): i32 {
    if (this.tid <= 0 || this.joined) return -1;
    this.joined = true;
    return threadJoin(this.tid);
  }

  id(): i32 {
    return this.tid;
  }

  static yieldNow(): void {
    threadYield();
  }

  static currentId(): i32 {
    return threadId();
  }
}

export class TaskPool {
  private workers: i32;
  private shared: PoolShared;
  private workerTids: Vector<i32>;

  constructor(workers: i32 = 1) {
    this.workers = workers if workers >= 1 else 1;
    this.shared = new PoolShared();
    this.workerTids = new Vector<i32>(this.workers);
  }

  workerCount(): i32 {
    return this.workers;
  }

  // Spawns up to `workerCount()` native worker threads that drain queued tasks until `shutdown()`.
  // When threading is unavailable (single-threaded WASI), falls back cleanly to cooperative `drain()`
  // and returns `0`.
  startWorkers(): i32 {
    if (this.workerTids.len > 0) return this.workerTids.len as i32;
    let started: i32 = 0;
    let i: i32 = 0;
    while (i < this.workers) {
      let tid = threadSpawn(poolWorkerEntry, 0, this.shared as usize);
      if (tid <= 0) break;
      this.workerTids.push(tid);
      started += 1;
      i += 1;
    }
    if (started == 0) {
      this.drain();
    }
    return started;
  }

  // Signals shutdown and joins all started worker threads.
  // When no native worker threads are active, drains any remaining queued tasks cooperatively.
  joinWorkers(): void {
    this.shutdown();
    if (this.workerTids.len == 0) {
      this.drain();
      return;
    }
    let i: isize = 0;
    while (i < this.workerTids.len) {
      let tid = this.workerTids.get(i);
      if (tid > 0) {
        threadJoin(tid);
      }
      i += 1;
    }
    this.workerTids.clear();
  }

  submit(fn: (usize) => void, ctx: usize): bool {
    let _guard = new MutexGuard(this.shared.queue.mutex);
    if (this.shared.stopped.load() != 0) return false;
    this.shared.queue.value.pushBack(new PoolTask(fn, ctx));
    this.shared.cv.notifyOne();
    return true;
  }

  submitClosure(fn: () => void): bool {
    let entry = new ClosurePoolEntry(fn);
    return this.submit(closurePoolTrampoline, entry as usize);
  }

  runNext(): bool {
    return this.shared.runNext();
  }

  drain(): void {
    while (this.shared.runNext()) {}
  }

  pending(): isize {
    let _guard = new MutexGuard(this.shared.queue.mutex);
    return this.shared.queue.value.len;
  }

  completed(): i64 {
    return this.shared.completedCount.load();
  }

  shutdown(): void {
    let _guard = new MutexGuard(this.shared.queue.mutex);
    this.shared.stopped.store(1);
    this.shared.cv.notifyAll();
  }

  isShutdown(): bool {
    return this.shared.isShutdown();
  }
}
