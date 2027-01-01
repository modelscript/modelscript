// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free Chase-Lev work-stealing deque (`WorkStealingDeque<T>`) and futex-parked
// multi-worker `WorkStealingPool` (zero busy-spin; local execution fallback when threads
// are unavailable on single-threaded WASI / baremetal targets).
import { Closeable } from "@modelscript/std/core/closeable";
import { Send, Sync } from "@modelscript/std/core/ops";
import { alloc } from "@modelscript/std/mem/arena";
import { Atomic, MemoryOrder, fence } from "./atomic";
import { Mutex } from "./mutex";
import { TaskRunner, spawnTaskRunner } from "./scope";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function nextPow2I64(n: i64): i64 {
  let target = n;
  if (target < 2) target = 2;
  let p: i64 = 2;
  while (p < target) {
    if (p >= 0x40000000) return p;
    p = p << 1;
  }
  return p;
}

function invokePoolClosure(fn: () => void): void {
  fn();
}

class TaskBox implements Send {
  runner: TaskRunner;

  constructor(runner: TaskRunner) {
    this.runner = runner;
  }
}

class PoolClosureRunner extends TaskRunner implements Send {
  fn: () => void;

  constructor(fn: () => void) {
    this.fn = fn;
  }

  override run(): void {
    invokePoolClosure(this.fn);
  }
}

// Lock-free bounded Chase-Lev work-stealing deque.
// Single-owner contract: only the owning worker calls `pushBottom` and `popBottom`;
// any other worker may concurrently call `stealTop`.
export class WorkStealingDeque<T> implements Send, Sync {
  private buf: T*;
  private cap: i64;
  private mask: i64;
  top: Atomic<i64>;
  bottom: Atomic<i64>;

  constructor(initCap: i64 = 256) {
    let cap = nextPow2I64(initCap);
    let esz: isize = (sizeof(usize) as isize) if comptimeIsRefType<T>() else (sizeof(T) as isize);
    unsafe {
      this.buf = alloc((cap as usize) * (esz as usize)) as T*;
    }
    this.cap = cap;
    this.mask = cap - 1;
    this.top = new Atomic<i64>(0);
    this.bottom = new Atomic<i64>(0);
  }

  capacity(): i64 {
    return this.cap;
  }

  len(): i64 {
    let b = this.bottom.loadAcquire();
    let t = this.top.loadAcquire();
    let n = b - t;
    return n if n > 0 else 0;
  }

  isEmpty(): bool {
    return this.len() == 0;
  }

  pushBottom(val: T): bool {
    let b = this.bottom.loadRelaxed();
    let t = this.top.loadAcquire();
    if (b - t >= this.cap) {
      return false;
    }
    let slot = (b & this.mask) as isize;
    unsafe {
      this.buf[slot] = val;
    }
    fence();
    this.bottom.storeRelease(b + 1);
    return true;
  }

  popBottom(): T? {
    let b = this.bottom.loadRelaxed() - 1;
    this.bottom.storeRelaxed(b);
    fence();
    let t = this.top.loadRelaxed();
    if (t <= b) {
      let slot = (b & this.mask) as isize;
      let val: T;
      unsafe {
        val = this.buf[slot];
      }
      if (t == b) {
        if (!this.top.compareExchangeOrder(t, t + 1, MemoryOrder.SeqCst)) {
          this.bottom.storeRelaxed(t + 1);
          return null;
        }
        this.bottom.storeRelaxed(t + 1);
      }
      return val;
    }
    this.bottom.storeRelaxed(t);
    return null;
  }

  stealTop(): T? {
    let t = this.top.loadAcquire();
    fence();
    let b = this.bottom.loadAcquire();
    if (t < b) {
      let slot = (t & this.mask) as isize;
      let val: T;
      unsafe {
        val = this.buf[slot];
      }
      if (!this.top.compareExchangeOrder(t, t + 1, MemoryOrder.SeqCst)) {
        return null;
      }
      return val;
    }
    return null;
  }
}

class PoolSharedState implements Send, Sync {
  numWorkers: i32;
  dequePtrs: usize*;
  dequeCap: i64;
  injectorLock: Mutex;
  injectorBuf: usize*;
  injectorHead: i64;
  injectorLen: i64;
  injectorCap: i64;
  injectorCount: Atomic<i64>;
  workEpoch: Atomic<i32>;
  idleDoneEpoch: Atomic<i32>;
  inFlight: Atomic<i64>;
  completed: Atomic<i64>;
  steals: Atomic<i64>;
  shutdown: Atomic<i32>;

