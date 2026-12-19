// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave S10B: Target-typed collection literals:
// - `[a, b, c]` and `[]` targeting `Vector<T>`
// - `[a, b, c]` and `[]` targeting `Slice<T>` and `T[]`
// - `{ "k": v, ... }`, `{ k: v, ... }`, and `{}` targeting `HashMap<K, V>`
// - Passing/returning target-typed literals, assignment, nested literals, and StringView coercion
// - Preserving untargeted and raw pointer `i32*` array literals
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";

function sumVec(v: Vector<i32>): i32 {
  let acc: i32 = 0;
  for (let i: isize = 0; i < v.len; i += 1) {
    acc += v[i];
  }
  return acc;
}

function makeVec(): Vector<i32> {
  return [7, 8, 9];
}

function makeEmptyVec(): Vector<i32> {
  return [];
}

function sumSlice(s: Slice<i32>): i32 {
  let acc: i32 = 0;
  for (let i: isize = 0; i < s.len; i += 1) {
    acc += s[i];
  }
  return acc;
}

function sumFatSlice(s: i32[]): i32 {
  let acc: i32 = 0;
  for (x in s) {
    acc += x;
  }
  return acc;
}

function makeSlice(): Slice<i32> {
  return [4, 5, 6];
}

function makeEmptySlice(): i32[] {
  return [];
}

function lookupAge(m: HashMap<StringView, i32>, key: StringView): i32 {
  return m.getOr(key, -1);
}

function makeScores(): HashMap<StringView, i32> {
  return { "alice": 100, "bob": 85 };
}

function makeEmptyMap(): HashMap<StringView, i32> {
  return {};
}

export function test_vector_literals(): i32 {
  arenaInit(4);
  let v: Vector<i32> = [10, 20, 30];
  if (v.len != 3) return 1;
  if (v[0] != 10 || v[1] != 20 || v[2] != 30) return 2;

  let e: Vector<i32> = [];
  if (e.len != 0 || !e.isEmpty()) return 3;
  e.push(42);
  if (e.len != 1 || e[0] != 42) return 4;

  // Passing and returning target-typed Vector<i32> literals
  if (sumVec([1, 2, 3, 4]) != 10) return 5;
  let r = makeVec();
  if (r.len != 3 || r[0] != 7 || r[2] != 9) return 6;
  let re = makeEmptyVec();
  if (re.len != 0) return 7;

  // Reassignment
  v = [5, 6];
  if (v.len != 2 || v[0] != 5 || v[1] != 6) return 8;

  // Vector<StringView> element coercion
  let words: Vector<StringView> = ["hello", "world"];
  if (words.len != 2) return 9;
  if (!words[0].equals(StringView.fromCString("hello" as usize))) return 10;
  if (!words[1].equals(StringView.fromCString("world" as usize))) return 11;

  return 0;
}

export function test_slice_literals(): i32 {
  arenaInit(4);
  let s: Slice<i32> = [1, 2, 3, 4];
  if (s.len != 4) return 1;
  if (s[0] != 1 || s[3] != 4) return 2;
  if (sumSlice(s) != 10) return 3;

  let fs: i32[] = [10, 20, 30];
  if (fs.len != 3 || sumFatSlice(fs) != 60) return 4;

  let es: Slice<i32> = [];
  if (es.len != 0) return 5;
  let efs = makeEmptySlice();
  if (efs.len != 0) return 6;

  // Passing and returning target-typed slices
  if (sumSlice([2, 3, 5]) != 10) return 7;
  if (sumFatSlice([11, 22]) != 33) return 8;
  let rs = makeSlice();
  if (rs.len != 3 || rs[1] != 5) return 9;

  // Typed non-i32 slice literal
  let ds: Slice<f64> = [1.5, 2.5, 3.0];
  if (ds.len != 3 || ds[0] + ds[1] + ds[2] != 7.0) return 10;

  return 0;
}

