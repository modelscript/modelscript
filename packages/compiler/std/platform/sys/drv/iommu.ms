// SPDX-License-Identifier: AGPL-3.0-or-later
// PCIe MSI-X Capability/Table Manager & Architecture-Neutral IOMMU DMA Isolation Domain.
// Zero-alloc Ring-0 placement design: portable across x86_64, AArch64, RISC-V32, and WASM.
import { align8I32 } from "../../../core/num";
import {
  KERR_EXIST,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
  memZero,
} from "../core/types";
import {
  PciDev,
  mmioRead32,
  mmioWrite32,
  pciRead16,
  pciRead32,
  pciRead8,
  pciWrite16,
} from "./pci";

// PCIe MSI-X Constants
export const PCI_CAP_ID_MSIX: i32 = 0x11;
export const MSIX_CTRL_ENABLE: i32 = 0x8000;
export const MSIX_CTRL_FUNC_MASK: i32 = 0x4000;
export const MSIX_VEC_MASK_BIT: u32 = 1u32;

// IOMMU DMA Isolation Constants
export const IOMMU_READ: u32 = 1u32;
export const IOMMU_WRITE: u32 = 2u32;
export const IOMMU_MAX_DEVS: i32 = 16;
export const IOMMU_MAX_MAPS: i32 = 64;

const PAGE_MASK_64: i64 = 4095i64;

// Hardware PCIe MSI-X Table Entry (16 bytes per vector).
export struct MsixEntry {
  msgAddrLo: u32;
  msgAddrHi: u32;
  msgData: u32;
  vecCtrl: u32;
}

// MSI-X Table Manager runtime handle (supports both MMIO BAR base and shadow/test MMIO).
export struct MsixTable {
  barMmioBase: usize;
  tableOffset: u32;
  nVectors: i32;
  tableBase: usize;
  shadowPtr: usize;
  useMmio: i32;
}

// Attached PCIe device slot inside an IommuDomain (8 bytes, supports bdf == 0).
export struct IommuDevSlot {
  bdf: u32;
  active: i32;
}

// IOVA -> Physical DMA page-aligned mapping entry (32 bytes).
export struct IommuMap {
  iova: i64;
  phys: i64;
  size: i64;
  perms: u32;
  active: i32;
}

// Architecture-neutral IOMMU DMA isolation & translation domain.
export struct IommuDomain {
  domainId: u32;
  maxDevs: i32;
  maxMaps: i32;
  devCount: i32;
  mapCount: i32;
  _pad0: i32;
  devsPtr: usize;
  mapsPtr: usize;
}

function isPageAligned64(val: u64): bool {
  return ((val as i64) & PAGE_MASK_64) == (0i64);
}

function isPageAlignedUsize(val: usize): bool {
  return ((val as i64) & PAGE_MASK_64) == (0i64);
}

// ============================================================================
// PCIe MSI-X Capability & Table Manager
// ============================================================================

export function msixRequiredBytes(nVectors: i32): usize {
  let cap: i32 = nVectors if nVectors > 0 else 1;
  return (align8I32(sizeof(MsixTable)) + cap * sizeof(MsixEntry)) as usize;
}

@unsafe
export function msixInitAt(
  memPtr: usize,
  barMmioBase: usize,
  tableOffset: u32,
  nVectors: i32
): i32 {
  if (memPtr == 0 || nVectors <= 0) return KERR_INVAL;
  let totalBytes: i32 = msixRequiredBytes(nVectors) as i32;
  memZero(memPtr, totalBytes);

  let shadowOff: usize = align8I32(sizeof(MsixTable)) as usize;
  let tbl: MsixTable = (memPtr as MsixTable);
  tbl.barMmioBase = barMmioBase;
  tbl.tableOffset = tableOffset;
  tbl.nVectors = nVectors;
  tbl.shadowPtr = memPtr + shadowOff;
  tbl.useMmio = 1 if barMmioBase != 0 else 0;
  tbl.tableBase = (barMmioBase + (tableOffset as usize)) if barMmioBase != 0 else tbl.shadowPtr;

  // Mask all vectors cleanly on initialization
  let i: i32 = 0;
  while (i < nVectors) {
    let entryPtr: usize = tbl.tableBase + ((i * sizeof(MsixEntry)) as usize);
    if (tbl.useMmio != 0) {
      mmioWrite32(entryPtr + (12usize), 1);
    }
    let sPtr: usize = tbl.shadowPtr + ((i * sizeof(MsixEntry)) as usize);
    store<u32>(sPtr + (12usize), MSIX_VEC_MASK_BIT);
    i += 1;
  }
  return KERR_OK;
}

