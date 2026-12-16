// SPDX-License-Identifier: AGPL-3.0-or-later
// x86-64 Hardware Abstraction Layer (ArchHal) Backend.
// Implements 4-level PML4/PDPT/PD/PT paging with W^X (NX bit 1<<63),
// upper-half kernel PML4 sharing (entries 256..511), user-half teardown,
// LAPIC IPI TLB shootdown, IOAPIC/PIC IRQ masking, COM1 (0x3F8) serial,
// and fault-safe canonical user-half validation & copy.

import { stdAlloc, stdArenaInit } from "../../alloc/arena";
import {
  alignDownPage,
  alignUpPage,
  isPageAligned,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOMEM,
  KERR_OK,
  KERR_PERM,
  memCopy,
  MM_EXEC,
  MM_MMIO,
  MM_USER,
  MM_WRITE,
  mmFlagsValidWx,
  PAGE_SIZE,
} from "../core/types";
import { ARCH_X86_64, ArchHal, HalCallArgs } from "./hal";
import { exTableHandlePageFault } from "../mm/ex_table";

const X86_USER_VA_MIN: usize = 0x1000;
const X86_COM1_PORT: i32 = 0x3F8;
const X86_LAPIC_DEFAULT: usize = 0xFEE00000;
const X86_TLB_SHOOTDOWN_VEC: i32 = 0xFD;

const X86_PTE_PRESENT: i64 = 1;
const X86_PTE_WRITABLE: i64 = 2;
const X86_PTE_USER: i64 = 4;
const X86_PTE_PWT: i64 = 8;
const X86_PTE_PCD: i64 = 16;
const X86_PTE_PS: i64 = 128;

const X86_RFLAGS_IF: i64 = 0x200;

@no_alloc
function x86PteNx(): i64 {
  return (1 as i64) << (63 as i64);
}

export struct X86HalState {
  kernelPml4: usize;
  activeRoot: usize;
  poolStart: usize;
  poolNext: usize;
  poolEnd: usize;
  freeHead: usize;
  lapicBase: usize;
  ioapicBase: usize;
  allocPages: i32;
  freePages: i32;
  irqNesting: i32;
  irqEnabled: i32;
  irqMaskBits: i64;
  tscMhz: i64;
  tlbFlushCount: i64;
  tlbShootdownCount: i64;
  ipiCount: i64;
  exTablePtr: usize;
  smapEnabled: i32;
  smapWindowDepth: i32;
}

@no_alloc
function x86PteAddrMask(): i64 {
  return ((1 as i64) << (52 as i64)) - (4096 as i64);
}

@no_alloc
function x86ZeroPage(pageAddr: usize): void {
  for (let i: i32 = 0; i < 512; i++) {
    volatileStore<i64>(pageAddr + ((i * 8) as usize), 0 as i64);
  }
  ioBarrier();
}

@no_alloc
function x86AllocPtPage(st: X86HalState): usize {
  if (st.freeHead != 0) {
    let p: usize = st.freeHead;
    st.freeHead = volatileLoad<i64>(p) as usize;
    if (st.freePages > 0) st.freePages -= 1;
    st.allocPages += 1;
    x86ZeroPage(p);
    return p;
  }
  if (st.poolNext != 0 && st.poolNext + PAGE_SIZE <= st.poolEnd) {
    let p: usize = st.poolNext;
    st.poolNext = p + PAGE_SIZE;
    st.allocPages += 1;
    x86ZeroPage(p);
    return p;
  }
  return 0;
}

@no_alloc
function x86FreePtPage(st: X86HalState, pageAddr: usize): void {
  if (pageAddr == 0 || !isPageAligned(pageAddr)) return;
  if (pageAddr < st.poolStart || pageAddr + PAGE_SIZE > st.poolEnd) return;
  volatileStore<i64>(pageAddr, st.freeHead as i64);
  ioBarrier();
  st.freeHead = pageAddr;
  st.freePages += 1;
  if (st.allocPages > 0) st.allocPages -= 1;
}

