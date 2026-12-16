// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 Multiboot1 Kernel Verification:
//   1. Real Hardware #PF Copy-on-Write (CR0.WP=1 + RO MM_COW mapping -> @interrupt(14) -> vmoHandleCowFault)
//   2. Real Hardware #PF ExTable Fault Fixup (unmapped VA probe -> @interrupt(14) -> x86HalFaultFixup -> iretq to fixupIp)
// Boots on qemu-system-x86_64, prints FAULT-COW-EXTABLE-QEMU-OK over COM1 (0x3F8), and halts cleanly.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import { slabInitAtWithHal, slabRequiredBytes } from "../std/alloc/slab";
import {
  KERR_FAULT,
  KERR_OK,
  MM_COW,
  MM_EXEC,
  MM_READ,
  MM_USER,
  PAGE_SIZE,
  PhysAddr,
  VirtAddr,
  alignDownPage,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halConsoleWrite,
  halMmMapPage,
  halMmSwitchRoot,
  halMmTranslate,
} from "../std/sys/arch/hal";
import {
  X86HalState,
  x86HalFaultFixup,
  x86HalInitAt,
  x86HalSetExTable,
} from "../std/sys/arch/x86_64";
import {
  pmmFrameAllocZeroed,
  pmmStateInitAt,
  pmmStateRequiredBytes,
} from "../std/sys/mm/pmm";
import {
  AddressSpace,
  aspaceCreate,
  aspaceMapVmo,
  vmoCreate,
  vmoHandleCowFault,
  vmoPhysAt,
} from "../std/sys/mm/vmo";
import {
  ExTable,
  exTableAdd,
  exTableInitAt,
  exTableRequiredBytes,
} from "../std/sys/mm/ex_table";
import { idtLoad, idtSetGate } from "../std/sys/rtos/x86_idt";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import { gdtInstallFull64 } from "../std/sys/rtos/x86_smp";

const IA32_EFER_MSR: i32 = 0xC0000080 as i32;
const COW_VA: usize = 0x40000000 as usize;
const PROBE_VA: usize = 0x40020000 as usize;
const UNMAPPED_VA: usize = 0x50000000 as usize;

let gHalPtr: usize = 0;
let gPmmPtr: usize = 0;
let gVmoPtr: usize = 0;
let gUserPml4: usize = 0;
let gOutFixupIpPtr: usize = 0;

let gCowFaultHandled: i32 = 0;
let gCowFaultErrCode: i64 = 0 as i64;
let gCowFaultCr2: usize = 0;

let gExFixupCount: i32 = 0;
let gLastExFaultIp: usize = 0;
let gLastExCr2: usize = 0;
let gUnexpectedPfCount: i32 = 0;

function failCode(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 70 as u8);  // 'F'
  store<u8>(buf + 1, 67 as u8);  // 'C'
  store<u8>(buf + 2, 45 as u8);  // '-'
  store<u8>(buf + 3, 70 as u8);  // 'F'
  store<u8>(buf + 4, 65 as u8);  // 'A'
  store<u8>(buf + 5, 73 as u8);  // 'I'
  store<u8>(buf + 6, 76 as u8);  // 'L'
  store<u8>(buf + 7, 58 as u8);  // ':'
  store<u8>(buf + 8, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 9, (48 + (code % 10)) as u8);
  store<u8>(buf + 10, 10 as u8);
  serialWrite(buf, 11);
  return code;
}

@interrupt(13)
fn gpFaultIsr(errCode: i64): void {
  let _e: i64 = errCode;
  serialWrite("FAULT-GP\n" as usize, 9);
  cli();
  hlt();
}

@interrupt(14)
fn pfFaultIsr(errCode: i64, frame: usize): void {
  let cr2: usize = readCr2() as usize;
  // x86_64 @interrupt(14) stack frame: [rbp+120] = errCode, [rbp+128] = saved RIP
  let savedRip: usize = load<usize>(frame + 128);

  if (alignDownPage(cr2) == COW_VA && ((errCode & (2 as i64)) != (0 as i64))) {
    let rc: i32 = vmoHandleCowFault(
      gVmoPtr,
      gPmmPtr,
      gHalPtr,
      gUserPml4 as PhysAddr,
      cr2 as VirtAddr,
      0
    );
    if (rc == KERR_OK) {
      gCowFaultHandled += 1;
      gCowFaultErrCode = errCode;
      gCowFaultCr2 = cr2;
      return;
    }
  }

  let fxRc: i32 = x86HalFaultFixup(gHalPtr, savedRip, cr2, gOutFixupIpPtr);
  if (fxRc == KERR_OK) {
    let fixupIp: usize = load<usize>(gOutFixupIpPtr);
    if (fixupIp != (0 as usize)) {
      store<usize>(frame + 128, fixupIp);
      gExFixupCount += 1;
      gLastExFaultIp = savedRip;
      gLastExCr2 = cr2;
      return;
    }
  }

  gUnexpectedPfCount += 1;
  serialWrite("FAULT-PF-UNHANDLED\n" as usize, 19);
  cli();
  hlt();
}

