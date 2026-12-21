// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1D tests: inline Mutex/MutexGuard, Locked<T>/LockGuard<T>, RwLock/RwLocked<T>,
// wait-free SpscRing<T>, and Channel<T> RecvStatus / receive / Executor+Waker integration.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import {
  Channel,
  Executor,
  LockGuard,
  Locked,
  Mutex,
  MutexGuard,
  ReadGuard,
  RecvStatus,
  RwLock,
  RwLocked,
  RwReadGuard,
  RwWriteGuard,
  SpscRing,
  Waker,
  WriteGuard,
} from "@modelscript/std/sync";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function checkLockedEarlyReturn(cell: Locked<i32>, nextVal: i32, early: bool): i32 {
  let g = new LockGuard<i32>(cell);
  if (!cell.isLocked()) return -1;
  let prev = cell.value;
  g.set(nextVal);
  if (early) return prev;
  return prev + 100;
}

export function test_mutex_inline_and_with(): i32 {
  arenaInit(16);
  // Creating a Mutex must store `state` inline (no extra alloc(4) indirection).
  let m: Mutex = new Mutex();
  let stateAddr = (&m.state) as usize;
  let objAddr = m as usize;
  // state must reside inside the Mutex object itself (same small slot, not a distant alloc).
  if (assertTrue(stateAddr >= objAddr && stateAddr < objAddr + 32) != 0) return 1;

  if (assertFalse(m.isLocked()) != 0) return 2;
  if (assertTrue(m.tryLock()) != 0) return 3;
  if (assertTrue(m.isLocked()) != 0) return 4;
  if (assertFalse(m.tryLock()) != 0) return 5;
  m.unlock();
  if (assertFalse(m.isLocked()) != 0) return 6;

  // Early manual unlock on MutexGuard must not double-unlock on scope exit.
  {
    let g = new MutexGuard(m);
    if (assertTrue(m.isLocked()) != 0) return 7;
    g.unlock();
    if (assertFalse(m.isLocked()) != 0) return 8;
  }
  if (assertFalse(m.isLocked()) != 0) return 9;

  // Mutex.withLock helper locks for duration of callback and unlocks on return.
  let res = m.withLock(() => {
    if (!m.isLocked()) return -1;
    if (m.tryLock()) return -2;
    return 42;
  });
  if (assertEqual(res, 42) != 0) return 10;
  if (assertFalse(m.isLocked()) != 0) return 11;
  return 0;
}

export function test_locked_and_lock_guard(): i32 {
  arenaInit(16);
  let cell: Locked<i32> = new Locked<i32>(10);
  if (assertFalse(cell.isLocked()) != 0) return 1;
  if (assertEqual(cell.get(), 10) != 0) return 2;
  cell.set(25);
  if (assertEqual(cell.get(), 25) != 0) return 3;

  let before = arenaAllocatedBytes();
  {
    let g = new LockGuard<i32>(cell);
    if (assertTrue(cell.isLocked()) != 0) return 4;
    if (assertEqual(g.get(), 25) != 0) return 5;
    g.set(77);
    if (assertEqual(g.get(), 77) != 0) return 6;
  }
  if (assertFalse(cell.isLocked()) != 0) return 7;
  if (assertEqual(cell.get(), 77) != 0) return 8;

  // Manual unlock before scope exit must not double-unlock.
  {
    let g = new LockGuard<i32>(cell);
    g.set(88);
    g.unlock();
    if (assertFalse(cell.isLocked()) != 0) return 9;
  }
  if (assertFalse(cell.isLocked()) != 0) return 10;
  if (assertEqual(cell.get(), 88) != 0) return 11;

  if (assertEqual(checkLockedEarlyReturn(cell, 99, true), 88) != 0) return 12;
  if (assertFalse(cell.isLocked()) != 0) return 13;
  if (assertEqual(cell.get(), 99) != 0) return 14;
  if (assertEqual(checkLockedEarlyReturn(cell, 123, false), 199) != 0) return 15;
  if (assertFalse(cell.isLocked()) != 0) return 16;
  if (assertEqual(cell.get(), 123) != 0) return 17;

  let doubled = cell.withLock((v: i32) => {
    if (!cell.isLocked()) return -1;
    return v * 2;
  });
  if (assertEqual(doubled, 246) != 0) return 18;
  if (assertFalse(cell.isLocked()) != 0) return 19;

  // Scope guard must not leak persistent arena bytes.
  let after = arenaAllocatedBytes();
  if (assertEqual(after, before) != 0) return 20;

  // Verify generic instantiation with f64.
  let fcell: Locked<f64> = new Locked<f64>(1.5);
  {
    let fg = new LockGuard<f64>(fcell);
    let cur = fcell.value;
    fg.set(cur + 2.25);
  }
  if (assertTrue(fcell.get() > 3.7 && fcell.get() < 3.8) != 0) return 21;
  return 0;
}

