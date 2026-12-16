// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-Neutral W^X ELF64 / ELF32 Loader & Minimal ELF64 Image Builder.
// Uses only core/types, mm/pmm, and arch/hal contracts (zero stdAlloc, zero arch asm).
import {
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOMEM,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
  MM_EXEC,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SIZE,
  PhysAddr,
  alignUpPage,
  memCopy,
  memZero,
} from "../core/types";
import {
  pmmFrameAlloc,
  pmmFrameFree,
} from "../mm/pmm";
import {
  halMmMapPage,
  halMmTranslate,
} from "../arch/hal";

export const ELF_CLASS_32: i32 = 1;
export const ELF_CLASS_64: i32 = 2;

export const PT_LOAD: i32 = 1;

export const PF_X: i32 = 1;
export const PF_W: i32 = 2;
export const PF_R: i32 = 4;

export const EM_X86_64: i32 = 62;
export const EM_AARCH64: i32 = 183;
export const EM_RISCV: i32 = 243;

const ELF_DATA_LSB: i32 = 1;
const ELF_ET_EXEC: i32 = 2;
const ELF_EV_CURRENT: i32 = 1;
const ELF_MIN_VADDR: i64 = 0x1000 as i64;
const ELF64_HDR_BYTES: i32 = 64;
const ELF64_PHDR_BYTES: i32 = 56;
const ELF32_HDR_BYTES: i32 = 52;
const ELF32_PHDR_BYTES: i32 = 32;
const ELF64_MINIMAL_CODE_OFF: i32 = 128;

export struct ElfLoadInfo {
  entryIp: usize;
  elfClass: i32;
  machine: i32;
  pagesMapped: i32;
  minVaddr: usize;
  maxVaddr: usize;
}

@no_alloc
function readU16Le(ptr: usize): i32 {
  let b0: i32 = load<u8>(ptr) as i32;
  let b1: i32 = load<u8>(ptr + (1 as usize)) as i32;
  return b0 | (b1 << 8);
}

@no_alloc
function readU32Le(ptr: usize): i64 {
  let b0: i64 = load<u8>(ptr) as i64;
  let b1: i64 = load<u8>(ptr + (1 as usize)) as i64;
  let b2: i64 = load<u8>(ptr + (2 as usize)) as i64;
  let b3: i64 = load<u8>(ptr + (3 as usize)) as i64;
  return b0 | (b1 << (8 as i64)) | (b2 << (16 as i64)) | (b3 << (24 as i64));
}

@no_alloc
function readU64Le(ptr: usize): i64 {
  let lo: i64 = readU32Le(ptr);
  let hi: i64 = readU32Le(ptr + (4 as usize));
  return lo | (hi << (32 as i64));
}

@no_alloc
function writeU16Le(ptr: usize, val: i32): void {
  store<u8>(ptr, (val & 0xFF) as u8);
  store<u8>(ptr + (1 as usize), ((val >> 8) & 0xFF) as u8);
}

@no_alloc
function writeU32Le(ptr: usize, val: i32): void {
  store<u8>(ptr, (val & 0xFF) as u8);
  store<u8>(ptr + (1 as usize), ((val >> 8) & 0xFF) as u8);
  store<u8>(ptr + (2 as usize), ((val >> 16) & 0xFF) as u8);
  store<u8>(ptr + (3 as usize), ((val >> 24) & 0xFF) as u8);
}

@no_alloc
function writeU64Le(ptr: usize, val: u64): void {
  let v: i64 = val as i64;
  for (let i: i32 = 0; i < 8; i++) {
    store<u8>(ptr + (i as usize), ((v >> ((i * 8) as i64)) & (0xFF as i64)) as u8);
  }
}

