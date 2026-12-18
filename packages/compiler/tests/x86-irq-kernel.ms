// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 IRQ (@interrupt + IDT + software intTrigger), SMP sync, & VirtIO ring kernel test.
import { alloc, arenaInit } from "../stage0/arena";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/platform/sys/rtos/x86_idt";
import {
  IrqSpinLock,
  SeqLock,
  seqLockInit,
  seqReadBegin,
  seqReadRetry,
  seqWriteBegin,
  seqWriteEnd,
  ticketSpinInit,
  ticketSpinLock,
  ticketSpinUnlock,
} from "../std/platform/sys/rtos/sync_smp";
import { virtqInit, virtqPushDesc, VirtqRing } from "../std/platform/sys/drv/virtio";

let gIrqHits: i32 = 0;

@interrupt
function swIrqHandler(): void {
  gIrqHits += 1;
}

export function main(): i32 {
  arenaInit(32);

  // 1. Allocate 4KB IDT, install @interrupt handler at vector 0x20, and load IDTR
  let idt: usize = alloc(4096);
  let idtr: usize = alloc(16);
  idtSetGate(idt, 0x20, fnAddr(swIrqHandler), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  // Trigger software interrupt 0x20 three times and verify iretq + global update
  intTrigger(0x20);
  intTrigger(0x20);
  intTrigger(0x20);
  if (gIrqHits != 3) return 1;

  // 2. Exercise SMP ticket spinlock (masked variant)
  let lock: usize = alloc(sizeof(IrqSpinLock));
  ticketSpinInit(lock);
  ticketSpinLock(lock);
  let lp: IrqSpinLock = (lock as IrqSpinLock);
  if (lp.locked != 1) return 2;
  ticketSpinUnlock(lock);
  if (lp.locked != 0 || lp.nowServing != 1) return 3;

  // 3. Exercise SeqLock write/read cycle
  let sl: usize = alloc(sizeof(SeqLock));
  seqLockInit(sl);
  let shared: usize = alloc(8);
  seqWriteBegin(sl);
  volatileStore<i32>(shared, 0x1234);
  seqWriteEnd(sl);
  let s0: i32 = seqReadBegin(sl);
  let v0: i32 = volatileLoad<i32>(shared);
  if (seqReadRetry(sl, s0) || v0 != 0x1234) return 4;

  // 4. Exercise VirtIO split descriptor ring
  let vq: usize = alloc(sizeof(VirtqRing));
  let descBuf: usize = alloc(16 * 8);
  let availBuf: usize = alloc(4 + 2 * 8);
  let usedBuf: usize = alloc(4 + 8 * 8);
  virtqInit(vq, descBuf, availBuf, usedBuf, 8);
  let slot0: i32 = virtqPushDesc(vq, 0x1000 as i64, 512, 1);
  let slot1: i32 = virtqPushDesc(vq, 0x2000 as i64, 256, 2);
  if (slot0 != 0 || slot1 != 1) return 5;
  let ring: VirtqRing = (vq as VirtqRing);
  if (ring.nextIdx != 2) return 6;
  if (volatileLoad<i64>(descBuf) != (0x1000 as i64) || volatileLoad<i32>(descBuf + 8) != 512) return 7;

  // 5. Emit COM1 serial verification banner
  serialInit();
  serialWrite("MSX-X64-IRQ-KERNEL OK\n" as usize, 22);
  return 0;
}