@unsafe
export function msixConfigVector(
  tblPtr: usize,
  vecIdx: i32,
  msgAddr: u64,
  msgData: u32,
  masked: i32
): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let tbl: MsixTable = (tblPtr as MsixTable);
  if (vecIdx < 0 || vecIdx >= tbl.nVectors || tbl.tableBase == 0) return KERR_INVAL;

  let mask32: i64 = ((1i64) << 32) - (1i64);
  let lo: u32 = ((msgAddr as i64) & mask32) as u32;
  let hi: u32 = (((msgAddr as i64) >> 32) & mask32) as u32;
  let ctrl: u32 = MSIX_VEC_MASK_BIT if masked != 0 else (0u32);

  let entryPtr: usize = tbl.tableBase + ((vecIdx * sizeof(MsixEntry)) as usize);
  if (tbl.useMmio != 0) {
    // Mask vector before reprogramming address/data to prevent half-updated MSI-X writes
    mmioWrite32(entryPtr + (12usize), 1);
    mmioWrite32(entryPtr + (0usize), lo as i32);
    mmioWrite32(entryPtr + (4usize), hi as i32);
    mmioWrite32(entryPtr + (8usize), msgData as i32);
    mmioWrite32(entryPtr + (12usize), ctrl as i32);
  }

  let sPtr: usize = tbl.shadowPtr + ((vecIdx * sizeof(MsixEntry)) as usize);
  store<u32>(sPtr + (0usize), lo);
  store<u32>(sPtr + (4usize), hi);
  store<u32>(sPtr + (8usize), msgData);
  store<u32>(sPtr + (12usize), ctrl);
  return KERR_OK;
}

@unsafe
export function msixSetMask(tblPtr: usize, vecIdx: i32, masked: i32): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let tbl: MsixTable = (tblPtr as MsixTable);
  if (vecIdx < 0 || vecIdx >= tbl.nVectors || tbl.tableBase == 0) return KERR_INVAL;

  let entryPtr: usize = tbl.tableBase + ((vecIdx * sizeof(MsixEntry)) as usize);
  let curCtrl: i32 = mmioRead32(entryPtr + (12usize)) if tbl.useMmio != 0 else (load<u32>(entryPtr + (12usize)) as i32);
  let nextCtrl: i32 = (curCtrl | 1) if masked != 0 else (curCtrl & ~1);

  if (tbl.useMmio != 0) {
    mmioWrite32(entryPtr + (12usize), nextCtrl);
  }
  let sPtr: usize = tbl.shadowPtr + ((vecIdx * sizeof(MsixEntry)) as usize);
  store<u32>(sPtr + (12usize), nextCtrl as u32);
  return KERR_OK;
}

@unsafe
export function msixReadEntry(
  tblPtr: usize,
  vecIdx: i32,
  outAddrPtr: usize,
  outDataPtr: usize,
  outCtrlPtr: usize
): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let tbl: MsixTable = (tblPtr as MsixTable);
  if (vecIdx < 0 || vecIdx >= tbl.nVectors || tbl.tableBase == 0) return KERR_INVAL;

  let entryPtr: usize = tbl.tableBase + ((vecIdx * sizeof(MsixEntry)) as usize);
  let lo: i32 = 0;
  let hi: i32 = 0;
  let data: i32 = 0;
  let ctrl: i32 = 0;

  if (tbl.useMmio != 0) {
    lo = mmioRead32(entryPtr + (0usize));
    hi = mmioRead32(entryPtr + (4usize));
    data = mmioRead32(entryPtr + (8usize));
    ctrl = mmioRead32(entryPtr + (12usize));
  } else {
    lo = load<u32>(entryPtr + (0usize)) as i32;
    hi = load<u32>(entryPtr + (4usize)) as i32;
    data = load<u32>(entryPtr + (8usize)) as i32;
    ctrl = load<u32>(entryPtr + (12usize)) as i32;
  }

  let mask32: i64 = ((1i64) << 32) - (1i64);
  let addr64: u64 = ((((hi as i64) & mask32) << 32) | ((lo as i64) & mask32)) as u64;
  if (outAddrPtr != 0) store<u64>(outAddrPtr, addr64);
  if (outDataPtr != 0) store<u32>(outDataPtr, data as u32);
  if (outCtrlPtr != 0) store<u32>(outCtrlPtr, ctrl as u32);
  return KERR_OK;
}