@no_alloc
export function elfValidate(
  bufPtr: usize,
  len: i32,
  expectedClass: i32,
  expectedMachine: i32
): i32 {
  if (bufPtr == 0 || len < ELF32_HDR_BYTES) return KERR_INVAL;

  if (
    load<u8>(bufPtr + (0 as usize)) != (0x7F as u8) ||
    load<u8>(bufPtr + (1 as usize)) != (0x45 as u8) ||
    load<u8>(bufPtr + (2 as usize)) != (0x4C as u8) ||
    load<u8>(bufPtr + (3 as usize)) != (0x46 as u8)
  ) {
    return KERR_INVAL;
  }

  let elfClass: i32 = load<u8>(bufPtr + (4 as usize)) as i32;
  if (elfClass != ELF_CLASS_32 && elfClass != ELF_CLASS_64) return KERR_INVAL;
  if (expectedClass != 0 && elfClass != expectedClass) return KERR_INVAL;

  let elfData: i32 = load<u8>(bufPtr + (5 as usize)) as i32;
  if (elfData != ELF_DATA_LSB) return KERR_INVAL;

  if (elfClass == ELF_CLASS_64 && len < ELF64_HDR_BYTES) return KERR_INVAL;

  let machine: i32 = readU16Le(bufPtr + (18 as usize));
  if (expectedMachine != 0 && machine != expectedMachine) return KERR_INVAL;

  let len64: i64 = len as i64;
  if (elfClass == ELF_CLASS_64) {
    let phoff: i64 = readU64Le(bufPtr + (32 as usize));
    let phentsize: i32 = readU16Le(bufPtr + (54 as usize));
    let phnum: i32 = readU16Le(bufPtr + (56 as usize));
    if (phnum > 0) {
      if (phoff < (ELF64_HDR_BYTES as i64) || phentsize < ELF64_PHDR_BYTES) return KERR_INVAL;
      let tblBytes: i64 = (phnum as i64) * (phentsize as i64);
      let tblEnd: i64 = phoff + tblBytes;
      if (tblEnd < phoff || tblEnd > len64) return KERR_INVAL;
    }
  } else {
    let phoff: i64 = readU32Le(bufPtr + (28 as usize));
    let phentsize: i32 = readU16Le(bufPtr + (42 as usize));
    let phnum: i32 = readU16Le(bufPtr + (44 as usize));
    if (phnum > 0) {
      if (phoff < (ELF32_HDR_BYTES as i64) || phentsize < ELF32_PHDR_BYTES) return KERR_INVAL;
      let tblBytes: i64 = (phnum as i64) * (phentsize as i64);
      let tblEnd: i64 = phoff + tblBytes;
      if (tblEnd < phoff || tblEnd > len64) return KERR_INVAL;
    }
  }

  return KERR_OK;
}

