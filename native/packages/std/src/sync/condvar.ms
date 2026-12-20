// SPDX-License-Identifier: AGPL-3.0-or-later
// Futex-backed condition variable (`Condvar`) paired with `Mutex`.
import { Mutex } from "@modelscript/std/sync/mutex";

export class Condvar {
  private seq: i32;

  constructor() {
    atomicStore(&this.seq, 0, 0);
  }

  notifyOne(): void {
    atomicAdd(&this.seq, 1, 0);
    atomicNotify(&this.seq, 1);
  }

  notifyAll(): void {
    atomicAdd(&this.seq, 1, 0);
    atomicNotify(&this.seq, -1);
  }

  wait(mutex: Mutex): void {
    let seen = atomicLoad(&this.seq, 0);
    mutex.unlock();
    atomicWait32(&this.seq, seen, -1);
    mutex.lock();
  }
}
