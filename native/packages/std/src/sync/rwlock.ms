// SPDX-License-Identifier: AGPL-3.0-or-later
// Writer-fair reader-writer lock backed by a bit-packed inline atomic i32 state:
//   `0 = unlocked`, `-1 = write-locked`, `0x40000000 = writer-waiting`, bits `0..29` = active reader count.
// New readers block while `RW_WRITER_WAITING` is set so waiting writers cannot starve.
import { Closeable } from "@modelscript/std/core/closeable";
import { panic } from "@modelscript/std/core/panic";

const RW_UNLOCKED: i32 = 0;
const RW_WRITE_LOCKED: i32 = -1;
const RW_WRITER_WAITING: i32 = 0x40000000;
const RW_READER_MASK: i32 = 0x3fffffff;
const RWLOCK_SPIN_LIMIT: i32 = 64;

export class RwLock {
  state: i32;

  constructor() {
    atomicStore(&this.state, RW_UNLOCKED, 0);
  }

  isWriteLocked(): bool {
    return atomicLoad(&this.state, 0) == RW_WRITE_LOCKED;
  }

  readerCount(): i32 {
    let s = atomicLoad(&this.state, 0);
    if (s == RW_WRITE_LOCKED) return 0;
    return s & RW_READER_MASK;
  }

  tryLockRead(): bool {
    while (true) {
      let cur = atomicLoad(&this.state, 0);
      if (cur == RW_WRITE_LOCKED || (cur & RW_WRITER_WAITING) != 0) return false;
      if ((cur & RW_READER_MASK) == RW_READER_MASK) return false;
      if (atomicCas(&this.state, cur, cur + 1, 0) == cur) return true;
    }
    return false;
  }

  lockRead(): void {
    if (this.tryLockRead()) return;
    let spins: i32 = 0;
    while (!this.tryLockRead()) {
      let cur = atomicLoad(&this.state, 0);
      if (cur != RW_WRITE_LOCKED && (cur & RW_WRITER_WAITING) == 0) {
        continue;
      }
      if (spins < RWLOCK_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(&this.state, cur, -1);
        spins = 0;
      }
    }
  }

  unlockRead(): void {
    while (true) {
      let cur = atomicLoad(&this.state, 0);
      let readers = cur & RW_READER_MASK;
      if (cur == RW_WRITE_LOCKED || readers <= 0) {
        panic("RwLock.unlockRead: not read-locked" as u8*);
      }
      let next = cur - 1;
      if (atomicCas(&this.state, cur, next, 0) == cur) {
        if (readers == 1) {
          atomicNotify(&this.state, -1);
        }
        return;
      }
    }
  }

  tryLockWrite(): bool {
    return atomicCas(&this.state, RW_UNLOCKED, RW_WRITE_LOCKED, 0) == RW_UNLOCKED;
  }

  lockWrite(): void {
    if (this.tryLockWrite()) return;
    let spins: i32 = 0;
    while (true) {
      let cur = atomicLoad(&this.state, 0);
      if (cur == RW_UNLOCKED || cur == RW_WRITER_WAITING) {
        if (atomicCas(&this.state, cur, RW_WRITE_LOCKED, 0) == cur) return;
        continue;
      }
      if (cur != RW_WRITE_LOCKED && (cur & RW_WRITER_WAITING) == 0) {
        let marked = cur | RW_WRITER_WAITING;
        if (atomicCas(&this.state, cur, marked, 0) == cur) {
          cur = marked;
        } else {
          continue;
        }
      }
      if (spins < RWLOCK_SPIN_LIMIT) {
        spins += 1;
        threadYield();
      } else {
        atomicWait32(&this.state, cur, -1);
        spins = 0;
      }
    }
  }

  unlockWrite(): void {
    if (atomicCas(&this.state, RW_WRITE_LOCKED, RW_UNLOCKED, 0) != RW_WRITE_LOCKED) {
      panic("RwLock.unlockWrite: not write-locked" as u8*);
    }
    atomicNotify(&this.state, -1);
  }
}

// RAII scope guard for a shared read lock on `RwLock`.
export class ReadGuard implements Closeable {
  private lock: RwLock;
  private active: bool;

  constructor(lock: RwLock) {
    this.lock = lock;
    this.active = true;
    lock.lockRead();
  }

  unlock(): void {
    if (this.active) {
      this.active = false;
      this.lock.unlockRead();
    }
  }

  close(): void {
    this.unlock();
  }
}

// RAII scope guard for an exclusive write lock on `RwLock`.
export class WriteGuard implements Closeable {
  private lock: RwLock;
  private active: bool;

  constructor(lock: RwLock) {
    this.lock = lock;
    this.active = true;
    lock.lockWrite();
  }

  unlock(): void {
    if (this.active) {
      this.active = false;
      this.lock.unlockWrite();
    }
  }

  close(): void {
    this.unlock();
  }
}

// Reader-writer lock owning a value of type `T`.
// Because scope-bound guards cannot escape their defining scope, use `new RwReadGuard<T>(rwl)` /
// `new RwWriteGuard<T>(rwl)` directly in the caller scope, or use `get()` / `set()` / `withRead()` / `withWrite()`.
export class RwLocked<T> {
  lock: RwLock;
  value: T;

  constructor(initial: T) {
    this.lock = new RwLock();
    this.value = initial;
  }

  isWriteLocked(): bool {
    return this.lock.isWriteLocked();
  }

  readerCount(): i32 {
    return this.lock.readerCount();
  }

  get(): T {
    let _g = new ReadGuard(this.lock);
    return this.value;
  }

  set(v: T): void {
    let _g = new WriteGuard(this.lock);
    this.value = v;
  }

  withRead<R>(f: (T) => R): R rethrows {
    this.lock.lockRead();
    try {
      return f(this.value);
    } finally {
      this.lock.unlockRead();
    }
  }

  withWrite<R>(f: (T) => R): R rethrows {
    this.lock.lockWrite();
    try {
      return f(this.value);
    } finally {
      this.lock.unlockWrite();
    }
  }
}

// RAII shared-read guard for `RwLocked<T>`.
export class RwReadGuard<T> implements Closeable {
  private target: RwLocked<T>;
  private active: bool;

  constructor(target: RwLocked<T>) {
    this.target = target;
    this.active = true;
    target.lock.lockRead();
  }

  get(): T {
    if (!this.active) {
      panic("RwReadGuard.get: guard already unlocked" as u8*);
    }
    return this.target.value;
  }

  unlock(): void {
    if (this.active) {
      this.active = false;
      this.target.lock.unlockRead();
    }
  }

  close(): void {
    this.unlock();
  }
}

// RAII exclusive-write guard for `RwLocked<T>`.
export class RwWriteGuard<T> implements Closeable {
  private target: RwLocked<T>;
  private active: bool;

  constructor(target: RwLocked<T>) {
    this.target = target;
    this.active = true;
    target.lock.lockWrite();
  }

  get(): T {
    if (!this.active) {
      panic("RwWriteGuard.get: guard already unlocked" as u8*);
    }
    return this.target.value;
  }

  set(v: T): void {
    if (!this.active) {
      panic("RwWriteGuard.set: guard already unlocked" as u8*);
    }
    this.target.value = v;
  }

  unlock(): void {
    if (this.active) {
      this.active = false;
      this.target.lock.unlockWrite();
    }
  }

  close(): void {
    this.unlock();
  }
}
