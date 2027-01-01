// SPDX-License-Identifier: AGPL-3.0-or-later
// Mutual-exclusion lock backed by a 3-state inline atomic i32 (`0 = unlocked`, `1 = locked`, `2 = contended`).
// Uncontended lock/unlock performs zero futex wake syscalls; slow path spins briefly then parks on `atomicWait32`.
import { Closeable } from "@modelscript/std/core/closeable";
import { panic } from "@modelscript/std/core/panic";

enum MutexState {
  Unlocked = 0,
  Locked = 1,
  Contended = 2,
}

const MUTEX_SPIN_LIMIT: i32 = 40;

export class Mutex {
  state: i32;

  constructor() {
    atomicStore(&this.state, MutexState.Unlocked as i32, 0);
  }

  isLocked(): bool {
    return atomicLoad(&this.state, 0) != (MutexState.Unlocked as i32);
  }

  tryLock(): bool {
    return atomicCas(&this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) == (MutexState.Unlocked as i32);
  }

  lock(): void {
    if (atomicCas(&this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) == (MutexState.Unlocked as i32)) return;
    let spins: i32 = 0;
    while (spins < MUTEX_SPIN_LIMIT) {
      if (atomicLoad(&this.state, 0) == (MutexState.Unlocked as i32)) {
        if (atomicCas(&this.state, MutexState.Unlocked as i32, MutexState.Locked as i32, 0) == (MutexState.Unlocked as i32)) return;
      }
      spins += 1;
      threadYield();
    }
    while (atomicExchange(&this.state, MutexState.Contended as i32, 0) != (MutexState.Unlocked as i32)) {
      atomicWait32(&this.state, MutexState.Contended as i32, -1);
    }
  }

  unlock(): void {
    let prev = atomicExchange(&this.state, MutexState.Unlocked as i32, 0);
    if (prev == (MutexState.Unlocked as i32)) {
      panic("Mutex.unlock: not locked" as u8*);
    }
    if (prev == (MutexState.Contended as i32)) {
      atomicNotify(&this.state, 1);
    }
  }

  withLock<R>(f: () => R): R rethrows {
    this.lock();
    try {
      return f();
    } finally {
      this.unlock();
    }
  }
}

// RAII scope guard that locks a `Mutex` on construction and unlocks it on scope exit.
export class MutexGuard implements Closeable {
  private mutex: Mutex;
  private active: bool;

  constructor(m: Mutex) {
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

// Mutex-protected data container (`Locked<T>`).
// Access either via `locked.with((v) => ...)` or via a scope-bound `new LockGuard<T>(locked)`.
export class Locked<T> {
  mutex: Mutex;
  value: T;

  constructor(initial: T) {
    this.mutex = new Mutex();
    this.value = initial;
  }

  isLocked(): bool {
    return this.mutex.isLocked();
  }

  get(): T {
    let _guard = new MutexGuard(this.mutex);
    return this.value;
  }

  set(v: T): void {
    let _guard = new MutexGuard(this.mutex);
    this.value = v;
  }

  withLock<R>(f: (T) => R): R rethrows {
    this.mutex.lock();
    try {
      return f(this.value);
    } finally {
      this.mutex.unlock();
    }
  }
}

// RAII scope guard that locks a `Locked<T>` on construction, exposes `get()`/`set(v)`,
// and unlocks automatically on scope exit (or early via `unlock()` or `close()`).
export class LockGuard<T> implements Closeable {
  private locked: Locked<T>;
  private active: bool;

  constructor(locked: Locked<T>) {
    this.locked = locked;
    this.active = true;
    locked.mutex.lock();
  }

  get(): T {
    if (!this.active) {
      panic("LockGuard.get: guard already unlocked" as u8*);
    }
    return this.locked.value;
  }

  set(v: T): void {
    if (!this.active) {
      panic("LockGuard.set: guard already unlocked" as u8*);
    }
    this.locked.value = v;
  }

  unlock(): void {
    if (this.active) {
      this.active = false;
      this.locked.mutex.unlock();
    }
  }

  close(): void {
    this.unlock();
  }
}