@no_alloc
function x86WalkToPt(
  st: X86HalState,
  pml4: usize,
  vaddr: usize,
  userBit: i64,
  createMissing: bool
): usize {
  if (pml4 == 0) return 0;
  let mask: i64 = x86PteAddrMask();
  let va: i64 = vaddr as i64;
  let i0: i32 = ((va >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = ((va >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = ((va >> (21 as i64)) & (0x1FF as i64)) as i32;
  let dirFlags: i64 = X86_PTE_PRESENT | X86_PTE_WRITABLE | userBit;

  let pml4Slot: usize = pml4 + ((i0 * 8) as usize);
  let pml4e: i64 = volatileLoad<i64>(pml4Slot);
  if ((pml4e & X86_PTE_PRESENT) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPdpt: usize = x86AllocPtPage(st);
    if (newPdpt == 0) return 0;
    pml4e = (newPdpt as i64) | dirFlags;
    volatileStore<i64>(pml4Slot, pml4e);
  } else if (userBit != (0 as i64) && (pml4e & X86_PTE_USER) == (0 as i64)) {
    pml4e = pml4e | X86_PTE_USER;
    volatileStore<i64>(pml4Slot, pml4e);
  }
  let pdpt: usize = (pml4e & mask) as usize;

  let pdptSlot: usize = pdpt + ((i1 * 8) as usize);
  let pdpte: i64 = volatileLoad<i64>(pdptSlot);
  if ((pdpte & X86_PTE_PRESENT) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPd: usize = x86AllocPtPage(st);
    if (newPd == 0) return 0;
    pdpte = (newPd as i64) | dirFlags;
    volatileStore<i64>(pdptSlot, pdpte);
  } else if ((pdpte & X86_PTE_PS) != (0 as i64)) {
    // 1GB huge page cannot be walked to 4KB PT directly
    return 0;
  } else if (userBit != (0 as i64) && (pdpte & X86_PTE_USER) == (0 as i64)) {
    pdpte = pdpte | X86_PTE_USER;
    volatileStore<i64>(pdptSlot, pdpte);
  }
  let pd: usize = (pdpte & mask) as usize;

  let pdSlot: usize = pd + ((i2 * 8) as usize);
  let pde: i64 = volatileLoad<i64>(pdSlot);
  if ((pde & X86_PTE_PRESENT) == (0 as i64)) {
    if (!createMissing) return 0;
    let newPt: usize = x86AllocPtPage(st);
    if (newPt == 0) return 0;
    pde = (newPt as i64) | dirFlags;
    volatileStore<i64>(pdSlot, pde);
  } else if ((pde & X86_PTE_PS) != (0 as i64)) {
    if (!createMissing) return 0;
    // Split 2MB large page into 512 x 4KB pages
    let newPt: usize = x86AllocPtPage(st);
    if (newPt == 0) return 0;
    let base2m: i64 = pde & mask;
    let leafFlags: i64 = (pde & (7 as i64)) | (pde & x86PteNx());
    for (let pi: i32 = 0; pi < 512; pi++) {
      volatileStore<i64>(
        newPt + ((pi * 8) as usize),
        (base2m + ((pi as i64) * (4096 as i64))) | leafFlags
      );
    }
    ioBarrier();
    pde = (newPt as i64) | X86_PTE_PRESENT | X86_PTE_WRITABLE | (pde & X86_PTE_USER) | userBit;
    volatileStore<i64>(pdSlot, pde);
  } else if (userBit != (0 as i64) && (pde & X86_PTE_USER) == (0 as i64)) {
    pde = pde | X86_PTE_USER;
    volatileStore<i64>(pdSlot, pde);
  }
  return (pde & mask) as usize;
}

@no_alloc
function x86LookupLeafPte(pml4: usize, vaddr: usize): i64 {
  if (pml4 == 0) return 0 as i64;
  let mask: i64 = x86PteAddrMask();
  let va: i64 = vaddr as i64;
  let i0: i32 = ((va >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = ((va >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = ((va >> (21 as i64)) & (0x1FF as i64)) as i32;
  let i3: i32 = ((va >> (12 as i64)) & (0x1FF as i64)) as i32;

  let e0: i64 = volatileLoad<i64>(pml4 + ((i0 * 8) as usize));
  if ((e0 & X86_PTE_PRESENT) == (0 as i64)) return 0 as i64;
  let pdpt: usize = (e0 & mask) as usize;

  let e1: i64 = volatileLoad<i64>(pdpt + ((i1 * 8) as usize));
  if ((e1 & X86_PTE_PRESENT) == (0 as i64)) return 0 as i64;
  if ((e1 & X86_PTE_PS) != (0 as i64)) {
    let base1g: i64 = e1 & (((1 as i64) << (52 as i64)) - ((1 as i64) << (30 as i64)));
    let off1g: i64 = va & (((1 as i64) << (30 as i64)) - (4096 as i64));
    return (base1g | off1g) | (e1 & (mask ^ (-1 as i64)));
  }
  let pd: usize = (e1 & mask) as usize;

  let e2: i64 = volatileLoad<i64>(pd + ((i2 * 8) as usize));
  if ((e2 & X86_PTE_PRESENT) == (0 as i64)) return 0 as i64;
  if ((e2 & X86_PTE_PS) != (0 as i64)) {
    let base2m: i64 = e2 & (((1 as i64) << (52 as i64)) - ((1 as i64) << (21 as i64)));
    let off2m: i64 = va & (((1 as i64) << (21 as i64)) - (4096 as i64));
    return (base2m | off2m) | (e2 & (mask ^ (-1 as i64)));
  }
  let pt: usize = (e2 & mask) as usize;

  return volatileLoad<i64>(pt + ((i3 * 8) as usize));
}

@no_alloc
function x86StateFromPkt(pkt: HalCallArgs): X86HalState {
  let hal: ArchHal = changetype<ArchHal>(pkt.ret as usize);
  return changetype<X86HalState>(hal.statePtr);
}

@no_alloc
function x86MmCreateRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);

  let newPml4: usize = x86AllocPtPage(st);
  if (newPml4 == 0) return KERR_NOMEM;

  // Share upper-half kernel PML4 entries (256..511) directly without deep-copying
  if (st.kernelPml4 != 0) {
    for (let i: i32 = 256; i < 512; i++) {
      let e: i64 = volatileLoad<i64>(st.kernelPml4 + ((i * 8) as usize));
      volatileStore<i64>(newPml4 + ((i * 8) as usize), e);
    }
    ioBarrier();
  }

  pkt.ret = newPml4 as i64;
  return KERR_OK;
}

@no_alloc
function x86MmDestroyRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  if (root == st.kernelPml4) return KERR_PERM;

  let mask: i64 = x86PteAddrMask();
  // Only walk and free user-half (0..255); upper-half (256..511) is shared with kernelPml4
  for (let i0: i32 = 0; i0 < 256; i0++) {
    let slot0: usize = root + ((i0 * 8) as usize);
    let e0: i64 = volatileLoad<i64>(slot0);
    if ((e0 & X86_PTE_PRESENT) == (0 as i64)) continue;
    let pdpt: usize = (e0 & mask) as usize;

    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(pdpt + ((i1 * 8) as usize));
      if ((e1 & X86_PTE_PRESENT) == (0 as i64)) continue;
      if ((e1 & X86_PTE_PS) != (0 as i64)) continue;
      let pd: usize = (e1 & mask) as usize;

      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(pd + ((i2 * 8) as usize));
        if ((e2 & X86_PTE_PRESENT) == (0 as i64)) continue;
        if ((e2 & X86_PTE_PS) != (0 as i64)) continue;
        let pt: usize = (e2 & mask) as usize;
        x86FreePtPage(st, pt);
      }
      x86FreePtPage(st, pd);
    }
    x86FreePtPage(st, pdpt);
    volatileStore<i64>(slot0, 0 as i64);
  }

  if (st.activeRoot == root) st.activeRoot = st.kernelPml4;
  x86FreePtPage(st, root);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function x86MmMapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  let pa: usize = pkt.a2 as usize;
  let mmFlags: i32 = pkt.a3 as i32;

  if (halPtr == 0 || root == 0) return KERR_INVAL;
  if (!isPageAligned(va) || !isPageAligned(pa)) return KERR_INVAL;
  if (!mmFlagsValidWx(mmFlags)) return KERR_INVAL;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);

  let userBit: i64 = (mmFlags & MM_USER) != 0 ? X86_PTE_USER : (0 as i64);
  let pt: usize = x86WalkToPt(st, root, va, userBit, true);
  if (pt == 0) return KERR_NOMEM;

  let pteFlags: i64 = X86_PTE_PRESENT | userBit;
  if ((mmFlags & MM_WRITE) != 0) pteFlags = pteFlags | X86_PTE_WRITABLE;
  if ((mmFlags & MM_MMIO) != 0) pteFlags = pteFlags | X86_PTE_PWT | X86_PTE_PCD;
  if ((mmFlags & MM_EXEC) == 0) pteFlags = pteFlags | x86PteNx();

  let mask: i64 = x86PteAddrMask();
  let i3: i32 = (((va as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;
  volatileStore<i64>(pt + ((i3 * 8) as usize), ((pa as i64) & mask) | pteFlags);
  ioBarrier();
  invlpg(va);
  return KERR_OK;
}

@no_alloc
function x86MmUnmapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;

  if (halPtr == 0 || root == 0 || !isPageAligned(va)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);

  let pt: usize = x86WalkToPt(st, root, va, 0 as i64, false);
  if (pt == 0) return KERR_NOENT;
  let i3: i32 = (((va as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;
  let slot: usize = pt + ((i3 * 8) as usize);
  if ((volatileLoad<i64>(slot) & X86_PTE_PRESENT) == (0 as i64)) return KERR_NOENT;
  volatileStore<i64>(slot, 0 as i64);
  ioBarrier();
  invlpg(va);
  return KERR_OK;
}

@no_alloc
function x86MmTranslate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (root == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let pte: i64 = x86LookupLeafPte(root, va);
  if ((pte & X86_PTE_PRESENT) == (0 as i64)) {
    pkt.ret = 0 as i64;
    return KERR_NOENT;
  }
  let mask: i64 = x86PteAddrMask();
  let pageOff: i64 = (va as i64) & (4095 as i64);
  pkt.ret = (pte & mask) | pageOff;
  return KERR_OK;
}

@no_alloc
function x86MmSwitchRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0 || !isPageAligned(root)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr != 0) {
    changetype<X86HalState>(hal.statePtr).activeRoot = root;
  }
  writeCr3(root as i64);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function x86MmTlbFlushPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  invlpg(va);
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      changetype<X86HalState>(hal.statePtr).tlbFlushCount += 1 as i64;
    }
  }
  return KERR_OK;
}

@no_alloc
function x86LapicSendIpi(lapicBase: usize, targetApicId: i32, vector: i32): void {
  if (lapicBase == 0) return;
  volatileStore<i32>(lapicBase + (0x310 as usize), (targetApicId & 0xFF) << 24);
  ioBarrier();
  volatileStore<i32>(lapicBase + (0x300 as usize), (vector & 0xFF) | 0x4000);
  ioBarrier();
}

@no_alloc
function x86LapicId(lapicBase: usize): i32 {
  if (lapicBase == 0) return 0;
  return (volatileLoad<i32>(lapicBase + (0x20 as usize)) >> 24) & 0xFF;
}

@no_alloc
function x86MmTlbShootdown(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  let cpuMask: i64 = pkt.a1;

  invlpg(va);
  if (halPtr == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_OK;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  st.tlbFlushCount += 1 as i64;
  st.tlbShootdownCount += 1 as i64;

  if (cpuMask != (0 as i64)) {
    let selfId: i32 = x86LapicId(st.lapicBase);
    let maxCpus: i32 = hal.cpuCount > 0 ? hal.cpuCount : 1;
    if (maxCpus > 64) maxCpus = 64;
    for (let c: i32 = 0; c < maxCpus; c++) {
      if (c != selfId && ((cpuMask >> (c as i64)) & (1 as i64)) != (0 as i64)) {
        x86LapicSendIpi(st.lapicBase, c, X86_TLB_SHOOTDOWN_VEC);
        st.ipiCount += 1 as i64;
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function x86IrqSave(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  cli();
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: X86HalState = changetype<X86HalState>(hal.statePtr);
      let saved: i64 = (st.irqNesting == 0 && st.irqEnabled != 0) ? X86_RFLAGS_IF : (0 as i64);
      st.irqNesting += 1;
      st.irqEnabled = 0;
      pkt.ret = saved;
      return KERR_OK;
    }
  }
  pkt.ret = X86_RFLAGS_IF;
  return KERR_OK;
}

@isr_safe
function x86IrqRestore(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let savedFlags: i64 = pkt.a0;
  let enable: bool = (savedFlags & X86_RFLAGS_IF) != (0 as i64);
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: X86HalState = changetype<X86HalState>(hal.statePtr);
      if (st.irqNesting > 0) st.irqNesting -= 1;
      if (enable && st.irqNesting == 0) {
        st.irqEnabled = 1;
        sti();
      } else {
        st.irqEnabled = 0;
        cli();
      }
      return KERR_OK;
    }
  }
  if (enable) sti();
  else cli();
  return KERR_OK;
}

@isr_safe
function x86IrqMask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (vec < 0 || vec >= 64) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: X86HalState = changetype<X86HalState>(hal.statePtr);
      st.irqMaskBits = st.irqMaskBits | ((1 as i64) << (vec as i64));
      if (vec >= 32 && st.ioapicBase != 0) {
        let irq: i32 = vec - 32;
        let regLow: i32 = 0x10 + irq * 2;
        volatileStore<i32>(st.ioapicBase, regLow);
        ioBarrier();
        let cur: i32 = volatileLoad<i32>(st.ioapicBase + (0x10 as usize));
        volatileStore<i32>(st.ioapicBase, regLow);
        ioBarrier();
        volatileStore<i32>(st.ioapicBase + (0x10 as usize), cur | 0x10000);
        ioBarrier();
      }
    }
  }
  if (vec < 8) {
    let m: i32 = inb(0x21) as i32;
    outb(0x21, (m | (1 << vec)) as u8);
  } else if (vec < 16) {
    let m: i32 = inb(0xA1) as i32;
    outb(0xA1, (m | (1 << (vec - 8))) as u8);
  }
  return KERR_OK;
}

@isr_safe
function x86IrqUnmask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (vec < 0 || vec >= 64) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: X86HalState = changetype<X86HalState>(hal.statePtr);
      st.irqMaskBits = st.irqMaskBits & (((1 as i64) << (vec as i64)) ^ (-1 as i64));
      if (vec >= 32 && st.ioapicBase != 0) {
        let irq: i32 = vec - 32;
        let regLow: i32 = 0x10 + irq * 2;
        volatileStore<i32>(st.ioapicBase, regLow);
        ioBarrier();
        let cur: i32 = volatileLoad<i32>(st.ioapicBase + (0x10 as usize));
        volatileStore<i32>(st.ioapicBase, regLow);
        ioBarrier();
        volatileStore<i32>(st.ioapicBase + (0x10 as usize), cur & ~0x10000);
        ioBarrier();
      }
    }
  }
  if (vec < 8) {
    let m: i32 = inb(0x21) as i32;
    outb(0x21, (m & ~(1 << vec)) as u8);
  } else if (vec < 16) {
    let m: i32 = inb(0xA1) as i32;
    outb(0xA1, (m & ~(1 << (vec - 8))) as u8);
  }
  return KERR_OK;
}