export function test_rwlock_and_rwlocked(): i32 {
  arenaInit(16);
  let rw: RwLock = new RwLock();
  if (assertFalse(rw.isWriteLocked()) != 0) return 1;
  if (assertEqual(rw.readerCount(), 0) != 0) return 2;

  // Multiple concurrent readers allowed; writer denied while readers active.
  if (assertTrue(rw.tryLockRead()) != 0) return 3;
  if (assertTrue(rw.tryLockRead()) != 0) return 4;
  rw.lockRead();
  if (assertEqual(rw.readerCount(), 3) != 0) return 5;
  if (assertFalse(rw.isWriteLocked()) != 0) return 6;
  if (assertFalse(rw.tryLockWrite()) != 0) return 7;

  rw.unlockRead();
  if (assertEqual(rw.readerCount(), 2) != 0) return 8;
  if (assertFalse(rw.tryLockWrite()) != 0) return 9;
  rw.unlockRead();
  rw.unlockRead();
  if (assertEqual(rw.readerCount(), 0) != 0) return 10;

  // Exclusive writer denies both readers and other writers.
  if (assertTrue(rw.tryLockWrite()) != 0) return 11;
  if (assertTrue(rw.isWriteLocked()) != 0) return 12;
  if (assertEqual(rw.readerCount(), 0) != 0) return 13;
  if (assertFalse(rw.tryLockRead()) != 0) return 14;
  if (assertFalse(rw.tryLockWrite()) != 0) return 15;
  rw.unlockWrite();
  if (assertFalse(rw.isWriteLocked()) != 0) return 16;

  // RAII ReadGuard & WriteGuard (including multiple nested ReadGuards).
  {
    let r1 = new ReadGuard(rw);
    let r2 = new ReadGuard(rw);
    if (assertEqual(rw.readerCount(), 2) != 0) return 17;
    if (assertFalse(rw.tryLockWrite()) != 0) return 18;
    r1.unlock();
    if (assertEqual(rw.readerCount(), 1) != 0) return 19;
    if (assertEqual(rw.readerCount(), 1) != 0) return 20;
  }
  if (assertEqual(rw.readerCount(), 0) != 0) return 21;

  {
    let w = new WriteGuard(rw);
    if (assertTrue(rw.isWriteLocked()) != 0) return 22;
    if (assertFalse(rw.tryLockRead()) != 0) return 23;
    w.unlock();
    if (assertFalse(rw.isWriteLocked()) != 0) return 24;
  }
  if (assertFalse(rw.isWriteLocked()) != 0) return 25;

  // RwLocked<T> with RwReadGuard<T>, RwWriteGuard<T>, get/set, withRead/withWrite.
  let data: RwLocked<i32> = new RwLocked<i32>(5);
  if (assertEqual(data.get(), 5) != 0) return 26;
  data.set(15);
  if (assertEqual(data.get(), 15) != 0) return 27;

  {
    let r1 = new RwReadGuard<i32>(data);
    let r2 = new RwReadGuard<i32>(data);
    if (assertEqual(data.readerCount(), 2) != 0) return 28;
    if (assertEqual(r1.get(), 15) != 0) return 29;
    if (assertEqual(r2.get(), 15) != 0) return 30;
  }
  if (assertEqual(data.readerCount(), 0) != 0) return 31;

  {
    let w = new RwWriteGuard<i32>(data);
    if (assertTrue(data.isWriteLocked()) != 0) return 32;
    let cur = data.value;
    w.set(cur + 27);
    if (assertEqual(w.get(), 42) != 0) return 33;
  }
  if (assertFalse(data.isWriteLocked()) != 0) return 34;

  let wr = data.withRead((v: i32) => {
    if (data.readerCount() != 1) return -1;
    return v + 8;
  });
  if (assertEqual(wr, 50) != 0) return 35;
  if (assertEqual(data.readerCount(), 0) != 0) return 36;

  let ww = data.withWrite((v: i32) => {
    if (!data.isWriteLocked()) return -1;
    return v * 3;
  });
  if (assertEqual(ww, 126) != 0) return 37;
  if (assertFalse(data.isWriteLocked()) != 0) return 38;
  return 0;
}

