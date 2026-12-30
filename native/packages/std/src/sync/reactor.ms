// SPDX-License-Identifier: AGPL-3.0-or-later
// Async reactor, timer queue, sleep helpers, readiness polling, and task combinators
// (`TimerQueue`, `SleepState`, `Reactor`, `JoinAllState`, `RaceState`).
//
// Built on top of `Executor` and `Waker` with arena-backed `Vector`s: zero GC, zero `own T`,
// zero `Option<T>`, and zero manual scratch management.
import { Vector } from "@modelscript/std/coll/vector";
import { Executor, Waker } from "@modelscript/std/sync/executor";
import { POLL_READ, POLL_WRITE, pollFdReadiness } from "@modelscript/std/sys/pal/poll";
import { monotonicNowNs } from "@modelscript/std/sys/time";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";

export const INTEREST_READ: i32 = 1;
export const INTEREST_WRITE: i32 = 2;

const NS_PER_MS: u64 = 1000000 as u64;

function addMsToNs(baseNs: u64, delayMs: u64): u64 {
  let maxMs = (~(0 as u64) - baseNs) / NS_PER_MS;
  if (delayMs > maxMs) return ~(0 as u64);
  return baseNs + delayMs * NS_PER_MS;
}

function invokePoll(pollFn: (usize) => bool, ctx: usize): bool {
  return pollFn(ctx);
}

function invokeReadinessPoll(pollFn: (i32, i32, u64) => i32, fd: i32, events: i32, timeoutNs: u64): i32 {
  return pollFn(fd, events, timeoutNs);
}

function invokeBatchPoll(pollFn: (usize, i32, i32) => i32, fdsPtr: usize, count: i32, timeoutMs: i32): i32 {
  return pollFn(fdsPtr, count, timeoutMs);
}

function invokeEpollCreate(fn: () => i32): i32 {
  return fn();
}

function invokeEpollCtl(fn: (i32, i32, i32, i32) => i32, epfd: i32, op: i32, fd: i32, events: i32): i32 {
  return fn(epfd, op, fd, events);
}

function invokeEpollWait(fn: (i32, usize, i32, i32) => i32, epfd: i32, outPtr: usize, maxEvents: i32, timeoutMs: i32): i32 {
  return fn(epfd, outPtr, maxEvents, timeoutMs);
}

function invokeEpollClose(fn: (i32) => i32, epfd: i32): i32 {
  return fn(epfd);
}

class TimerEntry {
  id: u32;
  deadlineNs: u64;
  taskId: u32;
  waker: Waker;
  cancelled: bool;

  constructor(id: u32, deadlineNs: u64, taskId: u32, waker: Waker) {
    this.id = id;
    this.deadlineNs = deadlineNs;
    this.taskId = taskId;
    this.waker = waker;
    this.cancelled = false;
  }
}

function timerLess(a: TimerEntry, b: TimerEntry): bool {
  if (a.deadlineNs != b.deadlineNs) return a.deadlineNs < b.deadlineNs;
  return a.id < b.id;
}

// Min-deadline binary heap of wake timers with O(1) lazy cancellation by timer ID.
export class TimerQueue {
  private heap: Vector<TimerEntry>;
  private byId: Vector<TimerEntry>;
  private nextId: u32;
  private activeCount: isize;

  constructor() {
    this.heap = new Vector<TimerEntry>(16);
    this.byId = new Vector<TimerEntry>(16);
    this.nextId = 1;
    this.activeCount = 0;
  }

  static withCapacity(initCap: isize): TimerQueue {
    let q = new TimerQueue();
    let cap = initCap;
    if (cap < 8) cap = 8;
    q.heap = new Vector<TimerEntry>(cap);
    q.byId = new Vector<TimerEntry>(cap);
    return q;
  }

