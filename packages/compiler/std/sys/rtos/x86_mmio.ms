// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 hardware primitives: 16550 COM1 UART and 4-level PML4 page-table mapper.
// Note: mapPage4K / lookupPage4K operate on any 4KB-aligned buffer, so they run identically in WASM and bare metal.
export const COM1_PORT: i32 = 0x3F8;

export const PTE_PRESENT: i64 = 1;
export const PTE_WRITABLE: i64 = 2;
export const PTE_USER: i64 = 4;
export const PTE_PS_2MB: i64 = 128;

export function pteAddrMask(): i64 {
  return ((1 as i64) << 52) - (4096 as i64);
}

export struct PhysPagePool {
  nextAddr: usize;
  limitAddr: usize;
}

@isr_safe
export function serialInit(): void {
  outb(COM1_PORT + 1, 0x00 as u8); // Disable all interrupts
  outb(COM1_PORT + 3, 0x80 as u8); // Enable DLAB
  outb(COM1_PORT + 0, 0x01 as u8); // 115200 baud (divisor lo = 1)
  outb(COM1_PORT + 1, 0x00 as u8); // divisor hi = 0
  outb(COM1_PORT + 3, 0x03 as u8); // 8N1
  outb(COM1_PORT + 2, 0xC7 as u8); // Enable FIFO
  outb(COM1_PORT + 4, 0x0B as u8); // IRQs enabled, RTS/DSR set
  ioBarrier();
}

@isr_safe
export function serialPutc(ch: u8): void {
  let spin: i32 = 0;
  while (((inb(COM1_PORT + 5) as i32) & 0x20) == 0 && spin < 100000) {
    spin += 1;
  }
  outb(COM1_PORT, ch);
}

@isr_safe
export function serialWrite(ptr: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(ptr + (i as usize));
    if (ch == (10 as u8)) serialPutc(13 as u8);
    serialPutc(ch);
  }
}

export function physPoolInit(poolPtr: usize, baseAddr: usize, byteSize: i32): void {
  let rem: usize = baseAddr & (4095 as usize);
  let aligned: usize = rem == 0 ? baseAddr : baseAddr + ((4096 as usize) - rem);
  let pool: PhysPagePool = changetype<PhysPagePool>(poolPtr);
  pool.nextAddr = aligned;
  pool.limitAddr = baseAddr + (byteSize as usize);
}

@no_alloc
export function physPoolAlloc4K(poolPtr: usize): usize {
  let pool: PhysPagePool = changetype<PhysPagePool>(poolPtr);
  let p: usize = pool.nextAddr;
  let nxt: usize = p + 4096;
  if (p == 0 || nxt > pool.limitAddr) return 0;
  pool.nextAddr = nxt;
  for (let i: i32 = 0; i < 512; i++) {
    store<i64>(p + ((i * 8) as usize), 0 as i64);
  }
  return p;
}

@no_alloc
export function mapPage4K(
  pml4Ptr: usize,
  vaddr: i64,
  paddr: i64,
  flags: i64,
  poolPtr: usize
): i32 {
  if (pml4Ptr == 0) return -1;
  let mask: i64 = pteAddrMask();
  let idx0: i32 = ((vaddr >> 39) & 0x1FF) as i32;
  let idx1: i32 = ((vaddr >> 30) & 0x1FF) as i32;
  let idx2: i32 = ((vaddr >> 21) & 0x1FF) as i32;
  let idx3: i32 = ((vaddr >> 12) & 0x1FF) as i32;

  let curTable: usize = pml4Ptr;
  for (let lvl: i32 = 0; lvl < 3; lvl++) {
    let idx: i32 = lvl == 0 ? idx0 : (lvl == 1 ? idx1 : idx2);
    let slot: usize = curTable + ((idx * 8) as usize);
    let entry: i64 = volatileLoad<i64>(slot);
    if ((entry & PTE_PRESENT) == (0 as i64)) {
      let nextPage: usize = physPoolAlloc4K(poolPtr);
      if (nextPage == 0) return -2;
      entry = (nextPage as i64) | PTE_PRESENT | PTE_WRITABLE | PTE_USER;
      volatileStore<i64>(slot, entry);
    }
    curTable = (entry & mask) as usize;
  }

  let leafSlot: usize = curTable + ((idx3 * 8) as usize);
  let leafVal: i64 = (paddr & mask) | flags | PTE_PRESENT;
  volatileStore<i64>(leafSlot, leafVal);
  ioBarrier();
  return 0;
}

@no_alloc
export function lookupPage4K(pml4Ptr: usize, vaddr: i64): i64 {
  if (pml4Ptr == 0) return 0 as i64;
  let mask: i64 = pteAddrMask();
  let idx0: i32 = ((vaddr >> 39) & 0x1FF) as i32;
  let idx1: i32 = ((vaddr >> 30) & 0x1FF) as i32;
  let idx2: i32 = ((vaddr >> 21) & 0x1FF) as i32;
  let idx3: i32 = ((vaddr >> 12) & 0x1FF) as i32;

  let curTable: usize = pml4Ptr;
  for (let lvl: i32 = 0; lvl < 3; lvl++) {
    let idx: i32 = lvl == 0 ? idx0 : (lvl == 1 ? idx1 : idx2);
    let entry: i64 = volatileLoad<i64>(curTable + ((idx * 8) as usize));
    if ((entry & PTE_PRESENT) == (0 as i64)) return 0 as i64;
    curTable = (entry & mask) as usize;
  }
  return volatileLoad<i64>(curTable + ((idx3 * 8) as usize));
}
