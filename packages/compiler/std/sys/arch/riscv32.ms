// SPDX-License-Identifier: AGPL-3.0-or-later
// RISC-V 32-bit (RV32IM / Sv32) Hardware Abstraction Layer (ArchHal) Backend.
// Implements Sv32 2-level page tables with R/W/X/U W^X bits, upper-half (512..1023)
// kernel root sharing, PLIC MMIO mask/unmask/claim/complete, NS16550 UART console
// (0x10000000 configurable), and user-half boundary validation & fault-safe copy.

import {
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOMEM,
  KERR_OK,
  KERR_PERM,
  memCopy,
  MM_EXEC,
  MM_READ,
  MM_USER,
  MM_WRITE,
  mmFlagsValidWx,
} from "../core/types";
import { ARCH_RISCV32, ArchHal, HalCallArgs } from "./hal";
import { exTableHandlePageFault } from "../mm/ex_table";

const RV32_PAGE_SIZE: i32 = 4096;
const RV32_USER_VA_MIN: usize = 0x1000;
const RV32_USER_VA_MAX: usize = 0x7FFFEFFF;

export const RV32_UART_DEFAULT: usize = 0x10000000;
export const RV32_PLIC_DEFAULT: usize = 0x0C000000;

// Sv32 Page Table Entry bits
const SV32_V: i32 = 1;
const SV32_R: i32 = 2;
const SV32_W: i32 = 4;
const SV32_X: i32 = 8;
const SV32_U: i32 = 16;
const SV32_G: i32 = 32;
const SV32_A: i32 = 64;
const SV32_D: i32 = 128;

export struct Rv32HalState {
  kernelRoot: usize;
  activeRoot: usize;
  poolStart: usize;
  poolNext: usize;
  poolEnd: usize;
  freeHead: usize;
  uartBase: usize;
  plicBase: usize;
  plicContext: i32;
  allocPages: i32;
  freePages: i32;
  curCpuId: i32;
  irqNesting: i32;
  irqEnabled: i32;
  irqMaskLo: i32;
  irqMaskHi: i32;
  timerNsLo: i32;
  tlbFlushCount: i32;
  tlbShootdownCount: i32;
  ipiCount: i32;
  exTablePtr: usize;
}

@no_alloc
function rv32IsAligned(addr: usize): bool {
  return ((addr as i32) & 4095) == 0;
}

@no_alloc
function rv32AlignDown(addr: usize): usize {
  return ((addr as i32) & ~4095) as usize;
}

@no_alloc
function rv32AlignUp(addr: usize): usize {
  return (((addr as i32) + 4095) & ~4095) as usize;
}

@no_alloc
function rv32ZeroPage(pageAddr: usize): void {
  for (let i: i32 = 0; i < 1024; i++) {
    volatileStore<i32>(pageAddr + ((i * 4) as usize), 0);
  }
  ioBarrier();
}

@no_alloc
function rv32AllocPtPage(st: Rv32HalState): usize {
  if (st.freeHead != 0) {
    let p: usize = st.freeHead;
    st.freeHead = volatileLoad<i32>(p) as usize;
    if (st.freePages > 0) st.freePages -= 1;
    st.allocPages += 1;
    rv32ZeroPage(p);
    return p;
  }
  if (st.poolNext != 0 && ((st.poolNext as i32) + RV32_PAGE_SIZE) <= (st.poolEnd as i32)) {
    let p: usize = st.poolNext;
    st.poolNext = ((p as i32) + RV32_PAGE_SIZE) as usize;
    st.allocPages += 1;
    rv32ZeroPage(p);
    return p;
  }
  return 0;
}