  private siftUp(startIdx: isize): void {
    let idx = startIdx;
    while (idx > 0) {
      let parent = (idx - 1) / 2;
      let cur = this.heap.getUnchecked(idx);
      let par = this.heap.getUnchecked(parent);
      if (!timerLess(cur, par)) break;
      this.heap.setUnchecked(idx, par);
      this.heap.setUnchecked(parent, cur);
      idx = parent;
    }
  }

  private siftDown(startIdx: isize): void {
    let n = this.heap.len;
    let idx = startIdx;
    while (true) {
      let left = idx * 2 + 1;
      if (left >= n) break;
      let right = left + 1;
      let smallest = left;
      if (right < n && timerLess(this.heap.getUnchecked(right), this.heap.getUnchecked(left))) {
        smallest = right;
      }
      let cur = this.heap.getUnchecked(idx);
      let best = this.heap.getUnchecked(smallest);
      if (!timerLess(best, cur)) break;
      this.heap.setUnchecked(idx, best);
      this.heap.setUnchecked(smallest, cur);
      idx = smallest;
    }
  }

  private popMin(): TimerEntry {
    let top = this.heap.getUnchecked(0);
    let lastIdx = this.heap.len - 1;
    if (lastIdx > 0) {
      let last = this.heap.getUnchecked(lastIdx);
      this.heap.setUnchecked(0, last);
      this.heap.len = lastIdx;
      this.siftDown(0);
    } else {
      this.heap.len = 0;
    }
    return top;
  }

  private pruneTop(): void {
    while (this.heap.len > 0) {
      let top = this.heap.getUnchecked(0);
      if (!top.cancelled) break;
      this.popMin();
    }
  }

  scheduleAt(deadlineNs: u64, waker: Waker): u32 {
    let id = this.nextId;
    this.nextId += 1;
    let entry = new TimerEntry(id, deadlineNs, waker.taskId, waker);
    this.byId.push(entry);
    let idx = this.heap.len;
    this.heap.push(entry);
    this.siftUp(idx);
    this.activeCount += 1;
    return id;
  }

  scheduleAfterMs(delayMs: u64, waker: Waker): u32 {
    return this.scheduleAt(addMsToNs(monotonicNowNs(), delayMs), waker);
  }

  scheduleAfterMsFrom(nowNs: u64, delayMs: u64, waker: Waker): u32 {
    return this.scheduleAt(addMsToNs(nowNs, delayMs), waker);
  }

  cancel(timerId: u32): void {
    if (timerId == 0) return;
    let idx = (timerId - 1) as isize;
    if (idx < 0 || idx >= this.byId.len) return;
    let entry = this.byId.getUnchecked(idx);
    if (entry.cancelled) return;
    entry.cancelled = true;
    this.activeCount -= 1;
  }

  hasPending(): bool {
    this.pruneTop();
    return this.heap.len > 0;
  }

  pendingCount(): isize {
    return this.activeCount;
  }

  // Returns the earliest active deadline in nanoseconds, or 0 when no pending timer exists.
  // Call `hasPending()` first to distinguish an empty queue from a deadline of 0.
  nextDeadlineNs(): u64 {
    this.pruneTop();
    if (this.heap.len == 0) return 0 as u64;
    return this.heap.getUnchecked(0).deadlineNs;
  }

  // Wake all active timers whose `deadlineNs <= nowNs`, returning the count woken.
  pollExpired(nowNs: u64): i32 {
    let woken: i32 = 0;
    while (this.heap.len > 0) {
      let top = this.heap.getUnchecked(0);
      if (top.cancelled) {
        this.popMin();
        continue;
      }
      if (top.deadlineNs > nowNs) break;
      this.popMin();
      top.cancelled = true;
      this.activeCount -= 1;
      top.waker.wake();
      woken += 1;
    }
    return woken;
  }
}

class ReadinessInterest {
  id: u32;
  fd: i32;
  events: i32;
  waker: Waker;
  cancelled: bool;
  registeredInKernel: bool;

  constructor(id: u32, fd: i32, events: i32, waker: Waker) {
    this.id = id;
    this.fd = fd;
    this.events = events;
    this.waker = waker;
    this.cancelled = false;
    this.registeredInKernel = false;
  }
}

