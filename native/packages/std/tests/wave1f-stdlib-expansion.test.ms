// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 1F tests: JsonReader, Duration, SmallVec, BTreeMap, math/linalg, test/bench.
import { ErrorKind } from "@modelscript/std/core/error";
import { StringView } from "@modelscript/std/text/string-view";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { JsonReader, JsonTokenKind } from "@modelscript/std/json/stream";
import { Duration } from "@modelscript/std/time";
import { SmallVec } from "@modelscript/std/coll/small-vec";
import { BTreeMap } from "@modelscript/std/coll/btree-map";
import { Mat4, PI, Vec2, Vec3, Vec4, solve2, solve3, sqrt } from "@modelscript/std/math";
import { BenchResult, runBench } from "@modelscript/std/test/bench";
import { assertNearF64 } from "@modelscript/std/test/assert";

function sv(cstr: u8*): StringView {
  return StringView.fromCString(cstr as usize);
}

// ---------- JsonReader ----------

export function test_json_stream_basic_and_nested(): i32 {
  let input = sv("{\"name\":\"alpha\",\"n\":-12.5e1,\"ok\":true,\"no\":false,\"nil\":null,\"arr\":[1,{\"z\":2}],\"empty\":{},\"earr\":[]}" as u8*);
  let r = new JsonReader(input);

  let t = r.nextToken() catch (e) { let _e = e; return 1; };
  if (t.kind != JsonTokenKind.ObjectStart) return 2;

  if (!r.expectKey(sv("name" as u8*))) return 3;
  t = r.nextToken() catch (e) { let _e = e; return 4; };
  if (t.kind != JsonTokenKind.String || !t.text.equals(sv("alpha" as u8*))) return 5;

  // Mismatching expectKey must restore state cleanly.
  if (r.expectKey(sv("wrong" as u8*))) return 6;
  if (!r.expectKey(sv("n" as u8*))) return 7;
  t = r.nextToken() catch (e) { let _e = e; return 8; };
  if (t.kind != JsonTokenKind.Number) return 9;
  if (assertNearF64(t.numVal, -125.0, 1e-9) != 0) return 10;

  if (!r.expectKey(sv("ok" as u8*))) return 11;
  t = r.nextToken() catch (e) { let _e = e; return 12; };
  if (t.kind != JsonTokenKind.Bool || !t.boolVal) return 13;

  if (!r.expectKey(sv("no" as u8*))) return 14;
  t = r.nextToken() catch (e) { let _e = e; return 15; };
  if (t.kind != JsonTokenKind.Bool || t.boolVal) return 16;

  if (!r.expectKey(sv("nil" as u8*))) return 17;
  t = r.nextToken() catch (e) { let _e = e; return 18; };
  if (t.kind != JsonTokenKind.Null) return 19;

  // Skip nested array with nested object.
  if (!r.expectKey(sv("arr" as u8*))) return 20;
  r.skipValue() catch (e) { let _e = e; return 21; };

  if (!r.expectKey(sv("empty" as u8*))) return 22;
  t = r.nextToken() catch (e) { let _e = e; return 23; };
  if (t.kind != JsonTokenKind.ObjectStart) return 24;
  t = r.nextToken() catch (e) { let _e = e; return 25; };
  if (t.kind != JsonTokenKind.ObjectEnd) return 26;

  if (!r.expectKey(sv("earr" as u8*))) return 27;
  t = r.nextToken() catch (e) { let _e = e; return 28; };
  if (t.kind != JsonTokenKind.ArrayStart) return 29;
  t = r.nextToken() catch (e) { let _e = e; return 30; };
  if (t.kind != JsonTokenKind.ArrayEnd) return 31;

  t = r.nextToken() catch (e) { let _e = e; return 32; };
  if (t.kind != JsonTokenKind.ObjectEnd) return 33;

  t = r.nextToken() catch (e) { let _e = e; return 34; };
  if (t.kind != JsonTokenKind.Eof) return 35;

  if (r.position() != input.len) return 36;
  return 0;
}

