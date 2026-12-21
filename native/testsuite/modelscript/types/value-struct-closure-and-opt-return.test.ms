// SPDX-License-Identifier: AGPL-3.0-or-later
import { String } from "@modelscript/std/text/string";
import {
  BTreeMap,
  FilterIter,
  HashMap,
  HashMapEntry,
  HashMapIter,
  MapIter,
  foldIter,
} from "@modelscript/std/coll";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

export function test_value_struct_closure_adapters(): i32 {
  let m = new HashMap<i32, i32>(8);
  m.put(1, 10);
  m.put(2, 20);
  m.put(3, 30);

  // FilterIter with always-true predicate
  let filtAll = new FilterIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>>(
    m.iter(),
    (e: HashMapEntry<i32, i32>): bool => true
  );
  let kSumAll = 0;
  let vSumAll = 0;
  let cAll = 0;
  for (let e in filtAll) {
    kSumAll += e.key;
    vSumAll += e.value;
    cAll += 1;
  }
  if (cAll != 3) return 1;
  if (kSumAll != 6) return 2;
  if (vSumAll != 60) return 3;

  // FilterIter inspecting struct field
  let filtEven = new FilterIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>>(
    m.iter(),
    (e: HashMapEntry<i32, i32>): bool => e.key >= 2
  );
  let kSumEven = 0;
  let vSumEven = 0;
  let cEven = 0;
  for (let e in filtEven) {
    kSumEven += e.key;
    vSumEven += e.value;
    cEven += 1;
  }
  if (cEven != 2) return 4;
  if (kSumEven != 5) return 5;
  if (vSumEven != 50) return 6;

  // MapIter reading struct fields
  let mapped = new MapIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>, i32>(
    m.iter(),
    (e: HashMapEntry<i32, i32>): i32 => e.key * 100 + e.value
  );
  let mSum = 0;
  let mCount = 0;
  for (let x in mapped) {
    mSum += x;
    mCount += 1;
  }
  if (mCount != 3 || mSum != 660) return 7;

  // foldIter reading struct fields
  let folded = foldIter<HashMapIter<i32, i32>, HashMapEntry<i32, i32>, i32>(
    m.iter(),
    0,
    (acc: i32, e: HashMapEntry<i32, i32>): i32 => acc + e.key + e.value
  );
  if (folded != 66) return 8;

  return 0;
}

export function test_nullable_value_struct_return_no_alias(): i32 {
  let sm = new BTreeMap<String, i32>();
  sm.set(sv("delta" as u8*), 4);
  sm.set(sv("alpha" as u8*), 1);
  sm.set(sv("charlie" as u8*), 3);
  sm.set(sv("bravo" as u8*), 2);

  // Calling sv("delta") / sv("zzzzz") AFTER sm.maxKey() MUST NOT clobber xk.
  let xk: String? = sm.maxKey();
  if (xk == null) return 1;
  let _clobber = sv("zzzzz" as u8*);
  unsafe {
    if (xk.data[0] != 100u8) return 20;
  }
  if (!xk.equals(sv("delta" as u8*))) return 2;

  let mk: String? = sm.minKey();
  if (mk == null) return 3;
  let _clobber2 = sv("yyyyy" as u8*);
  unsafe {
    if (mk.data[0] != 97u8) return 21;
  }
  if (!mk.equals(sv("alpha" as u8*))) return 4;

  // Check xk is STILL intact after minKey() and more sv() calls.
  unsafe {
    if (xk.data[0] != 100u8 || !xk.equals(sv("delta" as u8*))) return 5;
  }

  return 0;
}
