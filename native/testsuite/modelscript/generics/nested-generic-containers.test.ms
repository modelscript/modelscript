// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 6B: Nested generic containers (`Vector<Vector<i64>>`, `Vector<Vector<f64>>`,
// `Vector<Vector<StringView>>`, `HashMap<i64, Vector<f64>>`) with both arena `new` and `.withHeap()`.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { rcStrongCount } from "@modelscript/std/mem/rc";
import { Vector } from "@modelscript/std/coll/vector";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";
import { assertEqual, assertNearF64, assertTrue } from "@modelscript/std/test/assert";

function sv(cstr: u8*): StringView {
  return StringView.fromCString(cstr as usize);
}

class NestedHolder {
  i64Cols: Vector<Vector<i64>>;
  f64Cols: Vector<Vector<f64>>;
  strCols: Vector<Vector<StringView>>;
  f64Map: HashMap<i64, Vector<f64>>;

  constructor() {
    this.i64Cols = new Vector<Vector<i64>>(4);
    this.f64Cols = new Vector<Vector<f64>>(4);
    this.strCols = new Vector<Vector<StringView>>(4);
    this.f64Map = new HashMap<i64, Vector<f64>>(4);
  }
}

function firstRow<T>(v: Vector<T>): T {
  return v.get(0);
}

function wrapInNested<T>(x: T): Vector<Vector<T>> {
  let inner = new Vector<T>(4);
  inner.push(x);
  let outer = new Vector<Vector<T>>(4);
  outer.push(inner);
  return outer;
}

function makeNestedMapAutoRc(): HashMap<i64, Vector<f64>> {
  let v1 = new Vector<f64>(4);
  v1.push(1.25);
  v1.push(2.75);
  let v2 = new Vector<f64>(4);
  v2.push(9.5);
  let m = new HashMap<i64, Vector<f64>>(4);
  m.put(100i64, v1);
  m.put(200i64, v2);
  return m;
}

export function test_nested_generic_containers_arena(): i32 {
  arenaInit(16);

  // 1. Vector<Vector<i64>>
  let gi = new Vector<Vector<i64>>(4);
  let ri0 = new Vector<i64>(4);
  ri0.push(1000000000001i64);
  ri0.push(-42i64);
  let ri1 = new Vector<i64>(4);
  ri1.push(99i64);
  gi.push(ri0);
  gi.push(ri1);

  // 2. Vector<Vector<f64>> in the same function/file
  let gf = new Vector<Vector<f64>>(4);
  let rf0 = new Vector<f64>(4);
  rf0.push(3.5);
  rf0.push(-1.25);
  let rf1 = new Vector<f64>(4);
  rf1.push(2.75);
  gf.push(rf0);
  gf.push(rf1);

  // 3. Vector<Vector<StringView>>
  let gs = new Vector<Vector<StringView>>(4);
  let rs0 = new Vector<StringView>(4);
  rs0.push(sv("alpha" as u8*));
  rs0.push(sv("beta" as u8*));
  let rs1 = new Vector<StringView>(4);
  rs1.push(sv("gamma" as u8*));
  gs.push(rs0);
  gs.push(rs1);

  // 4. HashMap<i64, Vector<f64>>
  let m = new HashMap<i64, Vector<f64>>(4);
  m.put(10i64, rf0);
  m.put(20i64, rf1);

  // Verify i64 nested vector values & iteration (no aliasing with f64).
  let sumI: i64 = 0;
  for (let i: isize = 0; i < gi.len; i += 1) {
    let row = gi.get(i);
    for (let j: isize = 0; j < row.len; j += 1) {
      sumI += row.get(j);
    }
  }
  if (sumI != 1000000000058i64) return 1;
  if (gi.get(0).get(0) != 1000000000001i64) return 2;
  if (gi.get(0).get(1) != -42i64) return 3;

  // Verify f64 nested vector values & iteration.
  let sumF: f64 = 0.0;
  for (let i: isize = 0; i < gf.len; i += 1) {
    let row = gf.get(i);
    for (let j: isize = 0; j < row.len; j += 1) {
      sumF += row.get(j);
    }
  }
  if (assertNearF64(sumF, 5.0, 1e-12) != 0) return 4;
  if (assertNearF64(gf.get(0).get(0), 3.5, 1e-12) != 0) return 5;
  if (assertNearF64(gf.get(0).get(1), -1.25, 1e-12) != 0) return 6;

  // Verify StringView nested vector values.
  if (assertEqual(gs.len, 2 as isize) != 0) return 7;
  if (assertTrue(gs.get(0).get(0).equals(sv("alpha" as u8*))) != 0) return 8;
  if (assertTrue(gs.get(0).get(1).equals(sv("beta" as u8*))) != 0) return 9;
  if (assertTrue(gs.get(1).get(0).equals(sv("gamma" as u8*))) != 0) return 10;

  // Verify HashMap<i64, Vector<f64>> lookup.
  let got10 = m.get(10i64);
  let got20 = m.get(20i64);
  if (got10 == null || got20 == null) return 11;
  if (assertNearF64(got10.get(0) + got10.get(1), 2.25, 1e-12) != 0) return 12;
  if (assertNearF64(got20.get(0), 2.75, 1e-12) != 0) return 13;

  // Verify class fields holding nested generic containers.
  let h = new NestedHolder();
  h.i64Cols.push(ri0);
  h.f64Cols.push(rf0);
  h.strCols.push(rs0);
  h.f64Map.put(1i64, rf1);
  if (h.i64Cols.get(0).get(0) != 1000000000001i64) return 14;
  if (assertNearF64(h.f64Cols.get(0).get(0), 3.5, 1e-12) != 0) return 15;
  if (assertTrue(h.strCols.get(0).get(0).equals(sv("alpha" as u8*))) != 0) return 16;
  let hg = h.f64Map.get(1i64);
  if (hg == null) return 17;
  if (assertNearF64(hg.get(0), 2.75, 1e-12) != 0) return 18;

  // Verify nested iteration over Vector<Vector<T>> via .iter().
  let iterSumI: i64 = 0;
  let itI = gi.iter();
  while (true) {
    let optRow = itI.next();
    if (optRow == null) break;
    let r = optRow;
    for (let j: isize = 0; j < r.len; j += 1) {
      iterSumI += r.get(j);
    }
  }
  if (iterSumI != 1000000000058i64) return 19;

  // Verify generic type-arg inference over already-specialized nested containers.
  let frI = firstRow(gi);
  let frF = firstRow(gf);
  if (frI.get(0) != 1000000000001i64) return 20;
  if (assertNearF64(frF.get(0), 3.5, 1e-12) != 0) return 21;

  // Verify returning Vector<Vector<T>> from a generic function without manual ownRcElems().
  let wi = wrapInNested<i64>(555i64);
  let wf = wrapInNested<f64>(6.25);
  if (rcStrongCount(wi.get(0) as usize) != 1) return 22;
  if (wi.get(0).get(0) != 555i64) return 22;
  if (rcStrongCount(wf.get(0) as usize) != 1) return 23;
  if (assertNearF64(wf.get(0).get(0), 6.25, 1e-12) != 0) return 23;

  // Verify asSlice() on nested vectors.
  let sI = gi.asSlice();
  let sF = gf.asSlice();
  if (sI.len != 2 || sF.len != 2) return 24;
  if (sI[1].get(0) != 99i64) return 25;
  if (assertNearF64(sF[1].get(0), 2.75, 1e-12) != 0) return 26;

  // Verify HashMap<StringView, Vector<Vector<f64>>>.
  let deep = new HashMap<StringView, Vector<Vector<f64>>>(4);
  deep.put(sv("grid" as u8*), gf);
  let gotDeep = deep.get(sv("grid" as u8*));
  if (gotDeep == null) return 27;
  if (assertNearF64(gotDeep.get(1).get(0), 2.75, 1e-12) != 0) return 28;

  // Verify returning HashMap<i64, Vector<f64>> without manual ownRcValues().
  let autoMap = makeNestedMapAutoRc();
  let av1 = autoMap.get(100i64);
  let av2 = autoMap.get(200i64);
  if (av1 == null || av2 == null) return 29;
  if (rcStrongCount(av1 as usize) != 1) return 33;
  if (rcStrongCount(av2 as usize) != 1) return 34;
  if (assertNearF64(av1.get(0) + av1.get(1), 4.0, 1e-12) != 0) return 30;
  if (assertNearF64(av2.get(0), 9.5, 1e-12) != 0) return 31;

  // Verify auto-RC deep map survives returning inner vectors across helper calls.
  let nestedRet = wrapInNested<i64>(9876543210123i64);
  if (rcStrongCount(nestedRet.get(0) as usize) != 1) return 35;
  if (nestedRet.get(0).get(0) != 9876543210123i64) return 32;

  return 0;
}

