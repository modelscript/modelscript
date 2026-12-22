// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 18 verification: LinkedList, MultiMap, stableSortSlice, stableSortSliceBy,
// partitionSlice, dedupVector, Future/Promise/Cancellation, TaskPool, ConcurrentHashMap.
import {
  LinkedList,
  MultiMap,
  Vector,
  dedupVector,
  partitionSlice,
  stableSortSlice,
  stableSortSliceBy,
} from "@modelscript/std/coll";
import { arenaInit } from "@modelscript/std/mem";
import {
  CancellationSource,
  CancellationToken,
  ConcurrentHashMap,
  Future,
  FutureState,
  Promise,
  TaskPool,
} from "@modelscript/std/sync";
import { String } from "@modelscript/std/text";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

struct Pair {
  key: i32;
  ord: i32;
}

class PoolCounter {
  sum: i32;
  count: i32;
  reentrantSubmitted: bool;
  pool: TaskPool?;

  constructor() {
    this.sum = 0;
    this.count = 0;
    this.reentrantSubmitted = false;
    this.pool = null;
  }
}

function addTask(ctx: usize): void {
  let c: PoolCounter;
  unsafe { c = ctx as PoolCounter; }
  c.sum += 10;
  c.count += 1;
}

function addOneTask(ctx: usize): void {
  let c: PoolCounter;
  unsafe { c = ctx as PoolCounter; }
  c.sum += 1;
  c.count += 1;
}

function reentrantTask(ctx: usize): void {
  let c: PoolCounter;
  unsafe { c = ctx as PoolCounter; }
  c.count += 1;
  if (!c.reentrantSubmitted) {
    c.reentrantSubmitted = true;
    let p = c.pool;
    if (p != null) {
      p.submit(addOneTask, ctx);
    }
  }
}

export function test_linked_list(): i32 {
  arenaInit(16);
  let list = new LinkedList<i32>();
  if (assertTrue(list.isEmpty()) != 0) return 1;
  if (assertEqual(list.len(), 0 as isize) != 0) return 2;
  if (assertTrue(list.front() == null) != 0) return 3;
  if (assertTrue(list.back() == null) != 0) return 4;
  if (assertTrue(list.popFront() == null) != 0) return 5;
  if (assertTrue(list.popBack() == null) != 0) return 6;

  // Single-element push/pop both ends
  list.pushFront(10);
  if (assertFalse(list.isEmpty()) != 0) return 7;
  if (assertEqual(list.len(), 1 as isize) != 0) return 8;
  if (assertEqual(list.front() ?? -1, 10) != 0) return 9;
  if (assertEqual(list.back() ?? -1, 10) != 0) return 10;
  if (assertEqual(list.popBack() ?? -1, 10) != 0) return 11;
  if (assertTrue(list.isEmpty()) != 0) return 12;
  if (assertTrue(list.front() == null) != 0) return 13;
  if (assertTrue(list.back() == null) != 0) return 14;

  // Mixed pushFront / pushBack across growth boundary (> 8 elements)
  list.pushBack(5);
  list.pushFront(4);
  list.pushBack(6);
  list.pushFront(3);
  list.pushBack(7);
  list.pushFront(2);
  list.pushBack(8);
  list.pushFront(1);
  list.pushBack(9);
  list.pushBack(10);
  list.pushFront(0);
  if (assertEqual(list.len(), 11 as isize) != 0) return 15;
  if (assertEqual(list.front() ?? -1, 0) != 0) return 16;
  if (assertEqual(list.back() ?? -1, 10) != 0) return 17;

  let vec = list.toVector();
  if (assertEqual(vec.len, 11 as isize) != 0) return 18;
  for (let i: isize = 0; i < 11; i += 1) {
    if (assertEqual(vec.get(i), i as i32) != 0) return 19 + (i as i32);
  }

  // Pop front and back and recycle slots
  if (assertEqual(list.popFront() ?? -1, 0) != 0) return 30;
  if (assertEqual(list.popBack() ?? -1, 10) != 0) return 31;
  if (assertEqual(list.front() ?? -1, 1) != 0) return 32;
  if (assertEqual(list.back() ?? -1, 9) != 0) return 33;
  if (assertEqual(list.len(), 9 as isize) != 0) return 34;

  list.pushFront(100);
  list.pushBack(200);
  if (assertEqual(list.front() ?? -1, 100) != 0) return 35;
  if (assertEqual(list.back() ?? -1, 200) != 0) return 36;
  if (assertEqual(list.len(), 11 as isize) != 0) return 37;

  // Clear and reuse
  list.clear();
  if (assertTrue(list.isEmpty()) != 0) return 38;
  if (assertEqual(list.len(), 0 as isize) != 0) return 39;
  if (assertEqual(list.toVector().len, 0 as isize) != 0) return 40;
  list.pushBack(42);
  if (assertEqual(list.front() ?? -1, 42) != 0) return 41;
  if (assertEqual(list.popFront() ?? -1, 42) != 0) return 42;

  // Ref type (String)
  let sl = new LinkedList<String>(4);
  sl.pushBack("world");
  sl.pushFront("hello");
  if (assertEqual(sl.len(), 2 as isize) != 0) return 43;
  let sv = sl.toVector();
  if (assertTrue(sv.get(0).equals("hello")) != 0) return 44;
  if (assertTrue(sv.get(1).equals("world")) != 0) return 45;
  return 0;
}