@isr_safe
function x86IrqEoi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let lapicBase: usize = X86_LAPIC_DEFAULT;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      lapicBase = changetype<X86HalState>(hal.statePtr).lapicBase;
    }
  }
  if (lapicBase != 0) {
    volatileStore<i32>(lapicBase + (0xB0 as usize), 0);
    ioBarrier();
  }
  return KERR_OK;
}

@isr_safe
function x86CpuId(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let lapicBase: usize = X86_LAPIC_DEFAULT;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      lapicBase = changetype<X86HalState>(hal.statePtr).lapicBase;
    }
  }
  pkt.ret = x86LapicId(lapicBase) as i64;
  return KERR_OK;
}

@isr_safe
function x86CpuPause(argsPtr: usize): i32 {
  let _unused: usize = argsPtr;
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function x86CpuSendIpi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let targetCpu: i32 = pkt.a0 as i32;
  let vector: i32 = pkt.a1 as i32;
  if (halPtr == 0 || targetCpu < 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  x86LapicSendIpi(st.lapicBase, targetCpu, vector);
  st.ipiCount += 1 as i64;
  return KERR_OK;
}

@no_alloc
function x86TimerNowNs(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let tsc: i64 = rdtsc();
  let mhz: i64 = 1000 as i64;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: X86HalState = changetype<X86HalState>(hal.statePtr);
      if (st.tscMhz > (0 as i64)) mhz = st.tscMhz;
    }
  }
  pkt.ret = (tsc * (1000 as i64)) / mhz;
  return KERR_OK;
}

