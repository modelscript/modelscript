// SPDX-License-Identifier: AGPL-3.0-or-later
// Atomic one-time initialisation 3-state machine (`0 = uninit`, `1 = running`, `2 = done`).
// Supports both `if (once.begin()) { ...; once.finish(); }` and `once.callOnce(() => { ... })`.
import { alloc } from "@modelscript/std/mem/arena";

export const ONCE_UNINIT: i32 = 0;
export const ONCE_RUNNING: i32 = 1;
export const ONCE_DONE: i32 = 2;

const ONCE_SPIN_LIMIT: i32 = 64;

export class Once {
  private state: i32*;

  constructor() {
    let p = alloc(4) as i32*;
    atomicStore(p, ONCE_UNINIT, 0);
    this.state = p;
  }

  begin(): bool {
    return atomicCas(this.state, ONCE_UNINIT, ONCE_RUNNING, 0) == ONCE_UNINIT;
  }

  finish(): void {
    atomicStore(this.state, ONCE_DONE, 0);
    atomicNotify(this.state, -1);
  }

  isDone(): bool {
    return atomicLoad(this.state, 0) == ONCE_DONE;
  }

  callOnce(f: () => void): void {
    if (this.isDone()) return;
    if (this.begin()) {
      defer this.finish();
      f();
      return;
    }
    let spins: i32 = 0;
    while (atomicLoad(this.state, 0) == ONCE_RUNNING) {
      if (spins < ONCE_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(this.state, ONCE_RUNNING, -1);
        spins = 0;
      }
    }
  }
}