export function test_hashmap_literals(): i32 {
  arenaInit(4);
  // String-keyed map literal
  let m: HashMap<StringView, i32> = { "a": 1, "b": 2, "c": 3 };
  if (m.len != 3) return 1;
  if (m.getOr("a", -1) != 1) return 2;
  if (m.getOr("b", -1) != 2) return 3;
  if (m.getOr("c", -1) != 3) return 4;
  if (m.getOr("z", -1) != -1) return 5;

  // Ident-keyed map literal
  let mi: HashMap<StringView, i32> = { foo: 10, bar: 20 };
  if (mi.len != 2 || mi.getOr("foo", -1) != 10 || mi.getOr("bar", -1) != 20) return 6;

  // Empty map literal
  let em: HashMap<StringView, i32> = {};
  if (em.len != 0) return 7;
  em.put("k", 99);
  if (em.len != 1 || em.getOr("k", -1) != 99) return 8;

  // Passing and returning map literals
  if (lookupAge({ "sam": 31, "lee": 27 }, "sam") != 31) return 9;
  let sc = makeScores();
  if (sc.len != 2 || sc.getOr("alice", -1) != 100 || sc.getOr("bob", -1) != 85) return 10;
  let retEmpty = makeEmptyMap();
  if (retEmpty.len != 0) return 11;

  // Nested map + vector literal
  let nested: HashMap<StringView, Vector<i32>> = { "nums": [10, 20, 30], "empty": [] };
  if (nested.len != 2) return 12;
  let nv = nested.get("nums");
  if (nv == null || nv.len != 3 || nv[1] != 20) return 13;
  let ev = nested.get("empty");
  if (ev == null || ev.len != 0) return 14;

  // Integer-keyed map literal via numeric string keys
  let im: HashMap<i32, i32> = { "1": 10, "2": 20 };
  if (im.len != 2 || im.getOr(1, -1) != 10 || im.getOr(2, -1) != 20) return 15;

  return 0;
}

struct SliceHolder {
  nums: i32[];
  words: Slice<StringView>;
}

class VecHolder {
  items: Vector<i32>;

  constructor(items: Vector<i32>) {
    this.items = items;
  }
}

function maybeVec(flag: bool): Vector<i32>? {
  if (!flag) return null;
  return [10, 20];
}

function pickSlice(flag: bool): i32[] {
  return [1, 2] if flag else [3, 4, 5];
}

export function test_nested_struct_ctor_ternary_and_nullable(): i32 {
  arenaInit(4);

  // Struct field target typing + Slice<StringView>
  let h = SliceHolder { nums: [5, 6, 7], words: ["alpha", "beta"] };
  if (h.nums.len != 3 || h.nums[2] != 7) return 1;
  if (h.words.len != 2 || !h.words[0].equals(StringView.fromCString("alpha" as usize)) || !h.words[1].equals(StringView.fromCString("beta" as usize))) return 2;

  // Constructor argument target typing
  let vh = new VecHolder([9, 8, 7]);
  if (vh.items.len != 3 || vh.items[0] != 9 || vh.items[2] != 7) return 3;

  // Nullable expected type
  let ov: Vector<i32>? = [4, 5];
  if (ov == null || ov.len != 2 || ov[0] != 4) return 4;
  let rv = maybeVec(true);
  if (rv == null || rv.len != 2 || rv[1] != 20) return 5;
  if (maybeVec(false) != null) return 6;

  // Ternary propagation
  let ps1 = pickSlice(true);
  let ps2 = pickSlice(false);
  if (ps1.len != 2 || ps1[0] != 1) return 7;
  if (ps2.len != 3 || ps2[2] != 5) return 8;

  // 64-bit element slice literal
  let l64: Slice<i64> = [10000000000i64, -20000000000i64];
  if (l64.len != 2 || l64[0] + l64[1] != -10000000000i64) return 9;

  // Vector<Vector<i32>> nested literal
  let mat: Vector<Vector<i32>> = [[1, 2], [3, 4, 5]];
  if (mat.len != 2 || mat[0].len != 2 || mat[1].len != 3 || mat[1][2] != 5) return 10;

  return 0;
}

export function test_untargeted_array_and_ptr_unchanged(): i32 {
  arenaInit(4);
  let raw = [1, 2, 3];
  let p: i32* = [4, 5, 6];
  if (raw[0] + raw[1] + raw[2] != 6) return 1;
  if (p[0] + p[1] + p[2] != 15) return 2;
  return 0;
}