// Optional PCIe config-space helper: locate & enable MSI-X capability (0x11).
@unsafe
export function pciEnableMsix(
  devPtr: usize,
  outBirPtr: usize,
  outTableOffsetPtr: usize,
  outNumVecsPtr: usize
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let pd: PciDev = (devPtr as PciDev);
  let status: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x06);
  if ((status & 0x10) == 0) return KERR_NOENT;

  let capPtr: i32 = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, 0x34) & 0xFC;
  let guard: i32 = 0;
  while (capPtr != 0 && guard < 48) {
    let capId: i32 = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr);
    if (capId == PCI_CAP_ID_MSIX) {
      let msgCtrl: i32 = pciRead16(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 2);
      let nVecs: i32 = (msgCtrl & 0x07FF) + 1;
      let tblReg: i32 = pciRead32(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 4);
      let bir: i32 = tblReg & 0x07;
      let tblOffset: u32 = (tblReg & ~0x07) as u32;

      // Enable MSI-X (bit 15) and clear Function Mask (bit 14)
      pciWrite16(
        pd.ecamBase,
        pd.bus,
        pd.dev,
        pd.func,
        capPtr + 2,
        (msgCtrl & ~MSIX_CTRL_FUNC_MASK) | MSIX_CTRL_ENABLE
      );
      if (outBirPtr != 0) store<i32>(outBirPtr, bir);
      if (outTableOffsetPtr != 0) store<u32>(outTableOffsetPtr, tblOffset);
      if (outNumVecsPtr != 0) store<i32>(outNumVecsPtr, nVecs);
      return KERR_OK;
    }
    capPtr = pciRead8(pd.ecamBase, pd.bus, pd.dev, pd.func, capPtr + 1) & 0xFC;
    guard += 1;
  }
  return KERR_NOENT;
}

// ============================================================================
// Architecture-Neutral IOMMU Domain (DMA Isolation & IOVA Page Mapper)
// ============================================================================

export function iommuRequiredBytes(maxDevs: i32, maxMaps: i32): usize {
  let d: i32 = maxDevs if maxDevs > 0 else 1;
  let m: i32 = maxMaps if maxMaps > 0 else 1;
  return (
    align8I32(sizeof(IommuDomain)) +
    d * sizeof(IommuDevSlot) +
    m * sizeof(IommuMap)
  ) as usize;
}

@unsafe
export function iommuInitAt(memPtr: usize, domainId: u32, maxDevs: i32, maxMaps: i32): i32 {
  if (memPtr == 0 || maxDevs <= 0 || maxMaps <= 0) return KERR_INVAL;
  let totalBytes: i32 = iommuRequiredBytes(maxDevs, maxMaps) as i32;
  memZero(memPtr, totalBytes);

  let devsOff: usize = align8I32(sizeof(IommuDomain)) as usize;
  let mapsOff: usize = devsOff + ((maxDevs * sizeof(IommuDevSlot)) as usize);

  let dom: IommuDomain = (memPtr as IommuDomain);
  dom.domainId = domainId;
  dom.maxDevs = maxDevs;
  dom.maxMaps = maxMaps;
  dom.devCount = 0;
  dom.mapCount = 0;
  dom.devsPtr = memPtr + devsOff;
  dom.mapsPtr = memPtr + mapsOff;
  return KERR_OK;
}