@no_alloc
function x86CheckUserRange(
  hal: ArchHal,
  st: X86HalState,
  userVa: usize,
  len: i32,
  requireWrite: bool
): i32 {
  if (len == 0) return KERR_OK;
  if (len < 0 || userVa == 0) return KERR_FAULT;
  if (userVa < hal.userVaMin || userVa > hal.userVaMax) return KERR_FAULT;
  let end: usize = userVa + (len as usize);
  if (end < userVa || end - (1 as usize) > hal.userVaMax) return KERR_FAULT;

  let root: usize = st.activeRoot;
  if (root == 0) root = readCr3() as usize;
  if (root == 0) root = st.kernelPml4;
  if (root == 0) return KERR_FAULT;

  let curPage: usize = alignDownPage(userVa);
  let lastPage: usize = alignDownPage(end - (1 as usize));
  while (curPage <= lastPage) {
    let pte: i64 = x86LookupLeafPte(root, curPage);
    if ((pte & (X86_PTE_PRESENT | X86_PTE_USER)) != (X86_PTE_PRESENT | X86_PTE_USER)) {
      return KERR_FAULT;
    }
    if (requireWrite && (pte & X86_PTE_WRITABLE) == (0 as i64)) {
      return KERR_FAULT;
    }
    let nextPage: usize = curPage + PAGE_SIZE;
    if (nextPage < curPage) break;
    curPage = nextPage;
  }
  return KERR_OK;
}