// Single-threaded reactor combining an `Executor`, a `TimerQueue`, and readiness interests.
// Supports both the system monotonic clock and a deterministic fake clock for tests.
export class Reactor {
  executor: Executor;
  timers: TimerQueue;
  private interests: Vector<ReadinessInterest>;
  private activeInterests: isize;
  private nextInterestId: u32;
  private clockOverride: bool;
  private fakeNowNs: u64;
  private pollBackend: ((i32, i32, u64) => i32)?;
  private batchPollBackend: ((usize, i32, i32) => i32)?;
  private epollCreateFn: (() => i32)?;
  private epollCtlFn: ((i32, i32, i32, i32) => i32)?;
  private epollWaitFn: ((i32, usize, i32, i32) => i32)?;
  private epollCloseFn: ((i32) => i32)?;
  private persistentEpfd: i32;

  constructor() {
    this.executor = new Executor();
    this.timers = new TimerQueue();
    this.interests = new Vector<ReadinessInterest>(16);
    this.activeInterests = 0;
    this.nextInterestId = 1;
    this.clockOverride = false;
    this.fakeNowNs = 0 as u64;
    this.pollBackend = null;
    this.batchPollBackend = null;
    this.epollCreateFn = null;
    this.epollCtlFn = null;
    this.epollWaitFn = null;
    this.epollCloseFn = null;
    this.persistentEpfd = -1;
  }

  setEpollBackendWithClose(
    createFn: () => i32,
    ctlFn: (i32, i32, i32, i32) => i32,
    waitFn: (i32, usize, i32, i32) => i32,
    closeFn: ((i32) => i32)?
  ): void {
    this.closePoller();
    this.epollCreateFn = createFn;
    this.epollCtlFn = ctlFn;
    this.epollWaitFn = waitFn;
    this.epollCloseFn = closeFn;
  }

  setEpollBackend(
    createFn: () => i32,
    ctlFn: (i32, i32, i32, i32) => i32,
    waitFn: (i32, usize, i32, i32) => i32
  ): void {
    this.setEpollBackendWithClose(createFn, ctlFn, waitFn, null);
  }

  hasPersistentPoller(): bool {
    return this.persistentEpfd >= 0;
  }

  persistentPollerFd(): i32 {
    return this.persistentEpfd;
  }

  closePoller(): void {
    if (this.persistentEpfd >= 0) {
      let cls = this.epollCloseFn;
      if (cls != null) {
        let _ = invokeEpollClose(cls, this.persistentEpfd);
      }
      this.persistentEpfd = -1;
    }
    let i: isize = 0;
    let n = this.interests.len;
    while (i < n) {
      let item = this.interests.getUnchecked(i);
      item.registeredInKernel = false;
      i += 1;
    }
  }

  private ensurePersistentEpfd(): i32 {
    if (this.persistentEpfd >= 0) return this.persistentEpfd;
    let cf = this.epollCreateFn;
    if (cf == null) return -38;
    let epfd = invokeEpollCreate(cf);
    if (epfd >= 0) {
      this.persistentEpfd = epfd;
    }
    return epfd;
  }