export function test_json_stream_escapes_and_skip(): i32 {
  let valid = sv("{\"esc\":\"a\\nb\\t\\\"\\\\\\/\\u0041\\uD83D\\uDE00\",\"skip\":{\"a\":[1,2,3],\"b\":true},\"tail\":42}" as u8*);
  let r = new JsonReader(valid);
  let t = r.nextToken() catch (e) { let _e = e; return 1; };
  if (t.kind != JsonTokenKind.ObjectStart) return 2;
  if (!r.expectKey(sv("esc" as u8*))) return 3;
  t = r.nextToken() catch (e) { let _e = e; return 4; };
  if (t.kind != JsonTokenKind.String) return 5;
  if (!r.expectKey(sv("skip" as u8*))) return 6;
  r.skipValue() catch (e) { let _e = e; return 7; };
  if (!r.expectKey(sv("tail" as u8*))) return 8;
  t = r.nextToken() catch (e) { let _e = e; return 9; };
  if (t.kind != JsonTokenKind.Number || assertNearF64(t.numVal, 42.0, 1e-9) != 0) return 10;
  t = r.nextToken() catch (e) { let _e = e; return 11; };
  if (t.kind != JsonTokenKind.ObjectEnd) return 12;
  return 0;
}

function failsToDrain(src: u8*): bool {
  let r = new JsonReader(sv(src));
  for (let i = 0; i < 300; i += 1) {
    let t = r.nextToken() catch (e) {
      return e.kind == ErrorKind.InvalidInput;
    };
    if (t.kind == JsonTokenKind.Eof) return false;
  }
  return false;
}

export function test_json_stream_errors(): i32 {
  if (!failsToDrain("" as u8*)) return 1;
  if (!failsToDrain("   " as u8*)) return 2;
  if (!failsToDrain("{\"a\":1,}" as u8*)) return 3;
  if (!failsToDrain("[1,]" as u8*)) return 4;
  if (!failsToDrain("{\"a\" 1}" as u8*)) return 5;
  if (!failsToDrain("{\"a\":1 \"b\":2}" as u8*)) return 6;
  if (!failsToDrain("01" as u8*)) return 7;
  if (!failsToDrain("123 456" as u8*)) return 8;
  if (!failsToDrain("\"\\uD800\"" as u8*)) return 9;
  if (!failsToDrain("\"\\uDC00\"" as u8*)) return 10;
  if (!failsToDrain("\"\\x\"" as u8*)) return 11;
  if (!failsToDrain("tru" as u8*)) return 12;
  if (!failsToDrain("\"unterminated" as u8*)) return 13;

  // Nesting depth > 128 must fail.
  let deep = new ByteBuffer(270);
  for (let i = 0; i < 129; i += 1) deep.writeByte(91);
  for (let i = 0; i < 129; i += 1) deep.writeByte(93);
  let deepView = deep.toView();
  let dr = new JsonReader(StringView.new(deepView.data as usize, deepView.len));
  let hitDepthErr = false;
  for (let i = 0; i < 270; i += 1) {
    let t = dr.nextToken() catch (e) {
      hitDepthErr = e.kind == ErrorKind.InvalidInput;
      break;
    };
    if (t.kind == JsonTokenKind.Eof) break;
  }
  if (!hitDepthErr) return 14;
  return 0;
}

// ---------- Duration ----------

export function test_duration_ops(): i32 {
  let z = Duration.zero();
  if (!z.isZero() || z.isNegative()) return 1;
  if (z.asNanos() != (0 as i64)) return 2;

  let a = Duration.fromSeconds(2 as i64);
  let b = Duration.fromMillis(500 as i64);
  let c = a.add(b);
  if (c.asMillis() != (2500 as i64)) return 3;
  if (c.asMicros() != (2500000 as i64)) return 4;
  if (c.asSeconds() != (2 as i64)) return 5;
  if (assertNearF64(c.asSecondsF64(), 2.5, 1e-12) != 0) return 6;

  let neg = b.sub(a);
  if (!neg.isNegative() || neg.isZero()) return 7;
  if (neg.asMillis() != (-1500 as i64)) return 8;
  if (neg.abs().asMillis() != (1500 as i64)) return 9;

  if (Duration.fromMinutes(2 as i64).asSeconds() != (120 as i64)) return 10;
  if (Duration.fromHours(3 as i64).asSeconds() != (10800 as i64)) return 11;
  if (Duration.fromMicros(7 as i64).asNanos() != (7000 as i64)) return 12;

  if (!a.equals(Duration.fromMillis(2000 as i64))) return 13;
  if (b.compare(a) >= 0) return 14;
  if (a.compare(b) <= 0) return 15;
  if (a.compare(Duration.fromSeconds(2 as i64)) != 0) return 16;

  // Saturating abs on i64::MIN.
  let i64Max = ((~(0 as u64)) >> (1 as u64)) as i64;
  let i64Min = ((1 as u64) << (63 as u64)) as i64;
  let minDur = Duration.fromNanos(i64Min);
  let absMin = minDur.abs().asNanos();
  if (absMin != i64Max) return 17;
  return 0;
}