export function test_multi_map(): i32 {
  arenaInit(16);
  let mm = new MultiMap<String, i32>(4);
  if (assertEqual(mm.keyCount(), 0 as isize) != 0) return 1;
  if (assertEqual(mm.totalValues(), 0 as isize) != 0) return 2;
  if (assertFalse(mm.has("a")) != 0) return 3;
  if (assertTrue(mm.get("a") == null) != 0) return 4;
  if (assertFalse(mm.removeKey("a")) != 0) return 5;

  mm.add("a", 1);
  mm.add("a", 2);
  mm.add("a", 3);
  mm.add("b", 10);
  mm.add("c", 20);
  mm.add("c", 21);

  if (assertEqual(mm.keyCount(), 3 as isize) != 0) return 6;
  if (assertEqual(mm.totalValues(), 6 as isize) != 0) return 7;
  if (assertTrue(mm.has("a")) != 0) return 8;
  if (assertTrue(mm.has("b")) != 0) return 9;
  if (assertTrue(mm.has("c")) != 0) return 10;

  let av = mm.get("a");
  if (assertTrue(av != null) != 0) return 11;
  if (av != null) {
    if (assertEqual(av.len, 3 as isize) != 0) return 12;
    if (assertEqual(av.get(0), 1) != 0) return 13;
    if (assertEqual(av.get(1), 2) != 0) return 14;
    if (assertEqual(av.get(2), 3) != 0) return 15;
  }

  let ks = mm.keys();
  if (assertEqual(ks.len, 3 as isize) != 0) return 16;

  // Remove a key updates both keyCount and totalValues
  if (assertTrue(mm.removeKey("a")) != 0) return 17;
  if (assertFalse(mm.removeKey("a")) != 0) return 18;
  if (assertFalse(mm.has("a")) != 0) return 19;
  if (assertEqual(mm.keyCount(), 2 as isize) != 0) return 20;
  if (assertEqual(mm.totalValues(), 3 as isize) != 0) return 21;

  // Integer keys with growth
  let im = new MultiMap<i64, i32>(4);
  for (let i: i64 = 0; i < 12; i += 1) {
    im.add(i, (i as i32) * 2);
    im.add(i, (i as i32) * 2 + 1);
  }
  if (assertEqual(im.keyCount(), 12 as isize) != 0) return 22;
  if (assertEqual(im.totalValues(), 24 as isize) != 0) return 23;

  mm.clear();
  if (assertEqual(mm.keyCount(), 0 as isize) != 0) return 24;
  if (assertEqual(mm.totalValues(), 0 as isize) != 0) return 25;
  if (assertEqual(mm.keys().len, 0 as isize) != 0) return 26;
  return 0;
}