  pollEpollOnce(timeoutMs: i32): i32 {
    let cf = this.epollCreateFn;
    let ctlf = this.epollCtlFn;
    let wf = this.epollWaitFn;
    if (cf == null || ctlf == null || wf == null) return -38;
    let n = this.interests.len;
    if (n <= 0) return 0;
    let epfd = this.ensurePersistentEpfd();
    if (epfd < 0) return epfd;
    let i: isize = 0;
    while (i < n) {
      let item = this.interests.getUnchecked(i);
      if (!item.cancelled && !item.registeredInKernel) {
        let rc = invokeEpollCtl(ctlf, epfd, 1, item.fd, item.events);
        if (rc >= 0) {
          item.registeredInKernel = true;
        }
      }
      i += 1;
    }
    let outBuf = new ByteBuffer(128 * 8);
    let maxEv: i32 = 128;
    let ready = invokeEpollWait(wf, epfd, outBuf.data as usize, maxEv, timeoutMs);
    let woken: i32 = 0;
    if (ready > 0) {
      let k: i32 = 0;
      while (k < ready) {
        let rfd: i32 = 0;
        let rev: i32 = 0;
        unsafe {
          let pair = (outBuf.data as i32*);
          rfd = pair[k * 2];
          rev = pair[k * 2 + 1];
        }
        let j: isize = 0;
        while (j < n) {
          let item = this.interests.getUnchecked(j);
          if (!item.cancelled && item.fd == rfd && (item.events & rev) != 0) {
            if (item.registeredInKernel) {
              let _ = invokeEpollCtl(ctlf, epfd, 2, item.fd, 0);
              item.registeredInKernel = false;
            }
            item.cancelled = true;
            this.activeInterests -= 1;
            item.waker.wake();
            woken += 1;
          }
          j += 1;
        }
        k += 1;
      }
    }
    return woken if ready >= 0 else ready;
  }

  static withExecutor(executor: Executor): Reactor {
    let r = new Reactor();
    r.executor = executor;
    return r;
  }

  nowNs(): u64 {
    if (this.clockOverride) return this.fakeNowNs;
    return monotonicNowNs();
  }

  setFakeNowNs(ns: u64): void {
    this.clockOverride = true;
    this.fakeNowNs = ns;
  }

  advanceFakeClockNs(deltaNs: u64): u64 {
    this.clockOverride = true;
    let rem = ~(0 as u64) - this.fakeNowNs;
    if (deltaNs > rem) {
      this.fakeNowNs = ~(0 as u64);
    } else {
      this.fakeNowNs += deltaNs;
    }
    return this.fakeNowNs;
  }

  advanceFakeClockMs(deltaMs: u64): u64 {
    this.clockOverride = true;
    this.fakeNowNs = addMsToNs(this.fakeNowNs, deltaMs);
    return this.fakeNowNs;
  }

  useSystemClock(): void {
    this.clockOverride = false;
  }

  registerInterest(fd: i32, events: i32, waker: Waker): u32 {
    let id = this.nextInterestId;
    this.nextInterestId += 1;
    let entry = new ReadinessInterest(id, fd, events, waker);
    if (this.persistentEpfd >= 0) {
      let ctlf = this.epollCtlFn;
      if (ctlf != null) {
        let rc = invokeEpollCtl(ctlf, this.persistentEpfd, 1, fd, events);
        if (rc >= 0) {
          entry.registeredInKernel = true;
        }
      }
    }
    this.interests.push(entry);
    this.activeInterests += 1;
    return id;
  }

  cancelInterest(id: u32): void {
    if (id == 0) return;
    let idx = (id - 1) as isize;
    if (idx < 0 || idx >= this.interests.len) return;
    let entry = this.interests.getUnchecked(idx);
    if (entry.cancelled) return;
    if (this.persistentEpfd >= 0 && entry.registeredInKernel) {
      let ctlf = this.epollCtlFn;
      if (ctlf != null) {
        let _ = invokeEpollCtl(ctlf, this.persistentEpfd, 2, entry.fd, 0);
      }
      entry.registeredInKernel = false;
    }
    entry.cancelled = true;
    this.activeInterests -= 1;
  }

  interestCount(): isize {
    return this.activeInterests;
  }

  // Wake every non-cancelled interest matching `fd` with overlapping `events` bits.
  notifyReady(fd: i32, events: i32): i32 {
    let woken: i32 = 0;
    let i: isize = 0;
    while (i < this.interests.len) {
      let entry = this.interests.getUnchecked(i);
      if (!entry.cancelled && entry.fd == fd && (entry.events & events) != 0) {
        entry.waker.wake();
        woken += 1;
      }
      i += 1;
    }
    return woken;
  }

