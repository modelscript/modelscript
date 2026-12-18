// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests stackless zero-heap `async` / `await` state-machine lowering:
// - Custom multi-step pending futures (`poll(): bool` with `__result` or `result`)
// - Nested `async function` calls preserving locals across multiple suspensions
// - Manual `poll()` stepping verifying real pending yields (`polls > 0`)
// - `.blockOn()` direct execution
// - `await` inside `while` and `if/else` control flow
// - Zero WASM heap growth across 10,000 calls and `@effects(no_alloc)` compatibility
// - Contextual keywords: `let async = 1; let await = 2;` continue to work as identifiers

struct CountdownFuture {
  remaining: i32;
  __result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

struct AltResultFuture {
  remaining: i32;
  result: i32;

  poll(): bool {
    if (this.remaining > 0) {
      this.remaining -= 1;
      return false;
    }
    return true;
  }
}

async function step1(x: i32): i32 {
  let v = await CountdownFuture { remaining: 2, __result: x * 2 + 3 };
  return v + 1;
}

async function step2(y: i32): i32 {
  let v = await AltResultFuture { remaining: 2, result: y + 10 };
  return v * 3;
}

async function compute(x: i32): i32 {
  let bonus = x + 5;
  let a = await step1(x);
  let b = await step2(a);
  return a + b + bonus;
}

async function sumWithLoop(n: i32): i32 {
  let acc = 0;
  let i = 1;
  while (i <= n) {
    if (i % 2 == 1) {
      let v = await CountdownFuture { remaining: 1, __result: i * 10 };
      acc += v;
    } else {
      let v2 = await CountdownFuture { remaining: 1, __result: i };
      acc += v2;
    }
    i += 1;
  }
  return acc;
}

@effects(no_alloc)
function runComputeNoAlloc(x: i32): i32 {
  return compute(x).blockOn();
}

export function test_manual_poll_stepping(): i32 {
  // For x = 10:
  //   bonus = 15
  //   step1(10) = (10 * 2 + 3) + 1 = 24  (yields false twice)
  //   step2(24) = (24 + 10) * 3 = 102    (yields false twice)
  //   compute(10) = 24 + 102 + 15 = 141
  let fut = compute(10);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 4) return 1;
  if (!fut.__done) return 2;
  if (fut.__result != 141) return 3;
  // Re-polling a completed future returns true immediately
  if (!fut.poll()) return 4;
  return 0;
}

export function test_block_on_and_control_flow(): i32 {
  let r1 = compute(10).blockOn();
  if (r1 != 141) return 1;

  // sumWithLoop(4): i=1 -> 10, i=2 -> 2, i=3 -> 30, i=4 -> 4 => 46
  let fut = sumWithLoop(4);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 4) return 2;
  if (fut.__result != 46) return 3;

  if (sumWithLoop(4).blockOn() != 46) return 4;
  return 0;
}

export function test_zero_heap_growth_10000_calls(): i32 {
  // For x = 5:
  //   bonus = 10
  //   step1(5) = (5 * 2 + 3) + 1 = 14
  //   step2(14) = (14 + 10) * 3 = 72
  //   compute(5) = 14 + 72 + 10 = 96
  let beforePages = memory.grow(0);
  let total = 0;
  for (let i = 0; i < 10000; i += 1) {
    total += runComputeNoAlloc(5);
  }
  let afterPages = memory.grow(0);
  if (afterPages != beforePages) return 1;
  if (total != 960000) return 2;
  return 0;
}

export function test_contextual_async_await_identifiers(): i32 {
  let async = 1;
  let await = 2;
  if (async != 1) return 1;
  if (await != 2) return 2;
  let sum = async + await;
  if (sum != 3) return 3;
  return 0;
}