@no_alloc
function x86UserValidate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  let isWrite: bool = pkt.a2 != (0 as i64);
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  let rc: i32 = x86CheckUserRange(hal, st, va, len, isWrite);
  pkt.ret = rc == KERR_OK ? (1 as i64) : (0 as i64);
  return KERR_OK;
}

@no_alloc
function x86SmapBeginState(st: X86HalState): void {
  if (st.smapEnabled != 0) {
    st.smapWindowDepth += 1;
    ioBarrier();
  }
}

@no_alloc
function x86SmapEndState(st: X86HalState): void {
  if (st.smapEnabled != 0 && st.smapWindowDepth > 0) {
    st.smapWindowDepth -= 1;
    ioBarrier();
  }
}

@no_alloc
function x86CopyUser(
  hal: ArchHal,
  st: X86HalState,
  kernelAddr: usize,
  userAddr: usize,
  len: i32,
  toUser: bool
): i32 {
  if (kernelAddr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let rc: i32 = x86CheckUserRange(hal, st, userAddr, len, toUser);
  if (rc != KERR_OK) return KERR_FAULT;

  x86SmapBeginState(st);
  let curCr3: usize = readCr3() as usize;
  if (st.activeRoot == 0 || curCr3 == 0 || st.activeRoot == curCr3) {
    if (toUser) memCopy(userAddr, kernelAddr, len);
    else memCopy(kernelAddr, userAddr, len);
    x86SmapEndState(st);
    return KERR_OK;
  }

  let mask: i64 = x86PteAddrMask();
  let copied: i32 = 0;
  while (copied < len) {
    let curVa: usize = userAddr + (copied as usize);
    let pageOff: i32 = ((curVa as i64) & (4095 as i64)) as i32;
    let chunk: i32 = 4096 - pageOff;
    if (chunk > len - copied) chunk = len - copied;
    let pte: i64 = x86LookupLeafPte(st.activeRoot, curVa);
    if ((pte & X86_PTE_PRESENT) == (0 as i64)) {
      x86SmapEndState(st);
      return KERR_FAULT;
    }
    let pa: usize = ((pte & mask) as usize) + (pageOff as usize);
    if (toUser) memCopy(pa, kernelAddr + (copied as usize), chunk);
    else memCopy(kernelAddr + (copied as usize), pa, chunk);
    copied += chunk;
  }
  x86SmapEndState(st);
  return KERR_OK;
}

@no_alloc
function x86CopyFromUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  return x86CopyUser(hal, st, pkt.a0 as usize, pkt.a1 as usize, pkt.a2 as i32, false);
}

