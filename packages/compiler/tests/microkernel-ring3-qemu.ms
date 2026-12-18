// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 Multiboot1 Kernel Verification: Real Ring-3 ELF64 + SYSCALL -> microSyscallDispatch.
// Boots on qemu-system-x86_64, installs GDT/TSS64 + IDT + SYSCALL MSRs + EFER.NXE,
// builds a minimal ELF64 via elfBuildMinimalElf64, loads W^X pages via elfLoadIntoAddressSpace
// + X86Hal, switches CR3 via x86MmSwitchRoot (halMmSwitchRoot), drops to Ring-3 (CS=0x23, SS=0x1B,
// RFLAGS=0x202) via iretq, executes real Ring-3 syscall -> @syscall_entry -> microSyscallDispatch,
// verifies arguments/CS/notification, prints RING3-QEMU-OK over COM1 (0x3F8), and halts cleanly.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_OK,
  MM_READ,
  MM_USER,
  MM_WRITE,
  PAGE_SIZE,
  PhysAddr,
  alignUpPage,
  memZero,
} from "../std/platform/sys/core/types";
import {
  ArchHal,
  halConsoleWrite,
  halMmCreateRootVal,
  halMmMapPage,
  halMmSwitchRoot,
} from "../std/platform/sys/arch/hal";
import { X86HalState, x86HalInitAt } from "../std/platform/sys/arch/x86_64";
import { pmmFrameAlloc, pmmStateInitAt, pmmStateRequiredBytes } from "../std/platform/sys/mm/pmm";
import { CAP_ALL } from "../std/platform/sys/cap/rights";
import {
  CAP_OBJ_NOTIFICATION,
  capObjAlloc,
  capObjTableInitAt,
  capObjTableRequiredBytes,
} from "../std/platform/sys/cap/objects";
import {
  cdtPoolInitAt,
  cdtPoolRequiredBytes,
  cspaceInitAt,
  cspaceMint,
  cspaceRequiredBytes,
} from "../std/platform/sys/cap/cspace";
import {
  Notification,
  notifInit,
  notifTryPoll,
} from "../std/platform/sys/micro/ipc";
import {
  microSchedInitAt,
  microSchedRequiredBytes,
  microSchedTick,
  microThreadSpawn,
} from "../std/platform/sys/micro/sched";
import {
  MSYS_NOTIF_SIGNAL,
  MSYS_YIELD,
  microSyscallDispatch,
} from "../std/platform/sys/micro/syscall";
import {
  EM_X86_64,
  ElfLoadInfo,
  PF_R,
  PF_X,
  elfBuildMinimalElf64,
  elfLoadIntoAddressSpace,
} from "../std/platform/sys/micro/elf";
import { buildInitialTrapFrame } from "../std/platform/sys/mp/elf_loader";
import { idtLoad, idtSetGate } from "../std/platform/sys/rtos/x86_idt";
import { serialInit, serialWrite } from "../std/platform/sys/rtos/x86_mmio";
import {
  IA32_KERNEL_GS_BASE,
  gdtInstallFull64,
  perCpuInstallGs,
  x86InitSyscallMsrs,
} from "../std/platform/sys/rtos/x86_smp";

const IA32_EFER_MSR: i32 = 0xC0000080 as i32;

let gKernelFrame: usize = 0;
let gUserFrame: usize = 0;

let gSchedPtr: usize = 0;
let gObjTblPtr: usize = 0;
let gHalPtr: usize = 0;
let gCallerTid: i32 = -1;

let gSyscallCount: i32 = 0;
let gGotSysno0: i64 = -1i64;
let gGotA0_0: i64 = -1i64;
let gGotA1_0: i64 = -1i64;
let gGotSysno1: i64 = -1i64;
let gGotA0_1: i64 = -1i64;
let gGotA1_1: i64 = -1i64;
let gGotCs: i64 = 0i64;

function failCode(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 82u8);  // 'R'
  store<u8>(buf + 1, 51u8);  // '3'
  store<u8>(buf + 2, 45u8);  // '-'
  store<u8>(buf + 3, 70u8);  // 'F'
  store<u8>(buf + 4, 65u8);  // 'A'
  store<u8>(buf + 5, 73u8);  // 'I'
  store<u8>(buf + 6, 76u8);  // 'L'
  store<u8>(buf + 7, 58u8);  // ':'
  store<u8>(buf + 8, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 9, (48 + (code % 10)) as u8);
  store<u8>(buf + 10, 10u8);
  serialWrite(buf, 11);
  return code;
}

