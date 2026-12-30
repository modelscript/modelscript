// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 1 Sync 2.0 tests: 3-state Mutex, writer-fair RwLock, sharded ConcurrentHashMap,
// bounded Channel + split Sender/Receiver RAII auto-close + recvAsync, Parker, and Future.blockOn/registerWaker.
import { arenaInit } from "@modelscript/std/mem/arena";
import {
  Atomic,
  Channel,
  ConcurrentHashMap,
  Future,
  Locked,
  Mutex,
  MutexGuard,
  Parker,
  Promise,
  RecvStatus,
  RwLock,
  Sender,
  TaskContext,
} from "@modelscript/std/sync";

struct IntKey {
  v: i32;

  hash(): u64 {
    return (this.v as u64) * (2654435761 as u64);
  }

  equals(other: IntKey): bool {
    return this.v == other.v;
  }
}

class MutexContendState {
  lk: Locked<i32>;

  constructor() {
    this.lk = new Locked<i32>(0);
  }
}

function mutexContendWorker(arg: usize): void {
  unsafe {
    let st = arg as MutexContendState;
    for (let i = 0; i < 400; i += 1) {
      let _g = new MutexGuard(st.lk.mutex);
      st.lk.value = st.lk.value + 1;
    }
  }
}

export function test_mutex_3state_contention(): i32 {
  arenaInit(16);
  let st = new MutexContendState();
  let t0 = threadSpawn(mutexContendWorker, 0, st);
  let t1 = threadSpawn(mutexContendWorker, 0, st);
  let t2 = threadSpawn(mutexContendWorker, 0, st);
  let t3 = threadSpawn(mutexContendWorker, 0, st);
  if (t0 <= 0 || t1 <= 0 || t2 <= 0 || t3 <= 0) return 1;
  if (threadJoin(t0) != 0) return 2;
  if (threadJoin(t1) != 0) return 3;
  if (threadJoin(t2) != 0) return 4;
  if (threadJoin(t3) != 0) return 5;
  if (st.lk.get() != 1600) return 6;
  return 0;
}

class RwFairState {
  rw: RwLock;
  value: i32;
  badRead: Atomic<i32>;

  constructor() {
    this.rw = new RwLock();
    this.value = 0;
    this.badRead = new Atomic<i32>(0);
  }
}

function rwWriterWorker(arg: usize): void {
  unsafe {
    let st = arg as RwFairState;
    for (let i = 0; i < 100; i += 1) {
      st.rw.lockWrite();
      st.value = st.value + 1;
      st.rw.unlockWrite();
    }
  }
}

function rwReaderWorker(arg: usize): void {
  unsafe {
    let st = arg as RwFairState;
    let last = 0;
    for (let i = 0; i < 200; i += 1) {
      st.rw.lockRead();
      let cur = st.value;
      st.rw.unlockRead();
      if (cur < last) st.badRead.fetchAdd(1);
      last = cur;
    }
  }
}

export function test_rwlock_writer_fair(): i32 {
  arenaInit(16);
  let st = new RwFairState();
  let tw0 = threadSpawn(rwWriterWorker, 0, st);
  let tr0 = threadSpawn(rwReaderWorker, 0, st);
  let tw1 = threadSpawn(rwWriterWorker, 0, st);
  let tr1 = threadSpawn(rwReaderWorker, 0, st);
  if (tw0 <= 0 || tr0 <= 0 || tw1 <= 0 || tr1 <= 0) return 1;
  if (threadJoin(tw0) != 0) return 2;
  if (threadJoin(tr0) != 0) return 3;
  if (threadJoin(tw1) != 0) return 4;
  if (threadJoin(tr1) != 0) return 5;
  if (st.badRead.load() != 0) return 6;
  if (st.value != 200) return 7;
  return 0;
}

class ShardMapState {
  map: ConcurrentHashMap<IntKey, i32>;
  nextWorker: Atomic<i32>;

  constructor() {
    this.map = new ConcurrentHashMap<IntKey, i32>(64, 16);
    this.nextWorker = new Atomic<i32>(0);
  }
}

function shardMapWorker(arg: usize): void {
  unsafe {
    let st = arg as ShardMapState;
    let wid = st.nextWorker.fetchAdd(1);
    for (let i = 0; i < 32; i += 1) {
      let k = IntKey { v: wid * 100 + i };
      st.map.set(k, i + 1);
    }
  }
}

