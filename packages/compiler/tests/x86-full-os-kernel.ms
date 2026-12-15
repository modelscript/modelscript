// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 full OS kernel verification:
//   1. #PF demand paging (vector 14 errCode + readCr2 + PMM + VMM 2MB->4KB split)
//   2. Ring-3 ELF64 PT_LOAD + @syscall_entry (syscall / sysretq) + TSS.RSP0 Ring-3->Ring-0 trap
//   3. -smp 2 AP boot (16-bit SIPI -> 64-bit Long Mode + per-CPU IA32_GS_BASE)
//   4. Hardware LAPIC timer preemption (lapicEnable + lapicTimerInit + sti/cli)
//   5. Live VirtIO-RNG PCI legacy DMA (pciConfigRead/Write + BAR0 + split virtqueue)
import { alloc, arenaInit } from "../stage0/arena";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import { idtLoad, idtSetGate } from "../std/sys/rtos/x86_idt";
import { pmmAllocPage, pmmInit, vmmCloneKernelPml4, vmmMapPage4k, vmmUnmapPage4k } from "../std/sys/mp/vmm";
import { buildInitialTrapFrame, elf64LoadSegments } from "../std/sys/mp/elf_loader";
import {
  gdtInstallFull64,
  IA32_KERNEL_GS_BASE,
  LAPIC_BASE,
  lapicEnable,
  lapicEoi,
  lapicId,
  lapicTimerInit,
  lapicTimerStop,
  perCpuGetGs,
  perCpuInstallGs,
  smpBootAp,
  x86InitSyscallMsrs,
} from "../std/sys/rtos/x86_smp";
import { virtioLegacyRngRead, virtioPciFindSlot, virtioPciReadBar0, VirtqRing } from "../std/sys/drv/virtio";

let gKernelPml4: usize = 0;
let gPfCount: i32 = 0;
let gPfFaultAddr: usize = 0;
let gPfErrCode: i64 = -1;

let gKernelFrame: usize = 0;
let gUserFrame: usize = 0;
let gUserSys1Called: i32 = 0;
let gUserExitVal: i64 = -1;

let gApTls: usize = 0;
let gApReadyPtr: usize = 0;
let gTimerTicksPtr: usize = 0;

@interrupt(14)
fn pfHandler(errCode: i64): void {
  let faultAddr: usize = readCr2() as usize;
  gPfCount += 1;
  gPfFaultAddr = faultAddr;
  gPfErrCode = errCode;
  let pageVa: usize = faultAddr & ~(4095 as usize);
  let phys: usize = pmmAllocPage();
  vmmMapPage4k(gKernelPml4, pageVa, phys, 0x03 as i64);
}

@interrupt(0x20)
fn lapicTimerIsr(): void {
  let cur: i32 = volatileLoad<i32>(gTimerTicksPtr);
  volatileStore<i32>(gTimerTicksPtr, cur + 1);
  ioBarrier();
  lapicEoi();
}

@interrupt
fn dropToUserIsr(frame: usize): usize {
  gKernelFrame = frame;
  return gUserFrame;
}

@interrupt
fn exitUserIsr(frame: usize): usize {
  return gKernelFrame;
}

@syscall_entry
fn syscallHandler(sysno: i64, arg1: i64, arg2: i64, arg3: i64): i64 {
  if (sysno == (1 as i64)) {
    gUserSys1Called = 1;
    return arg1 + (100 as i64);
  }
  if (sysno == (60 as i64)) {
    gUserExitVal = arg1;
    return 0 as i64;
  }
  return -1 as i64;
}

fn apMain(): void {
  perCpuInstallGs(gApTls);
  if (perCpuGetGs() == gApTls && lapicId() == 1) {
    volatileStore<i32>(gApReadyPtr, 1);
    ioBarrier();
  }
}

