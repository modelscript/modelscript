// SPDX-License-Identifier: AGPL-3.0-or-later
// AArch64 (ARMv8-A) Hardware Abstraction Layer (ArchHal) Backend.
// Implements 4-level TTBR0 (4KB granule, 48-bit VA) page tables with UXN (1<<54) / PXN (1<<53)
// W^X enforcement, GICv2/v3 MMIO IRQ mask/unmask/EOI & SGI IPIs, PL011 UART console,
// and user-half boundary validation & fault-safe copy.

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
import { ARCH_AARCH64, ArchHal, HalCallArgs } from "./hal";
import { exTableHandlePageFault } from "../mm/ex_table";

const ARM64_USER_VA_MIN: usize = 0x1000;

export const ARM64_PL011_DEFAULT: usize = 0x09000000;
export const ARM64_GICD_DEFAULT: usize = 0x08000000;
export const ARM64_GICC_DEFAULT: usize = 0x08010000;

const ARM64_DESC_VALID: i64 = 1;
const ARM64_DESC_TABLE: i64 = 2; // L0/L1/L2 table or L3 4KB page
const ARM64_DESC_ATTR_NORMAL: i64 = 0;
const ARM64_DESC_ATTR_DEVICE: i64 = 4;
const ARM64_DESC_AP_EL0: i64 = 64;  // AP[1] = 1 << 6
const ARM64_DESC_AP_RO: i64 = 128;  // AP[2] = 1 << 7
const ARM64_DESC_SH_INNER: i64 = 768; // 3 << 8
const ARM64_DESC_AF: i64 = 1024;    // 1 << 10

const ARM64_TLB_SGI_ID: i32 = 1;

@no_alloc
function arm64DescPxn(): i64 {
  return (1 as i64) << (53 as i64);
}

@no_alloc
function arm64DescUxn(): i64 {
  return (1 as i64) << (54 as i64);
}

export struct Arm64HalState {
  kernelTtbr0: usize;
  activeRoot: usize;
  poolStart: usize;
  poolNext: usize;
  poolEnd: usize;
  freeHead: usize;
  uartBase: usize;
  gicdBase: usize;
  giccBase: usize;
  allocPages: i32;
  freePages: i32;
  curCpuId: i32;
  irqNesting: i32;
  irqEnabled: i32;
  irqMaskBits: i64;
  timerNs: i64;
  tlbFlushCount: i64;
  tlbShootdownCount: i64;
  ipiCount: i64;
  exTablePtr: usize;
}

@no_alloc
function arm64AddrMask(): i64 {
  return ((1 as i64) << (48 as i64)) - (4096 as i64);
}

@no_alloc
function arm64ZeroPage(pageAddr: usize): void {
  for (let i: i32 = 0; i < 512; i++) {
    volatileStore<i64>(pageAddr + ((i * 8) as usize), 0 as i64);
  }
  ioBarrier();
}

@no_alloc
function arm64AllocPtPage(st: Arm64HalState): usize {
  if (st.freeHead != 0) {
    let p: usize = st.freeHead;
    st.freeHead = volatileLoad<i64>(p) as usize;
    if (st.freePages > 0) st.freePages -= 1;
    st.allocPages += 1;
    arm64ZeroPage(p);
    return p;
  }
  if (st.poolNext != 0 && st.poolNext + PAGE_SIZE <= st.poolEnd) {
    let p: usize = st.poolNext;
    st.poolNext = p + PAGE_SIZE;
    st.allocPages += 1;
    arm64ZeroPage(p);
    return p;
  }
  return 0;
}

@no_alloc
function arm64FreePtPage(st: Arm64HalState, pageAddr: usize): void {
  if (pageAddr == 0 || !isPageAligned(pageAddr)) return;
  if (pageAddr < st.poolStart || pageAddr + PAGE_SIZE > st.poolEnd) return;
  volatileStore<i64>(pageAddr, st.freeHead as i64);
  ioBarrier();
  st.freeHead = pageAddr;
  st.freePages += 1;
  if (st.allocPages > 0) st.allocPages -= 1;
}