  // Installs a custom readiness poll backend `(fd, events, timeoutNs) => readyMask`.
  // When unset, `pollOs` delegates to WASI-P1 `pollFdReadiness`.
  setPollBackend(fn: (i32, i32, u64) => i32): void {
    this.pollBackend = fn;
  }

  // Installs a multi-fd batch readiness poll backend matching `pollDescriptors(fdsPtr, count, timeoutMs)`
  // where each pollfd entry is 8 bytes: `i32 fd`, `i16 events`, `i16 revents`.
  setBatchPollBackend(fn: (usize, i32, i32) => i32): void {
    this.batchPollBackend = fn;
  }

  // Polls active OS readiness interests once, coalescing interests that share the same `fd`.
  // Uses `batchPollBackend` in a single syscall when installed; otherwise falls back to
  // per-fd `pollBackend` / `pollFdReadiness` (passing `timeoutNs` only to the first call).
  // Wakes matching interests via `notifyReady` and returns the total number of woken wakers.
  pollOs(timeoutNs: u64): i32 {
    let batch = this.batchPollBackend;
    if (batch != null) {
      let uniqCount: i32 = 0;
      let i: isize = 0;
      while (i < this.interests.len) {
        let entry = this.interests.getUnchecked(i);
        if (!entry.cancelled) {
          let seen = false;
          let j: isize = 0;
          while (j < i) {
            let prev = this.interests.getUnchecked(j);
            if (!prev.cancelled && prev.fd == entry.fd) {
              seen = true;
              break;
            }
            j += 1;
          }
          if (!seen) uniqCount += 1;
        }
        i += 1;
      }
      if (uniqCount == 0) return 0;

      let fdsBuf = new ByteBuffer((uniqCount as isize) * 8);
      let idx: isize = 0;
      i = 0;
      unsafe {
        let base = fdsBuf.data as usize;
        while (i < this.interests.len) {
          let entry = this.interests.getUnchecked(i);
          if (!entry.cancelled) {
            let seen = false;
            let j: isize = 0;
            while (j < i) {
              let prev = this.interests.getUnchecked(j);
              if (!prev.cancelled && prev.fd == entry.fd) {
                seen = true;
                break;
              }
              j += 1;
            }
            if (!seen) {
              let combinedEvents = 0;
              let k: isize = i;
              while (k < this.interests.len) {
                let cur = this.interests.getUnchecked(k);
                if (!cur.cancelled && cur.fd == entry.fd) {
                  combinedEvents = combinedEvents | cur.events;
                }
                k += 1;
              }
              let pollEvents = 0;
              if ((combinedEvents & INTEREST_READ) != 0) pollEvents = pollEvents | POLL_READ;
              if ((combinedEvents & INTEREST_WRITE) != 0) pollEvents = pollEvents | POLL_WRITE;
              if (pollEvents != 0) {
                let slot = base + (idx as usize) * 8;
                store<i32>(slot, entry.fd);
                store<i16>(slot + 4, pollEvents as i16);
                store<i16>(slot + 6, 0 as i16);
                idx += 1;
              }
            }
          }
          i += 1;
        }
        if (idx == 0) return 0;
        let timeoutMs = (timeoutNs / NS_PER_MS) as i32;
        let readyCount = invokeBatchPoll(batch, base, idx as i32, timeoutMs);
        if (readyCount <= 0) return 0;
        let woken: i32 = 0;
        let m: isize = 0;
        while (m < idx) {
          let slot = base + (m as usize) * 8;
          let fd = load<i32>(slot);
          let revents = (load<i16>(slot + 6) as i32) & 0xFFFF;
          if (revents != 0) {
            let interestReady = 0;
            if ((revents & POLL_READ) != 0) interestReady = interestReady | INTEREST_READ;
            if ((revents & POLL_WRITE) != 0) interestReady = interestReady | INTEREST_WRITE;
            if (interestReady != 0) {
              woken += this.notifyReady(fd, interestReady);
            }
          }
          m += 1;
        }
        return woken;
      }
    }

    let woken: i32 = 0;
    let remainingTimeout = timeoutNs;
    let backend = this.pollBackend;
    let i: isize = 0;
    while (i < this.interests.len) {
      let entry = this.interests.getUnchecked(i);
      if (!entry.cancelled) {
        let alreadyPolled = false;
        let j: isize = 0;
        while (j < i) {
          let prev = this.interests.getUnchecked(j);
          if (!prev.cancelled && prev.fd == entry.fd) {
            alreadyPolled = true;
            break;
          }
          j += 1;
        }
        if (!alreadyPolled) {
          let combinedEvents = 0;
          let k: isize = i;
          while (k < this.interests.len) {
            let cur = this.interests.getUnchecked(k);
            if (!cur.cancelled && cur.fd == entry.fd) {
              combinedEvents = combinedEvents | cur.events;
            }
            k += 1;
          }
          let pollEvents = 0;
          if ((combinedEvents & INTEREST_READ) != 0) pollEvents = pollEvents | POLL_READ;
          if ((combinedEvents & INTEREST_WRITE) != 0) pollEvents = pollEvents | POLL_WRITE;
          if (pollEvents != 0) {
            let ready: i32 = 0;
            if (backend != null) {
              ready = invokeReadinessPoll(backend, entry.fd, pollEvents, remainingTimeout);
            } else {
              ready = pollFdReadiness(entry.fd, pollEvents, remainingTimeout);
            }
            remainingTimeout = 0 as u64;
            if (ready > 0) {
              let interestReady = 0;
              if ((ready & POLL_READ) != 0) interestReady = interestReady | INTEREST_READ;
              if ((ready & POLL_WRITE) != 0) interestReady = interestReady | INTEREST_WRITE;
              if (interestReady != 0) {
                woken += this.notifyReady(entry.fd, interestReady);
              }
            }
          }
        }
      }
      i += 1;
    }
    return woken;
  }

