// SPDX-License-Identifier: AGPL-3.0-or-later
// msc-flags: --target=kernel
// Wave C E2E test: fallible typed `Slab<T>` and aligned `DmaPool<T>` (`allocRaw`/`freeRaw`,
// exhaustion returning 0, alignment checks, physical address translation, double-free & close).
import { DmaPool } from "@modelscript/std/mem/dma-pool";
import { Slab } from "@modelscript/std/mem/slab";

struct Frame {
  seq: u32;
  len: u32;
}

struct DmaDesc {
  addr: u64;
  len: u32;
  flags: u32;
}

export function test_wave_c_slab_and_dma_pool(): i32 {
  // --- Slab<Frame>(3) ---
  let slab = new Slab<Frame>(3);
  if (slab.capacity() != 3 || slab.available() != 3 || slab.usedCount() != 0) return 1;

  let s1 = slab.allocRaw();
  let s2 = slab.allocRaw();
  let s3 = slab.allocRaw();
  if (s1 == 0 || s2 == 0 || s3 == 0) return 2;
  if ((s1 & 7) != 0 || (s2 & 7) != 0 || (s3 & 7) != 0) return 3;
  if (!slab.containsPtr(s1) || !slab.containsPtr(s2) || !slab.containsPtr(s3)) return 4;
  if (slab.usedCount() != 3 || slab.available() != 0) return 5;

  // Exhaustion returns 0 instead of panicking or dereferencing 0x0.
  if (slab.allocRaw() != 0) return 6;

  // Foreign pointer and double-free are safely ignored.
  slab.freeRaw(0);
  slab.freeRaw(0xDEAD_BEEF as usize);
  if (slab.usedCount() != 3) return 7;

  slab.freeRaw(s2);
  if (slab.usedCount() != 2 || slab.available() != 1) return 8;
  slab.freeRaw(s2); // double-free ignored
  if (slab.usedCount() != 2 || slab.available() != 1) return 9;

  // Reallocate freed slot.
  let s2b = slab.allocRaw();
  if (s2b != s2) return 10;
  if (slab.usedCount() != 3) return 11;

  slab.close();

  // --- DmaPool<DmaDesc>(4, 64) ---
  let dma = new DmaPool<DmaDesc>(4, 64);
  if (dma.capacity() != 4 || dma.alignmentBytes() != 64) return 20;
  if (dma.strideBytes() < (sizeof(DmaDesc) as usize)) return 21;
  if ((dma.baseAddress() & 63) != 0) return 22;

  dma.setPhysOffset(0x1000_0000 as u64);
  let d0 = dma.allocRaw();
  let d1 = dma.allocRaw();
  let d2 = dma.allocRaw();
  let d3 = dma.allocRaw();
  if (d0 == 0 || d1 == 0 || d2 == 0 || d3 == 0) return 23;

  // Strict 64-byte alignment on every descriptor slot.
  if ((d0 & 63) != 0 || (d1 & 63) != 0 || (d2 & 63) != 0 || (d3 & 63) != 0) return 24;
  if (dma.slotIndexOf(d0) != 0 || dma.slotIndexOf(d3) != 3) return 25;
  if (dma.slotAddress(1) != d1) return 26;
  if (dma.physAddress(d0) != (d0 as u64) + (0x1000_0000 as u64)) return 27;
  if (dma.physBase() != (dma.baseAddress() as u64) + (0x1000_0000 as u64)) return 28;
  if (dma.physAddress(0x1234 as usize) != (0 as u64)) return 29;

  // Exhaustion returns 0.
  if (dma.allocRaw() != 0) return 30;

  dma.freeRaw(d1);
  if (dma.usedCount() != 3 || dma.available() != 1) return 31;
  let d1b = dma.allocRaw();
  if (d1b != d1) return 32;

  dma.close();

  return 0;
}