@no_alloc
function arm64WalkToL3(
  st: Arm64HalState,
  l0: usize,
  vaddr: usize,
  createMissing: bool
): usize {
  if (l0 == 0) return 0;
  let mask: i64 = arm64AddrMask();
  let va: i64 = vaddr as i64;
  let i0: i32 = ((va >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = ((va >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = ((va >> (21 as i64)) & (0x1FF as i64)) as i32;
  let tableBits: i64 = ARM64_DESC_VALID | ARM64_DESC_TABLE;

  let slot0: usize = l0 + ((i0 * 8) as usize);
  let e0: i64 = volatileLoad<i64>(slot0);
  if ((e0 & ARM64_DESC_VALID) == (0 as i64)) {
    if (!createMissing) return 0;
    let l1: usize = arm64AllocPtPage(st);
    if (l1 == 0) return 0;
    e0 = (l1 as i64) | tableBits;
    volatileStore<i64>(slot0, e0);
  } else if ((e0 & (3 as i64)) != (3 as i64)) {
    return 0;
  }
  let l1Tbl: usize = (e0 & mask) as usize;

  let slot1: usize = l1Tbl + ((i1 * 8) as usize);
  let e1: i64 = volatileLoad<i64>(slot1);
  if ((e1 & ARM64_DESC_VALID) == (0 as i64)) {
    if (!createMissing) return 0;
    let l2: usize = arm64AllocPtPage(st);
    if (l2 == 0) return 0;
    e1 = (l2 as i64) | tableBits;
    volatileStore<i64>(slot1, e1);
  } else if ((e1 & (3 as i64)) != (3 as i64)) {
    return 0;
  }
  let l2Tbl: usize = (e1 & mask) as usize;

  let slot2: usize = l2Tbl + ((i2 * 8) as usize);
  let e2: i64 = volatileLoad<i64>(slot2);
  if ((e2 & ARM64_DESC_VALID) == (0 as i64)) {
    if (!createMissing) return 0;
    let l3: usize = arm64AllocPtPage(st);
    if (l3 == 0) return 0;
    e2 = (l3 as i64) | tableBits;
    volatileStore<i64>(slot2, e2);
  } else if ((e2 & (3 as i64)) != (3 as i64)) {
    return 0;
  }
  return (e2 & mask) as usize;
}

@no_alloc
function arm64LookupDesc(l0: usize, vaddr: usize): i64 {
  if (l0 == 0) return 0 as i64;
  let mask: i64 = arm64AddrMask();
  let va: i64 = vaddr as i64;
  let i0: i32 = ((va >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = ((va >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = ((va >> (21 as i64)) & (0x1FF as i64)) as i32;
  let i3: i32 = ((va >> (12 as i64)) & (0x1FF as i64)) as i32;

  let e0: i64 = volatileLoad<i64>(l0 + ((i0 * 8) as usize));
  if ((e0 & (3 as i64)) != (3 as i64)) return 0 as i64;
  let l1Tbl: usize = (e0 & mask) as usize;

  let e1: i64 = volatileLoad<i64>(l1Tbl + ((i1 * 8) as usize));
  if ((e1 & ARM64_DESC_VALID) == (0 as i64)) return 0 as i64;
  if ((e1 & (3 as i64)) == (1 as i64)) {
    let base1g: i64 = e1 & (((1 as i64) << (48 as i64)) - ((1 as i64) << (30 as i64)));
    let off1g: i64 = va & (((1 as i64) << (30 as i64)) - (4096 as i64));
    return (base1g | off1g) | (e1 & (mask ^ (-1 as i64)));
  }
  let l2Tbl: usize = (e1 & mask) as usize;

  let e2: i64 = volatileLoad<i64>(l2Tbl + ((i2 * 8) as usize));
  if ((e2 & ARM64_DESC_VALID) == (0 as i64)) return 0 as i64;
  if ((e2 & (3 as i64)) == (1 as i64)) {
    let base2m: i64 = e2 & (((1 as i64) << (48 as i64)) - ((1 as i64) << (21 as i64)));
    let off2m: i64 = va & (((1 as i64) << (21 as i64)) - (4096 as i64));
    return (base2m | off2m) | (e2 & (mask ^ (-1 as i64)));
  }
  let l3Tbl: usize = (e2 & mask) as usize;

  return volatileLoad<i64>(l3Tbl + ((i3 * 8) as usize));
}

@no_alloc
function arm64MmCreateRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);

  let root: usize = arm64AllocPtPage(st);
  if (root == 0) return KERR_NOMEM;
  pkt.ret = root as i64;
  return KERR_OK;
}

@no_alloc
function arm64MmDestroyRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  if (root == st.kernelTtbr0) return KERR_PERM;

  let mask: i64 = arm64AddrMask();
  for (let i0: i32 = 0; i0 < 512; i0++) {
    let slot0: usize = root + ((i0 * 8) as usize);
    let e0: i64 = volatileLoad<i64>(slot0);
    if ((e0 & (3 as i64)) != (3 as i64)) continue;
    let l1: usize = (e0 & mask) as usize;

    for (let i1: i32 = 0; i1 < 512; i1++) {
      let e1: i64 = volatileLoad<i64>(l1 + ((i1 * 8) as usize));
      if ((e1 & (3 as i64)) != (3 as i64)) continue;
      let l2: usize = (e1 & mask) as usize;

      for (let i2: i32 = 0; i2 < 512; i2++) {
        let e2: i64 = volatileLoad<i64>(l2 + ((i2 * 8) as usize));
        if ((e2 & (3 as i64)) != (3 as i64)) continue;
        let l3: usize = (e2 & mask) as usize;
        arm64FreePtPage(st, l3);
      }
      arm64FreePtPage(st, l2);
    }
    arm64FreePtPage(st, l1);
    volatileStore<i64>(slot0, 0 as i64);
  }

  if (st.activeRoot == root) st.activeRoot = st.kernelTtbr0;
  arm64FreePtPage(st, root);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function arm64MmMapPage(argsPtr: usize): i32 {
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
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);

  let l3: usize = arm64WalkToL3(st, root, va, true);
  if (l3 == 0) return KERR_NOMEM;

  let descFlags: i64 = ARM64_DESC_VALID | ARM64_DESC_TABLE | ARM64_DESC_AF;
  if ((mmFlags & MM_MMIO) != 0) {
    descFlags = descFlags | ARM64_DESC_ATTR_DEVICE;
  } else {
    descFlags = descFlags | ARM64_DESC_ATTR_NORMAL | ARM64_DESC_SH_INNER;
  }

  if ((mmFlags & MM_USER) != 0) {
    descFlags = descFlags | ARM64_DESC_AP_EL0;
  }
  if ((mmFlags & MM_WRITE) == 0) {
    descFlags = descFlags | ARM64_DESC_AP_RO;
  }

  // W^X + PAN/PXN enforcement via UXN (1<<54) and PXN (1<<53)
  if ((mmFlags & MM_EXEC) == 0) {
    descFlags = descFlags | arm64DescUxn() | arm64DescPxn();
  } else if ((mmFlags & MM_USER) != 0) {
    // User executable: disallow privileged execution (PXN=1, UXN=0)
    descFlags = descFlags | arm64DescPxn();
  } else {
    // Kernel executable: disallow unprivileged execution (UXN=1, PXN=0)
    descFlags = descFlags | arm64DescUxn();
  }

  let mask: i64 = arm64AddrMask();
  let i3: i32 = (((va as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;
  volatileStore<i64>(l3 + ((i3 * 8) as usize), ((pa as i64) & mask) | descFlags);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function arm64MmUnmapPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (halPtr == 0 || root == 0 || !isPageAligned(va)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);

  let l3: usize = arm64WalkToL3(st, root, va, false);
  if (l3 == 0) return KERR_NOENT;
  let i3: i32 = (((va as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;
  let slot: usize = l3 + ((i3 * 8) as usize);
  if ((volatileLoad<i64>(slot) & ARM64_DESC_VALID) == (0 as i64)) return KERR_NOENT;
  volatileStore<i64>(slot, 0 as i64);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function arm64MmTranslate(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let root: usize = pkt.a0 as usize;
  let va: usize = pkt.a1 as usize;
  if (root == 0) {
    pkt.ret = 0 as i64;
    return KERR_INVAL;
  }
  let desc: i64 = arm64LookupDesc(root, va);
  if ((desc & ARM64_DESC_VALID) == (0 as i64)) {
    pkt.ret = 0 as i64;
    return KERR_NOENT;
  }
  let mask: i64 = arm64AddrMask();
  let pageOff: i64 = (va as i64) & (4095 as i64);
  pkt.ret = (desc & mask) | pageOff;
  return KERR_OK;
}

@no_alloc
function arm64MmSwitchRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let root: usize = pkt.a0 as usize;
  if (halPtr == 0 || root == 0 || !isPageAligned(root)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr != 0) {
    changetype<Arm64HalState>(hal.statePtr).activeRoot = root;
  }
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function arm64MmTlbFlushPage(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let _va: usize = pkt.a0 as usize;
  ioBarrier();
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      changetype<Arm64HalState>(hal.statePtr).tlbFlushCount += 1 as i64;
    }
  }
  return KERR_OK;
}

@no_alloc
function arm64GicSendSgi(gicdBase: usize, targetCpuMask: i32, sgiId: i32): void {
  if (gicdBase == 0) return;
  let sgir: i32 = ((targetCpuMask & 0xFF) << 16) | (sgiId & 0x0F);
  volatileStore<i32>(gicdBase + (0xF00 as usize), sgir);
  ioBarrier();
}

@no_alloc
function arm64MmTlbShootdown(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let _va: usize = pkt.a0 as usize;
  let cpuMask: i64 = pkt.a1;
  ioBarrier();
  if (halPtr == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_OK;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  st.tlbFlushCount += 1 as i64;
  st.tlbShootdownCount += 1 as i64;

  if (cpuMask != (0 as i64)) {
    let remoteMask: i32 = (cpuMask as i32) & ~(1 << (st.curCpuId & 7)) & 0xFF;
    if (remoteMask != 0) {
      arm64GicSendSgi(st.gicdBase, remoteMask, ARM64_TLB_SGI_ID);
      for (let c: i32 = 0; c < 8; c++) {
        if ((remoteMask & (1 << c)) != 0) st.ipiCount += 1 as i64;
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function arm64IrqSave(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  ioBarrier();
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      let saved: i64 = (st.irqNesting == 0 && st.irqEnabled != 0) ? (1 as i64) : (0 as i64);
      st.irqNesting += 1;
      st.irqEnabled = 0;
      pkt.ret = saved;
      return KERR_OK;
    }
  }
  pkt.ret = 1 as i64;
  return KERR_OK;
}

@isr_safe
function arm64IrqRestore(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let savedFlags: i64 = pkt.a0;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      if (st.irqNesting > 0) st.irqNesting -= 1;
      st.irqEnabled = (savedFlags != (0 as i64) && st.irqNesting == 0) ? 1 : 0;
    }
  }
  ioBarrier();
  return KERR_OK;
}

@isr_safe
function arm64IrqMask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (vec < 0 || vec >= 1020) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      if (vec < 64) {
        st.irqMaskBits = st.irqMaskBits | ((1 as i64) << (vec as i64));
      }
      if (st.gicdBase != 0) {
        let reg: usize = st.gicdBase + (0x180 as usize) + (((vec >> 5) * 4) as usize);
        volatileStore<i32>(reg, 1 << (vec & 31));
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function arm64IrqUnmask(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (vec < 0 || vec >= 1020) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      if (vec < 64) {
        st.irqMaskBits = st.irqMaskBits & (((1 as i64) << (vec as i64)) ^ (-1 as i64));
      }
      if (st.gicdBase != 0) {
        let reg: usize = st.gicdBase + (0x100 as usize) + (((vec >> 5) * 4) as usize);
        volatileStore<i32>(reg, 1 << (vec & 31));
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function arm64IrqEoi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let vec: i32 = pkt.a0 as i32;
  if (vec < 0) return KERR_INVAL;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      if (st.giccBase != 0) {
        volatileStore<i32>(st.giccBase + (0x010 as usize), vec);
        ioBarrier();
      }
    }
  }
  return KERR_OK;
}

@isr_safe
function arm64CpuId(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let cid: i32 = 0;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      cid = changetype<Arm64HalState>(hal.statePtr).curCpuId;
    }
  }
  pkt.ret = cid as i64;
  return KERR_OK;
}

@isr_safe
function arm64CpuPause(argsPtr: usize): i32 {
  let _unused: usize = argsPtr;
  ioBarrier();
  return KERR_OK;
}

@no_alloc
function arm64CpuSendIpi(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let targetCpu: i32 = pkt.a0 as i32;
  let vec: i32 = pkt.a1 as i32;
  if (halPtr == 0 || targetCpu < 0 || targetCpu >= 8) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  arm64GicSendSgi(st.gicdBase, 1 << targetCpu, vec);
  st.ipiCount += 1 as i64;
  return KERR_OK;
}

@no_alloc
function arm64TimerNowNs(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let ns: i64 = 0 as i64;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
      ns = st.timerNs;
    }
  }
  pkt.ret = ns;
  return KERR_OK;
}

@no_alloc
function arm64CheckUserRange(
  hal: ArchHal,
  st: Arm64HalState,
  userVa: usize,
  len: i32,
  requireWrite: bool
): i32 {
  if (len == 0) return KERR_OK;
  if (len < 0 || userVa == 0) return KERR_FAULT;
  if (userVa < hal.userVaMin || userVa > hal.userVaMax) return KERR_FAULT;
  let end: usize = userVa + (len as usize);
  if (end < userVa || end - (1 as usize) > hal.userVaMax) return KERR_FAULT;

  let root: usize = st.activeRoot != 0 ? st.activeRoot : st.kernelTtbr0;
  if (root == 0) return KERR_FAULT;

  let curPage: usize = alignDownPage(userVa);
  let lastPage: usize = alignDownPage(end - (1 as usize));
  while (curPage <= lastPage) {
    let desc: i64 = arm64LookupDesc(root, curPage);
    if ((desc & ARM64_DESC_VALID) == (0 as i64)) return KERR_FAULT;
    if ((desc & ARM64_DESC_AP_EL0) == (0 as i64)) return KERR_FAULT;
    if (requireWrite && (desc & ARM64_DESC_AP_RO) != (0 as i64)) return KERR_FAULT;
    let nextPage: usize = curPage + PAGE_SIZE;
    if (nextPage < curPage) break;
    curPage = nextPage;
  }
  return KERR_OK;
}

@no_alloc
function arm64UserValidate(argsPtr: usize): i32 {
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
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  let rc: i32 = arm64CheckUserRange(hal, st, va, len, isWrite);
  pkt.ret = rc == KERR_OK ? (1 as i64) : (0 as i64);
  return KERR_OK;
}

@no_alloc
function arm64CopyUser(
  hal: ArchHal,
  st: Arm64HalState,
  kernelAddr: usize,
  userAddr: usize,
  len: i32,
  toUser: bool
): i32 {
  if (kernelAddr == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let rc: i32 = arm64CheckUserRange(hal, st, userAddr, len, toUser);
  if (rc != KERR_OK) return KERR_FAULT;

  let mask: i64 = arm64AddrMask();
  let copied: i32 = 0;
  while (copied < len) {
    let curVa: usize = userAddr + (copied as usize);
    let pageOff: i32 = ((curVa as i64) & (4095 as i64)) as i32;
    let chunk: i32 = 4096 - pageOff;
    if (chunk > len - copied) chunk = len - copied;
    let desc: i64 = arm64LookupDesc(st.activeRoot != 0 ? st.activeRoot : st.kernelTtbr0, curVa);
    if ((desc & ARM64_DESC_VALID) == (0 as i64)) return KERR_FAULT;
    let pa: usize = ((desc & mask) as usize) + (pageOff as usize);
    if (toUser) memCopy(pa, kernelAddr + (copied as usize), chunk);
    else memCopy(kernelAddr + (copied as usize), pa, chunk);
    copied += chunk;
  }
  return KERR_OK;
}

@no_alloc
function arm64CopyFromUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  return arm64CopyUser(hal, st, pkt.a0 as usize, pkt.a1 as usize, pkt.a2 as i32, false);
}

@no_alloc
function arm64CopyToUser(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  return arm64CopyUser(hal, st, pkt.a1 as usize, pkt.a0 as usize, pkt.a2 as i32, true);
}

@isr_safe
function arm64Pl011Putc(uartBase: usize, ch: u8): void {
  if (uartBase == 0) return;
  let spin: i32 = 0;
  // Wait while PL011 UARTFR.TXFF (bit 5 = 0x20) is set
  while ((volatileLoad<i32>(uartBase + (0x18 as usize)) & 0x20) != 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<i32>(uartBase + (0x00 as usize), ch as i32);
  ioBarrier();
}

@isr_safe
function arm64ConsoleWrite(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let halPtr: usize = pkt.ret as usize;
  let ptr: usize = pkt.a0 as usize;
  let len: i32 = pkt.a1 as i32;
  if (ptr == 0 || len <= 0) {
    pkt.ret = 0 as i64;
    return KERR_OK;
  }
  let uartBase: usize = ARM64_PL011_DEFAULT;
  if (halPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(halPtr);
    if (hal.statePtr != 0) {
      uartBase = changetype<Arm64HalState>(hal.statePtr).uartBase;
    }
  }
  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(ptr + (i as usize));
    if (ch == (10 as u8)) arm64Pl011Putc(uartBase, 13 as u8);
    arm64Pl011Putc(uartBase, ch);
  }
  pkt.ret = len as i64;
  return KERR_OK;
}

export fn arm64HalSetUartBase(halPtr: usize, uartBase: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Arm64HalState>(hal.statePtr).uartBase = uartBase;
}

export fn arm64HalSetGicBases(halPtr: usize, gicdBase: usize, giccBase: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  st.gicdBase = gicdBase;
  st.giccBase = giccBase;
}

export fn arm64HalSetCpuId(halPtr: usize, cpuId: i32): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Arm64HalState>(hal.statePtr).curCpuId = cpuId;
}

export fn arm64HalAdvanceTimeNs(halPtr: usize, deltaNs: i64): void {
  if (halPtr == 0 || deltaNs <= (0 as i64)) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
  st.timerNs += deltaNs;
}

export const ARM64_PSCI_VERSION_FID: i64 = 0x84000000 as i64;
export const ARM64_PSCI_CPU_OFF_FID: i64 = 0x84000002 as i64;
export const ARM64_PSCI_CPU_ON_FID: i64 = 0xC4000003 as i64;

export struct Arm64PsciArgs {
  fid: i64;
  arg0: i64;
  arg1: i64;
  arg2: i64;
}

export fn arm64HalSetExTable(halPtr: usize, exTblPtr: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return;
  changetype<Arm64HalState>(hal.statePtr).exTablePtr = exTblPtr;
}

@no_alloc
export fn arm64HalFaultFixup(
  halPtr: usize,
  faultIp: usize,
  faultAddr: usize,
  outFixupIpPtr: usize
): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.statePtr == 0) return KERR_INVAL;
  let st: Arm64HalState = changetype<Arm64HalState>(hal.statePtr);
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
export fn arm64PsciCpuOnFid(): i64 {
  return 0xC4000003 as i64;
}

@no_alloc
export fn arm64PsciFormatCpuOn(
  argsPtr: usize,
  targetMpidr: i64,
  entryPhys: usize,
  contextId: usize
): i32 {
  if (argsPtr == 0 || entryPhys == (0 as usize)) return KERR_INVAL;
  let pkt: Arm64PsciArgs = changetype<Arm64PsciArgs>(argsPtr);
  pkt.fid = arm64PsciCpuOnFid();
  pkt.arg0 = targetMpidr;
  pkt.arg1 = entryPhys as i64;
  pkt.arg2 = contextId as i64;
  return KERR_OK;
}

export fn arm64HalInitAt(
  halPtr: usize,
  stateBuf: usize,
  ptPoolBase: usize,
  ptPoolPages: i32,
  kernelTtbr0: usize,
  uartBase: usize,
  gicdBase: usize,
  giccBase: usize
): usize {
  if (halPtr == 0 || stateBuf == 0) return 0;

  let alignedPool: usize = alignUpPage(ptPoolBase);
  let rawEnd: usize = ptPoolBase + ((ptPoolPages > 0 ? ptPoolPages : 0) as usize) * PAGE_SIZE;
  let poolEnd: usize = alignDownPage(rawEnd);
  if (ptPoolBase == 0 || ptPoolPages <= 0 || poolEnd <= alignedPool) {
    alignedPool = 0;
    poolEnd = 0;
  }

  let st: Arm64HalState = changetype<Arm64HalState>(stateBuf);
  st.kernelTtbr0 = kernelTtbr0;
  st.activeRoot = kernelTtbr0;
  st.poolStart = alignedPool;
  st.poolNext = alignedPool;
  st.poolEnd = poolEnd;
  st.freeHead = 0;
  st.uartBase = uartBase != 0 ? uartBase : ARM64_PL011_DEFAULT;
  st.gicdBase = gicdBase != 0 ? gicdBase : ARM64_GICD_DEFAULT;
  st.giccBase = giccBase != 0 ? giccBase : ARM64_GICC_DEFAULT;
  st.allocPages = 0;
  st.freePages = 0;
  st.curCpuId = 0;
  st.irqNesting = 0;
  st.irqEnabled = 1;
  st.irqMaskBits = 0 as i64;
  st.timerNs = 0 as i64;
  st.tlbFlushCount = 0 as i64;
  st.tlbShootdownCount = 0 as i64;
  st.ipiCount = 0 as i64;
  st.exTablePtr = 0 as usize;

  let hal: ArchHal = changetype<ArchHal>(halPtr);
  hal.archId = ARCH_AARCH64;
  hal.pageSize = 4096;
  hal.addrBits = 48;
  hal.cpuCount = 1;
  hal.userVaMin = ARM64_USER_VA_MIN;
  hal.userVaMax = 0x0000FFFFFFFFFFFF as usize;
  hal.statePtr = stateBuf;

  hal.mmCreateRootFn = fnAddr(arm64MmCreateRoot);
  hal.mmDestroyRootFn = fnAddr(arm64MmDestroyRoot);
  hal.mmMapPageFn = fnAddr(arm64MmMapPage);
  hal.mmUnmapPageFn = fnAddr(arm64MmUnmapPage);
  hal.mmTranslateFn = fnAddr(arm64MmTranslate);
  hal.mmSwitchRootFn = fnAddr(arm64MmSwitchRoot);
  hal.mmTlbFlushPageFn = fnAddr(arm64MmTlbFlushPage);
  hal.mmTlbShootdownFn = fnAddr(arm64MmTlbShootdown);

  hal.irqSaveFn = fnAddr(arm64IrqSave);
  hal.irqRestoreFn = fnAddr(arm64IrqRestore);
  hal.irqMaskFn = fnAddr(arm64IrqMask);
  hal.irqUnmaskFn = fnAddr(arm64IrqUnmask);
  hal.irqEoiFn = fnAddr(arm64IrqEoi);
  hal.cpuIdFn = fnAddr(arm64CpuId);
  hal.cpuPauseFn = fnAddr(arm64CpuPause);
  hal.cpuSendIpiFn = fnAddr(arm64CpuSendIpi);
  hal.timerNowNsFn = fnAddr(arm64TimerNowNs);

  hal.userValidateFn = fnAddr(arm64UserValidate);
  hal.copyFromUserFn = fnAddr(arm64CopyFromUser);
  hal.copyToUserFn = fnAddr(arm64CopyToUser);
  hal.consoleWriteFn = fnAddr(arm64ConsoleWrite);

  return halPtr;
}
