// SPDX-License-Identifier: AGPL-3.0-or-later
// Hardware IOMMU Backends: Intel VT-d (Root/Context + 4-level SLPT) and ARM SMMUv3 (Linear Stream Table + STE).
// Architecture-neutral, zero-alloc Ring-0 placement design using volatile MMIO accessors and ioBarrier().
import {
  isPageAligned,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOMEM,
  KERR_OK,
  KERR_PERM,
  memZero,
  PAGE_SIZE,
} from "../core/types";
import { IOMMU_READ, IOMMU_WRITE } from "./iommu";

// ============================================================================
// Intel VT-d Hardware Registers & Constants
// ============================================================================

export const VTD_REG_VER: usize = 0x00 as usize;
export const VTD_REG_CAP: usize = 0x08 as usize;
export const VTD_REG_ECAP: usize = 0x10 as usize;
export const VTD_REG_GCMD: usize = 0x18 as usize;
export const VTD_REG_GSTS: usize = 0x1C as usize;
export const VTD_REG_RTADDR: usize = 0x20 as usize;

export const VTD_GCMD_TE: u32 = 0x80000000 as u32;
export const VTD_GCMD_SRTP: u32 = 0x40000000 as u32;

const VTD_POOL_PAGES: i32 = 32;
const VTD_HDR_ALIGN_RESERVE: usize = 8192 as usize;

export struct VtdUnit {
  mmioBase: usize;
  rootTablePtr: usize;
  poolStart: usize;
  poolNext: usize;
  poolEnd: usize;
  poolPages: i32;
  allocPages: i32;
  enabled: i32;
  _pad0: i32;
}

// ============================================================================
// ARM SMMUv3 Hardware Registers & Constants
// ============================================================================

export const SMMU_REG_IDR0: usize = 0x00 as usize;
export const SMMU_REG_CR0: usize = 0x20 as usize;
export const SMMU_REG_CR0ACK: usize = 0x24 as usize;
export const SMMU_REG_STRTAB_BASE: usize = 0x80 as usize;
export const SMMU_REG_STRTAB_BASE_CFG: usize = 0x88 as usize;

export const SMMU_CR0_SMMUEN: u32 = 1 as u32;

const SMMU_STE_BYTES: i32 = 64;
const SMMU_HDR_ALIGN_RESERVE: usize = 8192 as usize;

export struct SmmuV3Unit {
  mmioBase: usize;
  strtabPtr: usize;
  maxStreams: i32;
  tableCapacity: i32;
  log2Size: i32;
  enabled: i32;
}

// ============================================================================
// Internal Bitwise & Alignment Helpers
// ============================================================================

@no_alloc
function vtdAddrMask(): i64 {
  return ((1 as i64) << (52 as i64)) - (4096 as i64);
}

@no_alloc
function vtdVa48Mask(): i64 {
  return ((1 as i64) << (48 as i64)) - (1 as i64);
}

@no_alloc
function smmuS2TtbMask(): i64 {
  return ((1 as i64) << (52 as i64)) - (16 as i64);
}

@no_alloc
function alignUpPageLocal(addr: usize): usize {
  let addMask: i64 = (PAGE_SIZE as i64) - (1 as i64);
  let downMask: i64 = -4096 as i64;
  return (((addr as i64) + addMask) & downMask) as usize;
}

@no_alloc
function isPageAligned64(val: u64): bool {
  return ((val as i64) & (4095 as i64)) == (0 as i64);
}

@no_alloc
function vtdZeroPage(pagePtr: usize): void {
  for (let i: i32 = 0; i < 512; i++) {
    store<i64>(pagePtr + ((i * 8) as usize), 0 as i64);
  }
  ioBarrier();
}

@no_alloc
function vtdAllocPoolPage(u: VtdUnit): usize {
  if (u.poolNext == (0 as usize) || u.poolNext + PAGE_SIZE > u.poolEnd) {
    return 0 as usize;
  }
  let page: usize = u.poolNext;
  u.poolNext = page + PAGE_SIZE;
  u.allocPages = u.allocPages + 1;
  vtdZeroPage(page);
  return page;
}