  // Polls OS readiness, wakes expired timers at `nowNs()`, and runs one executor tick.
  pollOnce(timeoutNs: u64): i32 {
    this.pollOs(timeoutNs);
    this.timers.pollExpired(this.nowNs());
    return this.executor.runTick() as i32;
  }

  // Poll expired timers at `nowNs` and run one cooperative drain pass over ready tasks.
  tick(nowNs: u64): i32 {
    this.timers.pollExpired(nowNs);
    return this.executor.runTick() as i32;
  }

  // Drive ticks until no task is ready and no timer expires (or `maxTicks` is reached).
  runUntilIdle(maxTicks: i32): i32 {
    let ticks: i32 = 0;
    while (ticks < maxTicks) {
      let now = this.nowNs();
      let expired = this.timers.pollExpired(now);
      if (expired == 0 && !this.executor.hasReady()) break;
      this.executor.runTick();
      ticks += 1;
    }
    return ticks;
  }
}

// Pollable sleep state backed by `Reactor.timers` and `Waker`.
export class SleepState {
  reactor: Reactor;
  deadlineNs: u64;
  timerId: u32;
  taskId: u32;
  scheduled: bool;
  done: bool;

  constructor(reactor: Reactor, deadlineNs: u64) {
    this.reactor = reactor;
    this.deadlineNs = deadlineNs;
    this.timerId = 0;
    this.taskId = 0;
    this.scheduled = false;
    this.done = false;
  }

  poll(waker: Waker): bool {
    return this.pollAt(this.reactor.nowNs(), waker);
  }

  pollAt(nowNs: u64, waker: Waker): bool {
    if (this.done) return true;
    if (nowNs >= this.deadlineNs) {
      if (this.scheduled && this.timerId != 0) {
        this.reactor.timers.cancel(this.timerId);
        this.scheduled = false;
      }
      this.done = true;
      return true;
    }
    if (!this.scheduled) {
      this.timerId = this.reactor.timers.scheduleAt(this.deadlineNs, waker);
      this.scheduled = true;
    }
    return false;
  }