@interrupt(13)
function gpFaultIsr(errCode: i64): void {
  let _e: i64 = errCode;
  serialWrite("RING3-GP\n" as usize, 9);
  cli();
  hlt();
}

@interrupt(14)
function pfFaultIsr(errCode: i64): void {
  let _e: i64 = errCode;
  serialWrite("RING3-PF\n" as usize, 9);
  cli();
  hlt();
}

@interrupt
function dropToUserIsr(frame: usize): usize {
  gKernelFrame = frame;
  return gUserFrame;
}

@interrupt
function exitUserIsr(frame: usize): usize {
  let _f: usize = frame;
  return gKernelFrame;
}

@syscall_entry
function syscallEntry(sysno: i64, a0: i64, a1: i64, a2: i64, a3: i64): i64 {
  if (gSyscallCount == 0) {
    gGotSysno0 = sysno;
    gGotA0_0 = a0;
    gGotA1_0 = a1;
  } else if (gSyscallCount == 1) {
    gGotSysno1 = sysno;
    gGotA0_1 = a0;
    gGotA1_1 = a1;
    gGotCs = a2;
  }
  gSyscallCount += 1;
  return microSyscallDispatch(gSchedPtr, gObjTblPtr, gHalPtr, gCallerTid, sysno, a0, a1, a2, a3);
}

function writeImm32Le(dst: usize, val: i32): void {
  store<u8>(dst + 0, (val & 0xFF) as u8);
  store<u8>(dst + 1, ((val >> 8) & 0xFF) as u8);
  store<u8>(dst + 2, ((val >> 16) & 0xFF) as u8);
  store<u8>(dst + 3, ((val >> 24) & 0xFF) as u8);
}

function buildRing3Stub(buf: usize, notifCap: i32): i32 {
  let o: usize = 0;
  // 1) mov eax, MSYS_NOTIF_SIGNAL (5); mov edi, notifCap; mov esi, 0x1234; syscall
  store<u8>(buf + o, 0xB8 as u8); o += 1;
  writeImm32Le(buf + o, MSYS_NOTIF_SIGNAL as i32); o += 4;
  store<u8>(buf + o, 0xBF as u8); o += 1;
  writeImm32Le(buf + o, notifCap); o += 4;
  store<u8>(buf + o, 0xBE as u8); o += 1;
  writeImm32Le(buf + o, 0x1234); o += 4;
  store<u8>(buf + o, 0x0F as u8); o += 1;
  store<u8>(buf + o, 0x05 as u8); o += 1;

  // 2) Verify sysretq back to Ring-3 & Ring-3 stack R/W:
  //    push rax; pop rdi; mov eax, MSYS_YIELD (0); mov esi, 0x5678; mov edx, cs; syscall
  store<u8>(buf + o, 0x50 as u8); o += 1; // push rax
  store<u8>(buf + o, 0x5F as u8); o += 1; // pop rdi
  store<u8>(buf + o, 0xB8 as u8); o += 1;
  writeImm32Le(buf + o, MSYS_YIELD as i32); o += 4;
  store<u8>(buf + o, 0xBE as u8); o += 1;
  writeImm32Le(buf + o, 0x5678); o += 4;
  store<u8>(buf + o, 0x8C as u8); o += 1; // mov edx, cs
  store<u8>(buf + o, 0xCA as u8); o += 1;
  store<u8>(buf + o, 0x0F as u8); o += 1;
  store<u8>(buf + o, 0x05 as u8); o += 1;

  // 3) Return cleanly from Ring-3 to Ring-0 via DPL=3 IDT gate 0x22
  store<u8>(buf + o, 0xCD as u8); o += 1;
  store<u8>(buf + o, 0x22 as u8); o += 1;
  store<u8>(buf + o, 0xEB as u8); o += 1;
  store<u8>(buf + o, 0xFE as u8); o += 1;
  return o as i32;
}