function writeProbeAndWpStubs(physPage: usize): void {
  // Offset 0 (faultIp): mov eax, [rdi]; xor eax, eax; ret
  store<u8>(physPage + 0, 0x8B as u8);
  store<u8>(physPage + 1, 0x07 as u8);
  store<u8>(physPage + 2, 0x31 as u8);
  store<u8>(physPage + 3, 0xC0 as u8);
  store<u8>(physPage + 4, 0xC3 as u8);

  // Offset 5 (fixupIp): mov eax, -14 (KERR_FAULT = 0xFFFFFFF2); ret
  store<u8>(physPage + 5, 0xB8 as u8);
  store<u8>(physPage + 6, 0xF2 as u8);
  store<u8>(physPage + 7, 0xFF as u8);
  store<u8>(physPage + 8, 0xFF as u8);
  store<u8>(physPage + 9, 0xFF as u8);
  store<u8>(physPage + 10, 0xC3 as u8);

  // Offset 32 (enableCr0Wp): mov rax, cr0; or rax, 0x10000 (CR0.WP); mov cr0, rax; ret
  store<u8>(physPage + 32, 0x0F as u8);
  store<u8>(physPage + 33, 0x20 as u8);
  store<u8>(physPage + 34, 0xC0 as u8);
  store<u8>(physPage + 35, 0x48 as u8);
  store<u8>(physPage + 36, 0x0D as u8);
  store<u8>(physPage + 37, 0x00 as u8);
  store<u8>(physPage + 38, 0x00 as u8);
  store<u8>(physPage + 39, 0x01 as u8);
  store<u8>(physPage + 40, 0x00 as u8);
  store<u8>(physPage + 41, 0x0F as u8);
  store<u8>(physPage + 42, 0x22 as u8);
  store<u8>(physPage + 43, 0xC0 as u8);
  store<u8>(physPage + 44, 0xC3 as u8);
  ioBarrier();
}