@no_alloc
function x86CopyToUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  return x86CopyUser(hal, st, pkt.a1 as usize, pkt.a0 as usize, pkt.a2 as i32, true);
}

@isr_safe
function x86SerialPutc(ch: u8): void {
  let spin: i32 = 0;
  while (((inb(X86_COM1_PORT + 5) as i32) & 0x20) == 0 && spin < 100000) {
    spin += 1;
  }
  outb(X86_COM1_PORT, ch);
}

@isr_safe
function x86ConsoleWrite(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let ptr: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  if (ptr == 0 || len <= 0) {
    pkt.ret = 0 as i64;
    return KERR_OK;
  }
  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(ptr + (i as usize));
    if (ch == (10 as u8)) x86SerialPutc(13 as u8);
    x86SerialPutc(ch);
  }
  let drain: i32 = 0;
  while (((inb(X86_COM1_PORT + 5) as i32) & 0x40) == 0 && drain < 100000) {
    drain += 1;
  }
  pkt.ret = len as i64;
  return KERR_OK;
}

export fn x86HalSetApicBases(halPtr: usize, lapicBase: usize, ioapicBase: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  st.lapicBase = lapicBase;
  st.ioapicBase = ioapicBase;
}

export fn x86HalSetTscMhz(halPtr: usize, tscMhz: i64): void {
  if (halPtr == 0 || tscMhz <= (0 as i64)) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<X86HalState>(hal.statePtr).tscMhz = tscMhz;
}

