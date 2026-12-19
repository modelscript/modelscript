// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --shared-memory
// Verifies Wave S10C:
// - `Send` and `Sync` marker interfaces from `@modelscript/std/core/ops`
// - Valid `threadSpawn` context arguments (scalars, structurally `Send` structs, explicit `Send`/`Sync`)
// - Non-capturing and capturing async closures (`(...) => { ... await ... }`) lowered to zero-heap Future state machines
import { Send, Sync } from "@modelscript/std/core/ops";

struct SafePayload {
  id: i32;
  weight: i64;
}

struct MarkedSend implements Send {
  raw: u8*;
}

struct MarkedSync implements Sync {
  raw: u8*;
}

function dummyWorker(_arg: usize): void {}

function checkValidSpawns(): i32 {
  let payload = SafePayload { id: 1, weight: 2 as i64 };
  let marked = MarkedSend { raw: 0 as u8* };
  let synced = MarkedSync { raw: 0 as u8* };
  let _t0 = threadSpawn(dummyWorker, 0, 42);
  let _t1 = threadSpawn(dummyWorker, 0, payload);
  let _t2 = threadSpawn(dummyWorker, 0, marked);
  let _t3 = threadSpawn(dummyWorker, 0, synced);
  return 0;
}

struct StepFuture {
  rem: i32;
  __result: i32;

  poll(): bool {
    if (this.rem > 0) {
      this.rem -= 1;
      return false;
    }
    return true;
  }
}

async function addOneAsync(x: i32): i32 {
  let v = await StepFuture { rem: 1, __result: x + 1 };
  return v;
}

async function mulTwoAsync(x: i32): i32 {
  let v = await StepFuture { rem: 2, __result: x * 2 };
  return v;
}

export function test_send_sync_markers_and_valid_spawns(): i32 {
  // Ensures `checkValidSpawns` is type-checked under `--shared-memory` without spawning a worker thread.
  let neverRun = false;
  if (neverRun) return checkValidSpawns();
  return 0;
}

export function test_non_capturing_async_lambda(): i32 {
  let f = (x: i32): i32 => {
    let a = await addOneAsync(x);
    let b = await mulTwoAsync(a);
    return b + 3;
  };
  let r = f(10).blockOn();
  // (10 + 1) * 2 + 3 = 25
  if (r != 25) return 1;
  return 0;
}

export function test_non_capturing_async_expr_lambda(): i32 {
  let g = (x: i32) => await addOneAsync(x + 5);
  let r = g(7).blockOn();
  if (r != 13) return 1;
  return 0;
}

export function test_capturing_async_lambda(): i32 {
  let offset = 10;
  let scale = 3;
  let h = (x: i32): i32 => {
    let a = await addOneAsync(x + offset);
    let b = await mulTwoAsync(a);
    return b + scale;
  };
  let r = h(4).blockOn();
  // (4 + 10 + 1) * 2 + 3 = 33
  if (r != 33) return 1;
  return 0;
}

export function test_capturing_async_lambda_with_local_inference(): i32 {
  let bias = 100;
  let h = (x: i32) => {
    let a = await addOneAsync(x);
    return a + bias;
  };
  let r = h(20).blockOn();
  if (r != 121) return 1;
  return 0;
}

class AsyncHolder {
  base: i32;

  constructor(base: i32) {
    this.base = base;
  }

  run(delta: i32): i32 {
    let f = (x: i32): i32 => {
      let a = await addOneAsync(x + this.base);
      return a + delta;
    };
    return f(5).blockOn();
  }
}

export function test_async_lambda_capturing_this(): i32 {
  let holder = new AsyncHolder(40);
  let r = holder.run(7);
  // (5 + 40 + 1) + 7 = 53
  if (r != 53) return 1;
  return 0;
}

export function test_explicit_async_lambda_no_await(): i32 {
  let f = async () => 42;
  if (f().blockOn() != 42) return 1;
  let g = async x => x + 10;
  if (g(5).blockOn() != 15) return 2;
  let h = async (x: i32): i32 => {
    let a = await addOneAsync(x);
    return a * 2;
  };
  if (h(10).blockOn() != 22) return 3;
  return 0;
}
