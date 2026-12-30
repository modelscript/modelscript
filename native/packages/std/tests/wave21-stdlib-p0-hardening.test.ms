// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 21 P0 stdlib hardening tests:
// - TaskPool Condvar wakeup (submit before & after startWorkers, clean joinWorkers)
// - HashMap seeded hashing correctness across growth & updates
// - unitPow scaling (km^2 -> scale 1e6)
// - Table sumF64 / meanF64 / varianceF64 on both non-null (SIMD) and nullable columns
// - HttpClient completeResponseLength for Content-Length, chunked, and 204 No Content
import { HashMap } from "@modelscript/std/coll/hash-map";
import { Table } from "@modelscript/std/data/table";
import { completeResponseLength } from "@modelscript/std/http/client";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Atomic } from "@modelscript/std/sync/atomic";
import { TaskPool } from "@modelscript/std/sync/pool";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { String } from "@modelscript/std/text/string";
import { UnitSpec, unitLookup, unitPow } from "@modelscript/std/units/units";

function approxEq(a: f64, b: f64, eps: f64): bool {
  let d = a - b;
  if (d < 0.0) d = -d;
  return d <= eps;
}

class CounterBox {
  count: Atomic<i64>;

  constructor() {
    this.count = new Atomic<i64>(0 as i64);
  }
}

function incCounter(ctx: usize): void {
  unsafe {
    let box = ctx as CounterBox;
    box.count.fetchAdd(1 as i64);
  }
}

export function test_task_pool_condvar(): i32 {
  arenaInit(16);
  let box = new CounterBox();
  let pool = new TaskPool(2);

  // Submit before startWorkers.
  for (let i: i32 = 0; i < 8; i += 1) {
    if (!pool.submit(incCounter, box as usize)) return 1;
  }
  let _started = pool.startWorkers();

  // Submit after startWorkers.
  for (let i: i32 = 0; i < 8; i += 1) {
    if (!pool.submit(incCounter, box as usize)) return 2;
  }
  pool.joinWorkers();

  if (assertEqual(box.count.load(), 16 as i64) != 0) return 3;
  if (assertEqual(pool.completed(), 16 as i64) != 0) return 4;
  if (assertTrue(pool.isShutdown()) != 0) return 5;
  if (pool.submit(incCounter, box as usize)) return 6;
  return 0;
}

export function test_hashmap_seeded_growth(): i32 {
  arenaInit(16);
  let m = new HashMap<i64, i64>(4);
  for (let i: i64 = 0; i < 64; i += 1) {
    m.put(i, i * 10);
  }
  if (assertEqual(m.len, 64 as isize) != 0) return 1;
  for (let i: i64 = 0; i < 64; i += 1) {
    let v = m.get(i);
    if (v == null || v != i * 10) return 2;
  }
  // Delete evens and verify odds remain intact.
  for (let i: i64 = 0; i < 64; i += 2) {
    if (!m.remove(i)) return 3;
  }
  if (assertEqual(m.len, 32 as isize) != 0) return 4;
  for (let i: i64 = 0; i < 64; i += 1) {
    let v = m.get(i);
    if ((i & 1) == 0) {
      if (v != null) return 5;
    } else {
      if (v == null || v != i * 10) return 6;
    }
  }
  // String keys
  let sm = new HashMap<String, i32>(4);
  sm.put("alpha", 1);
  sm.put("beta", 2);
  sm.put("gamma", 3);
  sm.put("beta", 22);
  if (assertEqual(sm.len, 3 as isize) != 0) return 7;
  if (assertEqual(sm.get("alpha") ?? -1, 1) != 0) return 8;
  if (assertEqual(sm.get("beta") ?? -1, 22) != 0) return 9;
  if (assertEqual(sm.get("gamma") ?? -1, 3) != 0) return 10;
  return 0;
}

export function test_unit_pow_scale(): i32 {
  arenaInit(16);
  let kmPtr = unitLookup("km" as usize, 2);
  if (kmPtr == 0) return 1;
  let km2Ptr = unitPow(kmPtr, 2);
  if (km2Ptr == 0) return 2;
  unsafe {
    let u: UnitSpec = km2Ptr as UnitSpec;
    if (u.m != 2) return 3;
    if (!approxEq(u.scale, 1000000.0, 1e-6)) return 4;
  }
  let km3Ptr = unitPow(kmPtr, 3);
  if (km3Ptr == 0) return 5;
  unsafe {
    let u3: UnitSpec = km3Ptr as UnitSpec;
    if (u3.m != 3) return 6;
    if (!approxEq(u3.scale, 1000000000.0, 1e-3)) return 7;
  }
  return 0;
}

export function test_table_f64_null_aware(): i32 {
  arenaInit(16);
  let t = new Table();
  let dense = t.addF64Column("dense");
  t.pushF64(dense, 1.0);
  t.pushF64(dense, 2.0);
  t.pushF64(dense, 3.0);
  t.pushF64(dense, 4.0);
  if (!approxEq(t.sumF64(dense), 10.0, 1e-9)) return 1;
  if (!approxEq(t.meanF64(dense), 2.5, 1e-9)) return 2;
  if (!approxEq(t.varianceF64(dense), 1.25, 1e-9)) return 3;

  // Nullable column: [2.0, null, 4.0, null, 6.0] -> sum=12, mean=4, var=((4+0+4)/3)=8/3
  let nullable = t.addF64Column("nullable");
  t.pushF64(nullable, 2.0);
  t.pushNull(nullable);
  t.pushF64(nullable, 4.0);
  t.pushNull(nullable);
  t.pushF64(nullable, 6.0);
  if (!approxEq(t.sumF64(nullable), 12.0, 1e-9)) return 4;
  if (!approxEq(t.meanF64(nullable), 4.0, 1e-9)) return 5;
  if (!approxEq(t.varianceF64(nullable), 8.0 / 3.0, 1e-9)) return 6;

  // All-null column -> sum=0, mean=0, var=0
  let allNull = t.addF64Column("all_null");
  t.pushNull(allNull);
  t.pushNull(allNull);
  if (!approxEq(t.sumF64(allNull), 0.0, 1e-9)) return 7;
  if (!approxEq(t.meanF64(allNull), 0.0, 1e-9)) return 8;
  if (!approxEq(t.varianceF64(allNull), 0.0, 1e-9)) return 9;
  return 0;
}

export function test_http_complete_response_length(): i32 {
  arenaInit(16);
  // Content-Length complete vs incomplete.
  let clOk: String = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello";
  if (assertEqual(completeResponseLength(clOk), clOk.len) != 0) return 1;
  let clPartial: String = "HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhel";
  if (assertEqual(completeResponseLength(clPartial), -1 as isize) != 0) return 2;

  // Chunked complete vs incomplete.
  let chOk: String = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
  if (assertEqual(completeResponseLength(chOk), chOk.len) != 0) return 3;
  let chPartial: String = "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n";
  if (assertEqual(completeResponseLength(chPartial), -1 as isize) != 0) return 4;

  // 204 No Content & 304 Not Modified return header length immediately.
  let r204: String = "HTTP/1.1 204 No Content\r\nServer: msc\r\n\r\n";
  if (assertEqual(completeResponseLength(r204), r204.len) != 0) return 5;
  let r304: String = "HTTP/1.1 304 Not Modified\r\n\r\n";
  if (assertEqual(completeResponseLength(r304), r304.len) != 0) return 6;

  // No Content-Length / not chunked -> -1 (read until EOF).
  let eofResp: String = "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\nhello";
  if (assertEqual(completeResponseLength(eofResp), -1 as isize) != 0) return 7;
  return 0;
}
