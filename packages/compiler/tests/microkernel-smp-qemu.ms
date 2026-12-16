// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal x86-64 Multiboot1 2-CPU SMP Kernel Verification (qemu-system-x86_64 -smp 2).
// Exercises:
//   - COM1 serial + PIC masking + GDT/TSS64 + LAPIC MMIO mapping & enable
//   - X86Hal (x86HalInitAt, x86HalSetExTable, x86HalSetSmap, x86SmapBegin/End, x86HalFaultFixup +/-)
//   - 2-CPU MicroSched (microSchedInitAt(..., 2), threads on CPU 0 & CPU 1)
//   - AP 1 SIPI boot via smpBootAp(1, fnAddr(ap1Entry), ap1StackTop) + per-CPU GDT/LAPIC + atomic handshake
//   - Prints SMP-QEMU-2CPU-OK to COM1 and halts cleanly.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_FAULT,
  KERR_OK,
  MM_MMIO,
  MM_READ,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halConsoleWrite,
  halCpuId,
  halMmMapPage,
} from "../std/sys/arch/hal";
import {
  X86HalState,
  x86HalFaultFixup,
  x86HalInitAt,
  x86HalSetExTable,
  x86HalSetSmap,
  x86SmapBegin,
  x86SmapEnd,
} from "../std/sys/arch/x86_64";
import {
  exTableAdd,
  exTableInitAt,
  exTableRequiredBytes,
} from "../std/sys/mm/ex_table";
import {
  microSchedCurrentTid,
  microSchedInitAt,
  microSchedRequiredBytes,
  microSchedTick,
  microThreadSpawn,
} from "../std/sys/micro/sched";
import { serialInit, serialWrite } from "../std/sys/rtos/x86_mmio";
import {
  LAPIC_BASE,
  gdtInstallFull64,
  lapicEnable,
  lapicId,
  smpBootAp,
} from "../std/sys/rtos/x86_smp";

const ORD_ACQ: i32 = 1;
const ORD_REL: i32 = 2;

let gSchedPtr: usize = 0;
let gAp1ReadyPtr: usize = 0;
let gSharedCounterPtr: usize = 0;
let gAp1SeenIdPtr: usize = 0;
let gAp1PickedTidPtr: usize = 0;
let gAp1CurTidPtr: usize = 0;

let gAp1GdtBuf: usize = 0;
let gAp1GdtrBuf: usize = 0;
let gAp1TssBuf: usize = 0;
let gAp1Rsp0: usize = 0;

function failCode(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 83 as u8);  // 'S'
  store<u8>(buf + 1, 77 as u8);  // 'M'
  store<u8>(buf + 2, 80 as u8);  // 'P'
  store<u8>(buf + 3, 45 as u8);  // '-'
  store<u8>(buf + 4, 70 as u8);  // 'F'
  store<u8>(buf + 5, 65 as u8);  // 'A'
  store<u8>(buf + 6, 73 as u8);  // 'I'
  store<u8>(buf + 7, 76 as u8);  // 'L'
  store<u8>(buf + 8, 58 as u8);  // ':'
  store<u8>(buf + 9, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 10, (48 + (code % 10)) as u8);
  store<u8>(buf + 11, 10 as u8);
  serialWrite(buf, 12);
  return code;
}

function ap1Entry(): void {
  // Enable IA32_EFER.NXE (bit 11 = 0x800) so NX-marked PTEs (like LAPIC MMIO) do not fault on AP 1
  wrmsr(0xC0000080 as i32, rdmsr(0xC0000080 as i32) | (0x800 as i64));
  gdtInstallFull64(gAp1GdtBuf, gAp1GdtrBuf, gAp1TssBuf, gAp1Rsp0);
  lapicEnable();

  let id: i32 = lapicId();
  atomicStore<i32>(gAp1SeenIdPtr, id, ORD_REL);

  let picked: i32 = microSchedTick(gSchedPtr, 1);
  let cur: i32 = microSchedCurrentTid(gSchedPtr, 1);
  atomicStore<i32>(gAp1PickedTidPtr, picked, ORD_REL);
  atomicStore<i32>(gAp1CurTidPtr, cur, ORD_REL);

  atomicAdd<i32>(gSharedCounterPtr, 1, ORD_ACQ);
  atomicStore<i32>(gAp1ReadyPtr, 1, ORD_REL);
  ioBarrier();
}