  constructor(numWorkers: i32, dequeCap: i64) {
    let n = numWorkers if numWorkers >= 1 else 1;
    let dCap = nextPow2I64(dequeCap);
    this.numWorkers = n;
    this.dequeCap = dCap;
    unsafe {
      this.dequePtrs = alloc((n as usize) * sizeof(usize)) as usize*;
    }
    let i: i32 = 0;
    while (i < n) {
      let dq = new WorkStealingDeque<TaskBox>(dCap);
      unsafe {
        this.dequePtrs[i] = dq as usize;
      }
      i += 1;
    }
    let initInjCap: i64 = dCap;
    this.injectorLock = new Mutex();
    unsafe {
      this.injectorBuf = alloc((initInjCap as usize) * sizeof(usize)) as usize*;
    }
    this.injectorHead = 0;
    this.injectorLen = 0;
    this.injectorCap = initInjCap;
    this.injectorCount = new Atomic<i64>(0);
    this.workEpoch = new Atomic<i32>(0);
    this.idleDoneEpoch = new Atomic<i32>(0);
    this.inFlight = new Atomic<i64>(0);
    this.completed = new Atomic<i64>(0);
    this.steals = new Atomic<i64>(0);
    this.shutdown = new Atomic<i32>(0);
  }

  private getDeque(idx: i32): WorkStealingDeque<TaskBox> {
    unsafe {
      return this.dequePtrs[idx] as WorkStealingDeque<TaskBox>;
    }
  }

  private growInjectorLocked(): void {
    if (this.injectorLen < this.injectorCap) return;
    let newCap = this.injectorCap * 2;
    let next: usize* = 0 as usize*;
    unsafe {
      next = alloc((newCap as usize) * sizeof(usize)) as usize*;
      let i: i64 = 0;
      while (i < this.injectorLen) {
        let slot = (this.injectorHead + i) % this.injectorCap;
        next[i] = this.injectorBuf[slot];
        i += 1;
      }
    }
    this.injectorBuf = next;
    this.injectorHead = 0;
    this.injectorCap = newCap;
  }

  pushInjector(box: TaskBox): void {
    let curInFlight = this.inFlight.fetchAddOrder(1, MemoryOrder.AcqRel) + 1;
    this.injectorLock.lock();
    this.growInjectorLocked();
    let slot = (this.injectorHead + this.injectorLen) % this.injectorCap;
    unsafe {
      this.injectorBuf[slot] = box as usize;
    }
    this.injectorLen += 1;
    this.injectorCount.fetchAddOrder(1, MemoryOrder.Release);
    this.injectorLock.unlock();
    this.workEpoch.fetchAddOrder(1, MemoryOrder.Release);
    unsafe {
      let wakeCount: i32 = 1 if curInFlight <= 1 else -1;
      atomicNotify(this.workEpoch.cell, wakeCount);
    }
  }

  hasQueuedWork(): bool {
    if (this.injectorCount.loadAcquire() > 0) return true;
    let i: i32 = 0;
    while (i < this.numWorkers) {
      if (!this.getDeque(i).isEmpty()) return true;
      i += 1;
    }
    return false;
  }

  private popFromInjector(workerId: i32): TaskBox? {
    if (this.injectorCount.loadAcquire() <= 0) return null;
    this.injectorLock.lock();
    if (this.injectorLen <= 0) {
      this.injectorLock.unlock();
      return null;
    }
    let firstRaw: usize = 0;
    unsafe {
      firstRaw = this.injectorBuf[this.injectorHead];
    }
    this.injectorHead = (this.injectorHead + 1) % this.injectorCap;
    this.injectorLen -= 1;

    // Move a fair slice into the worker's own deque so peers can steal them.
    let myDq = this.getDeque(workerId);
    let moved: i64 = 0;
    let targetBatch = (this.injectorLen + (this.numWorkers as i64) - 1) / (this.numWorkers as i64);
    let maxMove = this.dequeCap / 2;
    if (targetBatch > maxMove) targetBatch = maxMove;
    while (moved < targetBatch && this.injectorLen > 0) {
      let raw: usize = 0;
      unsafe {
        raw = this.injectorBuf[this.injectorHead];
        if (!myDq.pushBottom(raw as TaskBox)) break;
      }
      this.injectorHead = (this.injectorHead + 1) % this.injectorCap;
      this.injectorLen -= 1;
      moved += 1;
    }
    // Decrement injectorCount after pushing into myDq so queued count never dips to 0 prematurely.
    this.injectorCount.fetchSubOrder(1 + moved, MemoryOrder.Release);
    this.injectorLock.unlock();
    if (moved > 0) {
      this.workEpoch.fetchAddOrder(1, MemoryOrder.Release);
      unsafe {
        atomicNotify(this.workEpoch.cell, -1);
      }
    }
    unsafe {
      return firstRaw as TaskBox;
    }
  }

