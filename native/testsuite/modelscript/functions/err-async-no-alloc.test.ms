// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=kernel
// expect-error: violates 'target 'kernel'' (allocates)
import { alloc } from "@modelscript/std/mem/arena";

struct SimpleFuture {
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

async function step1(x: i32): i32 {
  let v = await SimpleFuture { remaining: 1, __result: x + 1 };
  return v;
}

async function bad(x: i32): i32 {
  let p = alloc(64);
  let v = await step1(x);
  return v + (p as i32);
}

export function main(): i32 {
  return bad(1).blockOn();
}