@no_alloc
export function elfLoadIntoAddressSpace(
  bufPtr: usize,
  len: i32,
  pmmPtr: usize,
  halPtr: usize,
  rootPhys: PhysAddr,
  expectedMachine: i32,
  outInfoPtr: usize
): i32 {
  let root: usize = rootPhys as usize;
  if (bufPtr == 0 || pmmPtr == 0 || halPtr == 0 || root == 0) return KERR_INVAL;

  let vRc: i32 = elfValidate(bufPtr, len, 0, expectedMachine);
  if (vRc != KERR_OK) return vRc;

  let elfClass: i32 = load<u8>(bufPtr + (4 as usize)) as i32;
  let machine: i32 = readU16Le(bufPtr + (18 as usize));
  let is64: bool = elfClass == ELF_CLASS_64;

  let entryIp: usize = is64
    ? (readU64Le(bufPtr + (24 as usize)) as usize)
    : (readU32Le(bufPtr + (24 as usize)) as usize);
  let phoff: i64 = is64
    ? readU64Le(bufPtr + (32 as usize))
    : readU32Le(bufPtr + (28 as usize));
  let phentsize: i32 = is64
    ? readU16Le(bufPtr + (54 as usize))
    : readU16Le(bufPtr + (42 as usize));
  let phnum: i32 = is64
    ? readU16Le(bufPtr + (56 as usize))
    : readU16Le(bufPtr + (44 as usize));

  let len64: i64 = len as i64;
  let minPhBytes: i64 = (is64 ? ELF64_PHDR_BYTES : ELF32_PHDR_BYTES) as i64;

  // Pass 1: validate all PT_LOAD headers (W^X, bounds, VA safety) before allocating pages.
  for (let i: i32 = 0; i < phnum; i++) {
    let offI: i64 = phoff + ((i as i64) * (phentsize as i64));
    if (offI < (0 as i64) || offI + minPhBytes > len64) return KERR_INVAL;

    let ph: usize = bufPtr + (offI as usize);
    let pType: i32 = readU32Le(ph) as i32;
    if (pType != PT_LOAD) continue;

    let pFlags: i32 = is64
      ? (readU32Le(ph + (4 as usize)) as i32)
      : (readU32Le(ph + (24 as usize)) as i32);
    if ((pFlags & (PF_W | PF_X)) == (PF_W | PF_X)) return KERR_PERM;

    let pOffset: i64 = is64 ? readU64Le(ph + (8 as usize)) : readU32Le(ph + (4 as usize));
    let pVaddr: i64 = is64 ? readU64Le(ph + (16 as usize)) : readU32Le(ph + (8 as usize));
    let pFilesz: i64 = is64 ? readU64Le(ph + (32 as usize)) : readU32Le(ph + (16 as usize));
    let pMemsz: i64 = is64 ? readU64Le(ph + (40 as usize)) : readU32Le(ph + (20 as usize));

    if (pOffset < (0 as i64) || pFilesz < (0 as i64) || pMemsz < (0 as i64)) return KERR_INVAL;
    if (pMemsz < pFilesz) return KERR_INVAL;
    if (pOffset + pFilesz < pOffset || pOffset + pFilesz > len64) return KERR_INVAL;

    if (pMemsz == (0 as i64)) continue;
    if (pVaddr < ELF_MIN_VADDR) return KERR_FAULT;

    let segEnd: i64 = pVaddr + pMemsz;
    if (segEnd < pVaddr) return KERR_FAULT;
    if (!is64 && segEnd > ((1 as i64) << (32 as i64))) return KERR_FAULT;
  }

  // Pass 2: allocate 4KB physical pages, zero, copy file payload, and map via ArchHal.
  let pagesMapped: i32 = 0;
  let minVaddr: usize = 0 as usize;
  let maxVaddr: usize = 0 as usize;
  let hasBounds: bool = false;
  let pageMask: i64 = -4096 as i64;

  for (let i: i32 = 0; i < phnum; i++) {
    let offI: i64 = phoff + ((i as i64) * (phentsize as i64));
    let ph: usize = bufPtr + (offI as usize);
    let pType: i32 = readU32Le(ph) as i32;
    if (pType != PT_LOAD) continue;

    let pFlags: i32 = is64
      ? (readU32Le(ph + (4 as usize)) as i32)
      : (readU32Le(ph + (24 as usize)) as i32);
    let pOffset: i64 = is64 ? readU64Le(ph + (8 as usize)) : readU32Le(ph + (4 as usize));
    let pVaddr: i64 = is64 ? readU64Le(ph + (16 as usize)) : readU32Le(ph + (8 as usize));
    let pFilesz: i64 = is64 ? readU64Le(ph + (32 as usize)) : readU32Le(ph + (16 as usize));
    let pMemsz: i64 = is64 ? readU64Le(ph + (40 as usize)) : readU32Le(ph + (20 as usize));

    if (pMemsz == (0 as i64)) continue;

    let mmFlags: i32 = MM_USER | MM_READ;
    if ((pFlags & PF_W) != 0) mmFlags = mmFlags | MM_WRITE;
    if ((pFlags & PF_X) != 0) mmFlags = mmFlags | MM_EXEC;

    let pageVa64: i64 = pVaddr & pageMask;
    let segEnd: i64 = pVaddr + pMemsz;
    let fileEnd: i64 = pVaddr + pFilesz;

    let segStartVa: usize = pageVa64 as usize;
    let segEndVa: usize = alignUpPage(segEnd as usize);
    if (!hasBounds) {
      minVaddr = segStartVa;
      maxVaddr = segEndVa;
      hasBounds = true;
    } else {
      if (segStartVa < minVaddr) minVaddr = segStartVa;
      if (segEndVa > maxVaddr) maxVaddr = segEndVa;
    }

    while (pageVa64 < segEnd) {
      let pageEnd: i64 = pageVa64 + (PAGE_SIZE as i64);
      let pageVa: usize = pageVa64 as usize;
      let copyStart: i64 = pageVa64 > pVaddr ? pageVa64 : pVaddr;
      let copyEnd: i64 = pageEnd < fileEnd ? pageEnd : fileEnd;

      let existingPa: usize = halMmTranslate(halPtr, root, pageVa);
      if (existingPa != 0) {
        if (copyEnd > copyStart) {
          let dstOff: usize = (copyStart - pageVa64) as usize;
          let srcOff: i64 = pOffset + (copyStart - pVaddr);
          let cnt: i32 = (copyEnd - copyStart) as i32;
          memCopy(existingPa + dstOff, bufPtr + (srcOff as usize), cnt);
        }
        if ((pFlags & PF_W) != 0) {
          let upRc: i32 = halMmMapPage(halPtr, root, pageVa, existingPa, mmFlags);
          if (upRc != KERR_OK) return upRc;
        }
      } else {
        let physPage: usize = pmmFrameAlloc(pmmPtr);
        if (physPage == 0) return KERR_NOMEM;
        memZero(physPage, PAGE_SIZE as i32);

        if (copyEnd > copyStart) {
          let dstOff: usize = (copyStart - pageVa64) as usize;
          let srcOff: i64 = pOffset + (copyStart - pVaddr);
          let cnt: i32 = (copyEnd - copyStart) as i32;
          memCopy(physPage + dstOff, bufPtr + (srcOff as usize), cnt);
        }

        let mapRc: i32 = halMmMapPage(halPtr, root, pageVa, physPage, mmFlags);
        if (mapRc != KERR_OK) {
          pmmFrameFree(pmmPtr, physPage);
          return mapRc;
        }
        pagesMapped += 1;
      }

      pageVa64 = pageEnd;
    }
  }

  if (outInfoPtr != 0) {
    let info: ElfLoadInfo = changetype<ElfLoadInfo>(outInfoPtr);
    info.entryIp = entryIp;
    info.elfClass = elfClass;
    info.machine = machine;
    info.pagesMapped = pagesMapped;
    info.minVaddr = minVaddr;
    info.maxVaddr = maxVaddr;
  }

  return KERR_OK;
}