export function test_sort_helpers(): i32 {
  arenaInit(16);

  // stableSortSlice on empty, single, and unsorted values
  let empty = new Vector<i32>(8);
  stableSortSlice<i32>(empty.asSlice());
  if (assertEqual(empty.len, 0 as isize) != 0) return 1;

  let v = new Vector<i32>(16);
  v.push(5);
  v.push(1);
  v.push(4);
  v.push(2);
  v.push(2);
  v.push(8);
  v.push(0);
  v.push(3);
  v.push(1);
  v.push(9);
  v.push(7);
  v.push(6);
  stableSortSlice<i32>(v.asSlice());
  if (assertEqual(v.get(0), 0) != 0) return 2;
  if (assertEqual(v.get(1), 1) != 0) return 3;
  if (assertEqual(v.get(2), 1) != 0) return 4;
  if (assertEqual(v.get(3), 2) != 0) return 5;
  if (assertEqual(v.get(4), 2) != 0) return 6;
  if (assertEqual(v.get(11), 9) != 0) return 7;
  for (let i: isize = 1; i < v.len; i += 1) {
    if (assertTrue(v.get(i - 1) <= v.get(i)) != 0) return 8;
  }

  // stableSortSliceBy preserves relative order for equal keys
  let pairs = new Vector<Pair>(16);
  pairs.push(Pair { key: 2, ord: 0 });
  pairs.push(Pair { key: 1, ord: 1 });
  pairs.push(Pair { key: 2, ord: 2 });
  pairs.push(Pair { key: 3, ord: 3 });
  pairs.push(Pair { key: 1, ord: 4 });
  pairs.push(Pair { key: 2, ord: 5 });
  pairs.push(Pair { key: 1, ord: 6 });
  pairs.push(Pair { key: 3, ord: 7 });
  stableSortSliceBy<Pair>(pairs.asSlice(), (a: Pair, b: Pair): i32 => {
    if (a.key < b.key) return -1;
    if (a.key > b.key) return 1;
    return 0;
  });
  // key=1: ord 1, 4, 6
  if (assertEqual(pairs.get(0).key, 1) != 0 || assertEqual(pairs.get(0).ord, 1) != 0) return 9;
  if (assertEqual(pairs.get(1).key, 1) != 0 || assertEqual(pairs.get(1).ord, 4) != 0) return 10;
  if (assertEqual(pairs.get(2).key, 1) != 0 || assertEqual(pairs.get(2).ord, 6) != 0) return 11;
  // key=2: ord 0, 2, 5
  if (assertEqual(pairs.get(3).key, 2) != 0 || assertEqual(pairs.get(3).ord, 0) != 0) return 12;
  if (assertEqual(pairs.get(4).key, 2) != 0 || assertEqual(pairs.get(4).ord, 2) != 0) return 13;
  if (assertEqual(pairs.get(5).key, 2) != 0 || assertEqual(pairs.get(5).ord, 5) != 0) return 14;
  // key=3: ord 3, 7
  if (assertEqual(pairs.get(6).key, 3) != 0 || assertEqual(pairs.get(6).ord, 3) != 0) return 15;
  if (assertEqual(pairs.get(7).key, 3) != 0 || assertEqual(pairs.get(7).ord, 7) != 0) return 16;

  // partitionSlice splits evens before odds
  let pv = new Vector<i32>(16);
  pv.push(1);
  pv.push(2);
  pv.push(3);
  pv.push(4);
  pv.push(5);
  pv.push(6);
  pv.push(7);
  let split = partitionSlice<i32>(pv.asSlice(), (x: i32): bool => (x & 1) == 0);
  if (assertEqual(split, 3 as isize) != 0) return 17;
  for (let i: isize = 0; i < split; i += 1) {
    if (assertEqual(pv.get(i) & 1, 0) != 0) return 18;
  }
  for (let i: isize = split; i < pv.len; i += 1) {
    if (assertEqual(pv.get(i) & 1, 1) != 0) return 19;
  }

  // partitionSlice all-false and all-true
  if (assertEqual(partitionSlice<i32>(pv.asSlice(), (x: i32): bool => x > 100), 0 as isize) != 0) return 20;
  if (assertEqual(partitionSlice<i32>(pv.asSlice(), (x: i32): bool => x > 0), pv.len) != 0) return 21;

  // dedupVector removes consecutive duplicates only
  let dv = new Vector<i32>(16);
  dedupVector<i32>(dv);
  if (assertEqual(dv.len, 0 as isize) != 0) return 22;
  dv.push(1);
  dedupVector<i32>(dv);
  if (assertEqual(dv.len, 1 as isize) != 0) return 23;
  dv.push(1);
  dv.push(2);
  dv.push(2);
  dv.push(2);
  dv.push(3);
  dv.push(1);
  dv.push(1);
  dedupVector<i32>(dv);
  if (assertEqual(dv.len, 4 as isize) != 0) return 24;
  if (assertEqual(dv.get(0), 1) != 0) return 25;
  if (assertEqual(dv.get(1), 2) != 0) return 26;
  if (assertEqual(dv.get(2), 3) != 0) return 27;
  if (assertEqual(dv.get(3), 1) != 0) return 28;
  return 0;
}