export fn x86HalSetExTable(halPtr: usize, exTblPtr: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<X86HalState>(hal.statePtr).exTablePtr = exTblPtr;
}

export fn x86HalSetSmap(halPtr: usize, enabled: i32): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  st.smapEnabled = enabled != 0 ? 1 : 0;
  if (st.smapEnabled == 0) {
    st.smapWindowDepth = 0;
  }
  return KERR_OK;
}

@no_alloc
export fn x86SmapBegin(halPtr: usize): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  x86SmapBeginState(changetype<X86HalState>(hal.statePtr));
  return KERR_OK;
}

@no_alloc
export fn x86SmapEnd(halPtr: usize): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  x86SmapEndState(changetype<X86HalState>(hal.statePtr));
  return KERR_OK;
}

@no_alloc
export fn x86HalFaultFixup(
  halPtr: usize,
  faultIp: usize,
  faultAddr: usize,
  outFixupIpPtr: usize
): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: X86HalState = changetype<X86HalState>(hal.statePtr);
  if (st.exTablePtr == 0 || faultIp == (0 as usize)) {
    if (outFixupIpPtr != 0) store<usize>(outFixupIpPtr, 0 as usize);
    return KERR_FAULT;
  }
  let rc: i32 = exTableHandlePageFault(st.exTablePtr, faultIp, faultAddr, outFixupIpPtr);
  if (rc == KERR_OK) {
    if (st.smapEnabled != 0 && st.smapWindowDepth > 0) {
      st.smapWindowDepth = 0;
      ioBarrier();
    }
    return KERR_OK;
  }
  if (outFixupIpPtr != 0) store<usize>(outFixupIpPtr, 0 as usize);
  return KERR_FAULT;
}

