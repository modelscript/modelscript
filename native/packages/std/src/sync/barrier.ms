// SPDX-License-Identifier: AGPL-3.0-or-later
// Reusable cyclic barrier coordinating a fixed number of `parties`.
// Uses a generation counter guarded by `Mutex` with `atomicWait32` / `atomicNotify`.
import { Mutex } from "@modelscript/std/sync/mutex";

export class Barrier {
  private target: i32;
  private waiting: i32;
  private gen: i32;
  private lock: Mutex;

  constructor(parties: i32) {
    this.target = parties if parties >= 1 else 1;
    this.waiting = 0;
    atomicStore(&this.gen, 0, 0);
    this.lock = new Mutex();
  }

  parties(): i32 {
    return this.target;
  }

  // Blocks until `parties()` callers reach this barrier for the current generation.
  // Returns `true` for the single leader caller that trips the barrier, `false` otherwise.
  wait(): bool {
    this.lock.lock();
    let myGen = atomicLoad(&this.gen, 0);
    this.waiting += 1;
    if (this.waiting >= this.target) {
      this.waiting = 0;
      atomicStore(&this.gen, myGen + 1, 0);
      this.lock.unlock();
      atomicNotify(&this.gen, -1);
      return true;
    }
    this.lock.unlock();
    while (atomicLoad(&this.gen, 0) == myGen) {
      atomicWait32(&this.gen, myGen, -1);
    }
    return false;
  }
}
