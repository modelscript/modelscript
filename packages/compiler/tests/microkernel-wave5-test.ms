// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 5 Microkernel Integration Test Suite.
// Compiles & executes cleanly on dist/msx.wasm AND dist/arch_wasm.wasm.
// Verifies:
//   1. elf.ms: elfBuildMinimalElf64, elfValidate, elfLoadIntoAddressSpace (ELF64, .bss zero-fill, ELF32, W^X KERR_PERM, KERR_FAULT)
//   2. vmoHandleCowFault: shared CoW page fault -> fresh alloc, 4KB copy, writable remap without MM_COW, original untouched, TLB flush
//   3. iommu_hw.ms: Intel VT-d (vtdInitAt, vtdMapDeviceContext, vtdMapSlpt4k, vtdTranslateSlpt, vtdEnableTranslation) & ARM SMMUv3 (smmuInitAt, smmuProgramSte, smmuEnable)
//   4. aarch64.ms & riscv32.ms: arm64HalInitAt + ExTable/FaultFixup + PSCI helpers; rv32HalInitAt + ExTable/FaultFixup + SBI helpers

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { slabInitAt, slabRequiredBytes } from "../std/alloc/slab";
import {
  KERR_FAULT,
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
  MM_COW,
  MM_EXEC,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SIZE,
  PhysAddr,
  VirtAddr,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halMmCreateRootVal,
  halMmMapPage,
  halMmSwitchRoot,
  halMmTranslate,
  halUserValidate,
} from "../std/sys/arch/hal";
import { WasmSimHalState, WasmSimMapEntry, provideWasmSimHal } from "../std/sys/arch/wasm_sim";
import {
  ARM64_PSCI_CPU_ON_FID,
  Arm64HalState,
  Arm64PsciArgs,
  arm64HalFaultFixup,
  arm64HalInitAt,
  arm64HalSetExTable,
  arm64PsciCpuOnFid,
  arm64PsciFormatCpuOn,
} from "../std/sys/arch/aarch64";
import {
  RV32_SBI_EXT_HSM,
  RV32_SBI_HSM_HART_START_FID,
  Rv32HalState,
  Rv32SbiArgs,
  rv32HalFaultFixup,
  rv32HalInitAt,
  rv32HalSetExTable,
  rv32SbiFormatHartStart,
  rv32SbiHsmStartEid,
} from "../std/sys/arch/riscv32";
import {
  pmmFrameFree,
  pmmFrameIncRef,
  pmmFrameRefCount,
  pmmFreePageCount,
  pmmStateInitAt,
  pmmStateRequiredBytes,
} from "../std/sys/mm/pmm";
import {
  vmoCreate,
  vmoDestroy,
  vmoHandleCowFault,
  vmoPhysAt,
  vmoRead,
  vmoWrite,
} from "../std/sys/mm/vmo";
import { exTableAdd, exTableInitAt, exTableRequiredBytes } from "../std/sys/mm/ex_table";
import {
  ELF_CLASS_32,
  ELF_CLASS_64,
  EM_AARCH64,
  EM_RISCV,
  EM_X86_64,
  ElfLoadInfo,
  PF_R,
  PF_W,
  PF_X,
  PT_LOAD,
  elfBuildMinimalElf64,
  elfLoadIntoAddressSpace,
  elfValidate,
} from "../std/sys/micro/elf";
import { IOMMU_READ, IOMMU_WRITE } from "../std/sys/drv/iommu";
import {
  SMMU_REG_CR0,
  SMMU_REG_CR0ACK,
  SMMU_REG_STRTAB_BASE,
  SMMU_REG_STRTAB_BASE_CFG,
  SmmuV3Unit,
  VTD_GCMD_SRTP,
  VTD_GCMD_TE,
  VTD_REG_GCMD,
  VTD_REG_GSTS,
  VTD_REG_RTADDR,
  VtdUnit,
  smmuEnable,
  smmuInitAt,
  smmuProgramSte,
  smmuRequiredBytes,
  vtdAllocSlptPage,
  vtdEnableTranslation,
  vtdInitAt,
  vtdMapDeviceContext,
  vtdMapSlpt4k,
  vtdRequiredBytes,
  vtdTranslateSlpt,
} from "../std/sys/drv/iommu_hw";

