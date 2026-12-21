// SPDX-License-Identifier: AGPL-3.0-or-later
// Counting semaphore backed by an inline atomic i32 permit counter.
// Uses `atomicCas` with bounded spinning (`threadYield`) and `atomicWait32` / `atomicNotify`.

const SEMAPHORE_SPIN_LIMIT: i32 = 64;

export class Semaphore {
  private count: i32;

  constructor(initial: i32) {
    let permits = initial if initial >= 0 else 0;
    atomicStore(&this.count, permits, 0);
  }

  available(): i32 {
    return atomicLoad(&this.count, 0);
  }

  tryAcquire(): bool {
    while (true) {
      let cur = atomicLoad(&this.count, 0);
      if (cur <= 0) return false;
      if (atomicCas(&this.count, cur, cur - 1, 0) == cur) return true;
    }
    return false;
  }

  acquire(): void {
    if (this.tryAcquire()) return;
    let spins: i32 = 0;
    while (true) {
      let cur = atomicLoad(&this.count, 0);
      if (cur > 0) {
        if (atomicCas(&this.count, cur, cur - 1, 0) == cur) return;
        continue;
      }
      if (spins < SEMAPHORE_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(&this.count, 0, -1);
        spins = 0;
      }
    }
  }

  release(permits: i32 = 1): void {
    if (permits <= 0) return;
    atomicAdd(&this.count, permits, 0);
    atomicNotify(&this.count, permits);
  }
}