// ---------- SmallVec ----------

export function test_small_vec_inline_and_spill(): i32 {
  let v = new SmallVec<i32>();
  if (!v.isEmpty() || v.len() != 0) return 1;
  if (v.isSpilled()) return 2;
  if (v.capacity() != 8) return 3;
  if (v.pop() != null || v.last() != null || v.at(0) != null) return 4;

  for (let i = 0; i < 8; i += 1) {
    v.push(i * 10);
    if (v.isSpilled()) return 5;
  }
  if (v.len() != 8 || v.capacity() != 8) return 6;
  if (v.get(0) != 0 || v.get(7) != 70) return 7;
  if (v.last() != 70) return 8;
  v.set(3, 999);
  if (v.get(3) != 999) return 9;
  v.set(3, 30);

  // Trigger spill on 9th element.
  v.push(80);
  if (!v.isSpilled()) return 10;
  if (v.len() != 9 || v.capacity() < 9) return 11;
  for (let i = 0; i < 9; i += 1) {
    if (v.get(i) != i * 10) return 12;
  }

  for (let i = 9; i < 40; i += 1) {
    v.push(i * 10);
  }
  if (v.len() != 40) return 13;
  for (let i = 0; i < 40; i += 1) {
    if (v.get(i) != i * 10) return 14;
  }

  let popped = v.pop();
  if (popped != 390 || v.len() != 39) return 15;
  if (v.at(39) != null) return 16;

  v.clear();
  if (!v.isEmpty() || v.len() != 0) return 17;

  // Test reserve causing spill from inline.
  let v2 = new SmallVec<i32>();
  v2.push(1);
  v2.push(2);
  v2.reserve(20);
  if (!v2.isSpilled() || v2.capacity() < 22) return 18;
  if (v2.get(0) != 1 || v2.get(1) != 2) return 19;

  // Value struct elements.
  let vd = new SmallVec<Duration>();
  for (let i = 0; i < 10; i += 1) {
    vd.push(Duration.fromMillis(i as i64));
  }
  if (!vd.isSpilled() || vd.len() != 10) return 20;
  let d5 = vd.get(5);
  if (d5.asMillis() != (5 as i64)) return 21;
  return 0;
}

// ---------- BTreeMap ----------

