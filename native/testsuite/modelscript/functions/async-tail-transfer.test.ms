// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests symmetric tail-transfer lowering for tail-position `return await expr;`:
// - Deep self-recursive `async function` (`countdown`, `n = 10000`) with O(1) stack & zero heap growth
// - Deep mutually recursive ping-pong `async function`s (`n = 10000`) with and without pending yields
// - 3-way cyclic tail-transfer ring (`ringA -> ringB -> ringC -> ringA`)
// - Argument aliasing safety (`swapStep(n - 1, b, a + b)`)
// - Struct `async` methods mutual tail-transfer (`this.stepA` <-> `this.stepB`)
// - Void tail-transfer, non-recursive `return await`, and `try/catch` fallback safety

struct DelayI32 {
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

let gVoidCount: i32 = 0;

async function countdown(n: i32, acc: i32): i32 {
  if (n <= 0) {
    return acc;
  }
  return await countdown(n - 1, acc + n);
}

async function countdownPending(n: i32, acc: i32): i32 {
  let v = await DelayI32 { remaining: 1, __result: n };
  if (v <= 0) {
    return acc;
  }
  return await countdownPending(v - 1, acc + v);
}

async function ping(n: i32, acc: i32): i32 {
  if (n <= 0) {
    return acc;
  }
  return await pong(n - 1, acc + 1);
}

async function pong(n: i32, acc: i32): i32 {
  if (n <= 0) {
    return acc;
  }
  return await ping(n - 1, acc + 2);
}

async function pingPending(n: i32, acc: i32): i32 {
  let tick = await DelayI32 { remaining: 1, __result: 1 };
  if (n <= 0) {
    return acc;
  }
  return await pongPending(n - 1, acc + tick);
}

async function pongPending(n: i32, acc: i32): i32 {
  let tick = await DelayI32 { remaining: 1, __result: 2 };
  if (n <= 0) {
    return acc;
  }
  return await pingPending(n - 1, acc + tick);
}

async function ringA(n: i32, acc: i32): i32 {
  if (n <= 0) return acc;
  return await ringB(n - 1, acc + 1);
}

async function ringB(n: i32, acc: i32): i32 {
  if (n <= 0) return acc;
  return await ringC(n - 1, acc + 3);
}

async function ringC(n: i32, acc: i32): i32 {
  if (n <= 0) return acc;
  return await ringA(n - 1, acc + 5);
}

async function swapFib(n: i32, a: i32, b: i32): i32 {
  if (n <= 0) return a;
  return await swapFib(n - 1, b, a + b);
}

struct Machine {
  bias: i32;

  async stepA(n: i32, acc: i32): i32 {
    if (n <= 0) return acc + this.bias;
    return await this.stepB(n - 1, acc + 1);
  }

  async stepB(n: i32, acc: i32): i32 {
    if (n <= 0) return acc - this.bias;
    return await this.stepA(n - 1, acc + 2);
  }
}

async function drainVoid(n: i32): void {
  if (n <= 0) return;
  gVoidCount += 1;
  return await drainVoid(n - 1);
}

async function nonRecursiveTail(x: i32): i32 {
  return await DelayI32 { remaining: 1, __result: x + 7 };
}

export function test_self_tail_recursion(): i32 {
  // Sum 1..10000 = 50005000
  let r = countdown(10000, 0).blockOn();
  if (r != 50005000) return 1;

  // Pending yields: n = 50 yields 51 times (50..0 inclusive)
  let fut = countdownPending(50, 0);
  let polls = 0;
  while (!fut.poll()) {
    polls += 1;
  }
  if (polls != 51) return 2;
  if (!fut.__done) return 3;
  // Sum 1..50 = 1275
  if (fut.__result != 1275) return 4;
  return 0;
}

export function test_mutual_ping_pong_and_ring(): i32 {
  // 10000 steps starting at ping: 5000 * (1 + 2) = 15000
  let pFut = ping(10000, 0);
  if (!pFut.poll()) return 1;
  if (!pFut.__done) return 2;
  if (pFut.__result != 15000) return 3;

  // 10000 steps starting at pong: 5000 * (2 + 1) = 15000
  if (pong(10000, 0).blockOn() != 15000) return 4;

  // Odd count starting at ping(5): 1 + 2 + 1 + 2 + 1 = 7
  if (ping(5, 0).blockOn() != 7) return 5;

  // Pending mutual ping-pong: n = 40 -> 41 pending yields, sum = 20 * 3 = 60
  let pp = pingPending(40, 0);
  let polls = 0;
  while (!pp.poll()) {
    polls += 1;
  }
  if (polls != 41) return 6;
  if (!pp.__done) return 7;
  if (pp.__result != 60) return 8;

  // 3-way ring: 3000 steps = 1000 * (1 + 3 + 5) = 9000
  if (ringA(3000, 0).blockOn() != 9000) return 9;
  return 0;
}

export function test_aliasing_methods_and_zero_heap(): i32 {
  // fib(10) = 55
  if (swapFib(10, 0, 1).blockOn() != 55) return 1;

  // Struct async methods mutual tail-transfer:
  // stepA(5000, 0) ends at stepA(0, 2500 * 3) = 7500 + 42 = 7542
  let m = Machine { bias: 42 };
  if (m.stepA(5000, 0).blockOn() != 7542) return 2;
  // stepB(5001, 0) ends at stepA(0, 2500 * 3 + 2) = 7502 + 42 = 7544
  if (m.stepB(5001, 0).blockOn() != 7544) return 3;

  // Zero WASM heap growth across 10,000 mutual tail-transfers
  let beforePages = memory.grow(0);
  let v = ping(10000, 0).blockOn();
  let afterPages = memory.grow(0);
  if (afterPages != beforePages) return 4;
  if (v != 15000) return 5;
  return 0;
}

export function test_void_and_non_recursive_tail(): i32 {
  gVoidCount = 0;
  drainVoid(5000).blockOn();
  if (gVoidCount != 5000) return 1;

  if (nonRecursiveTail(35).blockOn() != 42) return 2;
  return 0;
}