export function main(): i32 {
  serialInit();

  // Keep legacy 8259 PIC masked
  outb(0x21, 0xFF as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();

  // Enable IA32_EFER.NXE (bit 11 = 0x800) so W^X NX PTEs do not trigger #PF reserved-bit faults
  wrmsr(IA32_EFER_MSR, rdmsr(IA32_EFER_MSR) | (0x800 as i64));

  stdArenaInit(128);

  let kPml4: usize = readCr3() as usize;
  if (kPml4 == 0) return failCode(1);

  // Full 64-bit GDT + TSS64 (0x18=UserData, 0x20=UserCode, 0x28=TSS64)
  let tssRsp0Page: usize = alignUpPage(stdAlloc(8192));
  let gdtBuf: usize = stdAlloc(64);
  let gdtrBuf: usize = stdAlloc(16);
  let tssBuf: usize = stdAlloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  // IDT with #GP, #PF, dropToUser (0x21, DPL=0), exitUser (0x22, DPL=3)
  let idt: usize = alignUpPage(stdAlloc(8192));
  let idtr: usize = stdAlloc(16);
  memZero(idt, 4096);
  idtSetGate(idt, 13, fnAddr(gpFaultIsr), 0x8E as u8);
  idtSetGate(idt, 14, fnAddr(pfFaultIsr), 0x8E as u8);
  idtSetGate(idt, 0x21, fnAddr(dropToUserIsr), 0x8E as u8);
  idtSetGate(idt, 0x22, fnAddr(exitUserIsr), 0xEE as u8);
  idtLoad(idtr, idt, 4095);

  // SYSCALL/SYSRET MSRs + per-CPU GS kernel stack
  let kSyscallStack: usize = alignUpPage(stdAlloc(8192));
  let cpu0PerCpu: usize = stdAlloc(64);
  store<i64>(cpu0PerCpu + 0, (kSyscallStack + 4096) as i64);
  store<i64>(cpu0PerCpu + 8, 0i64);
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, cpu0PerCpu as i64);
  x86InitSyscallMsrs(fnAddr(syscallEntry));

  // ArchHal (x86_64) + PMM
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(X86HalState));
  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));
  memZero(halPtr, sizeof(ArchHal));
  memZero(stateBuf, sizeof(X86HalState));
  if (x86HalInitAt(halPtr, stateBuf, ptPool, 64, kPml4) == 0) return failCode(2);
  (stateBuf as X86HalState).irqEnabled = 0;
  gHalPtr = halPtr;

  let pmmPages: i32 = 64;
  let pmmPtr: usize = stdAlloc(pmmStateRequiredBytes(pmmPages));
  let pmmRam: usize = alignUpPage(stdAlloc((pmmPages + 1) * 4096));
  if (pmmStateInitAt(pmmPtr, pmmRam, pmmPages, halPtr) == 0) return failCode(3);

  // MicroSched + CapObjectTable + CSpace + Notification
  let schedPtr: usize = stdAlloc(microSchedRequiredBytes(8));
  if (microSchedInitAt(schedPtr, halPtr, 8, 1) == 0) return failCode(4);
  gSchedPtr = schedPtr;

  let objTblPtr: usize = stdAlloc(sizeof(CapObjectTable));
  let objEntries: usize = stdAlloc(capObjTableRequiredBytes(16));
  if (capObjTableInitAt(objTblPtr, objEntries, 16) == 0) return failCode(5);
  gObjTblPtr = objTblPtr;

  let cdtPtr: usize = stdAlloc(sizeof(CdtPool));
  let cdtNodes: usize = stdAlloc(cdtPoolRequiredBytes(16));
  if (cdtPoolInitAt(cdtPtr, cdtNodes, 16) == 0) return failCode(6);

  let csPtr: usize = stdAlloc(sizeof(CSpace));
  let csSlots: usize = stdAlloc(cspaceRequiredBytes(16));
  if (cspaceInitAt(csPtr, csSlots, 16, objTblPtr, cdtPtr) == 0) return failCode(7);

  let notifPtr: usize = stdAlloc(sizeof(Notification));
  notifInit(notifPtr);
  let notifObjId: i32 = capObjAlloc(objTblPtr, CAP_OBJ_NOTIFICATION, notifPtr, 0i64, 0i64);
  if (notifObjId < 0) return failCode(8);
  let notifCap: i32 = cspaceMint(csPtr, CAP_OBJ_NOTIFICATION, notifObjId, CAP_ALL, 0i64);
  if (notifCap < 0) return failCode(9);

  // Create user PML4 via X86Hal
  let userPml4: usize = halMmCreateRootVal(halPtr);
  if (userPml4 == 0) return failCode(10);

  // Build minimal ELF64 payload at 0x40000000 (1GB, PDPT[1]) and load W^X user pages
  let stubBuf: usize = stdAlloc(64);
  let stubLen: i32 = buildRing3Stub(stubBuf, notifCap);

  let elfBuf: usize = stdAlloc(512);
  let userCodeBase: u64 = 0x40000000 as u64;
  let elfLen: i32 = elfBuildMinimalElf64(
    elfBuf,
    512,
    EM_X86_64,
    userCodeBase,
    stubBuf,
    stubLen,
    (PF_R | PF_X) as u32
  );
  if (elfLen <= 0) return failCode(11);

  let loadInfoPtr: usize = stdAlloc(sizeof(ElfLoadInfo));
  memZero(loadInfoPtr, sizeof(ElfLoadInfo));
  if (elfLoadIntoAddressSpace(elfBuf, elfLen, pmmPtr, halPtr, userPml4 as PhysAddr, EM_X86_64, loadInfoPtr) != KERR_OK) {
    return failCode(12);
  }
  let userEntry: usize = (loadInfoPtr as ElfLoadInfo).entryIp;
  if (userEntry == 0) return failCode(13);

  // Map Ring-3 stack page (MM_USER | MM_READ | MM_WRITE, NX=1)
  let userStackPhys: usize = pmmFrameAlloc(pmmPtr);
  if (userStackPhys == 0) return failCode(14);
  let userStackVa: usize = 0x40010000 as usize;
  if (halMmMapPage(halPtr, userPml4, userStackVa, userStackPhys, MM_USER | MM_READ | MM_WRITE) != KERR_OK) {
    return failCode(15);
  }

  // Share kernel's supervisor-only 0..1GB (PDPT[0]) & 3..4GB MMIO/LAPIC (PDPT[3]) maps into userPml4
  // so Ring-0 code/stack/heap/GDT/IDT/LAPIC remain mapped while Ring-3 stays isolated in PDPT[1] (1GB..2GB).
  let pdptK: usize = (volatileLoad<i64>(kPml4) & ~(4095i64)) as usize;
  let pdptU: usize = (volatileLoad<i64>(userPml4) & ~(4095i64)) as usize;
  volatileStore<i64>(pdptU + (0usize), volatileLoad<i64>(pdptK + (0usize)));
  volatileStore<i64>(pdptU + (24usize), volatileLoad<i64>(pdptK + (24usize)));
  ioBarrier();

  // Spawn thread in MicroSched and make it active on CPU 0
  gCallerTid = microThreadSpawn(schedPtr, 0, 10, userPml4, csPtr);
  if (gCallerTid < 0) return failCode(16);
  if (microSchedTick(schedPtr, 0) != gCallerTid) return failCode(17);

  // Prepare Ring-3 iretq TrapFrame (CS=0x23, SS=0x1B, RFLAGS=0x202)
  let userDropStack: usize = alignUpPage(stdAlloc(8192));
  gUserFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, userStackVa + PAGE_SIZE, 1);

  // Switch CR3 to userPml4 and transition to Ring-3 via iretq
  if (halMmSwitchRoot(halPtr, userPml4) != KERR_OK) return failCode(18);
  intTrigger(0x21);
  if (halMmSwitchRoot(halPtr, kPml4) != KERR_OK) return failCode(19);

  // Verify Ring-3 -> @syscall_entry -> microSyscallDispatch & sysretq round-trip
  if (gSyscallCount != 2) return failCode(20);
  if (gGotSysno0 != MSYS_NOTIF_SIGNAL || gGotA0_0 != (notifCap as i64) || gGotA1_0 != (0x1234 as i64)) {
    return failCode(21);
  }
  if (gGotSysno1 != MSYS_YIELD || gGotA0_1 != (KERR_OK as i64) || gGotA1_1 != (0x5678 as i64)) {
    return failCode(22);
  }
  if (gGotCs != (0x23 as i64)) return failCode(23);
  if (notifTryPoll(notifPtr, 0x1234 as i64) != (0x1234 as i64)) return failCode(24);

  halConsoleWrite(halPtr, "RING3-QEMU-OK\n" as usize, 14);
  return 0;
}
