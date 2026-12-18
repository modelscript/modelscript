// SPDX-License-Identifier: AGPL-3.0-or-later
// Mutual-exclusion lock backed by an atomic i32 state (`0 = unlocked`, `1 = locked`).
// Uses `atomicCas` with bounded spinning (`threadYield`) and `atomicWait32` fallback on contention,
// and `atomicExchange` + `atomicNotify` on unlock.
import { alloc } from "@modelscript/std/mem/arena";
import { panic } from "@modelscript/std/core/panic";

enum MutexState {
  Unlocked = 0,
  Locked = 1,
}

const MUTEX_SPIN_LIMIT: i32 = 64;

export class Mutex {
  private state: i32*;

  constructor() {
    let p = alloc(4) as i32*;
    atomicStore(p, MutexState.Unlocked as i32, 0);
    this.state = p;
  }

  isLocked(): bool {
    return atomicLoad(this.state, 0) != (MutexState.Unlocked as i32);
  }

  tryLock(): bool {
    return atomicCas(this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) == (MutexState.Unlocked as i32);
  }

  lock(): void {
    if (atomicCas(this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) == (MutexState.Unlocked as i32)) return;
    let spins: i32 = 0;
    while (atomicCas(this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) != (MutexState.Unlocked as i32)) {
      if (spins < MUTEX_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(this.state, MutexState.Locked as i32, -1);
        spins = 0;
      }
    }
  }

  unlock(): void {
    if (atomicExchange(this.state, MutexState.Unlocked as i32, 0) == (MutexState.Unlocked as i32)) {
      panic("Mutex.unlock: not locked" as u8*);
    }
    atomicNotify(this.state, 1);
  }
}

// RAII scope guard that locks a `Mutex` on construction and unlocks it on scope exit.
@scoped
export class MutexGuard {
  private mutex: Mutex;

  constructor(m: Mutex) {
    this.mutex = m;
    m.lock();
  }

  destructor() {
    this.mutex.unlock();
  }
}
