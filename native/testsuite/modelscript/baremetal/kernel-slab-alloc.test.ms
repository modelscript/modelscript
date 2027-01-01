// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=kernel
// Kernel target test: static pool (`freestandingStaticAlloc`), fallible `Slab<T>`, `synchronized`, `volatileLoad`/`volatileStore`, `ioBarrier`.
import {
  freestandingStaticAlloc,
  freestandingStaticCapacity,
  freestandingStaticPoolInit,
  freestandingStaticUsedBytes,
} from "@modelscript/std/sys/pal";
import { Slab } from "@modelscript/std/mem/slab";

let gDroppedPackets: i32 = 0;
let gMailboxLock: u32 = 0u32;

struct KernelPacket {
  id: i32;
  flags: i32;

  @closes
  close(): void {
    gDroppedPackets += 1;
  }
}

function kernelWriteMailbox(mailboxAddr: usize, value: u32): u32 {
  let out: u32 = 0u32;
  synchronized (gMailboxLock) {
    unsafe {
      volatileStore<u32>(mailboxAddr as u32*, value);
      ioBarrier();
      out = volatileLoad<u32>(mailboxAddr as u32*);
    }
  }
  return out;
}

function kernelSumPacket(pkt: KernelPacket): i32 {
  return pkt.id + pkt.flags;
}

export function test_kernel_static_allocator_and_mmio(): i32 {
  let page = memory.grow(1);
  if (page < 0) return 1;
  let base = (page as usize) << 16;

  // Reserve first 64 bytes for a mailbox register, next 1024 bytes for the static kernel pool.
  let mailboxAddr = base;
  let poolBase = base + 64;
  let poolSize: usize = 1024;
  freestandingStaticPoolInit(poolBase, poolSize);

  if (freestandingStaticCapacity() != poolSize) return 2;
  if (freestandingStaticUsedBytes() != 0) return 3;

  let rawSlot = freestandingStaticAlloc(32);
  if (rawSlot < poolBase || rawSlot >= poolBase + poolSize) return 4;
  if ((rawSlot & 7) != 0) return 5;
  if (freestandingStaticUsedBytes() == 0) return 6;

  gDroppedPackets = 0;

  let slab = new Slab<KernelPacket>(2);
  let pkt1Addr = slab.allocRaw();
  if (pkt1Addr == 0) return 7;
  unsafe {
    let pkt1 = pkt1Addr as KernelPacket*;
    pkt1.id = 10;
    pkt1.flags = 32;
    if (kernelSumPacket(pkt1[0]) != 42) return 8;
  }
  if (slab.usedCount() != 1) return 9;

  let pkt2Addr = slab.allocRaw();
  if (pkt2Addr == 0) return 10;
  unsafe {
    let pkt2 = pkt2Addr as KernelPacket*;
    pkt2.id = 100;
    pkt2.flags = 23;
    if (kernelSumPacket(pkt2[0]) != 123) return 11;
  }
  if (slab.usedCount() != 2) return 12;

  // Exhausted slab returns 0 instead of panicking or dereferencing 0x0.
  let pkt3Addr = slab.allocRaw();
  if (pkt3Addr != 0) return 13;

  // Check 8-byte alignment of slab-allocated packet slots.
  if ((pkt1Addr & 7) != 0 || (pkt2Addr & 7) != 0) return 14;

  unsafe {
    let pkt1 = pkt1Addr as KernelPacket*;
    pkt1.close();
  }
  slab.freeRaw(pkt1Addr);
  if (gDroppedPackets != 1) return 15;
  if (slab.usedCount() != 1) return 16;

  unsafe {
    let pkt2 = pkt2Addr as KernelPacket*;
    pkt2.close();
  }
  slab.freeRaw(pkt2Addr);
  if (gDroppedPackets != 2) return 17;
  if (slab.usedCount() != 0) return 18;

  slab.close();

  // Verify volatileStore / ioBarrier / volatileLoad inside synchronized block.
  let got = kernelWriteMailbox(mailboxAddr, 0xCAFE_BABEu32);
  if (got != 0xCAFE_BABEu32) return 19;
  unsafe {
    if (volatileLoad<u32>(mailboxAddr as u32*) != 0xCAFE_BABEu32) return 20;
  }

  return 0;
}