export fn x86HalInitAt(
  halPtr: usize,
  stateBuf: usize,
  ptPoolBase: usize,
  ptPoolPages: i32,
  kernelPml4: usize
): usize {
  if (halPtr == 0 || stateBuf == 0) return 0;

  let alignedPool: usize = alignUpPage(ptPoolBase);
  let rawEnd: usize = ptPoolBase + ((ptPoolPages > 0 ? ptPoolPages : 0) as usize) * PAGE_SIZE;
  let poolEnd: usize = alignDownPage(rawEnd);
  if (ptPoolBase == 0 || ptPoolPages <= 0 || poolEnd <= alignedPool) {
    alignedPool = 0;
    poolEnd = 0;
  }

  let kRoot: usize = kernelPml4 != 0 ? kernelPml4 : (readCr3() as usize);

  let st: X86HalState = changetype<X86HalState>(stateBuf);
  st.kernelPml4 = kRoot;
  st.activeRoot = kRoot;
  st.poolStart = alignedPool;
  st.poolNext = alignedPool;
  st.poolEnd = poolEnd;
  st.freeHead = 0;
  st.lapicBase = X86_LAPIC_DEFAULT;
  st.ioapicBase = 0;
  st.allocPages = 0;
  st.freePages = 0;
  st.irqNesting = 0;
  st.irqEnabled = 1;
  st.irqMaskBits = 0 as i64;
  st.tscMhz = 1000 as i64;
  st.tlbFlushCount = 0 as i64;
  st.tlbShootdownCount = 0 as i64;
  st.ipiCount = 0 as i64;
  st.exTablePtr = 0 as usize;
  st.smapEnabled = 0;
  st.smapWindowDepth = 0;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  hal.archId = ARCH_X86_64;
  hal.pageSize = 4096;
  hal.addrBits = 48;
  hal.cpuCount = 1;
  hal.userVaMin = X86_USER_VA_MIN;
  hal.userVaMax = 0x00007FFFFFFFFFFF as usize;
  hal.statePtr = stateBuf;

  hal.mmCreateRootFn = fnAddr(x86MmCreateRoot);
  hal.mmDestroyRootFn = fnAddr(x86MmDestroyRoot);
  hal.mmMapPageFn = fnAddr(x86MmMapPage);
  hal.mmUnmapPageFn = fnAddr(x86MmUnmapPage);
  hal.mmTranslateFn = fnAddr(x86MmTranslate);
  hal.mmSwitchRootFn = fnAddr(x86MmSwitchRoot);
  hal.mmTlbFlushPageFn = fnAddr(x86MmTlbFlushPage);
  hal.mmTlbShootdownFn = fnAddr(x86MmTlbShootdown);

  hal.irqSaveFn = fnAddr(x86IrqSave);
  hal.irqRestoreFn = fnAddr(x86IrqRestore);
  hal.irqMaskFn = fnAddr(x86IrqMask);
  hal.irqUnmaskFn = fnAddr(x86IrqUnmask);
  hal.irqEoiFn = fnAddr(x86IrqEoi);
  hal.cpuIdFn = fnAddr(x86CpuId);
  hal.cpuPauseFn = fnAddr(x86CpuPause);
  hal.cpuSendIpiFn = fnAddr(x86CpuSendIpi);
  hal.timerNowNsFn = fnAddr(x86TimerNowNs);

  hal.userValidateFn = fnAddr(x86UserValidate);
  hal.copyFromUserFn = fnAddr(x86CopyFromUser);
  hal.copyToUserFn = fnAddr(x86CopyToUser);
  hal.consoleWriteFn = fnAddr(x86ConsoleWrite);

  return halPtr;
}

@Provide
@Named("x86_64")
export fn provideX86Hal(): ArchHal {
  stdArenaInit(32);
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(X86HalState));
  let ptPool: usize = stdAlloc(65 * 4096);
  let kPml4: usize = readCr3() as usize;
  x86HalInitAt(halPtr, stateBuf, ptPool, 64, kPml4);
  return changetype<ArchHal>(halPtr);
}
