// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase E4: Mutable closure capture auto-boxing tests.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";

function callZero(f: () => i32): i32 {
  return f();
}

// Test 1: Non-escaping callback accumulation
export function test_non_escaping_accumulation(): i32 {
  arenaInit(64);
  let vec = new Vector<i32>(4);
  vec.push(10);
  vec.push(20);
  vec.push(12);
  let sum = 0;
  vec.forEach((x: i32) => {
    sum += x;
  });
  if (sum != 42) return 1;
  return 0;
}

// Test 2: Escaping stateful closure factory
function makeCounter(start: i32): () => i32 {
  let n = start;
  return () => {
    n += 1;
    return n;
  };
}

export function test_escaping_counter_factory(): i32 {
  arenaInit(64);
  let c1 = makeCounter(0);
  let c2 = makeCounter(100);
  if (c1() != 1) return 1;
  if (c1() != 2) return 2;
  if (c2() != 101) return 3;
  if (c1() != 3) return 4;
  if (c2() != 102) return 5;
  return 0;
}

// Test 3: Two sibling closures sharing one mutable variable
export function test_sibling_closures_shared_state(): i32 {
  arenaInit(64);
  let count = 0;
  let inc = (): i32 => {
    count += 1;
    return count;
  };
  let dec = (): i32 => {
    count -= 1;
    return count;
  };
  let get = (): i32 => count;

  if (get() != 0) return 1;
  if (inc() != 1) return 2;
  if (inc() != 2) return 3;
  if (get() != 2) return 4;
  if (dec() != 1) return 5;
  if (count != 1) return 6;
  count = 10;
  if (get() != 10) return 7;
  if (inc() != 11) return 8;
  if (callZero(get) != 11) return 9;
  if (callZero(inc) != 12) return 10;
  if (callZero(dec) != 11) return 11;
  return 0;
}

// Test 4: Outer mutation after closure creation (read-only capture, mutated in enclosing function)
function makeLateUpdatedReader(initVal: i32): () => i32 {
  let x = initVal;
  let read = (): i32 => x;
  x = initVal + 32;
  return read;
}

export function test_outer_mutation_after_capture(): i32 {
  arenaInit(64);
  let x = 10;
  let read = (): i32 => x;
  if (read() != 10) return 1;
  if (callZero(read) != 10) return 2;
  x = 42;
  if (read() != 42) return 3;
  if (callZero(read) != 42) return 4;
  x += 8;
  if (read() != 50) return 5;
  if (callZero(read) != 50) return 6;

  // Escaping reader whose captured variable was mutated after closure creation
  let escapedRead = makeLateUpdatedReader(10);
  if (escapedRead() != 42) return 7;
  return 0;
}

// Test 5: Inner shadowing does NOT corrupt outer variable
export function test_inner_shadowing(): i32 {
  arenaInit(64);
  let x = 1;
  let bump = (): i32 => {
    x += 1;
    return x;
  };
  let shadowLet = (): i32 => {
    let x = 99;
    x += 1;
    return x;
  };
  let shadowParam = (x: i32): i32 => {
    x += 10;
    return x;
  };

  if (bump() != 2) return 1;
  if (shadowLet() != 100) return 2;
  if (x != 2) return 3;
  if (shadowParam(5) != 15) return 4;
  if (x != 2) return 5;
  if (bump() != 3) return 6;

  // Inner block shadowing in enclosing function
  {
    let x = 500;
    x += 1;
    if (x != 501) return 7;
  }
  if (x != 3) return 8;
  return 0;
}
