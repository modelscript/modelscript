// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 3 tests: relocatable FrozenRegion<T> and share-nothing WorkerPool<Req, Resp>.
import { arenaInit } from "@modelscript/std/mem/arena";
import { FrozenRegion } from "@modelscript/std/mem/frozen-region";
import { Vector } from "@modelscript/std/coll/vector";
import { Future, Isolation, WorkerPool } from "@modelscript/std/sync";

struct SimChunk {
  id: i32;
  a: i32;
  b: i32;
}

export function test_frozen_region_zero_copy_transfer(): i32 {
  arenaInit(16);
  let r1 = FrozenRegion<SimChunk>.fromValue(SimChunk { id: 7, a: 12, b: 30 });
  if (!r1.isSealed()) return 1;
  if (r1.strongCount() != 1) return 2;
  let r2 = r1.cloneHandle();
  if (r1.strongCount() != 2) return 3;
  // Zero-copy view wrapping exact same memory buffer
  let view = FrozenRegion<SimChunk>.fromBytes(r1.bytePtr(), r1.byteLen());
  let v = view.get();
  if (v.id != 7 || v.a + v.b != 42) return 4;
  view.close();
  r2.close();
  if (r1.strongCount() != 1) return 5;
  r1.close();
  return 0;
}

export function test_worker_pool_thread_fanout(): i32 {
  arenaInit(16);
  let pool = new WorkerPool<i32, i32>((x: i32): i32 => x * x + 1, 4, Isolation.Auto);
  let futs = new Vector<Future<i32>>(32);
  let i = 0;
  while (i < 32) {
    futs.push(pool.callAsync(i));
    i += 1;
  }
  let sum = 0;
  let j = 0;
  while (j < 32) {
    sum += futs.get(j).blockOn();
    j += 1;
  }
  let completed = pool.completedCount();
  pool.close();
  // sum_{i=0}^{31} (i^2 + 1) = (31*32*63)/6 + 32 = 10416 + 32 = 10448
  if (sum != 10448) return 1;
  if (completed != (32 as i64)) return 2;
  return 0;
}

export function test_worker_pool_local_fallback(): i32 {
  arenaInit(16);
  let pool = new WorkerPool<i32, i32>((x: i32): i32 => x * 3 + 7, 4, Isolation.Local);
  if (pool.activeWorkers() != 0) return 1;
  if (pool.isolationMode() != Isolation.Local) return 2;
  let r = pool.call(10);
  let done = pool.completedCount();
  pool.close();
  if (r != 37) return 3;
  if (done != (1 as i64)) return 4;
  return 0;
}

export function test_worker_pool_frozen_region_rpc(): i32 {
  arenaInit(16);
  let pool = new WorkerPool<FrozenRegion<SimChunk>, i32>(
    (chunk: FrozenRegion<SimChunk>): i32 => {
      let c = chunk.get();
      let res = c.id * 100 + c.a + c.b;
      chunk.close();
      return res;
    },
    4,
    Isolation.Auto,
  );
  let futs = new Vector<Future<i32>>(8);
  let i = 0;
  while (i < 8) {
    let reg = FrozenRegion<SimChunk>.fromValue(SimChunk { id: i, a: i * 2, b: i * 3 });
    futs.push(pool.callAsync(reg));
    i += 1;
  }
  let total = 0;
  let j = 0;
  while (j < 8) {
    let expected = j * 100 + j * 5;
    let got = futs.get(j).blockOn();
    if (got != expected) {
      pool.close();
      return 10 + j;
    }
    total += got;
    j += 1;
  }
  pool.close();
  // sum_{j=0}^{7} 105*j = 105 * 28 = 2940
  if (total != 2940) return 1;
  return 0;
}
