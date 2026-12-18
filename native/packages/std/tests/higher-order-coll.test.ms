// SPDX-License-Identifier: AGPL-3.0-or-later
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector, foldVector, mapVector, sortBy } from "@modelscript/std/coll";
import { Option, andThenOption, mapOption, none, some } from "@modelscript/std/core";
import { assertEqual, assertFalse, assertTrue } from "@modelscript/std/test/assert";

function timesThree(x: i32): i32 {
  return x * 3;
}

export function test_vector_higher_order(): i32 {
  arenaInit(16);
  let v = new Vector<i32>(4);
  v.push(1);
  v.push(2);
  v.push(3);
  v.push(4);
  v.push(5);

  // forEach with mutable closure capture
  let sum = 0;
  v.forEach((x: i32) => {
    sum += x;
  });
  if (assertEqual(sum, 15) != 0) return 1;

  // filter
  let evens = v.filter((x: i32) => x % 2 == 0);
  if (assertEqual(evens.len, 2 as isize) != 0) return 2;
  if (assertEqual(evens.get(0), 2) != 0) return 3;
  if (assertEqual(evens.get(1), 4) != 0) return 4;

  // any / all
  if (assertTrue(v.any((x: i32) => x == 4)) != 0) return 5;
  if (assertFalse(v.any((x: i32) => x > 10)) != 0) return 6;
  if (assertTrue(v.all((x: i32) => x > 0)) != 0) return 7;
  if (assertFalse(v.all((x: i32) => x < 5)) != 0) return 8;

  let empty = new Vector<i32>(2);
  if (assertFalse(empty.any((x: i32) => x == 0)) != 0) return 9;
  if (assertTrue(empty.all((x: i32) => x == 0)) != 0) return 10;

  return 0;
}

export function test_map_and_fold_vector(): i32 {
  arenaInit(16);
  let nums = new Vector<i32>(4);
  nums.push(1);
  nums.push(2);
  nums.push(3);
  nums.push(4);

  // mapVector<i32, i32>
  let doubled = mapVector<i32, i32>(nums, (x: i32) => x * 2);
  if (assertEqual(doubled.len, 4 as isize) != 0) return 1;
  if (assertEqual(doubled.get(0), 2) != 0) return 2;
  if (assertEqual(doubled.get(3), 8) != 0) return 3;

  // mapVector<i32, f64> (distinct mangling from (i32) => i32, lossless f64)
  let scaled = mapVector<i32, f64>(nums, (x: i32) => (x as f64) * 1.5);
  if (assertEqual(scaled.len, 4 as isize) != 0) return 4;
  if (assertEqual(scaled.get(0), 1.5) != 0) return 5;
  if (assertEqual(scaled.get(1), 3.0) != 0) return 6;
  if (assertEqual(scaled.get(2), 4.5) != 0) return 7;
  if (assertEqual(scaled.get(3), 6.0) != 0) return 8;

  // Type inference on mapVector without explicit type args
  let shifted = mapVector(nums, (x: i32) => x + 10);
  if (assertEqual(shifted.get(0), 11) != 0) return 9;

  // Vector<f64> higher-order methods (f64 argument passing to closure)
  let above3 = scaled.filter((x: f64) => x > 3.5);
  if (assertEqual(above3.len, 2 as isize) != 0) return 10;
  if (assertEqual(above3.get(0), 4.5) != 0) return 11;
  let fsum = 0.0;
  above3.forEach((x: f64) => {
    fsum += x;
  });
  if (assertEqual(fsum, 10.5) != 0) return 12;
  if (assertTrue(above3.any((x: f64) => x > 5.0)) != 0) return 15;
  if (assertFalse(above3.any((x: f64) => x > 10.0)) != 0) return 16;
  if (assertTrue(above3.all((x: f64) => x > 4.0)) != 0) return 17;
  if (assertFalse(above3.all((x: f64) => x > 5.0)) != 0) return 18;

  // Named function passed to mapVector
  let tripled = mapVector(nums, timesThree);
  if (assertEqual(tripled.get(2), 9) != 0) return 19;

  // mapVector<f64, bool> (distinct Fn mangling + f64 param)
  let flags = mapVector(scaled, (x: f64) => x > 3.5);
  if (assertEqual(flags.len, 4 as isize) != 0) return 20;
  if (assertFalse(flags.get(0)) != 0) return 21;
  if (assertTrue(flags.get(2)) != 0) return 22;

  // foldVector with i32 and f64 accumulators
  let prod = foldVector<i32, i32>(nums, 1, (acc: i32, x: i32) => acc * x);
  if (assertEqual(prod, 24) != 0) return 13;

  let weighted = foldVector(nums, 0.5, (acc: f64, x: i32) => acc + (x as f64) * 0.25);
  if (assertEqual(weighted, 3.0) != 0) return 14;

  return 0;
}

