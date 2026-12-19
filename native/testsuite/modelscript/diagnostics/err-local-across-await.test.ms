// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot hold @local value across 'await'
import { alloc } from "@modelscript/std/mem/arena";

@local
class ScopedGuard {
  id: i32;
  constructor(id: i32) {
    this.id = id;
  }
  @closes
  unlock(): void {}
}

async function yieldOnce(): i32 {
  return 1;
}

async function badAwait(): i32 {
  let g = new ScopedGuard(1);
  let v = await yieldOnce();
  g.unlock();
  return v;
}

export function main(): i32 {
  return 0;
}