export function test_btree_map_insert_split_remove_order(): i32 {
  let m = new BTreeMap<i32, i32>();
  if (!m.isEmpty() || m.len() != 0) return 1;
  if (m.minKey() != null || m.maxKey() != null) return 2;
  if (m.contains(5) || m.get(5) != null || m.remove(5)) return 3;

  // Insert 150 keys in deterministic pseudo-random order.
  let n = 150;
  let cur = 7;
  let inserted = 0;
  for (let i = 0; i < n; i += 1) {
    let key = (i * 73 + 19) % n; // coprime with 150? gcd(73,150)=1 -> permutation of 0..149!
    m.set(key, key * 10 + 1);
    inserted += 1;
    cur = key;
  }
  let _c = cur;
  if (m.len() != n) return 4;
  if (m.minKey() != 0 || m.maxKey() != n - 1) return 5;

  for (let k = 0; k < n; k += 1) {
    if (!m.contains(k)) return 6;
    if (m.get(k) != k * 10 + 1) return 7;
  }

  // Overwrite existing keys without changing length.
  for (let k = 0; k < 30; k += 1) {
    m.set(k * 5, k * 100);
  }
  if (m.len() != n) return 8;
  for (let k = 0; k < 30; k += 1) {
    if (m.get(k * 5) != k * 100) return 9;
  }

  // Verify strictly ascending order via forEach.
  let prev = -1;
  let seen = 0;
  let orderOk = true;
  m.forEach((k: i32, val: i32): void => {
    let _v = val;
    if (k <= prev) orderOk = false;
    prev = k;
    seen += 1;
  });
  if (!orderOk || seen != n) return 10;

  // Remove non-existent key.
  if (m.remove(9999)) return 11;

  // Remove all even keys (75 removals across leaves, internals, min).
  for (let k = 0; k < n; k += 2) {
    if (!m.remove(k)) return 12;
  }
  if (m.len() != n / 2) return 13;
  if (m.minKey() != 1 || m.maxKey() != n - 1) return 14;

  // Verify remaining odd keys are intact and sorted.
  prev = -1;
  seen = 0;
  orderOk = true;
  m.forEach((k: i32, val: i32): void => {
    let _v = val;
    if (k <= prev || (k % 2) == 0) orderOk = false;
    prev = k;
    seen += 1;
  });
  if (!orderOk || seen != n / 2) return 15;

  // Remove remaining odd keys from top down.
  let k = n - 1;
  while (k >= 1) {
    if (!m.remove(k)) return 16;
    k -= 2;
  }
  if (!m.isEmpty() || m.len() != 0) return 17;
  if (m.minKey() != null || m.maxKey() != null) return 18;

  // StringView keys ordered lexicographically.
  let sm = new BTreeMap<StringView, i32>();
  let dKey = sv("delta" as u8*);
  let aKey = sv("alpha" as u8*);
  let cKey = sv("charlie" as u8*);
  let bKey = sv("bravo" as u8*);
  sm.set(dKey, 4);
  sm.set(aKey, 1);
  sm.set(cKey, 3);
  sm.set(bKey, 2);
  let mk = sm.minKey();
  if (mk == null) return 19;
  if (mk.data[0] != 97u8 || !mk.equals(aKey)) return 20;
  let xk = sm.maxKey();
  if (xk == null) return 21;
  if (xk.data[0] != 100u8 || !xk.equals(dKey)) return 22;
  if (sm.get(cKey) != 3) return 23;
  sm.clear();
  if (!sm.isEmpty()) return 24;
  return 0;
}

// ---------- LinAlg ----------

