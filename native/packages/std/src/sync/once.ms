// SPDX-License-Identifier: AGPL-3.0-or-later
// Atomic one-time initialisation 3-state machine (`0 = uninit`, `1 = running`, `2 = done`).
// Supports both `if (once.begin()) { ...; once.finish(); }` and `once.callOnce(() => { ... })`.
import { alloc } from "@modelscript/std/mem/arena";

export enum OnceState {
  Uninit = 0,
  Running = 1,
  Done = 2,
}

const ONCE_SPIN_LIMIT: i32 = 64;

export class Once {
  private state: i32*;

  constructor() {
    unsafe {
      let p = alloc(4) as i32*;
      atomicStore(p, OnceState.Uninit as i32, 0);
      this.state = p;
    }
  }

  begin(): bool {
    return atomicCas(this.state, OnceState.Uninit as i32, OnceState.Running as i32, 0) == (OnceState.Uninit as i32);
  }

  finish(): void {
    atomicStore(this.state, OnceState.Done as i32, 0);
    atomicNotify(this.state, -1);
  }

  isDone(): bool {
    return atomicLoad(this.state, 0) == (OnceState.Done as i32);
  }

  callOnce(f: () => void): void rethrows {
    if (this.isDone()) return;
    if (this.begin()) {
      try {
        f();
        return;
      } finally {
        this.finish();
      }
    }
    let spins: i32 = 0;
    while (atomicLoad(this.state, 0) == (OnceState.Running as i32)) {
      if (spins < ONCE_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(this.state, OnceState.Running as i32, -1);
        spins = 0;
      }
    }
  }
}

// Thread-safe one-time initialized cell backed by `Once`.
export class OnceLock<T> {
  private once: Once;
  private value: T;

  constructor(placeholder: T) {
    this.once = new Once();
    this.value = placeholder;
  }

  isInitialized(): bool {
    return this.once.isDone();
  }

  set(val: T): bool {
    if (!this.once.begin()) return false;
    this.value = val;
    this.once.finish();
    return true;
  }

  getOrInit(f: () => T): T rethrows {
    if (this.once.isDone()) return this.value;
    if (this.once.begin()) {
      try {
        this.value = f();
        return this.value;
      } finally {
        this.once.finish();
      }
    }
    this.once.callOnce(() => {});
    return this.value;
  }

  getUnchecked(): T {
    return this.value;
  }
}