function w5Log(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

function failStep(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

function writeU16LeLocal(ptr: usize, val: i32): void {
  store<u8>(ptr + (0 as usize), (val & 0xFF) as u8);
  store<u8>(ptr + (1 as usize), ((val >> 8) & 0xFF) as u8);
}

function writeU32LeLocal(ptr: usize, val: i32): void {
  store<u8>(ptr + (0 as usize), (val & 0xFF) as u8);
  store<u8>(ptr + (1 as usize), ((val >> 8) & 0xFF) as u8);
  store<u8>(ptr + (2 as usize), ((val >> 16) & 0xFF) as u8);
  store<u8>(ptr + (3 as usize), ((val >> 24) & 0xFF) as u8);
}

function writeU64LeLocal(ptr: usize, val: i64): void {
  for (let i: i32 = 0; i < 8; i++) {
    store<u8>(ptr + (i as usize), ((val >> ((i * 8) as i64)) & (0xFF as i64)) as u8);
  }
}

// --- 1) ELF64 / ELF32 Loader & W^X Tests ---
function testElfLoader(pmmPtr: usize, halPtr: usize): i32 {
  // 1a) Minimal ELF64 via elfBuildMinimalElf64
  let stub: usize = stdAlloc(16);
  store<u8>(stub + 0, 0x48 as u8);
  store<u8>(stub + 1, 0x31 as u8);
  store<u8>(stub + 2, 0xC0 as u8);
  store<u8>(stub + 3, 0x0F as u8);
  store<u8>(stub + 4, 0x05 as u8);
  store<u8>(stub + 5, 0xC3 as u8);

  let minElf: usize = stdAlloc(512);
  let minLen: i32 = elfBuildMinimalElf64(
    minElf,
    512,
    EM_X86_64,
    0x00400000 as u64,
    stub,
    6,
    (PF_R | PF_X) as u32
  );
  if (minLen != 134) return failStep(101);
  if (elfValidate(minElf, minLen, ELF_CLASS_64, EM_X86_64) != KERR_OK) return failStep(102);
  if (elfValidate(minElf, minLen, ELF_CLASS_32, EM_X86_64) != KERR_INVAL) return failStep(103);
  if (elfValidate(minElf, minLen, ELF_CLASS_64, EM_AARCH64) != KERR_INVAL) return failStep(104);

  let root64: usize = halMmCreateRootVal(halPtr);
  if (root64 == 0) return failStep(105);
  let infoPtr: usize = stdAlloc(sizeof(ElfLoadInfo));
  memZero(infoPtr, sizeof(ElfLoadInfo));
  let rc64: i32 = elfLoadIntoAddressSpace(
    minElf,
    minLen,
    pmmPtr,
    halPtr,
    root64 as PhysAddr,
    EM_X86_64,
    infoPtr
  );
  if (rc64 != KERR_OK) return failStep(106);

  let info: ElfLoadInfo = changetype<ElfLoadInfo>(infoPtr);
  if (info.entryIp != (0x00400080 as usize) || info.elfClass != ELF_CLASS_64 || info.machine != EM_X86_64) {
    return failStep(107);
  }
  if (info.pagesMapped != 1) return failStep(108);

  let paCode: usize = halMmTranslate(halPtr, root64, 0x00400000 as usize);
  if (paCode == 0) return failStep(109);
  for (let i: i32 = 0; i < 6; i++) {
    if (load<u8>(paCode + (128 as usize) + (i as usize)) != load<u8>(stub + (i as usize))) {
      return failStep(110);
    }
  }

  // 1b) Custom ELF64 with .text (R|X) + .data/.bss (R|W, filesz=4, memsz=5000 -> 2nd page zero-filled)
  let bssElf: usize = stdAlloc(512);
  memZero(bssElf, 512);
  store<u8>(bssElf + 0, 0x7F as u8);
  store<u8>(bssElf + 1, 0x45 as u8);
  store<u8>(bssElf + 2, 0x4C as u8);
  store<u8>(bssElf + 3, 0x46 as u8);
  store<u8>(bssElf + 4, ELF_CLASS_64 as u8);
  store<u8>(bssElf + 5, 1 as u8);
  store<u8>(bssElf + 6, 1 as u8);
  writeU16LeLocal(bssElf + 16, 2);
  writeU16LeLocal(bssElf + 18, EM_AARCH64);
  writeU32LeLocal(bssElf + 20, 1);
  writeU64LeLocal(bssElf + 24, 0x00500000 as i64);
  writeU64LeLocal(bssElf + 32, 64 as i64);
  writeU16LeLocal(bssElf + 52, 64);
  writeU16LeLocal(bssElf + 54, 56);
  writeU16LeLocal(bssElf + 56, 2);

  // Phdr 0: .text (PF_R | PF_X)
  let ph0: usize = bssElf + 64;
  writeU32LeLocal(ph0 + 0, PT_LOAD);
  writeU32LeLocal(ph0 + 4, PF_R | PF_X);
  writeU64LeLocal(ph0 + 8, 256 as i64);
  writeU64LeLocal(ph0 + 16, 0x00500000 as i64);
  writeU64LeLocal(ph0 + 24, 0x00500000 as i64);
  writeU64LeLocal(ph0 + 32, 4 as i64);
  writeU64LeLocal(ph0 + 40, 4 as i64);
  writeU64LeLocal(ph0 + 48, 4096 as i64);

  // Phdr 1: .data + .bss (PF_R | PF_W, filesz=4, memsz=5000)
  let ph1: usize = bssElf + 120;
  writeU32LeLocal(ph1 + 0, PT_LOAD);
  writeU32LeLocal(ph1 + 4, PF_R | PF_W);
  writeU64LeLocal(ph1 + 8, 260 as i64);
  writeU64LeLocal(ph1 + 16, 0x00600000 as i64);
  writeU64LeLocal(ph1 + 24, 0x00600000 as i64);
  writeU64LeLocal(ph1 + 32, 4 as i64);
  writeU64LeLocal(ph1 + 40, 5000 as i64);
  writeU64LeLocal(ph1 + 48, 4096 as i64);

  // Payload bytes
  store<u8>(bssElf + 256, 0x1F as u8);
  store<u8>(bssElf + 257, 0x20 as u8);
  store<u8>(bssElf + 258, 0x03 as u8);
  store<u8>(bssElf + 259, 0xD5 as u8); // AArch64 NOP
  store<u8>(bssElf + 260, 0xAA as u8);
  store<u8>(bssElf + 261, 0xBB as u8);
  store<u8>(bssElf + 262, 0xCC as u8);
  store<u8>(bssElf + 263, 0xDD as u8);

  let rootBss: usize = halMmCreateRootVal(halPtr);
  if (rootBss == 0) return failStep(111);
  if (elfLoadIntoAddressSpace(bssElf, 300, pmmPtr, halPtr, rootBss as PhysAddr, EM_AARCH64, infoPtr) != KERR_OK) {
    return failStep(112);
  }
  if (info.pagesMapped != 3) return failStep(113);

  let paBss0: usize = halMmTranslate(halPtr, rootBss, 0x00600000 as usize);
  let paBss1: usize = halMmTranslate(halPtr, rootBss, 0x00601000 as usize);
  if (paBss0 == 0 || paBss1 == 0) return failStep(114);
  if (
    load<u8>(paBss0 + 0) != (0xAA as u8) ||
    load<u8>(paBss0 + 1) != (0xBB as u8) ||
    load<u8>(paBss0 + 2) != (0xCC as u8) ||
    load<u8>(paBss0 + 3) != (0xDD as u8)
  ) {
    return failStep(115);
  }
  // Remainder of page 0 and all of page 1 must be zero-filled (.bss)
  for (let zi: i32 = 4; zi < 4096; zi++) {
    if (load<u8>(paBss0 + (zi as usize)) != (0 as u8)) return failStep(116);
  }
  for (let zi: i32 = 0; zi < 4096; zi++) {
    if (load<u8>(paBss1 + (zi as usize)) != (0 as u8)) return failStep(117);
  }

  // 1c) ELF32 load (EM_RISCV)
  let elf32: usize = stdAlloc(256);
  memZero(elf32, 256);
  store<u8>(elf32 + 0, 0x7F as u8);
  store<u8>(elf32 + 1, 0x45 as u8);
  store<u8>(elf32 + 2, 0x4C as u8);
  store<u8>(elf32 + 3, 0x46 as u8);
  store<u8>(elf32 + 4, ELF_CLASS_32 as u8);
  store<u8>(elf32 + 5, 1 as u8);
  store<u8>(elf32 + 6, 1 as u8);
  writeU16LeLocal(elf32 + 16, 2);
  writeU16LeLocal(elf32 + 18, EM_RISCV);
  writeU32LeLocal(elf32 + 20, 1);
  writeU32LeLocal(elf32 + 24, 0x00800000); // e_entry
  writeU32LeLocal(elf32 + 28, 52);         // e_phoff
  writeU16LeLocal(elf32 + 40, 52);         // e_ehsize
  writeU16LeLocal(elf32 + 42, 32);         // e_phentsize
  writeU16LeLocal(elf32 + 44, 1);          // e_phnum

  let ph32: usize = elf32 + 52;
  writeU32LeLocal(ph32 + 0, PT_LOAD);
  writeU32LeLocal(ph32 + 4, 128);        // p_offset
  writeU32LeLocal(ph32 + 8, 0x00800000); // p_vaddr
  writeU32LeLocal(ph32 + 12, 0x00800000);// p_paddr
  writeU32LeLocal(ph32 + 16, 4);         // p_filesz
  writeU32LeLocal(ph32 + 20, 4);         // p_memsz
  writeU32LeLocal(ph32 + 24, PF_R | PF_X);// p_flags
  writeU32LeLocal(ph32 + 28, 4096);      // p_align

  store<u8>(elf32 + 128, 0x13 as u8);
  store<u8>(elf32 + 129, 0x00 as u8);
  store<u8>(elf32 + 130, 0x00 as u8);
  store<u8>(elf32 + 131, 0x00 as u8); // RISC-V NOP

  let root32: usize = halMmCreateRootVal(halPtr);
  if (root32 == 0) return failStep(118);
  if (elfLoadIntoAddressSpace(elf32, 256, pmmPtr, halPtr, root32 as PhysAddr, EM_RISCV, infoPtr) != KERR_OK) {
    return failStep(119);
  }
  if (info.elfClass != ELF_CLASS_32 || info.machine != EM_RISCV || info.entryIp != (0x00800000 as usize)) {
    return failStep(120);
  }
  let pa32: usize = halMmTranslate(halPtr, root32, 0x00800000 as usize);
  if (pa32 == 0 || load<u8>(pa32) != (0x13 as u8)) return failStep(121);

  // 1d) W^X rejection: PF_W | PF_X -> KERR_PERM
  let wxElf: usize = stdAlloc(256);
  let wxLen: i32 = elfBuildMinimalElf64(
    wxElf,
    256,
    EM_X86_64,
    0x00400000 as u64,
    stub,
    6,
    (PF_R | PF_W | PF_X) as u32
  );
  if (wxLen <= 0) return failStep(122);
  let wxRc: i32 = elfLoadIntoAddressSpace(wxElf, wxLen, pmmPtr, halPtr, root64 as PhysAddr, EM_X86_64, infoPtr);
  if (wxRc != KERR_PERM) return failStep(123);

  // 1e) Null/low VA rejection: pVaddr < 0x1000 -> KERR_FAULT
  let badVaElf: usize = stdAlloc(256);
  memZero(badVaElf, 256);
  for (let bi: i32 = 0; bi < minLen; bi++) {
    store<u8>(badVaElf + (bi as usize), load<u8>(minElf + (bi as usize)));
  }
  writeU64LeLocal(badVaElf + 64 + 16, 0x0800 as i64); // p_vaddr < 0x1000
  let badVaRc: i32 = elfLoadIntoAddressSpace(badVaElf, minLen, pmmPtr, halPtr, root64 as PhysAddr, EM_X86_64, infoPtr);
  if (badVaRc != KERR_FAULT) return failStep(124);

  w5Log("WAVE5-ELF-WX OK" as ptr<u8>, 15);
  return 0;
}

// --- 2) vmoHandleCowFault Tests ---
function findSimMapEntry(st: WasmSimHalState, rootPhys: usize, vaPage: usize): usize {
  for (let i: i32 = 0; i < st.maxMaps; i++) {
    let mp: usize = st.mapsPtr + ((i * sizeof(WasmSimMapEntry)) as usize);
    let m: WasmSimMapEntry = changetype<WasmSimMapEntry>(mp);
    if (m.valid != 0 && m.rootPhys == rootPhys && m.vaPage == vaPage) return mp;
  }
  return 0;
}

function testVmoCowFault(slabPtr: usize, pmmPtr: usize, halPtr: usize): i32 {
  let sim: WasmSimHalState = changetype<WasmSimHalState>(changetype<ArchHal>(halPtr).statePtr);
  let vmoPtr: usize = vmoCreate(slabPtr, pmmPtr, PAGE_SIZE, false, false);
  if (vmoPtr == 0) return failStep(201);

  let patBuf: usize = stdAlloc(PAGE_SIZE as i32);
  for (let i: i32 = 0; i < (PAGE_SIZE as i32); i++) {
    store<u8>(patBuf + (i as usize), ((i * 7 + 19) & 0xFF) as u8);
  }
  if (vmoWrite(vmoPtr, 0 as usize, patBuf, PAGE_SIZE as i32) != (PAGE_SIZE as i32)) return failStep(202);

  let origPa: usize = vmoPhysAt(vmoPtr, 0);
  if (origPa == 0) return failStep(203);
  // Simulate second owner sharing origPa so pmmFrameFree inside vmoHandleCowFault keeps origPa alive
  pmmFrameIncRef(pmmPtr, origPa);
  if (pmmFrameRefCount(pmmPtr, origPa) != 2) return failStep(204);

  let rootPhys: usize = halMmCreateRootVal(halPtr);
  if (rootPhys == 0) return failStep(205);
  let va: usize = 0x00A00000 as usize;
  if (halMmMapPage(halPtr, rootPhys, va, origPa, MM_USER | MM_READ | MM_COW) != KERR_OK) {
    return failStep(206);
  }
  if (halMmSwitchRoot(halPtr, rootPhys) != KERR_OK) return failStep(207);

  // Before CoW fault: readable but NOT writable
  if (!halUserValidate(halPtr, va, PAGE_SIZE as i32, false)) return failStep(208);
  if (halUserValidate(halPtr, va, PAGE_SIZE as i32, true)) return failStep(209);

  let mapBeforePtr: usize = findSimMapEntry(sim, rootPhys, va);
  if (mapBeforePtr == 0) return failStep(210);
  if ((changetype<WasmSimMapEntry>(mapBeforePtr).mmFlags & MM_COW) == 0) return failStep(211);

  let tlbBefore: i64 = sim.tlbFlushCount;
  if (vmoHandleCowFault(vmoPtr, pmmPtr, halPtr, rootPhys as PhysAddr, (va + 37) as VirtAddr, 0) != KERR_OK) {
    return failStep(212);
  }

  let newPa: usize = vmoPhysAt(vmoPtr, 0);
  if (newPa == 0 || newPa == origPa) return failStep(213);
  if (halMmTranslate(halPtr, rootPhys, va) != newPa) return failStep(214);
  if (pmmFrameRefCount(pmmPtr, origPa) != 1) return failStep(215);

  // Verify 4KB copy into newPa
  for (let i: i32 = 0; i < (PAGE_SIZE as i32); i++) {
    if (load<u8>(newPa + (i as usize)) != load<u8>(patBuf + (i as usize))) return failStep(216);
  }

  // Verify remapped writable without MM_COW
  if (!halUserValidate(halPtr, va, PAGE_SIZE as i32, true)) return failStep(217);
  let mapAfterPtr: usize = findSimMapEntry(sim, rootPhys, va);
  if (mapAfterPtr == 0) return failStep(218);
  let afterFlags: i32 = changetype<WasmSimMapEntry>(mapAfterPtr).mmFlags;
  if ((afterFlags & MM_WRITE) == 0 || (afterFlags & MM_COW) != 0) return failStep(219);

  // Verify TLB flush count incremented for va
  if (sim.tlbFlushCount != tlbBefore + (1 as i64) || sim.lastFlushVa != va) return failStep(220);

  // Mutate newPa and verify origPa remains untouched
  store<u8>(newPa + (0 as usize), 0xFE as u8);
  store<u8>(newPa + (4095 as usize), 0xEF as u8);
  if (load<u8>(origPa + (0 as usize)) != load<u8>(patBuf + (0 as usize))) return failStep(221);
  if (load<u8>(origPa + (4095 as usize)) != load<u8>(patBuf + (4095 as usize))) return failStep(222);

  // Negative CoW cases
  if (vmoHandleCowFault(vmoPtr, pmmPtr, halPtr, rootPhys as PhysAddr, va as VirtAddr, 1) != KERR_INVAL) {
    return failStep(223);
  }
  if (vmoHandleCowFault(0, pmmPtr, halPtr, rootPhys as PhysAddr, va as VirtAddr, 0) != KERR_INVAL) {
    return failStep(224);
  }

  pmmFrameFree(pmmPtr, origPa);
  vmoDestroy(slabPtr, pmmPtr, vmoPtr);
  w5Log("WAVE5-VMO-COW OK" as ptr<u8>, 16);
  return 0;
}

// --- 3) Hardware IOMMU (Intel VT-d + ARM SMMUv3) Tests ---
function testHardwareIommu(): i32 {
  // 3a) Intel VT-d
  let vtdMem: usize = stdAlloc(vtdRequiredBytes() as i32);
  let vtdMmio: usize = stdAlloc(4096);
  memZero(vtdMmio, 4096);
  // Pre-seed GSTS with SRTP | TE ack bits so GCMD polling returns immediately in simulated MMIO
  volatileStore<u32>(vtdMmio + VTD_REG_GSTS, (VTD_GCMD_SRTP | VTD_GCMD_TE) as u32);

  if (vtdInitAt(vtdMem, vtdMmio) != KERR_OK) return failStep(301);
  let slptRoot: usize = vtdAllocSlptPage(vtdMem);
  if (slptRoot == 0) return failStep(302);

  if (vtdMapDeviceContext(vtdMem, 0, 0x18, 7, slptRoot as u64) != KERR_OK) return failStep(303);
  let vtd: VtdUnit = changetype<VtdUnit>(vtdMem);
  if (volatileLoad<i64>(vtdMmio + VTD_REG_RTADDR) != (vtd.rootTablePtr as i64)) return failStep(304);

  let dmaPa: u64 = 0x12345000 as u64;
  let upperBase: i64 = (0x1000 as i64) << (32 as i64);
  let iovaRw: u64 = (upperBase | (0x40002000 as i64)) as u64;
  let iovaRo: u64 = (upperBase | (0x40005000 as i64)) as u64;
  if (vtdMapSlpt4k(vtdMem, slptRoot, iovaRw, dmaPa, IOMMU_READ | IOMMU_WRITE) != KERR_OK) {
    return failStep(305);
  }
  if (vtdMapSlpt4k(vtdMem, slptRoot, iovaRo, 0x20000000 as u64, IOMMU_READ) != KERR_OK) {
    return failStep(306);
  }

  let outPhys: usize = stdAlloc(8);
  store<u64>(outPhys, 0 as u64);
  if (vtdTranslateSlpt(slptRoot, iovaRw + (0x234 as u64), IOMMU_READ | IOMMU_WRITE, outPhys) != KERR_OK) {
    return failStep(307);
  }
  if (load<u64>(outPhys) != (dmaPa + (0x234 as u64))) return failStep(308);

  // Permission fault: write access on read-only IOVA -> KERR_PERM
  if (vtdTranslateSlpt(slptRoot, iovaRo, IOMMU_WRITE, outPhys) != KERR_PERM) return failStep(309);
  // Unmapped IOVA -> KERR_FAULT
  let iovaUnmapped: u64 = (upperBase | (0x40009000 as i64)) as u64;
  if (vtdTranslateSlpt(slptRoot, iovaUnmapped, IOMMU_READ, outPhys) != KERR_FAULT) {
    return failStep(310);
  }

  if (vtdEnableTranslation(vtdMem) != KERR_OK) return failStep(311);
  if (vtd.enabled != 1) return failStep(312);
  if (((volatileLoad<u32>(vtdMmio + VTD_REG_GCMD) as i64) & (VTD_GCMD_TE as i64)) == (0 as i64)) {
    return failStep(313);
  }

  // 3b) ARM SMMUv3
  let smmuMem: usize = stdAlloc(smmuRequiredBytes(16) as i32);
  let smmuMmio: usize = stdAlloc(4096);
  memZero(smmuMmio, 4096);
  volatileStore<u32>(smmuMmio + SMMU_REG_CR0ACK, 1 as u32);

  if (smmuInitAt(smmuMem, smmuMmio, 16) != KERR_OK) return failStep(314);
  let smmu: SmmuV3Unit = changetype<SmmuV3Unit>(smmuMem);
  if (volatileLoad<i64>(smmuMmio + SMMU_REG_STRTAB_BASE) != (smmu.strtabPtr as i64)) return failStep(315);
  if ((volatileLoad<u32>(smmuMmio + SMMU_REG_STRTAB_BASE_CFG) as i32) != smmu.log2Size) return failStep(316);

  let s2Ttbr: u64 = 0x40401000 as u64;
  if (smmuProgramSte(smmuMem, 3, s2Ttbr, 42) != KERR_OK) return failStep(317);
  let ste3: usize = smmu.strtabPtr + ((3 * 64) as usize);
  if (load<i64>(ste3 + 0) != (0xD as i64)) return failStep(318);
  if ((load<i64>(ste3 + 16) & (0xFFFF as i64)) != (42 as i64)) return failStep(319);
  if (load<i64>(ste3 + 24) != (s2Ttbr as i64)) return failStep(320);

  if (smmuEnable(smmuMem) != KERR_OK) return failStep(321);
  if (smmu.enabled != 1 || (volatileLoad<u32>(smmuMmio + SMMU_REG_CR0) as i32) != 1) return failStep(322);

  w5Log("WAVE5-IOMMU-HW OK" as ptr<u8>, 17);
  return 0;
}

// --- 4) AArch64 & RISC-V32 HAL FaultFixup + PSCI / SBI Tests ---
function testMultiArchExTablePsciSbi(): i32 {
  let exTbl: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exTbl, 8) != KERR_OK) return failStep(401);
  if (exTableAdd(exTbl, 0x00401000 as usize, 0x00401200 as usize, KERR_FAULT) != KERR_OK) return failStep(402);

  // 4a) AArch64 HAL
  let a64Hal: usize = stdAlloc(sizeof(ArchHal));
  let a64St: usize = stdAlloc(sizeof(Arm64HalState));
  let a64Root: usize = alignUpPage(stdAlloc(2 * 4096));
  let a64Pool: usize = alignUpPage(stdAlloc(8 * 4096));
  memZero(a64Hal, sizeof(ArchHal));
  memZero(a64St, sizeof(Arm64HalState));
  memZero(a64Root, 4096);
  if (arm64HalInitAt(a64Hal, a64St, a64Pool, 7, a64Root, 0 as usize, 0 as usize, 0 as usize) == 0) {
    return failStep(403);
  }
  arm64HalSetExTable(a64Hal, exTbl);

  let fixOut: usize = stdAlloc(8);
  store<usize>(fixOut, 0 as usize);
  if (arm64HalFaultFixup(a64Hal, 0x00401000 as usize, 0x00010000 as usize, fixOut) != KERR_OK) {
    return failStep(404);
  }
  if (load<usize>(fixOut) != (0x00401200 as usize)) return failStep(405);
  if (arm64HalFaultFixup(a64Hal, 0x00409999 as usize, 0x00010000 as usize, fixOut) != KERR_FAULT) {
    return failStep(406);
  }
  if (load<usize>(fixOut) != (0 as usize)) return failStep(407);

  if (arm64PsciCpuOnFid() != ARM64_PSCI_CPU_ON_FID) return failStep(408);
  let psciBuf: usize = stdAlloc(sizeof(Arm64PsciArgs));
  if (arm64PsciFormatCpuOn(psciBuf, 1 as i64, 0x40200000 as usize, 0xCAFE as usize) != KERR_OK) {
    return failStep(409);
  }
  let psci: Arm64PsciArgs = changetype<Arm64PsciArgs>(psciBuf);
  if (psci.fid != ARM64_PSCI_CPU_ON_FID || psci.arg0 != (1 as i64) || psci.arg1 != (0x40200000 as i64) || psci.arg2 != (0xCAFE as i64)) {
    return failStep(410);
  }

  // 4b) RISC-V32 HAL
  let rvHal: usize = stdAlloc(sizeof(ArchHal));
  let rvSt: usize = stdAlloc(sizeof(Rv32HalState));
  let rvRoot: usize = alignUpPage(stdAlloc(2 * 4096));
  let rvPool: usize = alignUpPage(stdAlloc(8 * 4096));
  memZero(rvHal, sizeof(ArchHal));
  memZero(rvSt, sizeof(Rv32HalState));
  memZero(rvRoot, 4096);
  if (rv32HalInitAt(rvHal, rvSt, rvPool, 7, rvRoot, 0 as usize, 0 as usize) == 0) {
    return failStep(411);
  }
  rv32HalSetExTable(rvHal, exTbl);

  store<usize>(fixOut, 0 as usize);
  if (rv32HalFaultFixup(rvHal, 0x00401000 as usize, 0x00020000 as usize, fixOut) != KERR_OK) {
    return failStep(412);
  }
  if (load<usize>(fixOut) != (0x00401200 as usize)) return failStep(413);
  if (rv32HalFaultFixup(rvHal, 0x00409999 as usize, 0x00020000 as usize, fixOut) != KERR_FAULT) {
    return failStep(414);
  }
  if (load<usize>(fixOut) != (0 as usize)) return failStep(415);

  if (rv32SbiHsmStartEid() != RV32_SBI_EXT_HSM) return failStep(416);
  let sbiBuf: usize = stdAlloc(sizeof(Rv32SbiArgs));
  if (rv32SbiFormatHartStart(sbiBuf, 1, 0x80200000 as usize, 0xBEEF as usize) != KERR_OK) {
    return failStep(417);
  }
  let sbi: Rv32SbiArgs = changetype<Rv32SbiArgs>(sbiBuf);
  if (
    sbi.eid != RV32_SBI_EXT_HSM ||
    sbi.fid != RV32_SBI_HSM_HART_START_FID ||
    sbi.arg0 != 1 ||
    sbi.arg1 != (0x80200000 as i32) ||
    sbi.arg2 != (0xBEEF as i32)
  ) {
    return failStep(418);
  }

  w5Log("WAVE5-ARCH-EXTABLE-PSCI-SBI OK" as ptr<u8>, 30);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);

  let hal: ArchHal = provideWasmSimHal();
  let halPtr: usize = hal as usize;

  let slabPtr: usize = stdAlloc(slabRequiredBytes());
  let rawSlabBacking: usize = stdAlloc(128 * 1024 + 16);
  let slabBacking: usize = (((rawSlabBacking as i64) + (15 as i64)) & (-16 as i64)) as usize;
  slabInitAt(slabPtr, slabBacking, 128 * 1024);

  let pmmPages: i32 = 64;
  let pmmPtr: usize = stdAlloc(pmmStateRequiredBytes(pmmPages));
  let pmmRam: usize = alignUpPage(stdAlloc((pmmPages + 1) * 4096));
  if (pmmStateInitAt(pmmPtr, pmmRam, pmmPages, halPtr) == 0) return failStep(1);
  if (pmmFreePageCount(pmmPtr) != pmmPages) return failStep(2);

  let rc: i32 = testElfLoader(pmmPtr, halPtr);
  if (rc != 0) return rc;

  rc = testVmoCowFault(slabPtr, pmmPtr, halPtr);
  if (rc != 0) return rc;

  rc = testHardwareIommu();
  if (rc != 0) return rc;

  rc = testMultiArchExTablePsciSbi();
  if (rc != 0) return rc;

  w5Log("MICROKERNEL-WAVE5-OK" as ptr<u8>, 20);
  return 0;
}