// Builds a minimal single-PT_LOAD ELF64 image into outBufPtr.
// Layout: [0..63] Elf64_Ehdr, [64..119] Elf64_Phdr, [120..127] zero pad, [128..128+codeLen) payload.
// Sets p_offset = 128, p_vaddr = loadVaddr + 128, and e_entry = loadVaddr + 128 so that
// (p_vaddr & 0xFFF) == p_offset when loadVaddr is page-aligned.
@no_alloc
export function elfBuildMinimalElf64(
  outBufPtr: usize,
  outCap: i32,
  machine: i32,
  loadVaddr: u64,
  codePtr: usize,
  codeLen: i32,
  pFlags: u32
): i32 {
  if (outBufPtr == 0 || codeLen < 0) return KERR_INVAL;
  if (codeLen > 0 && codePtr == 0) return KERR_INVAL;
  if ((loadVaddr as i64) < ELF_MIN_VADDR) return KERR_INVAL;

  let vaddrWithOff: u64 = loadVaddr + (ELF64_MINIMAL_CODE_OFF as u64);
  if (vaddrWithOff < loadVaddr) return KERR_INVAL;

  let totalBytes: i32 = ELF64_MINIMAL_CODE_OFF + codeLen;
  if (totalBytes < ELF64_MINIMAL_CODE_OFF) return KERR_INVAL;
  if (outCap < totalBytes) return KERR_NOSPC;

  memZero(outBufPtr, ELF64_MINIMAL_CODE_OFF);

  // Elf64_Ehdr (64 bytes)
  store<u8>(outBufPtr + (0 as usize), 0x7F as u8);
  store<u8>(outBufPtr + (1 as usize), 0x45 as u8);
  store<u8>(outBufPtr + (2 as usize), 0x4C as u8);
  store<u8>(outBufPtr + (3 as usize), 0x46 as u8);
  store<u8>(outBufPtr + (4 as usize), ELF_CLASS_64 as u8);
  store<u8>(outBufPtr + (5 as usize), ELF_DATA_LSB as u8);
  store<u8>(outBufPtr + (6 as usize), ELF_EV_CURRENT as u8);

  writeU16Le(outBufPtr + (16 as usize), ELF_ET_EXEC);
  writeU16Le(outBufPtr + (18 as usize), machine);
  writeU32Le(outBufPtr + (20 as usize), ELF_EV_CURRENT);
  writeU64Le(outBufPtr + (24 as usize), vaddrWithOff);
  writeU64Le(outBufPtr + (32 as usize), ELF64_HDR_BYTES as u64);
  writeU16Le(outBufPtr + (52 as usize), ELF64_HDR_BYTES);
  writeU16Le(outBufPtr + (54 as usize), ELF64_PHDR_BYTES);
  writeU16Le(outBufPtr + (56 as usize), 1);

  // Elf64_Phdr at offset 64 (56 bytes)
  let ph: usize = outBufPtr + (ELF64_HDR_BYTES as usize);
  writeU32Le(ph + (0 as usize), PT_LOAD);
  writeU32Le(ph + (4 as usize), pFlags as i32);
  writeU64Le(ph + (8 as usize), ELF64_MINIMAL_CODE_OFF as u64);
  writeU64Le(ph + (16 as usize), vaddrWithOff);
  writeU64Le(ph + (24 as usize), vaddrWithOff);
  writeU64Le(ph + (32 as usize), codeLen as u64);
  writeU64Le(ph + (40 as usize), codeLen as u64);
  writeU64Le(ph + (48 as usize), PAGE_SIZE as u64);

  if (codeLen > 0) {
    memCopy(outBufPtr + (ELF64_MINIMAL_CODE_OFF as usize), codePtr, codeLen);
  }

  return totalBytes;
}