fn buildRing3Elf64(buf: usize): void {
  for (let i: i32 = 0; i < 256; i++) {
    store<u8>(buf + (i as usize), 0 as u8);
  }
  // ELF64 header
  store<u8>(buf + 0, 0x7F as u8);
  store<u8>(buf + 1, 0x45 as u8); // 'E'
  store<u8>(buf + 2, 0x4C as u8); // 'L'
  store<u8>(buf + 3, 0x46 as u8); // 'F'
  store<u8>(buf + 4, 2 as u8);    // ELFCLASS64
  store<u8>(buf + 5, 1 as u8);    // ELFDATA2LSB
  store<u8>(buf + 6, 1 as u8);    // EV_CURRENT
  store<u8>(buf + 16, 2 as u8);   // ET_EXEC
  store<u8>(buf + 18, 62 as u8);  // EM_X86_64
  store<i32>(buf + 20, 1);        // e_version = 1
  store<i64>(buf + 24, 0x00800000 as i64); // e_entry
  store<i64>(buf + 32, 64 as i64);         // e_phoff
  store<u8>(buf + 52, 64 as u8);           // e_ehsize
  store<u8>(buf + 54, 56 as u8);           // e_phentsize
  store<u8>(buf + 56, 1 as u8);            // e_phnum

  // PT_LOAD program header at offset 64
  let ph: usize = buf + 64;
  store<i32>(ph + 0, 1);                   // PT_LOAD
  store<i32>(ph + 4, 7);                   // PF_R | PF_W | PF_X
  store<i64>(ph + 8, 128 as i64);          // p_offset
  store<i64>(ph + 16, 0x00800000 as i64);  // p_vaddr
  store<i64>(ph + 24, 0x00800000 as i64);  // p_paddr
  store<i64>(ph + 32, 32 as i64);          // p_filesz
  store<i64>(ph + 40, 32 as i64);          // p_memsz
  store<i64>(ph + 48, 4096 as i64);        // p_align

  // Ring-3 payload at offset 128:
  //   mov eax, 1; mov edi, 42; syscall
  //   mov edi, eax; mov eax, 60; syscall
  //   int 0x22
  let c: usize = buf + 128;
  let o: usize = 0;
  store<u8>(c + o, 0xB8 as u8); o += 1;
  store<i32>(c + o, 1); o += 4;
  store<u8>(c + o, 0xBF as u8); o += 1;
  store<i32>(c + o, 42); o += 4;
  store<u8>(c + o, 0x0F as u8); o += 1;
  store<u8>(c + o, 0x05 as u8); o += 1;

  store<u8>(c + o, 0x89 as u8); o += 1;
  store<u8>(c + o, 0xC7 as u8); o += 1;
  store<u8>(c + o, 0xB8 as u8); o += 1;
  store<i32>(c + o, 60); o += 4;
  store<u8>(c + o, 0x0F as u8); o += 1;
  store<u8>(c + o, 0x05 as u8); o += 1;

  store<u8>(c + o, 0xCD as u8); o += 1;
  store<u8>(c + o, 0x22 as u8); o += 1;
}