  popOrSteal(workerId: i32): TaskBox? {
    let myDq = this.getDeque(workerId);
    let local = myDq.popBottom();
    if (local != null) return local;

    let injected = this.popFromInjector(workerId);
    if (injected != null) return injected;

    let n = this.numWorkers;
    if (n > 1) {
      let k: i32 = 1;
      while (k < n) {
        let victim = (workerId + k) % n;
        let stolen = this.getDeque(victim).stealTop();
        if (stolen != null) {
          this.steals.fetchAddOrder(1, MemoryOrder.Relaxed);
          return stolen;
        }
        k += 1;
      }
    }
    return null;
  }

  runLoop(workerId: i32): void {
    while (true) {
      let task = this.popOrSteal(workerId);
      if (task != null) {
        task.runner.run();
        this.completed.fetchAddOrder(1, MemoryOrder.Release);
        let prev = this.inFlight.fetchSubOrder(1, MemoryOrder.AcqRel);
        if (prev == 1) {
          this.idleDoneEpoch.fetchAddOrder(1, MemoryOrder.Release);
          unsafe {
            atomicNotify(this.idleDoneEpoch.cell, -1);
          }
        }
        continue;
      }
      let epoch = this.workEpoch.loadAcquire();
      if (this.hasQueuedWork()) {
        continue;
      }
      if (this.shutdown.loadAcquire() != 0) {
        if (!this.hasQueuedWork()) return;
        continue;
      }
      unsafe {
        atomicWait32(this.workEpoch.cell, epoch, -1);
      }
    }
  }
}

class WorkerRunner extends TaskRunner implements Send {
  state: PoolSharedState;
  workerId: i32;

  constructor(state: PoolSharedState, workerId: i32) {
    this.state = state;
    this.workerId = workerId;
  }

  override run(): void {
    this.state.runLoop(this.workerId);
  }
}

export class WorkStealingPool implements Closeable, Send, Sync {
  private state: PoolSharedState;
  private workerTids: i32*;
  private activeWorkers: i32;
  private closed: bool;

  constructor(numWorkers: i32 = 4, dequeCap: i64 = 256) {
    let n = numWorkers if numWorkers >= 1 else 1;
    let st = new PoolSharedState(n, dequeCap);
    this.state = st;
    unsafe {
      this.workerTids = alloc((n as usize) * sizeof(i32)) as i32*;
    }
    this.activeWorkers = 0;
    this.closed = false;

    let started: i32 = 0;
    let i: i32 = 0;
    while (i < n) {
      let runner = new WorkerRunner(st, i);
      let tid = spawnTaskRunner(runner);
      if (tid <= 0) break;
      unsafe {
        this.workerTids[started] = tid;
      }
      started += 1;
      i += 1;
    }
    this.activeWorkers = started;
  }

  submit(task: TaskRunner): void {
    if (this.closed) return;
    if (this.activeWorkers <= 0) {
      task.run();
      this.state.completed.fetchAddOrder(1, MemoryOrder.Release);
      return;
    }
    this.state.pushInjector(new TaskBox(task));
  }

  submitClosure(fn: () => void): void {
    this.submit(new PoolClosureRunner(fn));
  }

  waitIdle(): void {
    if (this.activeWorkers <= 0) return;
    let st = this.state;
    while (true) {
      if (st.inFlight.loadAcquire() <= 0) return;
      let epoch = st.idleDoneEpoch.loadAcquire();
      if (st.inFlight.loadAcquire() <= 0) return;
      unsafe {
        atomicWait32(st.idleDoneEpoch.cell, epoch, -1);
      }
    }
  }

  completedCount(): i64 {
    return this.state.completed.loadAcquire();
  }

  stealCount(): i64 {
    return this.state.steals.loadAcquire();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    let st = this.state;
    st.shutdown.storeRelease(1);
    st.workEpoch.fetchAddOrder(1, MemoryOrder.Release);
    unsafe {
      atomicNotify(st.workEpoch.cell, -1);
    }
    let i: i32 = 0;
    while (i < this.activeWorkers) {
      let tid: i32 = 0;
      unsafe {
        tid = this.workerTids[i];
      }
      if (tid > 0) {
        let _ = threadJoin(tid);
      }
      i += 1;
    }
    this.activeWorkers = 0;
  }
}
