// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --check-threads --shared-memory
// Phase 5 tests: `for await` sugar, `pollWithContext(cx)`, and `@worker` annotation checking.
import { arenaInit } from "@modelscript/std/mem/arena";

async function doubleAsync(x: i32): i32 {
  return x * 2;
}

async function* countAsync(n: i32): i32 {
  let i = 0;
  while (i < n) {
    let v = await doubleAsync(i);
    yield v;
    i += 1;
  }
}

async function sumForAwait(n: i32): i32 {
  let total = 0;
  for await (let item in countAsync(n)) {
    total += item;
  }
  return total;
}

@worker
export function computeWorker(x: i32): i32 {
  return x * 3 + 5;
}

export function test_for_await_async_gen(): i32 {
  arenaInit(16);
  // 0 + 2 + 4 + 6 + 8 = 20
  let s = sumForAwait(5).blockOn();
  if (s != 20) return 1;
  return 0;
}

export function test_poll_with_context(): i32 {
  arenaInit(16);
  let fut = doubleAsync(21);
  let done = false;
  let spins = 0;
  while (!done && spins < 16) {
    done = fut.pollWithContext(0);
    spins += 1;
  }
  if (!done) return 1;
  let v = fut.blockOn();
  if (v != 42) return 2;
  return 0;
}

export function test_worker_annotation(): i32 {
  arenaInit(16);
  if (computeWorker(10) != 35) return 1;
  return 0;
}
