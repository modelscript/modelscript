// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 2A tests: structured syncScope/syncJoin, deadlock-free syncWhen2,
// deterministic parFor/parReduce/parMap, and closure-based TaskPool/Thread.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import {
  Atomic,
  Locked,
  TaskPool,
  Thread,
  parFor,
  parMap,
  parReduce,
  syncJoin,
  syncScope,
  syncWhen2,
} from "@modelscript/std/sync";

class Account {
  balance: i32;

  constructor(balance: i32) {
    this.balance = balance;
  }
}

class TransferState {
  a: Locked<Account>;
  b: Locked<Account>;

  constructor(a: Locked<Account>, b: Locked<Account>) {
    this.a = a;
    this.b = b;
  }
}

function transferABWorker(arg: usize): void {
  unsafe {
    let st = arg as TransferState;
    for (let i = 0; i < 200; i += 1) {
      syncWhen2<Account, Account, i32>(st.a, st.b, (x: Account, y: Account): i32 => {
        x.balance -= 1;
        y.balance += 1;
        return 0;
      });
    }
  }
}

function transferBAWorker(arg: usize): void {
  unsafe {
    let st = arg as TransferState;
    for (let i = 0; i < 200; i += 1) {
      syncWhen2<Account, Account, i32>(st.b, st.a, (x: Account, y: Account): i32 => {
        x.balance -= 1;
        y.balance += 1;
        return 0;
      });
    }
  }
}

export function test_sync_scope_and_join(): i32 {
  arenaInit(16);
  let total = new Atomic<i32>(0);
  let res = syncScope<i32>((s) => {
    let tok = s.token();
    if (tok.isCancelled()) return -1;
    let i = 0;
    while (i < 4) {
      s.spawn(() => {
        total.fetchAdd(10);
      });
      i += 1;
    }
    let h = s.spawnValue<i32>(() => 42);
    return h.join();
  });
  if (res != 42) return 1;
  if (total.load() != 40) return 2;

  let pair = syncJoin<i32, i32>(
    () => 12 + 30,
    () => 7 * 9,
  );
  if (pair.first != 42) return 3;
  if (pair.second != 63) return 4;
  return 0;
}

export function test_sync_when2_deadlock_free(): i32 {
  arenaInit(16);
  let a = new Locked<Account>(new Account(1000));
  let b = new Locked<Account>(new Account(1000));
  let st = new TransferState(a, b);
  let t1 = threadSpawn(transferABWorker, 0, st);
  let t2 = threadSpawn(transferBAWorker, 0, st);
  if (t1 <= 0 || t2 <= 0) return 1;
  if (threadJoin(t1) != 0) return 2;
  if (threadJoin(t2) != 0) return 3;
  let sum = a.get().balance + b.get().balance;
  if (sum != 2000) return 4;
  return 0;
}

export function test_par_for_disjoint_write(): i32 {
  arenaInit(16);
  unsafe {
    let buf = alloc(256 * 4) as i32*;
    for (let i = 0; i < 256; i += 1) {
      buf[i] = 0;
    }
    parFor(0, 256, (idx: isize): void => {
      unsafe {
        buf[idx] = (idx as i32) * 3 + 1;
      }
    }, 4);
    for (let i = 0; i < 256; i += 1) {
      if (buf[i] != i * 3 + 1) return 1;
    }
  }
  return 0;
}

export function test_par_reduce_deterministic(): i32 {
  arenaInit(16);
  let sum1 = parReduce<i64>(
    1,
    1001,
    0 as i64,
    (i: isize): i64 => i as i64,
    (a: i64, b: i64): i64 => a + b,
    4,
  );
  if (sum1 != (500500 as i64)) return 1;

  let fSeq = parReduce<f64>(
    1,
    257,
    0.0,
    (i: isize): f64 => 1.0 / (i as f64),
    (a: f64, b: f64): f64 => a + b,
    1,
  );
  let fPar1 = parReduce<f64>(
    1,
    257,
    0.0,
    (i: isize): f64 => 1.0 / (i as f64),
    (a: f64, b: f64): f64 => a + b,
    4,
  );
  let fPar2 = parReduce<f64>(
    1,
    257,
    0.0,
    (i: isize): f64 => 1.0 / (i as f64),
    (a: f64, b: f64): f64 => a + b,
    4,
  );
  // Parallel deterministic tree reduction must be bit-for-bit repeatable across runs
  // and agree closely with the sequential fold.
  if (fPar1 != fPar2) return 2;
  let diff = fPar1 - fSeq;
  if (diff < 0.0) diff = -diff;
  if (diff > 1e-12) return 3;
  return 0;
}

export function test_par_map_vector(): i32 {
  arenaInit(16);
  let vec = parMap<i32>(0, 64, (i: isize): i32 => (i as i32) * (i as i32), 4);
  if (vec.len != 64) return 1;
  for (let i = 0; i < 64; i += 1) {
    if (vec.get(i) != i * i) return 2;
  }
  return 0;
}

export function test_task_pool_closures(): i32 {
  arenaInit(16);
  let acc = new Atomic<i32>(0);
  let th = Thread.spawnClosure(() => {
    acc.fetchAdd(100);
  });
  if (th.id() <= 0) return 1;
  if (th.join() != 0) return 2;

  let pool = new TaskPool(4);
  let _ = pool.startWorkers();
  let i = 0;
  while (i < 16) {
    if (!pool.submitClosure(() => {
      acc.fetchAdd(5);
    })) return 3;
    i += 1;
  }
  pool.joinWorkers();
  if (acc.load() != 180) return 4;
  return 0;
}
