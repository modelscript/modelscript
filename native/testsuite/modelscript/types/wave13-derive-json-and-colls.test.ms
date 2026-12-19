// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 13D tests: `@derive(Json)` on value structs & classes (including escaping,
// optional fields, nested structs, NaN/Inf -> null, custom `toJson()` override, and
// RFC 8259 round-trip via `parseJson`), plus `BTreeSet<T>` and `LruCache<K, V>`
// (arena and `withHeap` modes with 0-leak teardown).
import { arenaInit, arenaAllocatedBytes } from "@modelscript/std/mem/arena";
import { ByteBuffer, StringView } from "@modelscript/std/text";
import { parseJson, JsonValue } from "@modelscript/std/json";
import { BTreeSet } from "@modelscript/std/coll/btree-set";
import { LruCache } from "@modelscript/std/coll/lru-cache";

@derive(Json)
struct Point {
  x: i32;
  y: f64;
  ok: bool;
}

@derive(Json)
struct CustomJson {
  code: i32;

  toJson(): StringView {
    let b = new ByteBuffer(16);
    b.writeBytes("{\"custom\":" as u8*, 10 as isize);
    b.writeDecimalI32(this.code);
    b.writeByte(125);
    return b.toView();
  }
}

@derive(Json)
class Record {
  msg: StringView;
  optVal: i32?;
  pt: Point;
  bad: f64;
  pinf: f64;
  ninf: f64;
  tag: u16;
  custom: CustomJson;

  constructor(msg: StringView, optVal: i32?, pt: Point, bad: f64, pinf: f64, ninf: f64, tag: u16, custom: CustomJson) {
    this.msg = msg;
    this.optVal = optVal;
    this.pt = pt;
    this.bad = bad;
    this.pinf = pinf;
    this.ninf = ninf;
    this.tag = tag;
    this.custom = custom;
  }
}

function makeControlStr(): StringView {
  let b = new ByteBuffer(32);
  b.writeBytes("a\"b\\c\nd\re\tf" as u8*, 11 as isize);
  b.writeByte(8);  // \b
  b.writeByte(12); // \f
  b.writeByte(1);  // \u0001
  b.writeByte(31); // \u001f
  return b.toView();
}