export function test_option_higher_order(): i32 {
  arenaInit(16);
  let calls = 0;
  let a: Option<i32> = some<i32>(21);
  let b: Option<i32> = none<i32>();

  // unwrapOrElse should be lazy on `some`
  let v1 = a.unwrapOrElse(() => {
    calls += 1;
    return 99;
  });
  if (assertEqual(v1, 21) != 0) return 1;
  if (assertEqual(calls, 0) != 0) return 2;

  let v2 = b.unwrapOrElse(() => {
    calls += 1;
    return 99;
  });
  if (assertEqual(v2, 99) != 0) return 3;
  if (assertEqual(calls, 1) != 0) return 4;

  // unwrapOrElse on Option<f64>
  let nf: Option<f64> = none<f64>();
  if (assertEqual(nf.unwrapOrElse(() => 3.25), 3.25) != 0) return 5;

  // mapOption (i32 -> i32, i32 -> f64, none -> none)
  let m1 = mapOption(a, (x: i32) => x * 2);
  if (assertTrue(m1.isSome()) != 0) return 6;
  if (assertEqual(m1.unwrapOr(0), 42) != 0) return 7;

  let m2 = mapOption(a, (x: i32) => (x as f64) * 0.5);
  if (assertTrue(m2.isSome()) != 0) return 8;
  if (assertEqual(m2.unwrapOr(0.0), 10.5) != 0) return 9;

  let m3 = mapOption(b, (x: i32) => x + 1);
  if (assertTrue(m3.isNone()) != 0) return 10;

  // andThenOption
  let c1 = andThenOption(a, (x: i32) => {
    if (x > 10) return some<i32>(x + 5);
    return none<i32>();
  });
  if (assertEqual(c1.unwrapOr(-1), 26) != 0) return 11;

  let c2 = andThenOption(a, (x: i32) => {
    if (x > 100) return some<i32>(x);
    return none<i32>();
  });
  if (assertTrue(c2.isNone()) != 0) return 12;

  let c3 = andThenOption(b, (x: i32) => some(x * 3));
  if (assertTrue(c3.isNone()) != 0) return 13;

  // Cross-type f64 <-> i32 Option transformations
  let mf = mapOption(some<f64>(2.5), (x: f64) => (x * 2.0) as i32);
  if (assertEqual(mf.unwrapOr(0), 5) != 0) return 14;

  let cf = andThenOption(some<i32>(3), (x: i32) => some<f64>((x as f64) * 1.5));
  if (assertEqual(cf.unwrapOr(0.0), 4.5) != 0) return 15;

  return 0;
}

