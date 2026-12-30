// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap stackless generators (`function*` + `yield`).
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";

function* basicSeq(): i32 {
  yield 10;
  yield 20;
  yield 30;
}

export function test_basic_sequence_yield(): i32 {
  let g = basicSeq();
  let v0 = g.next();
  if (v0 == null || v0 != 10) return 1;
  let v1 = g.next();
  if (v1 == null || v1 != 20) return 2;
  let v2 = g.next();
  if (v2 == null || v2 != 30) return 3;
  if (g.next() != null) return 4;
  if (g.next() != null) return 5;
  return 0;
}

function* fibonacci(count: i32): i32 {
  let a = 0;
  let b = 1;
  let i = 0;
  while (i < count) {
    yield a;
    let next = a + b;
    a = b;
    b = next;
    i += 1;
  }
}

export function test_while_loop_fibonacci_gen(): i32 {
  let g = fibonacci(10);
  let sum = 0;
  let last = -1;
  let n = 0;
  while (true) {
    let v = g.next();
    if (v == null) break;
    last = v;
    sum += v;
    n += 1;
  }
  if (n != 10) return 1;
  // 0+1+1+2+3+5+8+13+21+34 = 88
  if (sum != 88) return 2;
  if (last != 34) return 3;
  return 0;
}

function* countByStep(start: i32, limit: i32, step: i32): i32 {
  let cur = start;
  while (cur < limit) {
    yield cur;
    cur += step;
  }
}

export function test_for_in_generator(): i32 {
  let sum = 0;
  let count = 0;
  for (x in countByStep(2, 12, 2)) {
    sum += x;
    count += 1;
  }
  // 2 + 4 + 6 + 8 + 10 = 30
  if (count != 5) return 1;
  if (sum != 30) return 2;
  return 0;
}

function* filteredRange(n: i32): i32 {
  let i = 0;
  while (i < n) {
    i += 1;
    if ((i & 1) == 0) {
      continue;
    }
    if (i > 7) {
      return;
    }
    yield i;
  }
}

export function test_if_else_and_early_return_gen(): i32 {
  let g = filteredRange(20);
  let v0 = g.next();
  let v1 = g.next();
  let v2 = g.next();
  let v3 = g.next();
  let v4 = g.next();
  if (v0 == null || v0 != 1) return 1;
  if (v1 == null || v1 != 3) return 2;
  if (v2 == null || v2 != 5) return 3;
  if (v3 == null || v3 != 7) return 4;
  if (v4 != null) return 5;
  return 0;
}

@effects(no_alloc)
function* zeroAllocSeq(n: i32): i32 {
  let i = 0;
  while (i < n) {
    yield i * 2;
    i += 1;
  }
}

export function test_zero_heap_generator(): i32 {
  arenaInit(16);
  let before = arenaAllocatedBytes();
  let g = zeroAllocSeq(8);
  let sum = 0;
  while (true) {
    let v = g.next();
    if (v == null) break;
    sum += v;
  }
  let after = arenaAllocatedBytes();
  if (after != before) return 1;
  // 0+2+4+6+8+10+12+14 = 56
  if (sum != 56) return 2;
  return 0;
}
