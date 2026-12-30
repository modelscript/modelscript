// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 5 tests: Atomic memory orders, Chase-Lev WorkStealingDeque,
// futex-parked WorkStealingPool, and AMP shared-SRAM AmpMailbox.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import {
  Atomic,
  MemoryOrder,
  WorkStealingDeque,
  WorkStealingPool,
  syncScope,
} from "@modelscript/std/sync";
import { AmpMailbox } from "@modelscript/std/sys";

export function test_atomic_memory_orders(): i32 {
  arenaInit(16);
  let a = new Atomic<i32>(10);
  if (a.loadOrder(MemoryOrder.SeqCst) != 10) return 1;
  if (a.loadAcquire() != 10) return 2;
  if (a.loadRelaxed() != 10) return 3;

  a.storeRelaxed(20);
  if (a.loadRelaxed() != 20) return 4;

  a.storeRelease(30);
  if (a.loadAcquire() != 30) return 5;

  a.storeOrder(40, MemoryOrder.SeqCst);
  if (a.loadOrder(MemoryOrder.Acquire) != 40) return 6;

  let prevAdd = a.fetchAddOrder(7, MemoryOrder.AcqRel);
  if (prevAdd != 40) return 7;
  if (a.loadAcquire() != 47) return 8;

  let prevSub = a.fetchSubOrder(5, MemoryOrder.Release);
  if (prevSub != 47) return 9;
  if (a.loadOrder(MemoryOrder.SeqCst) != 42) return 10;

  if (a.compareExchangeOrder(99, 100, MemoryOrder.AcqRel)) return 11;
  if (!a.compareExchangeOrder(42, 100, MemoryOrder.AcqRel)) return 12;
  if (a.load() != 100) return 13;

  // Verify i64 atomic memory orders as well
  let b = new Atomic<i64>(1000 as i64);
  b.storeRelease(2000 as i64);
  if (b.loadAcquire() != (2000 as i64)) return 14;
  if (b.fetchAddOrder(500 as i64, MemoryOrder.AcqRel) != (2000 as i64)) return 15;
  if (b.fetchSubOrder(250 as i64, MemoryOrder.Relaxed) != (2500 as i64)) return 16;
  if (!b.compareExchangeOrder(2250 as i64, 3000 as i64, MemoryOrder.SeqCst)) return 17;
  if (b.loadRelaxed() != (3000 as i64)) return 18;
  return 0;
}

export function test_chase_lev_deque_lifo_and_steal(): i32 {
  arenaInit(16);
  let dq = new WorkStealingDeque<i32>(8);
  if (!dq.isEmpty()) return 1;
  if (dq.len() != (0 as i64)) return 2;
  if (dq.popBottom() != null) return 3;
  if (dq.stealTop() != null) return 4;

  // Push 8 elements (0..7) — fills capacity
  let i: i32 = 0;
  while (i < 8) {
    if (!dq.pushBottom(i)) return 10 + i;
    i += 1;
  }
  if (dq.pushBottom(99)) return 20;
  if (dq.len() != (8 as i64)) return 21;
  if (dq.isEmpty()) return 22;

  // Owner pops LIFO from bottom: 7, 6, 5
  let p1 = dq.popBottom();
  let p2 = dq.popBottom();
  let p3 = dq.popBottom();
  if (p1 == null || p1 != 7) return 23;
  if (p2 == null || p2 != 6) return 24;
  if (p3 == null || p3 != 5) return 25;
  if (dq.len() != (5 as i64)) return 26;

  // Stealer steals FIFO from top: 0, 1, 2
  let s1 = dq.stealTop();
  let s2 = dq.stealTop();
  let s3 = dq.stealTop();
  if (s1 == null || s1 != 0) return 27;
  if (s2 == null || s2 != 1) return 28;
  if (s3 == null || s3 != 2) return 29;
  if (dq.len() != (2 as i64)) return 30;

  // Remaining: [3, 4] -> steal 3, pop 4
  let s4 = dq.stealTop();
  let p4 = dq.popBottom();
  if (s4 == null || s4 != 3) return 31;
  if (p4 == null || p4 != 4) return 32;
  if (!dq.isEmpty()) return 33;
  if (dq.popBottom() != null) return 34;
  if (dq.stealTop() != null) return 35;

  // Wrap-around push/pop after draining
  let k: i32 = 100;
  while (k < 108) {
    if (!dq.pushBottom(k)) return 40;
    k += 1;
  }
  let sWrap = dq.stealTop();
  let pWrap = dq.popBottom();
  if (sWrap == null || sWrap != 100) return 41;
  if (pWrap == null || pWrap != 107) return 42;
  return 0;
}

export function test_work_stealing_pool_parallel(): i32 {
  arenaInit(16);
  let sum = new Atomic<i64>(0 as i64);
  let pool = new WorkStealingPool(4, 32);

  let i: i32 = 1;
  while (i <= 64) {
    let val: i64 = i as i64;
    pool.submitClosure(() => {
      sum.fetchAddOrder(val, MemoryOrder.AcqRel);
    });
    i += 1;
  }

  pool.waitIdle();
  let completed = pool.completedCount();
  let total = sum.loadAcquire();
  let _steals = pool.stealCount();
  pool.close();

  // sum_{i=1}^{64} i = 64 * 65 / 2 = 2080
  if (total != (2080 as i64)) return 1;
  if (completed != (64 as i64)) return 2;
  return 0;
}

export function test_amp_shared_sram_mailbox(): i32 {
  arenaInit(16);
  let bytes = AmpMailbox<i32>.requiredBytes(16);
  let base: usize = 0;
  unsafe {
    base = alloc(bytes) as usize;
  }
  let tx = new AmpMailbox<i32>(base, 16, true);
  let rx = new AmpMailbox<i32>(base, 16, false);

  if (tx.capacity() != 16) return 1;
  if (tx.pendingCount() != 0) return 2;
  if (rx.tryRecv() != null) return 3;

  // Fill to capacity and check overflow rejection
  let i: i32 = 0;
  while (i < 16) {
    if (!tx.trySend(i * 10 + 1)) return 10 + i;
    i += 1;
  }
  if (tx.trySend(999)) return 26;
  if (tx.pendingCount() != 16) return 27;
  tx.ringDoorbell();

  let j: i32 = 0;
  while (j < 16) {
    let m = rx.tryRecv();
    if (m == null || m != j * 10 + 1) return 30 + j;
    j += 1;
  }
  if (rx.pendingCount() != 0) return 46;
  if (rx.tryRecv() != null) return 47;

  // Wrap-around across 32 messages
  let k: i32 = 0;
  while (k < 32) {
    if (!tx.trySend(1000 + k)) return 50;
    if (tx.pendingCount() != 1) return 51;
    let m = rx.tryRecv();
    if (m == null || m != 1000 + k) return 52;
    k += 1;
  }
  if (rx.pendingCount() != 0) return 53;

  // Cross-thread producer/consumer using waitRecv + ringDoorbell
  let gotSum = new Atomic<i32>(0);
  syncScope<i32>((s) => {
    s.spawn(() => {
      let c: i32 = 0;
      let acc: i32 = 0;
      while (c < 16) {
        let v = rx.waitRecv();
        acc += v;
        c += 1;
      }
      gotSum.storeRelease(acc);
    });
    let p: i32 = 1;
    while (p <= 16) {
      while (!tx.trySend(p)) {
        threadYield();
      }
      tx.ringDoorbell();
      p += 1;
    }
    return 0;
  });

  // sum_{p=1}^{16} p = 136
  if (gotSum.loadAcquire() != 136) return 60;
  return 0;
}
