// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: blocking lock guard
import { arenaInit } from "@modelscript/std/mem/arena";
import { Mutex, MutexGuard } from "@modelscript/std/sync/mutex";

struct OneShot {
  done: bool;
  __result: i32;

  poll(): bool {
    if (!this.done) {
      this.done = true;
      return false;
    }
    return true;
  }
}

async function bad(m: Mutex): i32 {
  let g = new MutexGuard(m);
  let v = await OneShot { done: false, __result: 7 };
  g.unlock();
  return v;
}

export function test_err_mutex_guard_across_await(): i32 {
  arenaInit(16);
  let m = new Mutex();
  let fut = bad(m);
  return fut.blockOn();
}