export fn main(): i32 {
  serialInit();

  // Keep legacy 8259 PIC masked
  outb(0x21, 0xFF as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();

  // Enable IA32_EFER.NXE (bit 11 = 0x800) so NX PTEs do not trigger reserved-bit #PF
  wrmsr(IA32_EFER_MSR, rdmsr(IA32_EFER_MSR) | (0x800 as i64));

  stdArenaInit(256);

  let kPml4: usize = readCr3() as usize;
  if (kPml4 == 0) return failCode(1);

  // Install 64-bit GDT + TSS64 and IDT (#GP vector 13, #PF vector 14)
  let tssRsp0Page: usize = alignUpPage(stdAlloc(8192));
  let gdtBuf: usize = stdAlloc(64);
  let gdtrBuf: usize = stdAlloc(16);
  let tssBuf: usize = stdAlloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  let idt: usize = alignUpPage(stdAlloc(8192));
  let idtr: usize = stdAlloc(16);
  memZero(idt, 4096);
  idtSetGate(idt, 13, fnAddr(gpFaultIsr), 0x8E as u8);
  idtSetGate(idt, 14, fnAddr(pfFaultIsr), 0x8E as u8);
  idtLoad(idtr, idt, 4095);

  // Initialize X86Hal, PMM, and SlabAllocator
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(X86HalState));
  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));
  memZero(halPtr, sizeof(ArchHal));
  memZero(stateBuf, sizeof(X86HalState));
  if (x86HalInitAt(halPtr, stateBuf, ptPool, 64, kPml4) == 0) return failCode(2);
  changetype<X86HalState>(stateBuf).irqEnabled = 0;
  gHalPtr = halPtr;

  let pmmPages: i32 = 64;
  let pmmPtr: usize = stdAlloc(pmmStateRequiredBytes(pmmPages));
  let pmmRam: usize = alignUpPage(stdAlloc((pmmPages + 1) * 4096));
  if (pmmStateInitAt(pmmPtr, pmmRam, pmmPages, halPtr) == 0) return failCode(3);
  gPmmPtr = pmmPtr;

  let slabPtr: usize = stdAlloc(slabRequiredBytes());
  let slabBack: usize = stdAlloc(16384);
  if (slabInitAtWithHal(slabPtr, slabBack, 16384, halPtr) == 0) return failCode(4);

  // Test 1 setup: Create VMO filled with 0x41 and map read-only CoW at 0x40000000
  let vmoPtr: usize = vmoCreate(slabPtr, pmmPtr, PAGE_SIZE, false, false);
  if (vmoPtr == 0) return failCode(5);
  gVmoPtr = vmoPtr;

  let origPhys: usize = vmoPhysAt(vmoPtr, 0);
  if (origPhys == 0) return failCode(6);
  for (let i: i32 = 0; i < (PAGE_SIZE as i32); i++) {
    volatileStore<u8>(origPhys + (i as usize), 0x41 as u8);
  }
  ioBarrier();

  let asPtr: usize = aspaceCreate(slabPtr, pmmPtr, halPtr);
  if (asPtr == 0) return failCode(7);
  let userPml4: usize = changetype<AddressSpace>(asPtr).rootPhys;
  if (userPml4 == 0) return failCode(8);
  gUserPml4 = userPml4;

  if (aspaceMapVmo(asPtr, COW_VA, vmoPtr, MM_USER | MM_READ | MM_COW) != KERR_OK) {
    return failCode(9);
  }
  if (halMmTranslate(halPtr, userPml4, COW_VA) != origPhys) return failCode(10);

  // Test 2 setup: Map executable probe/CR0.WP page (W^X: MM_READ | MM_EXEC) & bind ExTable
  let probePhys: usize = pmmFrameAllocZeroed(pmmPtr);
  if (probePhys == 0) return failCode(11);
  writeProbeAndWpStubs(probePhys);
  if (halMmMapPage(halPtr, userPml4, PROBE_VA, probePhys, MM_READ | MM_EXEC) != KERR_OK) {
    return failCode(12);
  }

  gOutFixupIpPtr = stdAlloc(8);
  store<usize>(gOutFixupIpPtr, 0 as usize);
  let exTblPtr: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exTblPtr, 8) != KERR_OK) return failCode(13);
  let faultIp: usize = PROBE_VA;
  let fixupIp: usize = PROBE_VA + (5 as usize);
  if (exTableAdd(exTblPtr, faultIp, fixupIp, KERR_FAULT) != KERR_OK) return failCode(14);
  x86HalSetExTable(halPtr, exTblPtr);

  // Share kernel's 0..1GB (PDPT[0]) and 3..4GB (PDPT[3]) maps into userPml4 so kernel code,
  // stack, heap, GDT, IDT, and COM1 remain mapped while PDPT[1] stays isolated (0x50000000 unmapped).
  let pdptK: usize = (volatileLoad<i64>(kPml4) & ~(4095 as i64)) as usize;
  let pdptU: usize = (volatileLoad<i64>(userPml4) & ~(4095 as i64)) as usize;
  volatileStore<i64>(pdptU + (0 as usize), volatileLoad<i64>(pdptK + (0 as usize)));
  volatileStore<i64>(pdptU + (24 as usize), volatileLoad<i64>(pdptK + (24 as usize)));
  ioBarrier();

  if (halMmSwitchRoot(halPtr, userPml4) != KERR_OK) return failCode(15);

  // Enable CR0.WP (bit 16) so Ring-0 writes to RO CoW pages trigger real hardware #PF
  let cr0Low: i32 = callIndirect1(PROBE_VA + (32 as usize), 0);
  if ((cr0Low & 0x10000) == 0) return failCode(16);

  // Test 1: Read RO CoW page (0x41), then write 0x5A -> real hardware #PF -> vmoHandleCowFault -> retry
  if (volatileLoad<u8>(COW_VA) != (0x41 as u8)) return failCode(17);
  if (gCowFaultHandled != 0) return failCode(18);

  volatileStore<u8>(COW_VA, 0x5A as u8);
  ioBarrier();

  if (gCowFaultHandled != 1) return failCode(19);
  if ((gCowFaultErrCode & (3 as i64)) != (3 as i64)) return failCode(20);
  if (gCowFaultCr2 != COW_VA) return failCode(21);
  if (volatileLoad<u8>(COW_VA) != (0x5A as u8)) return failCode(22);
  if (volatileLoad<u8>(COW_VA + (1 as usize)) != (0x41 as u8)) return failCode(23);
  if (volatileLoad<u8>(origPhys) != (0x41 as u8)) return failCode(24);

  let newPhys: usize = halMmTranslate(halPtr, userPml4, COW_VA);
  if (newPhys == 0 || newPhys == origPhys) return failCode(25);

  // Test 2: Call probe stub on unmapped VA 0x50000000 -> real hardware #PF -> x86HalFaultFixup -> KERR_FAULT
  let probeFailRc: i32 = callIndirect1(PROBE_VA, UNMAPPED_VA);
  if (probeFailRc != KERR_FAULT) return failCode(26);
  if (gExFixupCount != 1) return failCode(27);
  if (gLastExCr2 != UNMAPPED_VA) return failCode(28);
  if (gLastExFaultIp != faultIp) return failCode(29);
  if (changetype<ExTable>(exTblPtr).fixupHits != (1 as i64)) return failCode(30);

  // Sanity check: probe stub on valid mapped COW_VA succeeds without faulting
  let probeOkRc: i32 = callIndirect1(PROBE_VA, COW_VA);
  if (probeOkRc != KERR_OK) return failCode(31);
  if (gExFixupCount != 1 || gUnexpectedPfCount != 0) return failCode(32);

  if (halMmSwitchRoot(halPtr, kPml4) != KERR_OK) return failCode(33);

  halConsoleWrite(halPtr, "FAULT-COW-EXTABLE-QEMU-OK\n" as usize, 26);
  return 0;
}
