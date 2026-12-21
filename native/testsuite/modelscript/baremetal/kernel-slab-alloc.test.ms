// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=kernel
// Kernel target test: static-pool `DefaultAllocator`, `new`/`delete`, `critical`, `volatileLoad`/`volatileStore`, `ioBarrier`, `@profile(kernel)`.
import {
  freestandingStaticAlloc,
  freestandingStaticCapacity,
  freestandingStaticPoolInit,
  freestandingStaticUsedBytes,
} from "@modelscript/std/sys/pal";

let gFreeCalls: i32 = 0;
let gLastFreedAddr: usize = 0;
let gDroppedPackets: i32 = 0;
let gEscapedPkt: KernelPacket? = null;

class DefaultAllocator {
  static allocate(bytes: usize): usize {
    return freestandingStaticAlloc(bytes);
  }

  static deallocate(ptr: usize): void {
    if (ptr != 0) {
      gFreeCalls += 1;
      gLastFreedAddr = ptr;
    }
  }
}

class KernelPacket {
  id: i32;
  flags: i32;

  constructor(id: i32, flags: i32) {
    this.id = id;
    this.flags = flags;
  }

  @closes
  close(): void {
    gDroppedPackets += 1;
  }
}

@profile(kernel)
function kernelWriteMailbox(mailboxAddr: usize, value: u32): u32 {
  let out: u32 = 0u32;
  critical {
    unsafe {
      volatileStore<u32>(mailboxAddr as u32*, value);
      ioBarrier();
      out = volatileLoad<u32>(mailboxAddr as u32*);
    }
  }
  return out;
}

@profile(kernel)
function kernelSumPacket(pkt: KernelPacket): i32 {
  return pkt.id + pkt.flags;
}

export function test_kernel_static_allocator_and_mmio(): i32 {
  let page = memory.grow(1);
  if (page < 0) return 1;
  let base = (page as usize) << 16;

  // Reserve first 16 bytes for a mailbox register, next 1024 bytes for the static kernel slab pool.
  let mailboxAddr = base;
  let poolBase = base + 64;
  let poolSize: usize = 1024;
  freestandingStaticPoolInit(poolBase, poolSize);

  if (freestandingStaticCapacity() != poolSize) return 2;
  if (freestandingStaticUsedBytes() != 0) return 3;

  gFreeCalls = 0;
  gLastFreedAddr = 0;
  gDroppedPackets = 0;

  let pkt1 = new KernelPacket(10, 32);
  gEscapedPkt = pkt1; // Force escape so escape analysis routes through DefaultAllocator instead of stack.
  if (kernelSumPacket(pkt1) != 42) return 4;
  if (freestandingStaticUsedBytes() == 0) return 5;

  let usedAfterOne = freestandingStaticUsedBytes();
  let pkt2 = new KernelPacket(100, 23);
  gEscapedPkt = pkt2;
  if (kernelSumPacket(pkt2) != 123) return 6;
  if (freestandingStaticUsedBytes() <= usedAfterOne) return 7;

  // Check 8-byte alignment of allocations inside the static pool.
  let pkt1Addr = pkt1 as usize;
  let pkt2Addr = pkt2 as usize;
  if (pkt1Addr < poolBase || pkt1Addr >= poolBase + poolSize) return 8;
  if ((pkt1Addr & 7) != 0 || (pkt2Addr & 7) != 0) return 9;

  delete<DefaultAllocator> pkt1;
  gEscapedPkt = null;
  if (gDroppedPackets != 1) return 10;
  if (gFreeCalls != 1) return 11;
  if (gLastFreedAddr != pkt1Addr) return 12;

  delete pkt2;
  gEscapedPkt = null;
  if (gDroppedPackets != 2) return 13;

  // Verify volatileStore / ioBarrier / volatileLoad inside @profile(kernel) + critical block.
  let got = kernelWriteMailbox(mailboxAddr, 0xCAFE_BABEu32);
  if (got != 0xCAFE_BABEu32) return 14;
  unsafe {
    if (volatileLoad<u32>(mailboxAddr as u32*) != 0xCAFE_BABEu32) return 15;
  }

  return 0;
}