export function test_sharded_concurrent_hashmap(): i32 {
  arenaInit(16);
  let st = new ShardMapState();
  if (st.map.shardCount() != 16) return 1;
  let t0 = threadSpawn(shardMapWorker, 0, st);
  let t1 = threadSpawn(shardMapWorker, 0, st);
  let t2 = threadSpawn(shardMapWorker, 0, st);
  let t3 = threadSpawn(shardMapWorker, 0, st);
  if (t0 <= 0 || t1 <= 0 || t2 <= 0 || t3 <= 0) return 2;
  if (threadJoin(t0) != 0) return 3;
  if (threadJoin(t1) != 0) return 4;
  if (threadJoin(t2) != 0) return 5;
  if (threadJoin(t3) != 0) return 6;
  if (st.map.len() != 128) return 7;
  let got = st.map.get(IntKey { v: 205 });
  if (got == null || got != 6) return 8;
  if (!st.map.remove(IntKey { v: 205 })) return 9;
  if (st.map.len() != 127) return 10;
  return 0;
}

class BoundedChanState {
  ch: Channel<i32>;
  sum: Atomic<i32>;

  constructor(cap: isize) {
    this.ch = Channel<i32>.bounded(cap);
    this.sum = new Atomic<i32>(0);
  }
}

function boundedProducer(arg: usize): void {
  unsafe {
    let st = arg as BoundedChanState;
    let tx = st.ch.sender();
    for (let i = 1; i <= 40; i += 1) {
      let _ = tx.send(i);
    }
    tx.close();
  }
}

export function test_bounded_channel_and_split(): i32 {
  arenaInit(16);
  let probe = Channel<i32>.bounded(2);
  if (probe.capacity() != 2) return 1;
  if (!probe.trySend(10)) return 2;
  if (!probe.trySend(20)) return 3;
  if (probe.trySend(30)) return 4; // full

  {
    let tx = probe.sender();
    let tx2 = tx.clone();
    tx.close();
    if (probe.isClosed()) return 5;
    tx2.close();
  }
  if (!probe.isClosed()) return 6;

  let st = new BoundedChanState(4);
  let t = threadSpawn(boundedProducer, 0, st);
  if (t <= 0) return 7;
  let rx = st.ch.receiver();
  let total = 0;
  let count = 0;
  while (true) {
    let msg = rx.receive();
    switch (msg) {
      Ok(v) => {
        total += v;
        count += 1;
      }
      Closed => {
        break;
      }
      Empty => {}
    }
  }
  if (threadJoin(t) != 0) return 8;
  if (count != 40) return 9;
  if (total != 820) return 10;
  return 0;
}

async function recvOneAsync(ch: Channel<i32>): i32 {
  let v = await ch.recvAsync();
  if (v != null) {
    return v!;
  }
  return -1;
}

export function test_channel_recv_async(): i32 {
  arenaInit(16);
  let ch = new Channel<i32>(4);
  let _ = ch.send(77);
  let fut = recvOneAsync(ch);
  let v = fut.blockOn();
  if (v != 77) return 1;
  ch.close();
  let fut2 = recvOneAsync(ch);
  let v2 = fut2.blockOn();
  if (v2 != -1) return 2;
  return 0;
}

class ParkerState {
  parker: Parker;
  ready: Atomic<i32>;

  constructor() {
    this.parker = new Parker();
    this.ready = new Atomic<i32>(0);
  }
}

function unparkWorker(arg: usize): void {
  unsafe {
    let st = arg as ParkerState;
    for (let i = 0; i < 64; i += 1) {
      threadYield();
    }
    st.ready.store(1);
    st.parker.unpark();
  }
}

export function test_parker_and_future_block_on(): i32 {
  arenaInit(16);
  // Unpark before park must not block.
  let p0 = new Parker();
  p0.unpark();
  p0.park();

  // Cross-thread park / unpark.
  let st = new ParkerState();
  let t = threadSpawn(unparkWorker, 0, st);
  if (t <= 0) return 1;
  while (st.ready.load() == 0) {
    st.parker.park();
  }
  if (threadJoin(t) != 0) return 2;

  // Future.registerWaker + blockOn.
  let p = new Promise<i32>();
  let fut = p.future();
  let wp = new Parker();
  let cx = TaskContext.fromParker(wp);
  fut.registerWaker(cx);
  p.resolve(123);
  wp.park();
  if (fut.blockOn() != 123) return 3;
  return 0;
}
