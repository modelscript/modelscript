// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal RISC-V 32-bit (RV32IMA / Sv32) Live MMU + 2-Hart SMP QEMU Kernel Verification:
//   1. Verifies sizeof(usize) == 4 on RV32 target and initializes Rv32HalState + ExTable
//   2. Verifies Sv32 2-level page table mapping, W^X enforcement, halMmTranslate, rv32HalFaultFixup, and SBI HSM formatting
//   3. Initializes 2-CPU MicroSched, wakes Hart 1 via baremetal.ms 0x800FF000 mailbox with 16KB stack + Hart1Ctx
//   4. Hart 1 ticks CPU 1 scheduler, atomically increments shared counter, and signals readyFlag
//   5. Hart 0 verifies counter == 2, prints RV32-MMU-SMP-OK over NS16550 UART (0x10000000), and halts cleanly.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_FAULT,
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
  MM_EXEC,
  MM_READ,
  MM_USER,
  MM_WRITE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  halConsoleWrite,
  halMmCreateRootVal,
  halMmDestroyRoot,
  halMmMapPage,
  halMmTranslate,
} from "../std/sys/arch/hal";
import {
  RV32_SBI_EXT_HSM,
  RV32_SBI_HSM_HART_START_FID,
  RV32_UART_DEFAULT,
  Rv32HalState,
  Rv32SbiArgs,
  rv32HalFaultFixup,
  rv32HalInitAt,
  rv32HalSetExTable,
  rv32SbiFormatHartStart,
  rv32SbiHsmStartEid,
  rv32SbiHsmStartFid,
} from "../std/sys/arch/riscv32";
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

const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;
const ORDER_SEQ_CST: i32 = 5;

const RV32_MAILBOX_ADDR: usize = 0x800FF000 as usize;

struct Hart1Ctx {
  schedPtr: usize;
  counterPtr: usize;
  readyFlagPtr: usize;
  expectedTid1: i32;
}