export function test_derive_json_struct_and_class(): i32 {
  arenaInit(16);

  // Value struct
  let p = Point { x: -42, y: 3.25, ok: true };
  let pj = p.toJson();
  if (!pj.equals("{\"x\":-42,\"y\":3.250000,\"ok\":true}")) return 1;

  // Parse Point JSON with RFC 8259 parser
  let pVal = parseJson(pj) catch JsonValue.Null;
  switch (pVal) {
    JsonValue.Object(obj) => {
      let xv = obj.get("x");
      if (xv == null) return 3;
      switch (xv) {
        JsonValue.Number(n) => {
          if (n != -42.0) return 4;
        }
        _ => return 5;
      }
      let yv = obj.get("y");
      if (yv == null) return 6;
      switch (yv) {
        JsonValue.Number(n) => {
          if (n != 3.25) return 7;
        }
        _ => return 8;
      }
      let ov = obj.get("ok");
      if (ov == null) return 9;
      switch (ov) {
        JsonValue.Bool(b) => {
          if (!b) return 10;
        }
        _ => return 11;
      }
    }
    _ => return 12;
  }

  // Class with escaping, control char, optional (present & null), nested struct, NaN/Inf, custom toJson override
  let zero = 0.0;
  let nanVal = zero / zero;
  let posInf = 1.0 / zero;
  let negInf = -1.0 / zero;

  let msg = makeControlStr();
  let r1 = new Record(msg, 77, p, nanVal, posInf, negInf, 512 as u16, CustomJson { code: 9 });
  let j1 = r1.toJson();
  let exp1 = "{\"msg\":\"a\\\"b\\\\c\\nd\\re\\tf\\b\\f\\u0001\\u001f\",\"optVal\":77,\"pt\":{\"x\":-42,\"y\":3.250000,\"ok\":true},\"bad\":null,\"pinf\":null,\"ninf\":null,\"tag\":512,\"custom\":{\"custom\":9}}";
  if (!j1.equals(exp1)) return 20;

  // Validate RFC 8259 round-trip on class JSON
  let v1 = parseJson(j1) catch JsonValue.Null;
  switch (v1) {
    JsonValue.Object(obj) => {
      let mv = obj.get("msg");
      if (mv == null) return 22;
      switch (mv) {
        JsonValue.Str(s) => {
          if (!s.equals(msg)) return 23;
        }
        _ => return 24;
      }
      let badv = obj.get("bad");
      if (badv == null) return 25;
      switch (badv) {
        JsonValue.Null => {}
        _ => return 26;
      }
      let pinfv = obj.get("pinf");
      if (pinfv == null) return 27;
      switch (pinfv) {
        JsonValue.Null => {}
        _ => return 28;
      }
      let ninfv = obj.get("ninf");
      if (ninfv == null) return 29;
      switch (ninfv) {
        JsonValue.Null => {}
        _ => return 30;
      }
    }
    _ => return 31;
  }

  // Optional field == null
  let r2 = new Record("hi", null, Point { x: 0, y: 0.0, ok: false }, 1.5, -2.5, 0.0, 0 as u16, CustomJson { code: 1 });
  let j2 = r2.toJson();
  let exp2 = "{\"msg\":\"hi\",\"optVal\":null,\"pt\":{\"x\":0,\"y\":0.000000,\"ok\":false},\"bad\":1.500000,\"pinf\":-2.500000,\"ninf\":0.000000,\"tag\":0,\"custom\":{\"custom\":1}}";
  if (!j2.equals(exp2)) return 40;
  let v2 = parseJson(j2) catch JsonValue.Null;
  switch (v2) {
    JsonValue.Object(_) => {}
    _ => return 41;
  }

  return 0;
}

export function test_btree_set(): i32 {
  arenaInit(16);

  // Arena-backed BTreeSet<i32>
  let s = new BTreeSet<i32>();
  if (!s.isEmpty() || s.len() != 0 || s.size() != 0) return 1;
  if (s.min() != null || s.max() != null) return 2;

  for (let i: i32 = 50; i >= 1; i -= 1) {
    if (!s.insert(i)) return 3;
  }
  if (s.insert(25)) return 4; // duplicate
  if (s.len() != 50 || s.size() != 50 || s.isEmpty()) return 5;
  if (!s.contains(1) || !s.contains(25) || !s.contains(50) || s.contains(0) || s.contains(51)) return 6;
  let mn = s.min();
  let mx = s.max();
  if (mn == null || mn != 1) return 7;
  if (mx == null || mx != 50) return 8;

  // Verify sorted iteration
  let prev: i32 = 0;
  let cnt: i32 = 0;
  s.forEach((k: i32) => {
    if (k <= prev) prev = -9999;
    else prev = k;
    cnt += 1;
  });
  if (cnt != 50 || prev != 50) return 9;

  // Remove subset and verify min/max/contains
  for (let i: i32 = 1; i <= 10; i += 1) {
    if (!s.remove(i)) return 10;
  }
  if (s.remove(5)) return 11; // already removed
  if (s.len() != 40) return 12;
  let mn2 = s.min();
  if (mn2 == null || mn2 != 11) return 13;

  s.clear();
  if (!s.isEmpty() || s.len() != 0 || s.min() != null || s.max() != null) return 14;

  // Heap-backed BTreeSet<i32> uses 0 arena bytes and reclaims all nodes via destructor
  let arenaBefore = arenaAllocatedBytes();
  let hs = BTreeSet<i32>.withHeap();
  for (let i: i32 = 0; i < 64; i += 1) {
    if (!hs.insert((i * 17) % 64)) return 20;
  }
  if (hs.len() != 64) return 21;
  let hmin = hs.min();
  let hmax = hs.max();
  if (hmin == null || hmin != 0) return 22;
  if (hmax == null || hmax != 63) return 23;
  for (let i: i32 = 0; i < 64; i += 2) {
    if (!hs.remove(i)) return 24;
  }
  if (hs.len() != 32) return 25;
  hs.free();
  let arenaAfter = arenaAllocatedBytes();
  if (arenaAfter != arenaBefore) return 26;

  return 0;
}