export function test_linalg_vectors_and_mat4(): i32 {
  if (assertNearF64(PI, 3.141592653589793, 1e-12) != 0) return 1;
  if (assertNearF64(sqrt(9.0), 3.0, 1e-12) != 0) return 2;

  let v2a = Vec2.new(3.0, 4.0);
  let v2b = Vec2.new(1.0, -2.0);
  if (assertNearF64(v2a.length(), 5.0, 1e-12) != 0) return 3;
  if (assertNearF64(v2a.dot(v2b), -5.0, 1e-12) != 0) return 4;
  let v2n = v2a.normalize();
  if (assertNearF64(v2n.x, 0.6, 1e-12) != 0 || assertNearF64(v2n.y, 0.8, 1e-12) != 0) return 5;
  if (Vec2.zero().normalize().length() != 0.0) return 6;

  let ex = Vec3.new(1.0, 0.0, 0.0);
  let ey = Vec3.new(0.0, 1.0, 0.0);
  let ez = ex.cross(ey);
  if (assertNearF64(ez.x, 0.0, 1e-12) != 0 || assertNearF64(ez.y, 0.0, 1e-12) != 0 || assertNearF64(ez.z, 1.0, 1e-12) != 0) return 7;
  let v3s = ex.add(ey).scale(2.0).sub(ez);
  if (assertNearF64(v3s.lengthSq(), 9.0, 1e-12) != 0) return 8;

  let v4 = Vec4.new(1.0, 2.0, 3.0, 4.0);
  if (assertNearF64(v4.dot(v4), 30.0, 1e-12) != 0) return 9;

  // Build non-trivial invertible 4x4 matrix requiring pivoting (m[0,0] = 0).
  let m = Mat4.zero();
  m.set(0, 0, 0.0); m.set(0, 1, 2.0); m.set(0, 2, 1.0); m.set(0, 3, -1.0);
  m.set(1, 0, 1.0); m.set(1, 1, 1.0); m.set(1, 2, 2.0); m.set(1, 3, 3.0);
  m.set(2, 0, 2.0); m.set(2, 1, 0.0); m.set(2, 2, -1.0); m.set(2, 3, 1.0);
  m.set(3, 0, 1.0); m.set(3, 1, 3.0); m.set(3, 2, 0.0); m.set(3, 3, 2.0);

  let det = m.determinant();
  // Ensure original matrix was NOT mutated by determinant().
  if (assertNearF64(m.get(0, 0), 0.0, 1e-12) != 0 || assertNearF64(m.get(0, 1), 2.0, 1e-12) != 0) return 10;
  if (det == 0.0) return 11;

  let invOpt = m.inverse();
  if (invOpt == null) return 12;
  // Ensure original matrix was NOT mutated by inverse().
  if (assertNearF64(m.get(0, 0), 0.0, 1e-12) != 0) return 13;

  let prod = m.mul(invOpt);
  for (let r = 0; r < 4; r += 1) {
    for (let c = 0; c < 4; c += 1) {
      let expected = 1.0 if r == c else 0.0;
      if (assertNearF64(prod.get(r, c), expected, 1e-9) != 0) return 14;
    }
  }

  let mt = m.transpose();
  if (assertNearF64(mt.get(1, 0), m.get(0, 1), 1e-12) != 0) return 15;
  if (assertNearF64(mt.get(3, 1), m.get(1, 3), 1e-12) != 0) return 16;

  // solve4 check: m * x = rhs
  let xTrue = Vec4.new(1.0, -2.0, 3.0, 0.5);
  let rhs = m.mulVec4(xTrue);
  let xSol = m.solve4(rhs);
  if (xSol == null) return 17;
  if (assertNearF64(xSol.x, xTrue.x, 1e-9) != 0) return 18;
  if (assertNearF64(xSol.y, xTrue.y, 1e-9) != 0) return 19;
  if (assertNearF64(xSol.z, xTrue.z, 1e-9) != 0) return 20;
  if (assertNearF64(xSol.w, xTrue.w, 1e-9) != 0) return 21;

  // Singular matrix returns null.
  let sing = Mat4.zero();
  if (sing.inverse() != null) return 22;
  if (sing.solve4(rhs) != null) return 23;

  // solve2 & solve3 (with pivoting).
  let s2 = solve2(Vec2.new(2.0, 1.0), Vec2.new(1.0, 3.0), Vec2.new(5.0, 5.0));
  if (s2 == null) return 24;
  if (assertNearF64(s2.x, 2.0, 1e-9) != 0 || assertNearF64(s2.y, 1.0, 1e-9) != 0) return 25;
  if (solve2(Vec2.new(1.0, 2.0), Vec2.new(2.0, 4.0), Vec2.new(1.0, 2.0)) != null) return 26;

  let s3 = solve3(
    Vec3.new(0.0, 2.0, 1.0),
    Vec3.new(1.0, -2.0, -3.0),
    Vec3.new(-1.0, 1.0, 2.0),
    Vec3.new(-8.0, 0.0, 3.0),
  );
  if (s3 == null) return 27;
  if (assertNearF64(s3.x, -4.0, 1e-9) != 0 || assertNearF64(s3.y, -5.0, 1e-9) != 0 || assertNearF64(s3.z, 2.0, 1e-9) != 0) return 28;
  return 0;
}

// ---------- Bench ----------

export function test_bench_runner(): i32 {
  let acc = 0;
  let res: BenchResult = runBench(sv("noop-sum" as u8*), 50 as i64, (): void => {
    acc += 1;
  });
  if (!res.name.equals(sv("noop-sum" as u8*))) return 1;
  if (res.iterations != (50 as i64)) return 2;
  if (res.totalNs < (0 as i64)) return 3;
  if (res.avgNs < 0.0) return 4;
  if (acc != 50) return 5;

  let emptyRes = runBench(sv("zero" as u8*), 0 as i64, (): void => {
    acc += 1;
  });
  if (emptyRes.iterations != (0 as i64) || emptyRes.totalNs != (0 as i64) || emptyRes.avgNs != 0.0) return 6;
  if (acc != 50) return 7;
  return 0;
}