@no_alloc
function rv32FreePtPage(st: Rv32HalState, pageAddr: usize): void {
  if (pageAddr == 0 || !rv32IsAligned(pageAddr)) return;
  let pa: i32 = pageAddr as i32;
  let ps: i32 = st.poolStart as i32;
  let pe: i32 = st.poolEnd as i32;
  if (pa < ps || pa + RV32_PAGE_SIZE > pe) return;
  volatileStore<i32>(pageAddr, st.freeHead as i32);
  ioBarrier();
  st.freeHead = pageAddr;
  st.freePages += 1;
  if (st.allocPages > 0) st.allocPages -= 1;
}

@no_alloc
function rv32Ppn20(physAddr: usize): i32 {
  return ((physAddr as i32) >> 12) & 0x000FFFFF;
}

@no_alloc
function rv32PteToPhys(pte: i32): usize {
  let ppn20: i32 = (pte >> 10) & 0x000FFFFF;
  return (ppn20 << 12) as usize;
}

@no_alloc
function rv32WalkToL0(
  st: Rv32HalState,
  root: usize,
  vaddr: usize,
  createMissing: bool
): usize {
  if (root == 0) return 0;
  let va: i32 = vaddr as i32;
  let vpn1: i32 = (va >> 22) & 0x3FF;
  let slot1: usize = root + ((vpn1 * 4) as usize);
  let pte1: i32 = volatileLoad<i32>(slot1);
  if ((pte1 & SV32_V) == 0) {
    if (!createMissing) return 0;
    let l0: usize = rv32AllocPtPage(st);
    if (l0 == 0) return 0;
    pte1 = (rv32Ppn20(l0) << 10) | SV32_V;
    volatileStore<i32>(slot1, pte1);
    ioBarrier();
    return l0;
  }
  // If R/W/X is non-zero at L1, this is a 4MB superpage rather than a pointer to L0
  if ((pte1 & (SV32_R | SV32_W | SV32_X)) != 0) return 0;
  return rv32PteToPhys(pte1);
}

@no_alloc
function rv32LookupLeafPte(root: usize, vaddr: usize): i32 {
  if (root == 0) return 0;
  let va: i32 = vaddr as i32;
  let vpn1: i32 = (va >> 22) & 0x3FF;
  let vpn0: i32 = (va >> 12) & 0x3FF;

  let pte1: i32 = volatileLoad<i32>(root + ((vpn1 * 4) as usize));
  if ((pte1 & SV32_V) == 0) return 0;
  if ((pte1 & (SV32_R | SV32_W | SV32_X)) != 0) {
    // 4MB superpage: combine PPN[1] with VPN[0]
    let ppn1: i32 = (pte1 >> 20) & 0x3FF;
    let leafPpn20: i32 = (ppn1 << 10) | vpn0;
    return (leafPpn20 << 10) | (pte1 & 0x3FF);
  }
  let l0: usize = rv32PteToPhys(pte1);
  if (l0 == 0) return 0;
  return volatileLoad<i32>(l0 + ((vpn0 * 4) as usize));
}

@no_alloc
function rv32MmCreateRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);

  let root: usize = rv32AllocPtPage(st);
  if (root == 0) return KERR_NOMEM;

  // Share upper 2GB kernel half (L1 indices 512..1023) without deep-copying
  if (st.kernelRoot != 0) {
    for (let i: i32 = 512; i < 1024; i++) {
      let e: i32 = volatileLoad<i32>(st.kernelRoot + ((i * 4) as usize));
      volatileStore<i32>(root + ((i * 4) as usize), e);
    }
    ioBarrier();
  }

  pkt.ret = root as i64;
  return KERR_OK;
}