@effects(no_block)
function spscPushPopStep(ring: SpscRing<i32>, val: i32): i32 {
  if (!ring.tryPush(val)) return -1;
  let out = ring.tryPop();
  if (out == null) return -2;
  return out;
}

export function test_spsc_ring_boundaries_and_wraparound(): i32 {
  arenaInit(16);

  // Power-of-two capacity rounding.
  if (assertEqual(new SpscRing<i32>(0).capacity(), 1 as isize) != 0) return 1;
  if (assertEqual(new SpscRing<i32>(1).capacity(), 1 as isize) != 0) return 2;
  if (assertEqual(new SpscRing<i32>(2).capacity(), 2 as isize) != 0) return 3;
  if (assertEqual(new SpscRing<i32>(3).capacity(), 4 as isize) != 0) return 4;
  if (assertEqual(new SpscRing<i32>(5).capacity(), 8 as isize) != 0) return 5;
  if (assertEqual(new SpscRing<i32>(8).capacity(), 8 as isize) != 0) return 6;

  // Capacity-1 edge case.
  let r1: SpscRing<i32> = new SpscRing<i32>(1);
  if (assertTrue(r1.isEmpty()) != 0) return 7;
  if (assertFalse(r1.isFull()) != 0) return 8;
  if (assertTrue(r1.tryPop() == null) != 0) return 9;
  if (assertTrue(r1.tryPush(101)) != 0) return 10;
  if (assertTrue(r1.isFull()) != 0) return 11;
  if (assertEqual(r1.len(), 1 as isize) != 0) return 12;
  if (assertFalse(r1.tryPush(102)) != 0) return 13;
  if (assertEqual(r1.tryPop() ?? -1, 101) != 0) return 14;
  if (assertTrue(r1.isEmpty()) != 0) return 15;
  if (assertTrue(r1.tryPop() == null) != 0) return 16;

  // Wraparound & FIFO order on capacity-4 ring (requested 3 -> rounded to 4).
  let ring: SpscRing<i32> = new SpscRing<i32>(3);
  if (assertEqual(ring.capacity(), 4 as isize) != 0) return 17;

  // Fill completely to 4.
  for (let i = 0; i < 4; i += 1) {
    if (assertTrue(ring.tryPush(i * 10)) != 0) return 18;
  }
  if (assertTrue(ring.isFull()) != 0) return 19;
  if (assertEqual(ring.len(), 4 as isize) != 0) return 20;
  if (assertFalse(ring.tryPush(999)) != 0) return 21;

  // Pop 2, push 2 to wrap across slot boundary.
  if (assertEqual(ring.tryPop() ?? -1, 0) != 0) return 22;
  if (assertEqual(ring.tryPop() ?? -1, 10) != 0) return 23;
  if (assertEqual(ring.len(), 2 as isize) != 0) return 24;
  if (assertTrue(ring.tryPush(40)) != 0) return 25;
  if (assertTrue(ring.tryPush(50)) != 0) return 26;
  if (assertTrue(ring.isFull()) != 0) return 27;

  // Drain remaining 4 in strict FIFO order.
  if (assertEqual(ring.tryPop() ?? -1, 20) != 0) return 28;
  if (assertEqual(ring.tryPop() ?? -1, 30) != 0) return 29;
  if (assertEqual(ring.tryPop() ?? -1, 40) != 0) return 30;
  if (assertEqual(ring.tryPop() ?? -1, 50) != 0) return 31;
  if (assertTrue(ring.isEmpty()) != 0) return 32;
  if (assertTrue(ring.tryPop() == null) != 0) return 33;

  // Sustained multi-wraparound stress in @effects(no_block) helper.
  for (let k = 0; k < 200; k += 1) {
    if (assertEqual(spscPushPopStep(ring, k + 1000), k + 1000) != 0) return 34;
  }
  if (assertTrue(ring.isEmpty()) != 0) return 35;
  return 0;
}

