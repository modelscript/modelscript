// SPDX-License-Identifier: AGPL-3.0-or-later
// Low-level runtime helpers for lowered `synchronized (targets...) { body }` blocks.
// Stage-0 compatible (no generics, explicit unsafe blocks).

const SYNC_UNLOCKED: i32 = 0;
const SYNC_LOCKED: i32 = 1;
const SYNC_CONTENDED: i32 = 2;
const SYNC_SPIN_LIMIT: i32 = 40;

// Save/disable interrupts (single-core embedded default: full ordering barrier).
export function palIrqSave(): i32 {
  fence(0);
  return 0;
}

// Restore interrupts saved by `palIrqSave`.
export function palIrqRestore(flags: i32): void {
  let _unused = flags;
  fence(0);
}

// Non-blocking atomic spinlock acquire on a 32-bit lock word (`0 = unlocked`, `1 = locked`).
export function spinLock(lock: i32*): void {
  while (atomicCas(lock, SYNC_UNLOCKED, SYNC_LOCKED, 0) != SYNC_UNLOCKED) {}
}

// Release an atomic spinlock word.
export function spinUnlock(lock: i32*): void {
  atomicStore(lock, SYNC_UNLOCKED, 0);
}

// SMP ISR-safe spinlock acquire: save/disable local IRQs, then acquire spinlock.
export function spinLockIrqSave(lock: i32*): i32 {
  let flags = palIrqSave();
  spinLock(lock);
  return flags;
}

// SMP ISR-safe spinlock release: release spinlock, then restore local IRQs.
export function spinUnlockIrqRestore(lock: i32*, flags: i32): void {
  spinUnlock(lock);
  palIrqRestore(flags);
}

// 3-state atomic futex mutex acquire matching `Mutex.lock()` (`0 = unlocked`, `1 = locked`, `2 = contended`).
export function rawMutexLock(lock: i32*): void {
  if (atomicCas(lock, SYNC_UNLOCKED, SYNC_LOCKED, 0) == SYNC_UNLOCKED) return;
  let spins: i32 = 0;
  while (spins < SYNC_SPIN_LIMIT) {
    if (atomicLoad(lock, 0) == SYNC_UNLOCKED) {
      if (atomicCas(lock, SYNC_UNLOCKED, SYNC_LOCKED, 0) == SYNC_UNLOCKED) return;
    }
    spins += 1;
    threadYield();
  }
  while (atomicExchange(lock, SYNC_CONTENDED, 0) != SYNC_UNLOCKED) {
    atomicWait32(lock, SYNC_CONTENDED, -1);
  }
}

// 3-state atomic futex mutex release matching `Mutex.unlock()`.
export function rawMutexUnlock(lock: i32*): void {
  let prev = atomicExchange(lock, SYNC_UNLOCKED, 0);
  if (prev == SYNC_CONTENDED) {
    atomicNotify(lock, 1);
  }
}

// Cooperative async-mutex try-acquire step for Mode 5 (`synchronized` containing `await`).
export function asyncMutexLock(lock: i32*): bool {
  return atomicCas(lock, SYNC_UNLOCKED, SYNC_LOCKED, 0) == SYNC_UNLOCKED;
}

// Release an async mutex word and wake any waiting fiber/thread.
export function asyncMutexUnlock(lock: i32*): void {
  let prev = atomicExchange(lock, SYNC_UNLOCKED, 0);
  if (prev == SYNC_CONTENDED) {
    atomicNotify(lock, 1);
  }
}