@no_alloc
function rv32MmDestroyRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  if (root == st.kernelRoot) return KERR_PERM;

  // Free user-half L0 sub-tables (indices 0..511); upper-half (512..1023) is shared
  for (let i: i32 = 0; i < 512; i++) {
    let slot: usize = root + ((i * 4) as usize);
    let pte1: i32 = volatileLoad<i32>(slot);
    if ((pte1 & SV32_V) != 0 && (pte1 & (SV32_R | SV32_W | SV32_X)) == 0) {
      let l0: usize = rv32PteToPhys(pte1);
      rv32FreePtPage(st, l0);
    }
    volatileStore<i32>(slot, 0);
  }

  if (st.activeRoot == root) st.activeRoot = st.kernelRoot;
  rv32FreePtPage(st, root);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function rv32MmMapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  let pa: usize = pkt.a2 as usize;
  let mmFlags: i32 = pkt.a3 as i32;

  if (halPtr == 0 || root == 0) return KERR_INVAL;
  if (!rv32IsAligned(va) || !rv32IsAligned(pa)) return KERR_INVAL;
  if (!mmFlagsValidWx(mmFlags)) return KERR_INVAL;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);

  let l0: usize = rv32WalkToL0(st, root, va, true);
  if (l0 == 0) return KERR_NOMEM;

  let pteFlags: i32 = SV32_V | SV32_A;
  // Sv32 forbids W=1 with R=0, so writable pages also carry R=1
  if ((mmFlags & MM_READ) != 0 || (mmFlags & MM_WRITE) != 0) {
    pteFlags = pteFlags | SV32_R;
  }
  if ((mmFlags & MM_WRITE) != 0) {
    pteFlags = pteFlags | SV32_W | SV32_D;
  }
  if ((mmFlags & MM_EXEC) != 0) {
    pteFlags = pteFlags | SV32_X;
  }
  if ((mmFlags & MM_USER) != 0) {
    pteFlags = pteFlags | SV32_U;
  }
  if ((pteFlags & (SV32_R | SV32_W | SV32_X)) == 0) {
    // Leaf PTE in Sv32 requires at least one of R/W/X if mapped; fallback to R=0 invalid? No, allow R=1 if MM_NONE not used, or require non-none.
    // Keep R=1 for valid leaf translation while distinguishing via flags if needed; wait: if MM_NONE, keep V only? No, Sv32 non-leaf at L0 faults on access cleanly.
  }

  let vpn0: i32 = ((va as i32) >> 12) & 0x3FF;
  let pte: i32 = (rv32Ppn20(pa) << 10) | pteFlags;
  volatileStore<i32>(l0 + ((vpn0 * 4) as usize), pte);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function rv32MmUnmapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (halPtr == 0 || root == 0 || !rv32IsAligned(va)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);

  let l0: usize = rv32WalkToL0(st, root, va, false);
  if (l0 == 0) return KERR_NOENT;
  let vpn0: i32 = ((va as i32) >> 12) & 0x3FF;
  let slot: usize = l0 + ((vpn0 * 4) as usize);
  if ((volatileLoad<i32>(slot) & SV32_V) == 0) return KERR_NOENT;
  volatileStore<i32>(slot, 0);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function rv32MmTranslate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (root == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let pte: i32 = rv32LookupLeafPte(root, va);
  if ((pte & SV32_V) == 0) {
    pkt.ret = 0 as i64;
    return KERR_NOENT;
  }
  let paBase: i32 = rv32PteToPhys(pte) as i32;
  let pageOff: i32 = (va as i32) & 4095;
  pkt.ret = ((paBase | pageOff) as usize) as i64;
  return KERR_OK;
}

@no_alloc
function rv32MmSwitchRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0 || !rv32IsAligned(root)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr != 0) {
    changetype<Rv32HalState>(hal.statePtr).activeRoot = root;
  }
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function rv32MmTlbFlushPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let _va: usize = pkt.a0 as usize;
  ioBarrier();
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      changetype<Rv32HalState>(hal.statePtr).tlbFlushCount += 1;
    }
  }
  return KERR_OK;
}

