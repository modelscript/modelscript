// SPDX-License-Identifier: AGPL-3.0-or-later
// Mutual-exclusion lock backed by an atomic i32 state (`0 = unlocked`, `1 = locked`).
// Uses `atomicCas` for lock acquisition and `atomicStore` + `atomicNotify` on unlock.
import { alloc } from "@modelscript/std/mem/arena";
import { panic } from "@modelscript/std/core/panic";

export class Mutex {
  private state: i32*;

  constructor() {
    let p = alloc(4) as i32*;
    atomicStore(p, 0, 0);
    this.state = p;
  }

  isLocked(): bool {
    return atomicLoad(this.state, 0) != 0;
  }

  tryLock(): bool {
    return atomicCas(this.state, 0, 1, 0) == 0;
  }

  lock(): void {
    if (!this.tryLock()) panic("Mutex.lock: deadlock (already held)" as u8*);
  }

  unlock(): void {
    if (atomicExchange(this.state, 0, 0) == 0) panic("Mutex.unlock: not locked" as u8*);
    atomicNotify(this.state, 1);
  }
}
