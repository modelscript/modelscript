// SPDX-License-Identifier: AGPL-3.0-or-later
// Promise / Future and cooperative cancellation tokens (`FutureState`, `CancellationSource`,
// `CancellationToken`, `Promise<T>`, `Future<T>`).
import { alloc } from "@modelscript/std/mem/arena";
import { panic } from "@modelscript/std/core/panic";
import { Mutex, MutexGuard } from "./mutex";

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

export enum FutureState {
  Pending = 0,
  Ready = 1,
  Cancelled = 2,
}

export class CancellationToken {
  private flag: i32*;

  constructor(flag: i32*) {
    this.flag = flag;
  }

  isCancelled(): bool {
    return atomicLoad(this.flag, 0) != 0;
  }
}

export class CancellationSource {
  private flag: i32*;

  constructor() {
    unsafe {
      let p = alloc(4) as i32*;
      atomicStore(p, 0, 0);
      this.flag = p;
    }
  }

  token(): CancellationToken {
    return new CancellationToken(this.flag);
  }

  cancel(): void {
    atomicStore(this.flag, 1, 0);
  }

  isCancelled(): bool {
    return atomicLoad(this.flag, 0) != 0;
  }
}

export class Future<T> {
  private stateVal: i32;
  private slot: T*;
  private lock: Mutex;

  constructor() {
    let esz: usize = (sizeof(usize) as usize) if comptimeIsRefType<T>() else (sizeof(T) as usize);
    unsafe {
      this.slot = alloc(esz) as T*;
    }
    this.lock = new Mutex();
    atomicStore(&this.stateVal, FutureState.Pending as i32, 0);
  }

  state(): FutureState {
    let s = atomicLoad(&this.stateVal, 0);
    if (s == (FutureState.Ready as i32)) return FutureState.Ready;
    if (s == (FutureState.Cancelled as i32)) return FutureState.Cancelled;
    return FutureState.Pending;
  }

  isReady(): bool {
    return atomicLoad(&this.stateVal, 0) == (FutureState.Ready as i32);
  }

  isCancelled(): bool {
    return atomicLoad(&this.stateVal, 0) == (FutureState.Cancelled as i32);
  }

  poll(): T? {
    if (atomicLoad(&this.stateVal, 0) != (FutureState.Ready as i32)) return null;
    unsafe {
      return this.slot[0];
    }
  }

  unwrap(): T {
    let s = atomicLoad(&this.stateVal, 0);
    if (s == (FutureState.Cancelled as i32)) {
      panic("Future.unwrap: future was cancelled" as u8*);
    }
    if (s != (FutureState.Ready as i32)) {
      panic("Future.unwrap: future is not ready" as u8*);
    }
    unsafe {
      return this.slot[0];
    }
  }

  // Internal state transition called by `Promise<T>.resolve`.
  completeResolve(val: T): void {
    let changed = false;
    {
      let _guard = new MutexGuard(this.lock);
      if (atomicLoad(&this.stateVal, 0) == (FutureState.Pending as i32)) {
        unsafe {
          this.slot[0] = val;
        }
        atomicStore(&this.stateVal, FutureState.Ready as i32, 0);
        changed = true;
      }
    }
    if (changed) {
      atomicNotify(&this.stateVal, -1);
    }
  }

  // Internal state transition called by `Promise<T>.cancel`.
  completeCancel(): void {
    let changed = false;
    {
      let _guard = new MutexGuard(this.lock);
      if (atomicLoad(&this.stateVal, 0) == (FutureState.Pending as i32)) {
        atomicStore(&this.stateVal, FutureState.Cancelled as i32, 0);
        changed = true;
      }
    }
    if (changed) {
      atomicNotify(&this.stateVal, -1);
    }
  }
}

export class Promise<T> {
  private inner: Future<T>;

  constructor() {
    this.inner = new Future<T>();
  }

  resolve(val: T): void {
    this.inner.completeResolve(val);
  }

  cancel(): void {
    this.inner.completeCancel();
  }

  future(): Future<T> {
    return this.inner;
  }
}