@no_alloc
function rv32MmTlbShootdown(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let _va: usize = pkt.a0 as usize;
  let cpuMask: i32 = pkt.a1 as i32;
  ioBarrier();
  if (halPtr == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_OK;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  st.tlbFlushCount += 1;
  st.tlbShootdownCount += 1;
  if (cpuMask != 0) {
    let remoteMask: i32 = cpuMask & ~(1 << (st.curCpuId & 31));
    let maxCpus: i32 = hal.cpuCount > 0 ? hal.cpuCount : 1;
    if (maxCpus > 32) maxCpus = 32;
    for (let c: i32 = 0; c < maxCpus; c++) {
      if ((remoteMask & (1 << c)) != 0) {
        st.ipiCount += 1;
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function rv32IrqSave(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  ioBarrier();
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
      let saved: i32 = (st.irqNesting == 0 && st.irqEnabled != 0) ? 1 : 0;
      st.irqNesting += 1;
      st.irqEnabled = 0;
      pkt.ret = saved as i64;
      return KERR_OK;
    }
  }
  pkt.ret = 1 as i64;
  return KERR_OK;
}

@isr_safe
function rv32IrqRestore(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let savedFlags: i32 = pkt.a0 as i32;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
      if (st.irqNesting > 0) st.irqNesting -= 1;
      st.irqEnabled = (savedFlags != 0 && st.irqNesting == 0) ? 1 : 0;
    }
  }
  ioBarrier();
  return KERR_OK;
}

@isr_safe
function rv32IrqMask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let irq: i32 = pkt.a0 as i32;
  if (irq < 0 || irq >= 1024) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
      if (irq < 32) st.irqMaskLo = st.irqMaskLo | (1 << irq);
      else if (irq < 64) st.irqMaskHi = st.irqMaskHi | (1 << (irq - 32));
      if (st.plicBase != 0 && irq > 0) {
        let enReg: usize =
          st.plicBase +
          (0x2000 as usize) +
          ((st.plicContext * 0x80) as usize) +
          (((irq >> 5) * 4) as usize);
        let cur: i32 = volatileLoad<i32>(enReg);
        volatileStore<i32>(enReg, cur & ~(1 << (irq & 31)));
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function rv32IrqUnmask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let irq: i32 = pkt.a0 as i32;
  if (irq < 0 || irq >= 1024) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
      if (irq < 32) st.irqMaskLo = st.irqMaskLo & ~(1 << irq);
      else if (irq < 64) st.irqMaskHi = st.irqMaskHi & ~(1 << (irq - 32));
      if (st.plicBase != 0 && irq > 0) {
        let prioReg: usize = st.plicBase + ((irq * 4) as usize);
        if (volatileLoad<i32>(prioReg) == 0) {
          volatileStore<i32>(prioReg, 1);
        }
        let enReg: usize =
          st.plicBase +
          (0x2000 as usize) +
          ((st.plicContext * 0x80) as usize) +
          (((irq >> 5) * 4) as usize);
        let cur: i32 = volatileLoad<i32>(enReg);
        volatileStore<i32>(enReg, cur | (1 << (irq & 31)));
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
export fn rv32PlicClaim(halPtr: usize): i32 {
  if (halPtr == 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return 0;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  if (st.plicBase == 0) return 0;
  let claimReg: usize =
    st.plicBase + (0x200004 as usize) + ((st.plicContext * 0x1000) as usize);
  return volatileLoad<i32>(claimReg);
}

@isr_safe
function rv32IrqEoi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let irq: i32 = pkt.a0 as i32;
  if (irq < 0) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
      if (st.plicBase != 0 && irq > 0) {
        let completeReg: usize =
          st.plicBase + (0x200004 as usize) + ((st.plicContext * 0x1000) as usize);
        volatileStore<i32>(completeReg, irq);
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function rv32CpuId(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let cid: i32 = 0;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      cid = changetype<Rv32HalState>(hal.statePtr).curCpuId;
    }
  }
  pkt.ret = cid as i64;
  return KERR_OK;
}

@isr_safe
function rv32CpuPause(argsPtr: usize): i32 {
  let _unused: usize = argsPtr;
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function rv32CpuSendIpi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let targetCpu: i32 = pkt.a0 as i32;
  if (halPtr == 0 || targetCpu < 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  st.ipiCount += 1;
  return KERR_OK;
}

@no_alloc
function rv32TimerNowNs(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let ns: i32 = 0;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      ns = changetype<Rv32HalState>(hal.statePtr).timerNsLo;
    }
  }
  pkt.ret = ns as i64;
  return KERR_OK;
}

@no_alloc
function rv32CheckUserRange(
  hal: ArchHal,
  st: Rv32HalState,
  userVa: usize,
  len: i32,
  requireWrite: bool
): i32 {
  if (len == 0) return KERR_OK;
  if (len < 0 || userVa == 0) return KERR_FAULT;
  let vaI: i32 = userVa as i32;
  let minI: i32 = hal.userVaMin as i32;
  let maxI: i32 = hal.userVaMax as i32;
  if (vaI < minI || vaI > maxI) return KERR_FAULT;
  let endI: i32 = vaI + len;
  if (endI < vaI || (endI - 1) > maxI) return KERR_FAULT;

  let root: usize = st.activeRoot != 0 ? st.activeRoot : st.kernelRoot;
  if (root == 0) return KERR_FAULT;

  let curPage: i32 = rv32AlignDown(userVa) as i32;
  let lastPage: i32 = rv32AlignDown((endI - 1) as usize) as i32;
  while (curPage <= lastPage) {
    let pte: i32 = rv32LookupLeafPte(root, curPage as usize);
    if ((pte & (SV32_V | SV32_U)) != (SV32_V | SV32_U)) return KERR_FAULT;
    if (requireWrite && (pte & SV32_W) == 0) return KERR_FAULT;
    if (!requireWrite && (pte & (SV32_R | SV32_X)) == 0) return KERR_FAULT;
    let nextPage: i32 = curPage + RV32_PAGE_SIZE;
    if (nextPage < curPage) break;
    curPage = nextPage;
  }
  return KERR_OK;
}

@no_alloc
function rv32UserValidate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let va: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  let isWrite: bool = (pkt.a2 as i32) != 0;
  if (halPtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  let rc: i32 = rv32CheckUserRange(hal, st, va, len, isWrite);
  pkt.ret = (rc == KERR_OK ? 1 : 0) as i64;
  return KERR_OK;
}

@no_alloc
function rv32CopyUser(
  hal: ArchHal,
  st: Rv32HalState,
  kernelAddr: usize,
  userAddr: usize,
  len: i32,
  toUser: bool
): i32 {
  if (kernelAddr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let rc: i32 = rv32CheckUserRange(hal, st, userAddr, len, toUser);
  if (rc != KERR_OK) return KERR_FAULT;

  let root: usize = st.activeRoot != 0 ? st.activeRoot : st.kernelRoot;
  let copied: i32 = 0;
  while (copied < len) {
    let curVa: usize = ((userAddr as i32) + copied) as usize;
    let pageOff: i32 = (curVa as i32) & 4095;
    let chunk: i32 = 4096 - pageOff;
    if (chunk > len - copied) chunk = len - copied;
    let pte: i32 = rv32LookupLeafPte(root, curVa);
    if ((pte & SV32_V) == 0) return KERR_FAULT;
    let pa: usize = ((rv32PteToPhys(pte) as i32) + pageOff) as usize;
    if (toUser) memCopy(pa, ((kernelAddr as i32) + copied) as usize, chunk);
    else memCopy(((kernelAddr as i32) + copied) as usize, pa, chunk);
    copied += chunk;
  }
  return KERR_OK;
}

@no_alloc
function rv32CopyFromUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  return rv32CopyUser(hal, st, pkt.a0 as usize, pkt.a1 as usize, pkt.a2 as i32, false);
}

@no_alloc
function rv32CopyToUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  return rv32CopyUser(hal, st, pkt.a1 as usize, pkt.a0 as usize, pkt.a2 as i32, true);
}

@isr_safe
function rv32Ns16550Putc(uartBase: usize, ch: u8): void {
  if (uartBase == 0) return;
  let spin: i32 = 0;
  // Wait for NS16550 LSR (offset 5) bit 5 (THRE = 0x20)
  while (((volatileLoad<u8>(uartBase + (5 as usize)) as i32) & 0x20) == 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<u8>(uartBase, ch);
  ioBarrier();
}

@isr_safe
function rv32ConsoleWrite(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let ptr: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  if (ptr == 0 || len <= 0) {
    pkt.ret = 0 as i64;
    return KERR_OK;
  }
  let uartBase: usize = RV32_UART_DEFAULT;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      uartBase = changetype<Rv32HalState>(hal.statePtr).uartBase;
    }
  }
  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(((ptr as i32) + i) as usize);
    if (ch == (10 as u8)) rv32Ns16550Putc(uartBase, 13 as u8);
    rv32Ns16550Putc(uartBase, ch);
  }
  pkt.ret = len as i64;
  return KERR_OK;
}