function devSlotAt(dom: IommuDomain, idx: i32): IommuDevSlot {
  return ((dom.devsPtr + ((idx * sizeof(IommuDevSlot)) as usize)) as IommuDevSlot);
}

function mapSlotAt(dom: IommuDomain, idx: i32): IommuMap {
  return ((dom.mapsPtr + ((idx * sizeof(IommuMap)) as usize)) as IommuMap);
}

export function iommuIsAttached(domPtr: usize, bdf: u32): i32 {
  if (domPtr == 0) return 0;
  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.devsPtr == 0 || dom.maxDevs <= 0) return 0;
  let i: i32 = 0;
  while (i < dom.maxDevs) {
    let sl: IommuDevSlot = devSlotAt(dom, i);
    if (sl.active != 0 && sl.bdf == bdf) return 1;
    i += 1;
  }
  return 0;
}

export function iommuAttachDevice(domPtr: usize, bdf: u32): i32 {
  if (domPtr == 0) return KERR_INVAL;
  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.devsPtr == 0 || dom.maxDevs <= 0) return KERR_INVAL;

  let freeIdx: i32 = -1;
  let i: i32 = 0;
  while (i < dom.maxDevs) {
    let sl: IommuDevSlot = devSlotAt(dom, i);
    if (sl.active != 0) {
      if (sl.bdf == bdf) return KERR_EXIST;
    } else if (freeIdx < 0) {
      freeIdx = i;
    }
    i += 1;
  }
  if (freeIdx < 0) return KERR_NOSPC;

  let target: IommuDevSlot = devSlotAt(dom, freeIdx);
  target.bdf = bdf;
  target.active = 1;
  dom.devCount = dom.devCount + 1;
  return KERR_OK;
}

export function iommuDetachDevice(domPtr: usize, bdf: u32): i32 {
  if (domPtr == 0) return KERR_INVAL;
  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.devsPtr == 0 || dom.maxDevs <= 0) return KERR_INVAL;

  let i: i32 = 0;
  while (i < dom.maxDevs) {
    let sl: IommuDevSlot = devSlotAt(dom, i);
    if (sl.active != 0 && sl.bdf == bdf) {
      sl.active = 0;
      sl.bdf = 0u32;
      if (dom.devCount > 0) dom.devCount = dom.devCount - 1;
      return KERR_OK;
    }
    i += 1;
  }
  return KERR_NOENT;
}

export function iommuMapIova(
  domPtr: usize,
  iova: u64,
  phys: u64,
  size: usize,
  perms: u32
): i32 {
  if (domPtr == 0 || size == (0usize)) return KERR_INVAL;
  if (!isPageAligned64(iova) || !isPageAligned64(phys) || !isPageAlignedUsize(size)) {
    return KERR_INVAL;
  }

  let p: i32 = perms as i32;
  if ((p & 3) == 0 || (p & ~3) != 0) return KERR_INVAL;

  let iova64: u64 = iova;
  let size64: u64 = size as u64;
  let iovaEnd: u64 = iova64 + size64;
  if (iovaEnd < iova64) return KERR_INVAL;
  let physEnd: u64 = phys + size64;
  if (physEnd < phys) return KERR_INVAL;

  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.mapsPtr == 0 || dom.maxMaps <= 0) return KERR_INVAL;

  let freeIdx: i32 = -1;
  let i: i32 = 0;
  while (i < dom.maxMaps) {
    let m: IommuMap = mapSlotAt(dom, i);
    if (m.active != 0) {
      let mIova: u64 = m.iova as u64;
      let mSize: u64 = m.size as u64;
      let mEnd: u64 = mIova + mSize;
      if (iova64 < mEnd && mIova < iovaEnd) {
        return KERR_EXIST;
      }
    } else if (freeIdx < 0) {
      freeIdx = i;
    }
    i += 1;
  }
  if (freeIdx < 0) return KERR_NOSPC;

  let slot: IommuMap = mapSlotAt(dom, freeIdx);
  slot.iova = iova64 as i64;
  slot.phys = phys as i64;
  slot.size = size64 as i64;
  slot.perms = perms;
  slot.active = 1;
  dom.mapCount = dom.mapCount + 1;
  return KERR_OK;
}

