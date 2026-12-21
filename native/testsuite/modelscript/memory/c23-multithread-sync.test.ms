// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Dual-target real multithreading verification (WASM node:worker_threads + C23 pthreads).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { Heap } from "@modelscript/std/mem/heap";
import { Atomic, Channel, Locked, RecvStatus, SpscRing } from "@modelscript/std/sync";

class WaitState {
  counter: Atomic<i32>;
  done: Atomic<i32>;
  badTid: Atomic<i32>;

  constructor() {
    this.counter = new Atomic<i32>(0);
    this.done = new Atomic<i32>(0);
    this.badTid = new Atomic<i32>(0);
  }
}

function waitWorker(arg: usize): void {
  unsafe {
    let st = arg as WaitState;
    if (threadId() <= 0) {
      st.badTid.fetchAdd(1);
    }
    for (let i = 0; i < 100; i += 1) {
      st.counter.fetchAdd(1);
    }
    let prev = st.done.fetchAdd(1);
    if (prev + 1 >= 2) {
      atomicNotify(st.done.cell, 1);
    }
  }
}

export function test_thread_spawn_atomic_wait_notify(): i32 {
  arenaInit(16);
  let st = new WaitState();
  let t1 = threadSpawn(waitWorker, 0, st);
  let t2 = threadSpawn(waitWorker, 0, st);
  if (t1 <= 0 || t2 <= 0) return 1;
  while (true) {
    let cur = st.done.load();
    if (cur >= 2) break;
    atomicWait32(st.done.cell, cur, -1);
  }
  if (st.badTid.load() != 0) return 2;
  if (st.counter.load() != 200) return 3;
  return 0;
}

function mutexWorker(arg: usize): void {
  unsafe {
    let lk = arg as Locked<i32>;
    for (let i = 0; i < 500; i += 1) {
      lk.mutex.lock();
      lk.value = lk.value + 1;
      lk.mutex.unlock();
    }
  }
}

export function test_thread_mutex_contention(): i32 {
  arenaInit(16);
  let lk = new Locked<i32>(0);
  let t1 = threadSpawn(mutexWorker, 0, lk);
  let t2 = threadSpawn(mutexWorker, 0, lk);
  if (t1 <= 0 || t2 <= 0) return 1;
  let spins = 0;
  while (true) {
    let v = lk.get();
    if (v >= 1000) break;
    threadYield();
    spins += 1;
    if (spins > 10000000) return 2;
  }
  return 0 if lk.get() == 1000 else 3;
}

function spscProducer(arg: usize): void {
  unsafe {
    let ring = arg as SpscRing<i32>;
    for (let i = 1; i <= 64; i += 1) {
      while (!ring.tryPush(i)) {
        threadYield();
      }
    }
  }
}

export function test_thread_spsc_ring(): i32 {
  arenaInit(16);
  let ring = new SpscRing<i32>(16);
  let t = threadSpawn(spscProducer, 0, ring);
  if (t <= 0) return 1;
  let sum = 0;
  let count = 0;
  while (count < 64) {
    let item = ring.tryPop();
    if (item != null) {
      sum += item;
      count += 1;
    } else {
      threadYield();
    }
  }
  return 0 if sum == 2080 else 2;
}

function channelProducer(arg: usize): void {
  unsafe {
    let ch = arg as Channel<i32>;
    for (let i = 1; i <= 32; i += 1) {
      ch.send(i);
    }
    ch.close();
  }
}

export function test_thread_channel_blocking(): i32 {
  arenaInit(16);
  let ch = new Channel<i32>();
  let t = threadSpawn(channelProducer, 0, ch);
  if (t <= 0) return 1;
  let sum = 0;
  let count = 0;
  let done = false;
  while (!done) {
    let res = ch.receive();
    switch (res) {
      Ok(v) => {
        sum += v;
        count += 1;
      }
      Closed => {
        done = true;
      }
      Empty => {}
    }
  }
  if (count != 32) return 2;
  return 0 if sum == 528 else 3;
}

class HeapStressState {
  done: Atomic<i32>;
  bad: Atomic<i32>;
  nextTag: Atomic<i32>;

  constructor() {
    this.done = new Atomic<i32>(0);
    this.bad = new Atomic<i32>(0);
    this.nextTag = new Atomic<i32>(1);
  }
}

function heapStressWorker(arg: usize): void {
  unsafe {
    let st = arg as HeapStressState;
    let tag = st.nextTag.fetchAdd(1);
    let ptrs = alloc((64 as usize) * (sizeof(usize) as usize)) as usize*;
    let sizes = alloc(64 * 4) as i32*;
    for (let i = 0; i < 64; i += 1) {
      let sz = 24 + ((i * 37 + tag * 13) % 233);
      sizes[i] = sz;
      let p = Heap.allocate(sz as usize);
      if (p == 0) {
        st.bad.fetchAdd(1);
        ptrs[i] = 0;
        continue;
      }
      ptrs[i] = p;
      let b = p as u8*;
      for (let j = 0; j < sz; j += 1) {
        b[j] = ((tag * 97 + i * 13 + j * 7) & 255) as u8;
      }
    }
    for (let i = 0; i < 64; i += 1) {
      let p = ptrs[i];
      if (p == 0) continue;
      let sz = sizes[i];
      let b = p as u8*;
      for (let j = 0; j < sz; j += 1) {
        let exp = ((tag * 97 + i * 13 + j * 7) & 255) as u8;
        if (b[j] != exp) {
          st.bad.fetchAdd(1);
          break;
        }
      }
      Heap.deallocate(p);
    }
    let prev = st.done.fetchAdd(1);
    if (prev + 1 >= 2) {
      atomicNotify(st.done.cell, 1);
    }
  }
}

export function test_thread_concurrent_tlsf_heap(): i32 {
  arenaInit(16);
  let hdrSize = (sizeof(usize) as usize) * 2;
  let probe = Heap.allocate(32);
  if (probe == 0) return 1;
  Heap.deallocate(probe);
  unsafe {
    let hdrPtr = (probe - hdrSize + (sizeof(usize) as usize)) as usize*;
    let beforeHdr = hdrPtr[0];
    if ((beforeHdr & 1) == 0) return 2;

    let st = new HeapStressState();
    let t1 = threadSpawn(heapStressWorker, 0, st);
    let t2 = threadSpawn(heapStressWorker, 0, st);
    if (t1 <= 0 || t2 <= 0) return 3;
    while (true) {
      let cur = st.done.load();
      if (cur >= 2) break;
      atomicWait32(st.done.cell, cur, -1);
    }
    if (st.bad.load() != 0) return 4;
    let afterHdr = hdrPtr[0];
    if (afterHdr != beforeHdr) return 5;
    let fullSize = beforeHdr & ~(7 as usize);
    let check = Heap.allocate(fullSize);
    if (check != probe) return 6;
    Heap.deallocate(check);
    return 0;
  }
}

function joinAddWorker(arg: usize): void {
  unsafe {
    let counter = arg as Atomic<i32>;
    counter.fetchAdd(100);
  }
}

export function test_thread_join_deterministic(): i32 {
  arenaInit(16);
  let counter = new Atomic<i32>(0);
  let t1 = threadSpawn(joinAddWorker, 0, counter);
  let t2 = threadSpawn(joinAddWorker, 0, counter);
  if (t1 <= 0 || t2 <= 0) return 1;
  if (threadJoin(t1) != 0) return 2;
  if (threadJoin(t2) != 0) return 3;
  if (threadJoin(t1) != -1) return 4;
  if (counter.load() != 200) return 5;
  return 0;
}