function uartPutc(ch: u8): void {
  let spin: i32 = 0;
  while (((volatileLoad<u8>(RV32_UART_DEFAULT + (5 as usize)) as i32) & 0x20) == 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<u8>(RV32_UART_DEFAULT, ch);
  ioBarrier();
}

function uartWriteStr(ptr: usize, len: i32): void {
  for (let i: i32 = 0; i < len; i++) {
    let ch: u8 = load<u8>(((ptr as i32) + i) as usize);
    if (ch == (10 as u8)) uartPutc(13 as u8);
    uartPutc(ch);
  }
}

function failCode(code: i32): i32 {
  uartWriteStr("RV32-FAIL:" as usize, 10);
  uartPutc((48 + ((code / 10) % 10)) as u8);
  uartPutc((48 + (code % 10)) as u8);
  uartPutc(10 as u8);
  return code;
}

export fn hart1Entry(ctxPtr: usize): void {
  if (ctxPtr != (0 as usize)) {
    let ctx: Hart1Ctx = changetype<Hart1Ctx>(ctxPtr);
    let picked1: i32 = microSchedTick(ctx.schedPtr, 1);
    if (picked1 == ctx.expectedTid1 && microSchedCurrentTid(ctx.schedPtr, 1) == ctx.expectedTid1) {
      atomicAdd<i32>(ctx.counterPtr, 1, ORDER_SEQ_CST);
      atomicStore<i32>(ctx.readyFlagPtr, 1, ORDER_RELEASE);
    } else {
      atomicStore<i32>(ctx.readyFlagPtr, -1, ORDER_RELEASE);
    }
  }
  while (true) {
    hlt();
  }
}

export fn main(): i32 {
  stdArenaInit(16);

  if ((sizeof(usize) as i32) != 4) {
    return failCode(1);
  }

  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(Rv32HalState));
  let kRoot: usize = alignUpPage(stdAlloc(2 * 4096));
  let ptPool: usize = alignUpPage(stdAlloc(17 * 4096));
  memZero(halPtr, sizeof(ArchHal));
  memZero(stateBuf, sizeof(Rv32HalState));
  memZero(kRoot, 4096);

  if (rv32HalInitAt(halPtr, stateBuf, ptPool, 16, kRoot, RV32_UART_DEFAULT, 0 as usize) == (0 as usize)) {
    return failCode(2);
  }
  changetype<ArchHal>(halPtr).cpuCount = 2;

  // ExTable initialization & fault fixup verification
  let exMem: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exMem, 8) != KERR_OK) return failCode(3);
  if (exTableAdd(exMem, 0x00401000 as usize, 0x00401200 as usize, KERR_FAULT) != KERR_OK) {
    return failCode(4);
  }
  rv32HalSetExTable(halPtr, exMem);

  // Sv32 2-level page table + W^X enforcement + translation verification
  let userRoot: usize = halMmCreateRootVal(halPtr);
  if (userRoot == (0 as usize)) return failCode(5);

  let testVa: usize = 0x10002000 as usize;
  let testPa: usize = 0x80040000 as usize;
  if (halMmMapPage(halPtr, userRoot, testVa, testPa, MM_USER | MM_READ | MM_WRITE) != KERR_OK) {
    return failCode(6);
  }
  if (halMmTranslate(halPtr, userRoot, testVa + (0x123 as usize)) != (testPa + (0x123 as usize))) {
    return failCode(7);
  }

  let wxRc: i32 = halMmMapPage(
    halPtr,
    userRoot,
    0x10004000 as usize,
    0x80042000 as usize,
    MM_WRITE | MM_EXEC
  );
  if (wxRc == KERR_OK || (wxRc != KERR_PERM && wxRc != KERR_INVAL)) {
    return failCode(8);
  }
  if (halMmDestroyRoot(halPtr, userRoot) != KERR_OK) return failCode(9);

  // rv32HalFaultFixup hit & miss verification
  let fixOut: usize = stdAlloc(sizeof(usize));
  store<usize>(fixOut, 0 as usize);
  if (rv32HalFaultFixup(halPtr, 0x00401000 as usize, 0x00020000 as usize, fixOut) != KERR_OK) {
    return failCode(10);
  }
  if (load<usize>(fixOut) != (0x00401200 as usize)) return failCode(11);
  if (rv32HalFaultFixup(halPtr, 0x00409999 as usize, 0x00020000 as usize, fixOut) != KERR_FAULT) {
    return failCode(12);
  }
  if (load<usize>(fixOut) != (0 as usize)) return failCode(13);

  // SBI HSM Hart Start formatting verification
  if (rv32SbiHsmStartEid() != RV32_SBI_EXT_HSM || rv32SbiHsmStartFid() != RV32_SBI_HSM_HART_START_FID) {
    return failCode(14);
  }
  let sbiBuf: usize = stdAlloc(sizeof(Rv32SbiArgs));
  let h1EntryAddr: usize = fnAddr(hart1Entry);
  if (rv32SbiFormatHartStart(sbiBuf, 1, h1EntryAddr, 0xCAFE as usize) != KERR_OK) {
    return failCode(15);
  }
  let sbi: Rv32SbiArgs = changetype<Rv32SbiArgs>(sbiBuf);
  if (
    sbi.eid != RV32_SBI_EXT_HSM ||
    sbi.fid != RV32_SBI_HSM_HART_START_FID ||
    sbi.arg0 != 1 ||
    sbi.arg1 != (h1EntryAddr as i32) ||
    sbi.arg2 != (0xCAFE as i32)
  ) {
    return failCode(16);
  }

  // 2-CPU MicroSched setup & Hart 0 tick
  let schedMem: usize = stdAlloc(microSchedRequiredBytes(16));
  let schedPtr: usize = microSchedInitAt(schedMem, halPtr, 16, 2);
  if (schedPtr == (0 as usize)) return failCode(17);

  let tid0: i32 = microThreadSpawn(schedPtr, 0, 20, 0 as usize, 0 as usize);
  let tid1: i32 = microThreadSpawn(schedPtr, 1, 20, 0 as usize, 0 as usize);
  if (tid0 < 0 || tid1 < 0) return failCode(18);
  if (microSchedTick(schedPtr, 0) != tid0) return failCode(19);
  if (microSchedCurrentTid(schedPtr, 0) != tid0) return failCode(20);

  // Shared SMP state + Hart 1 stack & context
  let counterPtr: usize = stdAlloc(8);
  let readyFlagPtr: usize = stdAlloc(8);
  atomicStore<i32>(counterPtr, 1, ORDER_SEQ_CST);
  atomicStore<i32>(readyFlagPtr, 0, ORDER_SEQ_CST);

  let ctxPtr: usize = stdAlloc(sizeof(Hart1Ctx));
  let ctx: Hart1Ctx = changetype<Hart1Ctx>(ctxPtr);
  ctx.schedPtr = schedPtr;
  ctx.counterPtr = counterPtr;
  ctx.readyFlagPtr = readyFlagPtr;
  ctx.expectedTid1 = tid1;

  let h1StackRaw: usize = stdAlloc(16384 + 16);
  let h1StackTop: usize = (((h1StackRaw as i32) + 16384) & -16) as usize;

  // Wake Hart 1 via baremetal.ms mailbox at 0x800FF000: [0]=entryPc, [4]=sp, [8]=arg0
  volatileStore<i32>(RV32_MAILBOX_ADDR + (4 as usize), h1StackTop as i32);
  volatileStore<i32>(RV32_MAILBOX_ADDR + (8 as usize), ctxPtr as i32);
  ioBarrier();
  volatileStore<i32>(RV32_MAILBOX_ADDR, h1EntryAddr as i32);
  ioBarrier();

  // Hart 0 waits for Hart 1 completion without calling HAL/bump allocators
  let ready: i32 = 0;
  let spin: i32 = 0;
  while (spin < 20000000) {
    ready = atomicLoad<i32>(readyFlagPtr, ORDER_ACQUIRE);
    if (ready != 0) break;
    spin += 1;
  }
  if (ready != 1) return failCode(21);
  if (atomicLoad<i32>(counterPtr, ORDER_ACQUIRE) != 2) return failCode(22);
  if (microSchedCurrentTid(schedPtr, 1) != tid1) return failCode(23);

  halConsoleWrite(halPtr, "RV32-MMU-SMP-OK\n" as usize, 16);

  while (true) {
    hlt();
  }
  return 0;
}
