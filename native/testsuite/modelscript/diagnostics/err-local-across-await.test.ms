// SPDX-License-Identifier: AGPL-3.0-or-later
// expect-error: cannot hold @local value across 'await'
import { Closeable } from "@modelscript/std/core/closeable";
import { alloc } from "@modelscript/std/mem/arena";
import { Mutex } from "@modelscript/std/sync/mutex";

class ScopedGuard implements Closeable {
  id: i32;
  private mutex: Mutex;
  private active: bool;
  constructor(id: i32, m: Mutex) {
    this.id = id;
    this.mutex = m;
    this.active = true;
    m.lock();
  }
  unlock(): void {
    if (this.active) {
      this.active = false;
      this.mutex.unlock();
    }
  }
  close(): void {
    this.unlock();
  }
}

async function yieldOnce(): i32 {
  return 1;
}

async function badAwait(m: Mutex): i32 {
  let g = new ScopedGuard(1, m);
  let v = await yieldOnce();
  g.unlock();
  return v;
}

export function main(): i32 {
  return 0;
}