export function test_lru_cache(): i32 {
  arenaInit(16);

  // Arena-backed LruCache<i32, i32>
  let c = new LruCache<i32, i32>(3);
  if (!c.isEmpty() || c.len() != 0 || c.capacity() != 3) return 1;
  if (c.get(1) != null || c.peek(1) != null || c.contains(1)) return 2;

  c.put(1, 10);
  c.put(2, 20);
  c.put(3, 30);
  if (c.len() != 3 || c.isEmpty()) return 3;

  // Peek does NOT promote key 1
  let pk = c.peek(1);
  if (pk == null || pk != 10) return 4;
  // Insert 4 -> evicts key 1 (LRU)
  c.put(4, 40);
  if (c.len() != 3 || c.contains(1)) return 5;
  if (!c.contains(2) || !c.contains(3) || !c.contains(4)) return 6;

  // Get DOES promote key 2
  let gv = c.get(2);
  if (gv == null || gv != 20) return 7;
  // Insert 5 -> evicts key 3 (now LRU)
  c.put(5, 50);
  if (c.contains(3) || !c.contains(2) || !c.contains(4) || !c.contains(5)) return 8;

  // Update existing key 4 promotes it and updates value without eviction
  c.put(4, 400);
  if (c.len() != 3) return 9;
  let u4 = c.peek(4);
  if (u4 == null || u4 != 400) return 10;
  // Insert 6 -> evicts key 2 (oldest)
  c.put(6, 60);
  if (c.contains(2) || !c.contains(4) || !c.contains(5) || !c.contains(6)) return 11;

  // Remove and recycle slot
  if (!c.remove(5) || c.remove(5)) return 12;
  if (c.len() != 2 || c.contains(5)) return 13;
  c.put(7, 70);
  if (c.len() != 3 || !c.contains(7)) return 14;

  c.clear();
  if (!c.isEmpty() || c.len() != 0 || c.contains(4)) return 15;

  // Capacity == 1 edge case
  let c1 = new LruCache<i32, i32>(1);
  c1.put(10, 100);
  let v10 = c1.get(10);
  if (v10 == null || v10 != 100) return 16;
  c1.put(10, 101);
  if (c1.len() != 1) return 17;
  c1.put(20, 200);
  if (c1.len() != 1 || c1.contains(10) || !c1.contains(20)) return 18;
  if (!c1.remove(20) || !c1.isEmpty()) return 19;
  c1.put(30, 300);
  let v30 = c1.peek(30);
  if (v30 == null || v30 != 300) return 20;

  // Heap-backed LruCache<i32, i32> uses 0 arena bytes and frees cleanly
  let arenaBefore = arenaAllocatedBytes();
  let hc = LruCache<i32, i32>.withHeap(4);
  for (let i: i32 = 0; i < 100; i += 1) {
    hc.put(i, i * 10);
  }
  if (hc.len() != 4) return 30;
  if (hc.contains(95) || !hc.contains(96) || !hc.contains(99)) return 31;
  let hv = hc.get(96);
  if (hv == null || hv != 960) return 32;
  hc.put(100, 1000);
  if (hc.contains(97) || !hc.contains(96)) return 33;
  hc.free();
  let arenaAfter = arenaAllocatedBytes();
  if (arenaAfter != arenaBefore) return 34;

  return 0;
}