export function test_nested_generic_containers_heap(): i32 {
  arenaInit(16);
  // Warmup once so lazy TLSF HeapAllocator header is initialized before measuring arena bytes.
  {
    let w = Vector<i64>.withHeap(4);
    w.free();
  }
  let beforeArena = arenaAllocatedBytes();

  let gi = Vector<Vector<i64>>.withHeap(4);
  gi.ownHeapElems();
  let ri0 = Vector<i64>.withHeap(4);
  ri0.push(1234567890123i64);
  ri0.push(7i64);
  gi.push(ri0);

  let gf = Vector<Vector<f64>>.withHeap(4);
  gf.ownHeapElems();
  let rf0 = Vector<f64>.withHeap(4);
  rf0.push(1.5);
  rf0.push(2.25);
  gf.push(rf0);

  let gs = Vector<Vector<StringView>>.withHeap(4);
  gs.ownHeapElems();
  let rs0 = Vector<StringView>.withHeap(4);
  rs0.push(sv("one" as u8*));
  rs0.push(sv("two" as u8*));
  gs.push(rs0);

  let m = HashMap<i64, Vector<f64>>.withHeap(4);
  m.ownHeapValues();
  let mv = Vector<f64>.withHeap(4);
  mv.push(9.5);
  mv.push(0.5);
  m.put(77i64, mv);

  if (gi.get(0).get(0) != 1234567890123i64) return 1;
  if (gi.get(0).get(1) != 7i64) return 2;
  if (assertNearF64(gf.get(0).get(0) + gf.get(0).get(1), 3.75, 1e-12) != 0) return 3;
  if (assertTrue(gs.get(0).get(1).equals(sv("two" as u8*))) != 0) return 4;
  let got = m.get(77i64);
  if (got == null) return 5;
  if (assertNearF64(got.get(0) + got.get(1), 10.0, 1e-12) != 0) return 6;

  m.free();
  gs.free();
  gf.free();
  gi.free();

  let afterArena = arenaAllocatedBytes();
  if (afterArena != beforeArena) return 7;
  return 0;
}