export fn main(): i32 {
  arenaInit(32);
  serialInit();

  // Mask legacy 8259 PIC IRQs before any sti()
  outb(0x21, 0xFF as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();

  gKernelPml4 = readCr3() as usize;
  pmmInit(0x00400000 as usize, 1024);

  // Map LAPIC MMIO page (0xFEE00000) into kernelPml4 before cloning or using LAPIC
  vmmMapPage4k(gKernelPml4, LAPIC_BASE, LAPIC_BASE, 0x13 as i64);

  // Install full 64-bit GDT + TSS64 (with Ring-3 descriptors & RSP0)
  let tssRsp0Page: usize = pmmAllocPage();
  let gdtBuf: usize = alloc(64);
  let gdtrBuf: usize = alloc(16);
  let tssBuf: usize = alloc(128);
  gdtInstallFull64(gdtBuf, gdtrBuf, tssBuf, tssRsp0Page + 4096);

  // Install IDT (14=#PF, 0x20=LAPIC timer, 0x21=dropToUser, 0x22=exitUser DPL=3)
  let idt: usize = pmmAllocPage();
  let idtr: usize = alloc(16);
  idtSetGate(idt, 14, fnAddr(pfHandler), 0x8E as u8);
  idtSetGate(idt, 0x20, fnAddr(lapicTimerIsr), 0x8E as u8);
  idtSetGate(idt, 0x21, fnAddr(dropToUserIsr), 0x8E as u8);
  idtSetGate(idt, 0x22, fnAddr(exitUserIsr), 0xEE as u8);
  idtLoad(idtr, idt, 4095);

  // 1. #PF Demand Paging test at 0x00900000 (splits 2MB PD[4] and unmaps page)
  let demandVa: usize = 0x00900000 as usize;
  vmmUnmapPage4k(gKernelPml4, demandVa);
  volatileStore<i64>(demandVa, 0x5A5A5A5A as i64);
  if (gPfCount != 1 || gPfFaultAddr != demandVa || gPfErrCode != (2 as i64)) return 1;
  if (volatileLoad<i64>(demandVa) != (0x5A5A5A5A as i64)) return 2;

  // 2. Ring-3 ELF64 PT_LOAD + syscall/sysretq round-trip
  let elfBuf: usize = alloc(256);
  buildRing3Elf64(elfBuf);
  let userPml4: usize = vmmCloneKernelPml4(gKernelPml4);
  let userEntry: usize = elf64LoadSegments(elfBuf, 256, userPml4);
  if (userEntry != (0x00800000 as usize)) return 3;

  let userStackPhys: usize = pmmAllocPage();
  vmmMapPage4k(userPml4, 0x00810000 as usize, userStackPhys, 0x07 as i64);

  let kSyscallStack: usize = pmmAllocPage();
  let cpu0PerCpu: usize = alloc(64);
  store<i64>(cpu0PerCpu + 0, (kSyscallStack + 4096) as i64);
  store<i64>(cpu0PerCpu + 8, 0 as i64);
  perCpuInstallGs(0);
  wrmsr(IA32_KERNEL_GS_BASE, cpu0PerCpu as i64);
  x86InitSyscallMsrs(fnAddr(syscallHandler));

  let userDropStack: usize = pmmAllocPage();
  gUserFrame = buildInitialTrapFrame(userDropStack + 4096, userEntry, 0x00811000 as usize, 1);

  writeCr3(userPml4 as i64);
  intTrigger(0x21);
  writeCr3(gKernelPml4 as i64);

  if (gUserSys1Called != 1 || gUserExitVal != (142 as i64)) return 4;

  // 3. -smp 2 AP Boot + per-CPU IA32_GS_BASE
  gApTls = alloc(64);
  store<i64>(gApTls, 0xBEEF1234 as i64);
  gApReadyPtr = alloc(8);
  volatileStore<i32>(gApReadyPtr, 0);
  ioBarrier();

  lapicEnable();
  let apStack: usize = pmmAllocPage();
  smpBootAp(1, fnAddr(apMain), apStack + 4096);

  let apOk: i32 = 0;
  for (let w: i32 = 0; w < 10000000; w++) {
    if (volatileLoad<i32>(gApReadyPtr) != 0) {
      apOk = 1;
      break;
    }
    ioBarrier();
  }
  if (apOk != 1) return 5;

  // 4. Hardware LAPIC Timer preemption
  gTimerTicksPtr = alloc(8);
  volatileStore<i32>(gTimerTicksPtr, 0);
  lapicTimerInit(0x20, 100000, 1);
  sti();
  let timerOk: i32 = 0;
  for (let tw: i32 = 0; tw < 20000000; tw++) {
    if (volatileLoad<i32>(gTimerTicksPtr) >= 3) {
      timerOk = 1;
      break;
    }
    ioBarrier();
  }
  cli();
  lapicTimerStop();
  if (timerOk != 1) return 6;

  // 5. Live VirtIO-RNG PCI legacy DMA
  let vSlot: i32 = virtioPciFindSlot();
  if (vSlot < 0) return 7;
  let ioBase: i32 = virtioPciReadBar0(vSlot);
  if (ioBase <= 0) return 8;
  let rawQ: usize = alloc(16384);
  let queueMem4k: usize = (rawQ + (4095 as usize)) & ~(4095 as usize);
  let ringPtr: usize = alloc(sizeof(VirtqRing));
  let rngBuf: usize = alloc(64);
  for (let zi: i32 = 0; zi < 16; zi++) {
    store<u8>(rngBuf + (zi as usize), 0 as u8);
  }
  let rngLen: i32 = virtioLegacyRngRead(ioBase, ringPtr, queueMem4k, rngBuf, 16);
  if (rngLen != 16) return 9;
  let anyNonZero: i32 = 0;
  for (let ri: i32 = 0; ri < 16; ri++) {
    if (load<u8>(rngBuf + (ri as usize)) != (0 as u8)) anyNonZero = 1;
  }
  if (anyNonZero == 0) return 10;

  serialWrite("MSX-X64-FULL-OS OK\n" as usize, 19);
  return 0;
}