export fn main(): i32 {
  serialInit();

  // Keep legacy 8259 PIC masked since kernel64 runs without an IDT loaded
  outb(0x21, 0xFF as u8);
  outb(0xA1, 0xFF as u8);
  ioBarrier();

  // Enable IA32_EFER.NXE (bit 11 = 0x800) for W^X NX bit (bit 63) in x86MmMapPage
  wrmsr(0xC0000080 as i32, rdmsr(0xC0000080 as i32) | (0x800 as i64));

  stdArenaInit(64);

  let kPml4: usize = readCr3() as usize;
  if (kPml4 == 0) return failCode(1);

  // BSP GDT + TSS64
  let bspGdt: usize = stdAlloc(64);
  let bspGdtr: usize = stdAlloc(16);
  let bspTss: usize = stdAlloc(128);
  let bspRsp0Page: usize = alignUpPage(stdAlloc(8192));
  gdtInstallFull64(bspGdt, bspGdtr, bspTss, bspRsp0Page + 4096);

  // Initialize ArchHal (x86_64) + page table pool and map LAPIC MMIO (0xFEE00000)
  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(X86HalState));
  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));
  memZero(halPtr, sizeof(ArchHal));
  memZero(stateBuf, sizeof(X86HalState));
  if (x86HalInitAt(halPtr, stateBuf, ptPool, 64, kPml4) == 0) return failCode(2);

  let x64St: X86HalState = changetype<X86HalState>(stateBuf);
  x64St.irqEnabled = 0; // kernel64 boots with cli and no 64-bit IDT loaded
  changetype<ArchHal>(halPtr).cpuCount = 2;

  if (halMmMapPage(halPtr, kPml4, LAPIC_BASE, LAPIC_BASE, MM_READ | MM_WRITE | MM_MMIO) != KERR_OK) {
    return failCode(3);
  }

  lapicEnable();
  if (lapicId() != 0 || halCpuId(halPtr) != 0) return failCode(4);

  // ExTable + SMAP + x86HalFaultFixup positive & negative self-test
  let exTblPtr: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exTblPtr, 8) != KERR_OK) return failCode(5);
  if (exTableAdd(exTblPtr, 0x403000 as usize, 0x403100 as usize, KERR_FAULT) != KERR_OK) return failCode(6);
  if (exTableAdd(exTblPtr, 0x401000 as usize, 0x401100 as usize, KERR_FAULT) != KERR_OK) return failCode(7);
  if (exTableAdd(exTblPtr, 0x404000 as usize, 0x404100 as usize, KERR_FAULT) != KERR_OK) return failCode(8);
  if (exTableAdd(exTblPtr, 0x402000 as usize, 0x402100 as usize, KERR_FAULT) != KERR_OK) return failCode(9);

  x86HalSetExTable(halPtr, exTblPtr);
  if (x86HalSetSmap(halPtr, 1) != KERR_OK) return failCode(10);
  if (x86SmapBegin(halPtr) != KERR_OK) return failCode(11);
  if (x64St.smapWindowDepth != 1) return failCode(12);

  let fixupOut: usize = stdAlloc(8);
  store<usize>(fixupOut, 0 as usize);
  if (x86HalFaultFixup(halPtr, 0x401000 as usize, 0x7FFF0000 as usize, fixupOut) != KERR_OK) {
    return failCode(13);
  }
  if (load<usize>(fixupOut) != (0x401100 as usize) || x64St.smapWindowDepth != 0) return failCode(14);
  if (x86HalFaultFixup(halPtr, 0x999999 as usize, 0x7FFF0000 as usize, fixupOut) != KERR_FAULT) {
    return failCode(15);
  }
  if (load<usize>(fixupOut) != (0 as usize)) return failCode(16);

  if (x86SmapBegin(halPtr) != KERR_OK || x86SmapEnd(halPtr) != KERR_OK) return failCode(17);
  if (x64St.smapWindowDepth != 0) return failCode(18);

  // 2-CPU MicroSched setup
  let schedPtr: usize = stdAlloc(microSchedRequiredBytes(16));
  if (microSchedInitAt(schedPtr, halPtr, 16, 2) == 0) return failCode(19);
  gSchedPtr = schedPtr;

  let t0Lo: i32 = microThreadSpawn(schedPtr, 0, 5, kPml4, 0 as usize);
  let t0Hi: i32 = microThreadSpawn(schedPtr, 0, 12, kPml4, 0 as usize);
  let t1Lo: i32 = microThreadSpawn(schedPtr, 1, 4, kPml4, 0 as usize);
  let t1Hi: i32 = microThreadSpawn(schedPtr, 1, 15, kPml4, 0 as usize);
  if (t0Lo < 0 || t0Hi < 0 || t1Lo < 0 || t1Hi < 0) return failCode(20);

  // Shared atomic synchronization state & AP 1 per-CPU descriptors/stack
  gAp1ReadyPtr = stdAlloc(8);
  gSharedCounterPtr = stdAlloc(8);
  gAp1SeenIdPtr = stdAlloc(8);
  gAp1PickedTidPtr = stdAlloc(8);
  gAp1CurTidPtr = stdAlloc(8);
  atomicStore<i32>(gAp1ReadyPtr, 0, ORD_REL);
  atomicStore<i32>(gSharedCounterPtr, 0, ORD_REL);
  atomicStore<i32>(gAp1SeenIdPtr, -1, ORD_REL);
  atomicStore<i32>(gAp1PickedTidPtr, -1, ORD_REL);
  atomicStore<i32>(gAp1CurTidPtr, -1, ORD_REL);

  gAp1GdtBuf = stdAlloc(64);
  gAp1GdtrBuf = stdAlloc(16);
  gAp1TssBuf = stdAlloc(128);
  let ap1Rsp0Page: usize = alignUpPage(stdAlloc(8192));
  gAp1Rsp0 = ap1Rsp0Page + 4096;

  let ap1Stack: usize = alignUpPage(stdAlloc(16384));
  let ap1StackTop: usize = ap1Stack + 8192;
  ioBarrier();

  // Launch AP 1 into 64-bit Long Mode
  smpBootAp(1, fnAddr(ap1Entry), ap1StackTop);

  // BSP ticks CPU 0 and increments shared atomic counter concurrently
  let bspPicked: i32 = microSchedTick(schedPtr, 0);
  if (bspPicked != t0Hi || microSchedCurrentTid(schedPtr, 0) != t0Hi) return failCode(21);
  atomicAdd<i32>(gSharedCounterPtr, 1, ORD_ACQ);

  // Bounded spin waiting for AP 1 handshake
  let ap1Ok: i32 = 0;
  for (let w: i32 = 0; w < 20000000; w++) {
    if (atomicLoad<i32>(gAp1ReadyPtr, ORD_ACQ) != 0) {
      ap1Ok = 1;
      break;
    }
    ioBarrier();
  }
  if (ap1Ok != 1) return failCode(22);

  if (atomicLoad<i32>(gAp1SeenIdPtr, ORD_ACQ) != 1) return failCode(23);
  if (atomicLoad<i32>(gAp1PickedTidPtr, ORD_ACQ) != t1Hi) return failCode(24);
  if (atomicLoad<i32>(gAp1CurTidPtr, ORD_ACQ) != t1Hi) return failCode(25);
  if (atomicLoad<i32>(gSharedCounterPtr, ORD_ACQ) != 2) return failCode(26);

  halConsoleWrite(halPtr, "SMP-QEMU-2CPU-OK\n" as usize, 17);
  return 0;
}
