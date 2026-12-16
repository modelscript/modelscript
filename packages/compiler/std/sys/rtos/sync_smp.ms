// SPDX-License-Identifier: AGPL-3.0-or-later
// SMP synchronization primitives: FIFO Ticket IrqSpinLock (with cli/sti & HAL IRQ-save variants) and SeqLock.
import { halIrqRestore, halIrqSave } from "../arch/hal";

const ORDER_RELAXED: i32 = 0;
const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;
const ORDER_SEQCST: i32 = 3;

export struct IrqSpinLock {
  nextTicket: i32;
  nowServing: i32;
  locked: i32;
}

export function irqSpinInit(lockPtr: usize): void {
  if (lockPtr == 0) return;
  atomicStore<i32>(lockPtr + 0, 0, ORDER_RELAXED);
  atomicStore<i32>(lockPtr + 4, 0, ORDER_RELAXED);
  atomicStore<i32>(lockPtr + 8, 0, ORDER_RELEASE);
}

export function ticketSpinInit(lockPtr: usize): void {
  irqSpinInit(lockPtr);
}

@isr_safe
export function ticketSpinLock(lockPtr: usize): void {
  if (lockPtr == 0) return;
  let myTicket: i32 = atomicAdd<i32>(lockPtr + 0, 1, ORDER_ACQUIRE);
  while (atomicLoad<i32>(lockPtr + 4, ORDER_ACQUIRE) != myTicket) {
    threadYield();
  }
  atomicStore<i32>(lockPtr + 8, 1, ORDER_RELEASE);
}

@isr_safe
export function ticketSpinUnlock(lockPtr: usize): void {
  if (lockPtr == 0) return;
  atomicStore<i32>(lockPtr + 8, 0, ORDER_RELAXED);
  atomicAdd<i32>(lockPtr + 4, 1, ORDER_RELEASE);
}

export function irqSpinLock(lockPtr: usize): void {
  cli();
  ticketSpinLock(lockPtr);
}

export function irqSpinUnlock(lockPtr: usize): void {
  ticketSpinUnlock(lockPtr);
  sti();
}

@isr_safe
export function irqSpinLockSave(lockPtr: usize, halPtr: usize): usize {
  let savedFlags: usize = halPtr != 0 ? halIrqSave(halPtr) : (0 as usize);
  ticketSpinLock(lockPtr);
  return savedFlags;
}

@isr_safe
export function irqSpinUnlockRestore(lockPtr: usize, halPtr: usize, savedFlags: usize): void {
  ticketSpinUnlock(lockPtr);
  if (halPtr != 0) {
    halIrqRestore(halPtr, savedFlags);
  }
}

export struct SeqLock {
  seq: i32;
}

export function seqLockInit(slPtr: usize): void {
  if (slPtr == 0) return;
  atomicStore<i32>(slPtr, 0, ORDER_RELEASE);
}

@isr_safe
export function seqWriteBegin(slPtr: usize): void {
  if (slPtr == 0) return;
  let cur: i32 = atomicLoad<i32>(slPtr, ORDER_RELAXED);
  atomicStore<i32>(slPtr, cur + 1, ORDER_RELEASE);
  fence(ORDER_SEQCST);
}

@isr_safe
export function seqWriteEnd(slPtr: usize): void {
  if (slPtr == 0) return;
  fence(ORDER_RELEASE);
  let cur: i32 = atomicLoad<i32>(slPtr, ORDER_RELAXED);
  atomicStore<i32>(slPtr, cur + 1, ORDER_RELEASE);
}

@isr_safe
export function seqReadBegin(slPtr: usize): i32 {
  if (slPtr == 0) return 0;
  while (true) {
    let s: i32 = atomicLoad<i32>(slPtr, ORDER_ACQUIRE);
    if ((s & 1) == 0) {
      fence(ORDER_ACQUIRE);
      return s;
    }
    threadYield();
  }
  return 0;
}

@isr_safe
export function seqReadRetry(slPtr: usize, startSeq: i32): bool {
  if (slPtr == 0) return false;
  fence(ORDER_ACQUIRE);
  let cur: i32 = atomicLoad<i32>(slPtr, ORDER_ACQUIRE);
  return (startSeq & 1) != 0 || cur != startSeq;
}