@no_alloc
function vtdWriteGcmd(mmioBase: usize, cmdBit: u32): void {
  let curGsts: u32 = volatileLoad<u32>(mmioBase + VTD_REG_GSTS);
  // Mask out one-shot command bits per VT-d GCMD/GSTS spec (0x96FFFFFF)
  let statusKeep: i64 = (curGsts as i64) & (0x96FFFFFF as i64);
  let nextCmd: u32 = (statusKeep | (cmdBit as i64)) as u32;
  volatileStore<u32>(mmioBase + VTD_REG_GCMD, nextCmd);
  ioBarrier();
  for (let spin: i32 = 0; spin < 1000; spin++) {
    let gsts: u32 = volatileLoad<u32>(mmioBase + VTD_REG_GSTS);
    if (((gsts as i64) & (cmdBit as i64)) != (0 as i64)) {
      break;
    }
  }
}

// ============================================================================
// Intel VT-d Implementation
// ============================================================================

export function vtdRequiredBytes(): usize {
  return VTD_HDR_ALIGN_RESERVE + (((1 + VTD_POOL_PAGES) as usize) * PAGE_SIZE);
}

@no_alloc
export function vtdInitAt(memPtr: usize, mmioBase: usize): i32 {
  if (memPtr == (0 as usize)) return KERR_INVAL;
  let totalBytes: i32 = vtdRequiredBytes() as i32;
  memZero(memPtr, totalBytes);

  let rootPtr: usize = alignUpPageLocal(memPtr + (sizeof(VtdUnit) as usize));
  let poolStart: usize = rootPtr + PAGE_SIZE;
  let poolEnd: usize = poolStart + ((VTD_POOL_PAGES as usize) * PAGE_SIZE);

  let u: VtdUnit = changetype<VtdUnit>(memPtr);
  u.mmioBase = mmioBase;
  u.rootTablePtr = rootPtr;
  u.poolStart = poolStart;
  u.poolNext = poolStart;
  u.poolEnd = poolEnd;
  u.poolPages = VTD_POOL_PAGES;
  u.allocPages = 0;
  u.enabled = 0;
  u._pad0 = 0;
  return KERR_OK;
}

@no_alloc
export function vtdAllocSlptPage(unitPtr: usize): usize {
  if (unitPtr == (0 as usize)) return 0 as usize;
  return vtdAllocPoolPage(changetype<VtdUnit>(unitPtr));
}

@no_alloc
export function vtdMapDeviceContext(
  unitPtr: usize,
  bus: i32,
  devFn: i32,
  domainId: i32,
  slptRootPhys: u64
): i32 {
  if (unitPtr == (0 as usize)) return KERR_INVAL;
  if (bus < 0 || bus >= 256 || devFn < 0 || devFn >= 256) return KERR_INVAL;
  if (domainId < 0 || domainId > 0xFFFF) return KERR_INVAL;
  if (slptRootPhys == (0 as u64) || !isPageAligned64(slptRootPhys)) return KERR_INVAL;

  let u: VtdUnit = changetype<VtdUnit>(unitPtr);
  if (u.rootTablePtr == (0 as usize)) return KERR_INVAL;

  let mask: i64 = vtdAddrMask();
  let rePtr: usize = u.rootTablePtr + ((bus * 16) as usize);
  let rootLo: i64 = load<i64>(rePtr);
  let ctxTblPtr: usize = 0 as usize;

  if ((rootLo & (1 as i64)) == (0 as i64)) {
    ctxTblPtr = vtdAllocPoolPage(u);
    if (ctxTblPtr == (0 as usize)) return KERR_NOMEM;
    let newRootLo: i64 = ((ctxTblPtr as i64) & mask) | (1 as i64);
    store<i64>(rePtr, newRootLo);
    store<i64>(rePtr + (8 as usize), 0 as i64);
  } else {
    ctxTblPtr = (rootLo & mask) as usize;
    if (ctxTblPtr == (0 as usize)) return KERR_FAULT;
  }

  let cePtr: usize = ctxTblPtr + ((devFn * 16) as usize);
  // Context Entry Lo: Present=1, FPD=0, TT=0b00 (untranslated -> SLPT), SLPTPTR[63:12]
  let ctxLo: i64 = ((slptRootPhys as i64) & mask) | (1 as i64);
  // Context Entry Hi: AW=2 (48-bit 4-level AGAW) in bits [2:0], DID in bits [23:8]
  let ctxHi: i64 = (((domainId as i64) & (0xFFFF as i64)) << (8 as i64)) | (2 as i64);
  store<i64>(cePtr, ctxLo);
  store<i64>(cePtr + (8 as usize), ctxHi);
  ioBarrier();

  if (u.mmioBase != (0 as usize)) {
    volatileStore<i64>(u.mmioBase + VTD_REG_RTADDR, u.rootTablePtr as i64);
    ioBarrier();
    vtdWriteGcmd(u.mmioBase, VTD_GCMD_SRTP);
  }
  return KERR_OK;
}