export function test_future_promise_cancellation(): i32 {
  arenaInit(16);

  // CancellationSource & CancellationToken
  let src = new CancellationSource();
  let tok1: CancellationToken = src.token();
  let tok2: CancellationToken = src.token();
  if (assertFalse(src.isCancelled()) != 0) return 1;
  if (assertFalse(tok1.isCancelled()) != 0) return 2;
  if (assertFalse(tok2.isCancelled()) != 0) return 3;
  src.cancel();
  if (assertTrue(src.isCancelled()) != 0) return 4;
  if (assertTrue(tok1.isCancelled()) != 0) return 5;
  if (assertTrue(tok2.isCancelled()) != 0) return 6;

  // Promise / Future resolve lifecycle
  let p = new Promise<i32>();
  let f: Future<i32> = p.future();
  if (assertEqual(f.state() as i32, FutureState.Pending as i32) != 0) return 7;
  if (assertFalse(f.isReady()) != 0) return 8;
  if (assertFalse(f.isCancelled()) != 0) return 9;
  if (assertTrue(f.poll() == null) != 0) return 10;

  p.resolve(42);
  if (assertEqual(f.state() as i32, FutureState.Ready as i32) != 0) return 11;
  if (assertTrue(f.isReady()) != 0) return 12;
  if (assertFalse(f.isCancelled()) != 0) return 13;
  if (assertEqual(f.poll() ?? -1, 42) != 0) return 14;
  if (assertEqual(f.unwrap(), 42) != 0) return 15;

  // Subsequent resolve / cancel ignored once ready
  p.resolve(99);
  p.cancel();
  if (assertEqual(f.state() as i32, FutureState.Ready as i32) != 0) return 16;
  if (assertEqual(f.unwrap(), 42) != 0) return 17;

  // Promise / Future cancel lifecycle
  let pc = new Promise<i32>();
  let fc = pc.future();
  pc.cancel();
  if (assertEqual(fc.state() as i32, FutureState.Cancelled as i32) != 0) return 18;
  if (assertFalse(fc.isReady()) != 0) return 19;
  if (assertTrue(fc.isCancelled()) != 0) return 20;
  if (assertTrue(fc.poll() == null) != 0) return 21;
  // Resolve after cancel ignored
  pc.resolve(77);
  if (assertTrue(fc.isCancelled()) != 0) return 22;
  if (assertTrue(fc.poll() == null) != 0) return 23;

  // Reference type future
  let ps = new Promise<String>();
  let fs = ps.future();
  ps.resolve("ready");
  if (assertTrue(fs.unwrap().equals("ready")) != 0) return 24;
  return 0;
}