function recvStatusTag(s: RecvStatus<i32>): i32 {
  switch (s) {
    Ok(_) => { return 1; }
    Empty => { return 2; }
    Closed => { return 3; }
  }
  return 0;
}

function recvStatusValue(s: RecvStatus<i32>): i32 {
  switch (s) {
    Ok(v) => { return v; }
    Empty => { return -1; }
    Closed => { return -2; }
  }
  return -3;
}

export function test_channel_status_and_receive(): i32 {
  arenaInit(16);
  let ch: Channel<i32> = new Channel<i32>();

  // Empty & open -> RecvStatus.Empty
  if (assertEqual(recvStatusTag(ch.tryReceiveStatus()), 2) != 0) return 1;

  // Send 0 (falsy value) and 42 -> verify Ok(0) and Ok(42)
  if (assertTrue(ch.send(0)) != 0) return 2;
  if (assertTrue(ch.send(42)) != 0) return 3;
  if (assertTrue(ch.send(99)) != 0) return 4;

  let s0 = ch.tryReceiveStatus();
  if (assertEqual(recvStatusTag(s0), 1) != 0) return 5;
  if (assertEqual(recvStatusValue(s0), 0) != 0) return 6;

  // Blocking receive returns immediately when value is already buffered.
  let s1 = ch.receive();
  if (assertEqual(recvStatusTag(s1), 1) != 0) return 7;
  if (assertEqual(recvStatusValue(s1), 42) != 0) return 8;

  // Close with one item still buffered: item must be delivered before Closed.
  ch.close();
  if (assertFalse(ch.send(100)) != 0) return 9;

  let s2 = ch.receive();
  if (assertEqual(recvStatusTag(s2), 1) != 0) return 10;
  if (assertEqual(recvStatusValue(s2), 99) != 0) return 11;

  // Now drained & closed -> both tryReceiveStatus and receive return Closed immediately.
  if (assertEqual(recvStatusTag(ch.tryReceiveStatus()), 3) != 0) return 12;
  if (assertEqual(recvStatusTag(ch.receive()), 3) != 0) return 13;
  if (assertTrue(ch.isFinished()) != 0) return 14;
  return 0;
}

class ChanConsumer {
  ch: Channel<i32>;
  exec: Executor;
  taskId: u32;
  received: Vector<i32>;
  polls: i32;
  sawClosed: bool;
  targetCount: isize;

  constructor(ch: Channel<i32>, exec: Executor, targetCount: isize) {
    this.ch = ch;
    this.exec = exec;
    this.taskId = 0;
    this.received = new Vector<i32>(8);
    this.polls = 0;
    this.sawClosed = false;
    this.targetCount = targetCount;
  }
}

function pollChanConsumer(ctx: usize): bool {
  unsafe {
    let c = ctx as ChanConsumer;
    c.polls += 1;
    let w: Waker = c.exec.waker(c.taskId);
    while (true) {
      let st = c.ch.pollReceive(w);
      switch (st) {
        Ok(v) => {
          c.received.push(v);
          if (c.targetCount > 0 && c.received.len >= c.targetCount) {
            return true;
          }
        }
        Empty => {
          return false;
        }
        Closed => {
          c.sawClosed = true;
          return true;
        }
      }
    }
    return false;
  }
}