export function test_map_vector_option(): i32 {
  arenaInit(16);
  let nums = new Vector<i32>(2);
  let i = 0;
  while (i < 14) {
    nums.push(i);
    i += 1;
  }

  // Non-capturing closure returning some<i32> / none<i32>
  let mapped1 = mapVector<i32, Option<i32>>(nums, (x: i32) => {
    if (x % 2 == 0) return some<i32>(x * 10);
    return none<i32>();
  });
  if (assertEqual(mapped1.len, 14 as isize) != 0) return 1;

  i = 0;
  while (i < 14) {
    let opt = mapped1.get(i as isize);
    if (i % 2 == 0) {
      if (assertTrue(opt.isSome()) != 0) return 2;
      if (assertFalse(opt.isNone()) != 0) return 3;
      if (assertEqual(opt.unwrap(), i * 10) != 0) return 4;
    } else {
      if (assertTrue(opt.isNone()) != 0) return 5;
      if (assertFalse(opt.isSome()) != 0) return 6;
    }
    i += 1;
  }

  // Capturing closure returning some<i32> / none<i32>
  let offset = 100;
  let threshold = 5;
  let mapped2 = mapVector<i32, Option<i32>>(nums, (x: i32) => {
    if (x >= threshold) return some<i32>(x + offset);
    return none<i32>();
  });
  if (assertEqual(mapped2.len, 14 as isize) != 0) return 7;

  i = 0;
  while (i < 14) {
    let opt = mapped2.get(i as isize);
    if (i >= 5) {
      if (assertTrue(opt.isSome()) != 0) return 8;
      if (assertFalse(opt.isNone()) != 0) return 9;
      if (assertEqual(opt.unwrap(), i + 100) != 0) return 10;
    } else {
      if (assertTrue(opt.isNone()) != 0) return 11;
      if (assertFalse(opt.isSome()) != 0) return 12;
    }
    i += 1;
  }

  return 0;
}

export function test_generic_methods_and_sort_by(): i32 {
  arenaInit(16);
  let v = new Vector<i32>(4);
  for (let i = 0; i < 6; i += 1) {
    v.push(i + 1);
  }

  // Vector<T>.map<U> and Vector<T>.fold<U> with explicit <U> and chained calls
  let scaledSum = v
    .map<f64>((x: i32) => (x as f64) * 1.5)
    .filter((d: f64) => d > 4.0)
    .fold<f64>(0.0, (acc: f64, d: f64) => acc + d);
  // Elements > 4.0 from [1.5, 3.0, 4.5, 6.0, 7.5, 9.0] sum to 27.0
  if (assertEqual(scaledSum, 27.0) != 0) return 1;

  // Inferred <U> on Vector<T>.map + Option<T>.map<U> + Option<T>.andThen<U>
  let mapped = v.map((x: i32) => x * 10);
  if (assertEqual(mapped.len, 6 as isize) != 0) return 2;
  if (assertEqual(mapped.get(5), 60) != 0) return 3;

  let baseOpt = some<i32>(7);
  let bias = 3;
  let o1 = baseOpt
    .map<i32>((x: i32) => x + bias)
    .andThen<i32>((x: i32) => some<i32>(x * 2) if x >= 10 else none<i32>());
  if (assertEqual(o1.unwrapOr(-1), 20) != 0) return 4;

  let oEmpty = none<i32>().map<f64>((x: i32) => (x as f64) * 2.0);
  if (assertTrue(oEmpty.isNone()) != 0) return 5;

  // sortBy<T> on > 16 elements (quicksort path) + Vector<T>.sortBy (<= 16 insertion path)
  let unsorted = new Vector<i32>(24);
  for (let i = 0; i < 24; i += 1) {
    unsorted.push((i * 7 + 5) % 24);
  }
  unsorted.sortBy((a: i32, b: i32) => b - a);
  for (let i: isize = 0; i < unsorted.len; i += 1) {
    if (assertEqual(unsorted.get(i), (23 - (i as i32))) != 0) return 6;
  }

  let small = new Vector<i32>(5);
  small.push(40);
  small.push(10);
  small.push(50);
  small.push(20);
  small.push(30);
  sortBy<i32>(small.data, small.len, (a: i32, b: i32) => a - b);
  if (assertEqual(small.get(0), 10) != 0) return 7;
  if (assertEqual(small.get(4), 50) != 0) return 8;

  return 0;
}