export function test_task_pool(): i32 {
  arenaInit(16);
  let pool = new TaskPool(4);
  if (assertEqual(pool.pending(), 0 as isize) != 0) return 1;
  if (assertEqual(pool.completed(), 0 as i64) != 0) return 2;
  if (assertFalse(pool.isShutdown()) != 0) return 3;
  if (assertFalse(pool.runNext()) != 0) return 4;

  let counter = new PoolCounter();
  counter.pool = pool;
  if (assertTrue(pool.submit(addTask, counter as usize)) != 0) return 5;
  if (assertTrue(pool.submit(addTask, counter as usize)) != 0) return 6;
  if (assertTrue(pool.submit(reentrantTask, counter as usize)) != 0) return 7;
  if (assertEqual(pool.pending(), 3 as isize) != 0) return 8;

  if (assertTrue(pool.runNext()) != 0) return 9;
  if (assertEqual(counter.sum, 10) != 0) return 10;
  if (assertEqual(counter.count, 1) != 0) return 11;
  if (assertEqual(pool.pending(), 2 as isize) != 0) return 12;
  if (assertEqual(pool.completed(), 1 as i64) != 0) return 13;

  // drain runs remaining tasks including the re-entrantly submitted task
  pool.drain();
  if (assertEqual(pool.pending(), 0 as isize) != 0) return 14;
  if (assertEqual(pool.completed(), 4 as i64) != 0) return 15;
  if (assertEqual(counter.count, 4) != 0) return 16;
  if (assertEqual(counter.sum, 21) != 0) return 17;

  pool.shutdown();
  if (assertTrue(pool.isShutdown()) != 0) return 18;
  if (assertFalse(pool.submit(addTask, counter as usize)) != 0) return 19;
  if (assertEqual(pool.pending(), 0 as isize) != 0) return 20;
  return 0;
}

export function test_concurrent_hash_map(): i32 {
  arenaInit(16);
  let m = new ConcurrentHashMap<i64, i32>(4);
  if (assertTrue(m.isEmpty()) != 0) return 1;
  if (assertEqual(m.len(), 0 as isize) != 0) return 2;
  if (assertFalse(m.has(1 as i64)) != 0) return 3;
  if (assertTrue(m.get(1 as i64) == null) != 0) return 4;

  m.set(1 as i64, 10);
  m.set(2 as i64, 20);
  m.set(3 as i64, 30);
  if (assertFalse(m.isEmpty()) != 0) return 5;
  if (assertEqual(m.len(), 3 as isize) != 0) return 6;
  if (assertTrue(m.has(2 as i64)) != 0) return 7;
  if (assertEqual(m.get(2 as i64) ?? -1, 20) != 0) return 8;

  // Overwrite
  m.set(2 as i64, 200);
  if (assertEqual(m.get(2 as i64) ?? -1, 200) != 0) return 9;
  if (assertEqual(m.len(), 3 as isize) != 0) return 10;

  // getOrInsert returns existing or inserts new
  if (assertEqual(m.getOrInsert(2 as i64, 999), 200) != 0) return 11;
  if (assertEqual(m.getOrInsert(4 as i64, 40), 40) != 0) return 12;
  if (assertEqual(m.get(4 as i64) ?? -1, 40) != 0) return 13;
  if (assertEqual(m.len(), 4 as isize) != 0) return 14;

  // Remove
  if (assertFalse(m.remove(999 as i64)) != 0) return 15;
  if (assertTrue(m.remove(1 as i64)) != 0) return 16;
  if (assertFalse(m.has(1 as i64)) != 0) return 17;
  if (assertEqual(m.len(), 3 as isize) != 0) return 18;

  // Grow past initial capacity
  for (let i: i64 = 10; i < 30; i += 1) {
    m.set(i, i as i32);
  }
  if (assertEqual(m.len(), 23 as isize) != 0) return 19;
  if (assertEqual(m.get(25 as i64) ?? -1, 25) != 0) return 20;

  // Clear
  m.clear();
  if (assertTrue(m.isEmpty()) != 0) return 21;
  if (assertEqual(m.len(), 0 as isize) != 0) return 22;

  // String keys
  let sm = new ConcurrentHashMap<String, i32>(4);
  sm.set("alpha", 1);
  if (assertEqual(sm.getOrInsert("alpha", 2), 1) != 0) return 23;
  if (assertEqual(sm.getOrInsert("beta", 2), 2) != 0) return 24;
  if (assertEqual(sm.len(), 2 as isize) != 0) return 25;
  return 0;
}