@no_alloc
export function vtdMapSlpt4k(
  unitPtr: usize,
  slptRootPhys: usize,
  iova: u64,
  phys: u64,
  perms: u32
): i32 {
  if (unitPtr == (0 as usize) || slptRootPhys == (0 as usize)) return KERR_INVAL;
  if (!isPageAligned(slptRootPhys) || !isPageAligned64(iova) || !isPageAligned64(phys)) {
    return KERR_INVAL;
  }

  let p: i32 = perms as i32;
  if ((p & 3) == 0 || (p & ~3) != 0) return KERR_INVAL;
  let vaMask: i64 = vtdVa48Mask();
  if (((iova as i64) & ~vaMask) != (0 as i64)) return KERR_INVAL;

  let u: VtdUnit = changetype<VtdUnit>(unitPtr);
  let mask: i64 = vtdAddrMask();

  let i4: i32 = (((iova as i64) >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i3: i32 = (((iova as i64) >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = (((iova as i64) >> (21 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = (((iova as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;

  // L4 -> L3
  let s4: usize = slptRootPhys + ((i4 * 8) as usize);
  let e4: i64 = load<i64>(s4);
  let l3: usize = (e4 & mask) as usize;
  if ((e4 & (3 as i64)) == (0 as i64) || l3 == (0 as usize)) {
    l3 = vtdAllocPoolPage(u);
    if (l3 == (0 as usize)) return KERR_NOMEM;
    store<i64>(s4, ((l3 as i64) & mask) | (3 as i64));
  }

  // L3 -> L2
  let s3: usize = l3 + ((i3 * 8) as usize);
  let e3: i64 = load<i64>(s3);
  let l2: usize = (e3 & mask) as usize;
  if ((e3 & (3 as i64)) == (0 as i64) || l2 == (0 as usize)) {
    l2 = vtdAllocPoolPage(u);
    if (l2 == (0 as usize)) return KERR_NOMEM;
    store<i64>(s3, ((l2 as i64) & mask) | (3 as i64));
  }

  // L2 -> L1
  let s2: usize = l2 + ((i2 * 8) as usize);
  let e2: i64 = load<i64>(s2);
  let l1: usize = (e2 & mask) as usize;
  if ((e2 & (3 as i64)) == (0 as i64) || l1 == (0 as usize)) {
    l1 = vtdAllocPoolPage(u);
    if (l1 == (0 as usize)) return KERR_NOMEM;
    store<i64>(s2, ((l1 as i64) & mask) | (3 as i64));
  }

  // L1 leaf entry: bits [1:0] encode Read (bit 0) / Write (bit 1)
  let leafVal: i64 = ((phys as i64) & mask) | ((p as i64) & (3 as i64));
  store<i64>(l1 + ((i1 * 8) as usize), leafVal);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
export function vtdTranslateSlpt(
  slptRootPhys: usize,
  iova: u64,
  accessPerms: u32,
  outPhysPtr: usize
): i32 {
  if (slptRootPhys == (0 as usize) || !isPageAligned(slptRootPhys)) return KERR_INVAL;

  let ap: i32 = accessPerms as i32;
  if ((ap & 3) == 0 || (ap & ~3) != 0) return KERR_INVAL;
  let ap64: i64 = (ap & 3) as i64;

  let vaMask: i64 = vtdVa48Mask();
  if (((iova as i64) & ~vaMask) != (0 as i64)) return KERR_FAULT;

  let mask: i64 = vtdAddrMask();
  let i4: i32 = (((iova as i64) >> (39 as i64)) & (0x1FF as i64)) as i32;
  let i3: i32 = (((iova as i64) >> (30 as i64)) & (0x1FF as i64)) as i32;
  let i2: i32 = (((iova as i64) >> (21 as i64)) & (0x1FF as i64)) as i32;
  let i1: i32 = (((iova as i64) >> (12 as i64)) & (0x1FF as i64)) as i32;

  let e4: i64 = load<i64>(slptRootPhys + ((i4 * 8) as usize));
  if ((e4 & (3 as i64)) == (0 as i64)) return KERR_FAULT;
  if ((e4 & ap64) != ap64) return KERR_PERM;
  let l3: usize = (e4 & mask) as usize;
  if (l3 == (0 as usize)) return KERR_FAULT;

  let e3: i64 = load<i64>(l3 + ((i3 * 8) as usize));
  if ((e3 & (3 as i64)) == (0 as i64)) return KERR_FAULT;
  if ((e3 & ap64) != ap64) return KERR_PERM;
  let l2: usize = (e3 & mask) as usize;
  if (l2 == (0 as usize)) return KERR_FAULT;

  let e2: i64 = load<i64>(l2 + ((i2 * 8) as usize));
  if ((e2 & (3 as i64)) == (0 as i64)) return KERR_FAULT;
  if ((e2 & ap64) != ap64) return KERR_PERM;
  let l1: usize = (e2 & mask) as usize;
  if (l1 == (0 as usize)) return KERR_FAULT;

  let leaf: i64 = load<i64>(l1 + ((i1 * 8) as usize));
  if ((leaf & (3 as i64)) == (0 as i64)) return KERR_FAULT;
  if ((leaf & ap64) != ap64) return KERR_PERM;

  let pageOff: i64 = (iova as i64) & (4095 as i64);
  let physAddr: u64 = ((leaf & mask) | pageOff) as u64;
  if (outPhysPtr != (0 as usize)) {
    store<u64>(outPhysPtr, physAddr);
  }
  return KERR_OK;
}

@no_alloc
export function vtdEnableTranslation(unitPtr: usize): i32 {
  if (unitPtr == (0 as usize)) return KERR_INVAL;
  let u: VtdUnit = changetype<VtdUnit>(unitPtr);
  if (u.rootTablePtr == (0 as usize)) return KERR_INVAL;

  u.enabled = 1;
  if (u.mmioBase != (0 as usize)) {
    vtdWriteGcmd(u.mmioBase, VTD_GCMD_TE);
  }
  return KERR_OK;
}

// ============================================================================
// ARM SMMUv3 Implementation
// ============================================================================

@no_alloc
function smmuComputeLog2(maxStreams: i32): i32 {
  let req: i32 = maxStreams > 2 ? maxStreams : 2;
  let log2: i32 = 1;
  let cap: i32 = 2;
  while (cap < req && log2 < 16) {
    cap = cap << 1;
    log2 += 1;
  }
  return log2;
}

export function smmuRequiredBytes(maxStreams: i32): usize {
  if (maxStreams <= 0) return SMMU_HDR_ALIGN_RESERVE;
  let log2: i32 = smmuComputeLog2(maxStreams);
  let cap: i32 = 1 << log2;
  return SMMU_HDR_ALIGN_RESERVE + ((cap * SMMU_STE_BYTES) as usize);
}

@no_alloc
export function smmuInitAt(memPtr: usize, mmioBase: usize, maxStreams: i32): i32 {
  if (memPtr == (0 as usize) || maxStreams <= 0 || maxStreams > 65536) {
    return KERR_INVAL;
  }

  let log2: i32 = smmuComputeLog2(maxStreams);
  let cap: i32 = 1 << log2;
  let totalBytes: i32 = smmuRequiredBytes(maxStreams) as i32;
  memZero(memPtr, totalBytes);

  let strtabPtr: usize = alignUpPageLocal(memPtr + (sizeof(SmmuV3Unit) as usize));
  let u: SmmuV3Unit = changetype<SmmuV3Unit>(memPtr);
  u.mmioBase = mmioBase;
  u.strtabPtr = strtabPtr;
  u.maxStreams = maxStreams;
  u.tableCapacity = cap;
  u.log2Size = log2;
  u.enabled = 0;

  if (mmioBase != (0 as usize)) {
    volatileStore<i64>(mmioBase + SMMU_REG_STRTAB_BASE, strtabPtr as i64);
    // FMT = 0b00 (Linear Stream Table), LOG2SIZE in bits [4:0]
    volatileStore<u32>(mmioBase + SMMU_REG_STRTAB_BASE_CFG, (log2 & 0x1F) as u32);
    ioBarrier();
  }
  return KERR_OK;
}

@no_alloc
export function smmuProgramSte(
  unitPtr: usize,
  streamId: i32,
  s2Ttbr: u64,
  vmid: i32
): i32 {
  if (unitPtr == (0 as usize)) return KERR_INVAL;
  if (s2Ttbr == (0 as u64) || ((s2Ttbr as i64) & (15 as i64)) != (0 as i64)) return KERR_INVAL;
  if (vmid < 0 || vmid > 0xFFFF) return KERR_INVAL;

  let u: SmmuV3Unit = changetype<SmmuV3Unit>(unitPtr);
  if (u.strtabPtr == (0 as usize) || streamId < 0 || streamId >= u.tableCapacity) {
    return KERR_INVAL;
  }

  let stePtr: usize = u.strtabPtr + ((streamId * SMMU_STE_BYTES) as usize);
  for (let i: i32 = 0; i < 8; i++) {
    store<i64>(stePtr + ((i * 8) as usize), 0 as i64);
  }

  // Word 2 (bits 191:128): S2VMID[15:0], S2T0SZ=16 (48-bit IPA), S2SL0=2, S2IR0=1, S2OR0=1, S2SH0=3, S2PS=5, S2AA64=1, S2R=1
  let word2: i64 =
    ((vmid as i64) & (0xFFFF as i64)) |
    ((16 as i64) << (32 as i64)) |
    ((2 as i64) << (38 as i64)) |
    ((1 as i64) << (40 as i64)) |
    ((1 as i64) << (42 as i64)) |
    ((3 as i64) << (44 as i64)) |
    ((5 as i64) << (48 as i64)) |
    ((1 as i64) << (51 as i64)) |
    ((1 as i64) << (58 as i64));
  // Word 3 (bits 255:192): S2TTB in bits [51:4]
  let word3: i64 = (s2Ttbr as i64) & smmuS2TtbMask();
  store<i64>(stePtr + (16 as usize), word2);
  store<i64>(stePtr + (24 as usize), word3);
  ioBarrier();

  // Word 0 written last: V=1 (bit 0) | Config=0b110 (Stage 2 translate, bits [3:1]) = 0xD
  let word0: i64 = (1 as i64) | ((6 as i64) << (1 as i64));
  store<i64>(stePtr, word0);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
export function smmuEnable(unitPtr: usize): i32 {
  if (unitPtr == (0 as usize)) return KERR_INVAL;
  let u: SmmuV3Unit = changetype<SmmuV3Unit>(unitPtr);
  if (u.strtabPtr == (0 as usize)) return KERR_INVAL;

  u.enabled = 1;
  if (u.mmioBase != (0 as usize)) {
    let curCr0: u32 = volatileLoad<u32>(u.mmioBase + SMMU_REG_CR0);
    let nextCr0: u32 = ((curCr0 as i64) | (SMMU_CR0_SMMUEN as i64)) as u32;
    volatileStore<u32>(u.mmioBase + SMMU_REG_CR0, nextCr0);
    ioBarrier();
    for (let spin: i32 = 0; spin < 1000; spin++) {
      let ack: u32 = volatileLoad<u32>(u.mmioBase + SMMU_REG_CR0ACK);
      if (((ack as i64) & (SMMU_CR0_SMMUEN as i64)) != (0 as i64)) {
        break;
      }
    }
  }
  return KERR_OK;
}