  cancel(): void {
    if (this.scheduled && this.timerId != 0) {
      this.reactor.timers.cancel(this.timerId);
      this.scheduled = false;
    }
    this.done = true;
  }
}

function pollSleepTask(ctx: usize): bool {
  unsafe {
    let s = ctx as SleepState;
    return s.poll(s.reactor.executor.waker(s.taskId));
  }
}

export function sleepUntil(reactor: Reactor, deadlineNs: u64): SleepState {
  return new SleepState(reactor, deadlineNs);
}

export function sleepMs(reactor: Reactor, delayMs: u64): SleepState {
  return new SleepState(reactor, addMsToNs(reactor.nowNs(), delayMs));
}

export function spawnSleep(reactor: Reactor, state: SleepState): u32 {
  let id = reactor.executor.spawnParked(pollSleepTask, state as usize);
  state.taskId = id;
  return id;
}

class PollEntry {
  pollFn: (usize) => bool;
  ctx: usize;
  done: bool;

  constructor(pollFn: (usize) => bool, ctx: usize) {
    this.pollFn = pollFn;
    this.ctx = ctx;
    this.done = false;
  }
}

// Combinator that completes only when every registered child returns `true`.
// Already-completed children are never polled again.
export class JoinAllState {
  private children: Vector<PollEntry>;
  private completedCount: isize;
  done: bool;

  constructor() {
    this.children = new Vector<PollEntry>(8);
    this.completedCount = 0;
    this.done = false;
  }

  add(pollFn: (usize) => bool, ctx: usize): u32 {
    let idx = this.children.len as u32;
    this.children.push(new PollEntry(pollFn, ctx));
    return idx;
  }

  count(): isize {
    return this.children.len;
  }

  remaining(): isize {
    return this.children.len - this.completedCount;
  }

  isChildDone(idx: isize): bool {
    if (idx < 0 || idx >= this.children.len) return true;
    return this.children.getUnchecked(idx).done;
  }

  poll(): bool {
    if (this.done) return true;
    let i: isize = 0;
    while (i < this.children.len) {
      let child = this.children.getUnchecked(i);
      if (!child.done) {
        if (invokePoll(child.pollFn, child.ctx)) {
          child.done = true;
          this.completedCount += 1;
        }
      }
      i += 1;
    }
    if (this.completedCount >= this.children.len) {
      this.done = true;
      return true;
    }
    return false;
  }
}

export function joinAllPoll(ctx: usize): bool {
  unsafe {
    let state = ctx as JoinAllState;
    return state.poll();
  }
}

export function spawnJoinAll(exec: Executor, state: JoinAllState): u32 {
  return exec.spawn(joinAllPoll, state as usize);
}

// Combinator that completes as soon as the first registered child returns `true`,
// recording its 0-based index in `winnerIndex`.
export class RaceState {
  private children: Vector<PollEntry>;
  winnerIndex: i32;
  done: bool;

  constructor() {
    this.children = new Vector<PollEntry>(8);
    this.winnerIndex = -1;
    this.done = false;
  }

  add(pollFn: (usize) => bool, ctx: usize): u32 {
    let idx = this.children.len as u32;
    this.children.push(new PollEntry(pollFn, ctx));
    return idx;
  }

  count(): isize {
    return this.children.len;
  }

  hasWinner(): bool {
    return this.winnerIndex >= 0;
  }

  poll(): bool {
    if (this.done) return true;
    if (this.children.len == 0) {
      this.done = true;
      return true;
    }
    let i: isize = 0;
    while (i < this.children.len) {
      let child = this.children.getUnchecked(i);
      if (invokePoll(child.pollFn, child.ctx)) {
        child.done = true;
        this.winnerIndex = i as i32;
        this.done = true;
        return true;
      }
      i += 1;
    }
    return false;
  }
}

export function racePoll(ctx: usize): bool {
  unsafe {
    let state = ctx as RaceState;
    return state.poll();
  }
}

export function spawnRace(exec: Executor, state: RaceState): u32 {
  return exec.spawn(racePoll, state as usize);
}