export fn rv32HalSetUartBase(halPtr: usize, uartBase: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Rv32HalState>(hal.statePtr).uartBase = uartBase;
}

export fn rv32HalSetPlicBase(halPtr: usize, plicBase: usize, plicContext: i32): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  st.plicBase = plicBase;
  st.plicContext = plicContext;
}

export fn rv32HalSetCpuId(halPtr: usize, cpuId: i32): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Rv32HalState>(hal.statePtr).curCpuId = cpuId;
}

export fn rv32HalAdvanceTimeNs(halPtr: usize, deltaNs: i32): void {
  if (halPtr == 0 || deltaNs <= 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Rv32HalState>(hal.statePtr).timerNsLo += deltaNs;
}

export const RV32_SBI_EXT_HSM: i32 = 0x48534D;
export const RV32_SBI_HSM_HART_START_FID: i32 = 0;

export struct Rv32SbiArgs {
  eid: i32;
  fid: i32;
  arg0: i32;
  arg1: i32;
  arg2: i32;
}

export fn rv32HalSetExTable(halPtr: usize, exTblPtr: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Rv32HalState>(hal.statePtr).exTablePtr = exTblPtr;
}

@no_alloc
export fn rv32HalFaultFixup(
  halPtr: usize,
  faultIp: usize,
  faultAddr: usize,
  outFixupIpPtr: usize
): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Rv32HalState = changetype<Rv32HalState>(hal.statePtr);
  if (st.exTablePtr == 0 || faultIp == (0 as usize)) {
    if (outFixupIpPtr != 0) store<usize>(outFixupIpPtr, 0 as usize);
    return KERR_FAULT;
  }
  let rc: i32 = exTableHandlePageFault(st.exTablePtr, faultIp, faultAddr, outFixupIpPtr);
  if (rc == KERR_OK) {
    return KERR_OK;
  }
  if (outFixupIpPtr != 0) store<usize>(outFixupIpPtr, 0 as usize);
  return KERR_FAULT;
}

