// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 tests: async generators (`async function*` + `await` + `yield`).
import { arenaInit } from "@modelscript/std/mem/arena";

async function addOne(x: i32): i32 {
  return x + 1;
}

async function* countAsync(n: i32): i32 {
  let i = 0;
  while (i < n) {
    let v = await addOne(i);
    yield v;
    i += 1;
  }
}

async function* evensAsync(limit: i32): i32 {
  let i = 0;
  while (i < limit) {
    let cur = await addOne(i - 1);
    if ((cur % 2) == 0) {
      yield cur;
    }
    if (cur >= 6) {
      return;
    }
    i += 1;
  }
}

async function consumeCount(n: i32): i32 {
  let g = countAsync(n);
  let sum = 0;
  while (true) {
    let item = await g.next();
    if (item == null) break;
    sum += item!;
  }
  return sum;
}

export function test_async_gen_block_on(): i32 {
  arenaInit(16);
  let g = countAsync(4);
  let a = g.next().blockOn();
  let b = g.next().blockOn();
  let c = g.next().blockOn();
  let d = g.next().blockOn();
  let e = g.next().blockOn();
  if (a == null || a! != 1) return 1;
  if (b == null || b! != 2) return 2;
  if (c == null || c! != 3) return 3;
  if (d == null || d! != 4) return 4;
  if (e != null) return 5;
  return 0;
}

export function test_async_gen_await_loop(): i32 {
  arenaInit(16);
  let s = consumeCount(5).blockOn();
  // 1 + 2 + 3 + 4 + 5 = 15
  if (s != 15) return 1;
  return 0;
}

export function test_async_gen_filter_and_early_return(): i32 {
  arenaInit(16);
  let g = evensAsync(20);
  let sum = 0;
  let count = 0;
  while (true) {
    let item = g.next().blockOn();
    if (item == null) break;
    sum += item!;
    count += 1;
  }
  // Yields: 0, 2, 4, 6 then early return at cur == 6
  if (count != 4) return 1;
  if (sum != 12) return 2;
  return 0;
}