export function iommuUnmapIova(domPtr: usize, iova: u64, size: usize): i32 {
  if (domPtr == 0 || size == (0usize)) return KERR_INVAL;
  if (!isPageAligned64(iova) || !isPageAlignedUsize(size)) return KERR_INVAL;

  let iova64: u64 = iova;
  let size64: u64 = size as u64;
  let iovaEnd: u64 = iova64 + size64;
  if (iovaEnd < iova64) return KERR_INVAL;

  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.mapsPtr == 0 || dom.maxMaps <= 0) return KERR_INVAL;

  let removed: i32 = 0;
  let i: i32 = 0;
  while (i < dom.maxMaps) {
    let m: IommuMap = mapSlotAt(dom, i);
    if (m.active != 0) {
      let mIova: u64 = m.iova as u64;
      let mPhys: u64 = m.phys as u64;
      let mSize: u64 = m.size as u64;
      let mEnd: u64 = mIova + mSize;
      if (iova64 <= mIova && mEnd <= iovaEnd) {
        m.active = 0;
        m.iova = 0i64;
        m.phys = 0i64;
        m.size = 0i64;
        m.perms = 0u32;
        if (dom.mapCount > 0) dom.mapCount = dom.mapCount - 1;
        removed += 1;
      } else if (iova64 <= mIova && iovaEnd > mIova && iovaEnd < mEnd) {
        let delta: u64 = iovaEnd - mIova;
        m.iova = iovaEnd as i64;
        m.phys = (mPhys + delta) as i64;
        m.size = (mSize - delta) as i64;
        removed += 1;
      } else if (iova64 > mIova && iova64 < mEnd && iovaEnd >= mEnd) {
        m.size = (iova64 - mIova) as i64;
        removed += 1;
      } else if (iova64 > mIova && iovaEnd < mEnd) {
        // Split mapping into [mIova, iova64) and [iovaEnd, mEnd)
        let freeIdx: i32 = -1;
        let k: i32 = 0;
        while (k < dom.maxMaps) {
          let cand: IommuMap = mapSlotAt(dom, k);
          if (cand.active == 0) {
            freeIdx = k;
            break;
          }
          k += 1;
        }
        if (freeIdx < 0) return KERR_NOSPC;
        let tail: IommuMap = mapSlotAt(dom, freeIdx);
        let tailDelta: u64 = iovaEnd - mIova;
        tail.iova = iovaEnd as i64;
        tail.phys = (mPhys + tailDelta) as i64;
        tail.size = (mEnd - iovaEnd) as i64;
        tail.perms = m.perms;
        tail.active = 1;
        m.size = (iova64 - mIova) as i64;
        dom.mapCount = dom.mapCount + 1;
        removed += 1;
      }
    }
    i += 1;
  }
  return KERR_OK if removed > 0 else KERR_NOENT;
}

export function iommuTranslate(
  domPtr: usize,
  bdf: u32,
  iova: u64,
  accessPerms: u32,
  outPhysPtr: usize
): i32 {
  if (domPtr == 0) return KERR_INVAL;
  let ap: i32 = accessPerms as i32;
  if ((ap & 3) == 0 || (ap & ~3) != 0) return KERR_INVAL;

  if (iommuIsAttached(domPtr, bdf) == 0) return KERR_PERM;

  let dom: IommuDomain = (domPtr as IommuDomain);
  if (dom.mapsPtr == 0 || dom.maxMaps <= 0) return KERR_FAULT;

  let i: i32 = 0;
  while (i < dom.maxMaps) {
    let m: IommuMap = mapSlotAt(dom, i);
    if (m.active != 0) {
      let mIova: u64 = m.iova as u64;
      let mSize: u64 = m.size as u64;
      let mEnd: u64 = mIova + mSize;
      if (iova >= mIova && iova < mEnd) {
        if (((m.perms as i32) & ap) != ap) {
          return KERR_PERM;
        }
        let physAddr: u64 = (m.phys as u64) + (iova - mIova);
        if (outPhysPtr != 0) {
          store<u64>(outPhysPtr, physAddr);
        }
        return KERR_OK;
      }
    }
    i += 1;
  }
  return KERR_FAULT;
}