@no_alloc
export fn rv32SbiHsmStartEid(): i32 {
  return 0x48534D;
}

@no_alloc
export fn rv32SbiHsmStartFid(): i32 {
  return 0;
}

@no_alloc
export fn rv32SbiFormatHartStart(
  argsPtr: usize,
  hartId: i32,
  startAddr: usize,
  opaque: usize
): i32 {
  if (argsPtr == 0 || startAddr == (0 as usize)) return KERR_INVAL;
  let pkt: Rv32SbiArgs = changetype<Rv32SbiArgs>(argsPtr);
  pkt.eid = RV32_SBI_EXT_HSM;
  pkt.fid = RV32_SBI_HSM_HART_START_FID;
  pkt.arg0 = hartId;
  pkt.arg1 = startAddr as i32;
  pkt.arg2 = opaque as i32;
  return KERR_OK;
}

export fn rv32HalInitAt(
  halPtr: usize,
  stateBuf: usize,
  ptPoolBase: usize,
  ptPoolPages: i32,
  kernelRoot: usize,
  uartBase: usize,
  plicBase: usize
): usize {
  if (halPtr == 0 || stateBuf == 0) return 0;

  let alignedPool: usize = rv32AlignUp(ptPoolBase);
  let rawEnd: usize = ((ptPoolBase as i32) + ((ptPoolPages > 0 ? ptPoolPages : 0) * RV32_PAGE_SIZE)) as usize;
  let poolEnd: usize = rv32AlignDown(rawEnd);
  if (ptPoolBase == 0 || ptPoolPages <= 0 || (poolEnd as i32) <= (alignedPool as i32)) {
    alignedPool = 0;
    poolEnd = 0;
  }

  let st: Rv32HalState = changetype<Rv32HalState>(stateBuf);
  st.kernelRoot = kernelRoot;
  st.activeRoot = kernelRoot;
  st.poolStart = alignedPool;
  st.poolNext = alignedPool;
  st.poolEnd = poolEnd;
  st.freeHead = 0;
  st.uartBase = uartBase != 0 ? uartBase : RV32_UART_DEFAULT;
  st.plicBase = plicBase != 0 ? plicBase : RV32_PLIC_DEFAULT;
  st.plicContext = 0;
  st.allocPages = 0;
  st.freePages = 0;
  st.curCpuId = 0;
  st.irqNesting = 0;
  st.irqEnabled = 1;
  st.irqMaskLo = 0;
  st.irqMaskHi = 0;
  st.timerNsLo = 0;
  st.tlbFlushCount = 0;
  st.tlbShootdownCount = 0;
  st.ipiCount = 0;
  st.exTablePtr = 0 as usize;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  hal.archId = ARCH_RISCV32;
  hal.pageSize = RV32_PAGE_SIZE;
  hal.addrBits = 32;
  hal.cpuCount = 1;
  hal.userVaMin = RV32_USER_VA_MIN;
  hal.userVaMax = RV32_USER_VA_MAX;
  hal.statePtr = stateBuf;

  hal.mmCreateRootFn = fnAddr(rv32MmCreateRoot);
  hal.mmDestroyRootFn = fnAddr(rv32MmDestroyRoot);
  hal.mmMapPageFn = fnAddr(rv32MmMapPage);
  hal.mmUnmapPageFn = fnAddr(rv32MmUnmapPage);
  hal.mmTranslateFn = fnAddr(rv32MmTranslate);
  hal.mmSwitchRootFn = fnAddr(rv32MmSwitchRoot);
  hal.mmTlbFlushPageFn = fnAddr(rv32MmTlbFlushPage);
  hal.mmTlbShootdownFn = fnAddr(rv32MmTlbShootdown);

  hal.irqSaveFn = fnAddr(rv32IrqSave);
  hal.irqRestoreFn = fnAddr(rv32IrqRestore);
  hal.irqMaskFn = fnAddr(rv32IrqMask);
  hal.irqUnmaskFn = fnAddr(rv32IrqUnmask);
  hal.irqEoiFn = fnAddr(rv32IrqEoi);
  hal.cpuIdFn = fnAddr(rv32CpuId);
  hal.cpuPauseFn = fnAddr(rv32CpuPause);
  hal.cpuSendIpiFn = fnAddr(rv32CpuSendIpi);
  hal.timerNowNsFn = fnAddr(rv32TimerNowNs);

  hal.userValidateFn = fnAddr(rv32UserValidate);
  hal.copyFromUserFn = fnAddr(rv32CopyFromUser);
  hal.copyToUserFn = fnAddr(rv32CopyToUser);
  hal.consoleWriteFn = fnAddr(rv32ConsoleWrite);

  return halPtr;
}