export function test_channel_executor_wake_on_send_and_close(): i32 {
  arenaInit(16);
  let exec = new Executor();
  let ch: Channel<i32> = new Channel<i32>();

  // Test wake-on-send across multiple parked polls.
  let c1 = new ChanConsumer(ch, exec, 3);
  let id1 = exec.spawnParked(pollChanConsumer, c1 as usize);
  c1.taskId = id1;

  // Initial poll parks consumer without spinning.
  if (assertEqual(exec.runUntilIdle(), 1 as isize) != 0) return 1;
  if (assertEqual(c1.polls, 1) != 0) return 2;
  if (assertFalse(exec.isDone(id1)) != 0) return 3;

  // Duplicate waker registration is safe and coalesces.
  ch.registerReceiverWaker(exec.waker(id1));

  // Sending 10 wakes consumer -> consumes 10, sees Empty, re-parks.
  if (assertTrue(ch.send(10)) != 0) return 4;
  if (assertEqual(exec.runUntilIdle(), 1 as isize) != 0) return 5;
  if (assertEqual(c1.received.len, 1 as isize) != 0) return 6;
  if (assertEqual(c1.received.get(0), 10) != 0) return 7;
  if (assertFalse(exec.isDone(id1)) != 0) return 8;

  // Sending 20 and 30 back-to-back completes consumer on wake.
  if (assertTrue(ch.send(20)) != 0) return 9;
  if (assertTrue(ch.send(30)) != 0) return 10;
  exec.runUntilIdle();
  if (assertTrue(exec.isDone(id1)) != 0) return 11;
  if (assertEqual(c1.received.len, 3 as isize) != 0) return 12;
  if (assertEqual(c1.received.get(1), 20) != 0) return 13;
  if (assertEqual(c1.received.get(2), 30) != 0) return 14;
  if (assertFalse(c1.sawClosed) != 0) return 15;

  // Test wake-on-close with two parked consumers.
  let c2 = new ChanConsumer(ch, exec, 0);
  let c3 = new ChanConsumer(ch, exec, 0);
  let id2 = exec.spawnParked(pollChanConsumer, c2 as usize);
  let id3 = exec.spawnParked(pollChanConsumer, c3 as usize);
  c2.taskId = id2;
  c3.taskId = id3;

  // Both park on initial poll.
  if (assertEqual(exec.runUntilIdle(), 2 as isize) != 0) return 16;
  if (assertFalse(exec.isDone(id2)) != 0) return 17;
  if (assertFalse(exec.isDone(id3)) != 0) return 18;

  // Registering a stale/done waker before sending must not swallow a wake for c2.
  ch.registerReceiverWaker(exec.waker(id1));

  // close() wakes BOTH c2 and c3 and both observe RecvStatus.Closed.
  ch.close();
  if (assertEqual(exec.runUntilIdle(), 2 as isize) != 0) return 19;
  if (assertTrue(exec.isDone(id2)) != 0) return 20;
  if (assertTrue(exec.isDone(id3)) != 0) return 21;
  if (assertTrue(c2.sawClosed) != 0) return 22;
  if (assertTrue(c3.sawClosed) != 0) return 23;

  // Test stale-waker skipping on send() when channel is still open.
  let ch2: Channel<i32> = new Channel<i32>();
  let doneTask = new ChanConsumer(ch2, exec, 1);
  let doneId = exec.spawnParked(pollChanConsumer, doneTask as usize);
  doneTask.taskId = doneId;
  ch2.send(7);
  exec.runUntilIdle();
  if (assertTrue(exec.isDone(doneId)) != 0) return 24;

  let liveTask = new ChanConsumer(ch2, exec, 1);
  let liveId = exec.spawnParked(pollChanConsumer, liveTask as usize);
  liveTask.taskId = liveId;
  exec.runUntilIdle();
  if (assertFalse(exec.isDone(liveId)) != 0) return 25;

  // Even after closing? No, send on open ch2 wakes liveTask!
  ch2.send(55);
  exec.runUntilIdle();
  if (assertTrue(exec.isDone(liveId)) != 0) return 26;
  if (assertEqual(liveTask.received.get(0), 55) != 0) return 27;
  return 0;
}
