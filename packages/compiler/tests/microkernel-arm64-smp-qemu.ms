// SPDX-License-Identifier: AGPL-3.0-or-later
// Bare-metal AArch64 Live QEMU (-M virt -cpu cortex-a57 -smp 2) MMU + PSCI 2-CPU SMP Kernel.
// Exercises:
//   - Arm64HalState (arm64HalInitAt, PL011 UART 0x09000000, ExTable + arm64HalFaultFixup +/-)
//   - 4-level TTBR0 W^X page mapping (halMmCreateRootVal, halMmMapPage, halMmTranslate, halMmSwitchRoot)
//   - 2-CPU MicroSched (microSchedInitAt, microThreadSpawn, microSchedTick on CPU 0 & CPU 1)
//   - Position-independent AArch64 machine-code stubs in RAM:
//     * PSCI HVC caller stub (x0 = Arm64PsciArgs*)
//     * AP1 entry trampoline stub (x0 = Ap1Context*, sets sp & jumps to fnAddr(ap1Entry))
//   - PSCI CPU_ON (0xC4000003) bringing real CPU 1 online, atomic handshake (1 -> 2),
//     printing ARM64-MMU-SMP-OK over PL011 UART and halting cleanly.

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
  halMmMapPage,
  halMmSwitchRoot,
  halMmTranslate,
} from "../std/sys/arch/hal";
import {
  ARM64_PL011_DEFAULT,
  Arm64HalState,
  Arm64PsciArgs,
  arm64HalFaultFixup,
  arm64HalInitAt,
  arm64HalSetExTable,
  arm64PsciCpuOnFid,
  arm64PsciFormatCpuOn,
} from "../std/sys/arch/aarch64";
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

const PSCI_VERSION_FID: i64 = 0x84000000 as i64;
const PSCI_SYSTEM_OFF_FID: i64 = 0x84000008 as i64;

// Uses i64 fields so all offsets are deterministic multiples of 8 (0, 8, 16, ...)
// matching 64-bit AArch64 ldr/str in both ModelScript and machine-code stubs.
struct Ap1Context {
  stackTop: i64;
  ap1FnAddr: i64;
  schedPtr: i64;
  counterPtr: i64;
  readyFlagPtr: i64;
  pickedTidPtr: i64;
  curTidPtr: i64;
  mpidrPtr: i64;
  mpidrStubPtr: i64;
}

function uartPutc(ch: u8): void {
  let spin: i32 = 0;
  while ((volatileLoad<i32>(ARM64_PL011_DEFAULT + (0x18 as usize)) & 0x20) != 0 && spin < 100000) {
    spin += 1;
  }
  volatileStore<i32>(ARM64_PL011_DEFAULT + (0x00 as usize), ch as i32);
  ioBarrier();
}

function uartFlush(): void {
  let spin: i32 = 0;
  while ((volatileLoad<i32>(ARM64_PL011_DEFAULT + (0x18 as usize)) & 0x08) != 0 && spin < 100000) {
    spin += 1;
  }
}

function failCode(code: i32, detail: i32): i32 {
  let buf: usize = stdAlloc(32);
  store<u8>(buf + 0, 65 as u8);   // 'A'
  store<u8>(buf + 1, 82 as u8);   // 'R'
  store<u8>(buf + 2, 77 as u8);   // 'M'
  store<u8>(buf + 3, 54 as u8);   // '6'
  store<u8>(buf + 4, 52 as u8);   // '4'
  store<u8>(buf + 5, 45 as u8);   // '-'
  store<u8>(buf + 6, 70 as u8);   // 'F'
  store<u8>(buf + 7, 65 as u8);   // 'A'
  store<u8>(buf + 8, 73 as u8);   // 'I'
  store<u8>(buf + 9, 76 as u8);   // 'L'
  store<u8>(buf + 10, 58 as u8);  // ':'
  store<u8>(buf + 11, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 12, (48 + (code % 10)) as u8);
  store<u8>(buf + 13, 40 as u8);  // '('
  let v: i32 = detail < 0 ? -detail : detail;
  if (detail < 0) {
    store<u8>(buf + 14, 45 as u8);
  } else {
    store<u8>(buf + 14, 43 as u8);
  }
  store<u8>(buf + 15, (48 + ((v / 10) % 10)) as u8);
  store<u8>(buf + 16, (48 + (v % 10)) as u8);
  store<u8>(buf + 17, 41 as u8);  // ')'
  store<u8>(buf + 18, 13 as u8);
  store<u8>(buf + 19, 10 as u8);
  for (let i: i32 = 0; i < 20; i++) {
    uartPutc(load<u8>(buf + (i as usize)));
  }
  uartFlush();
  return code;
}

function buildPsciStub(useSmc: bool): usize {
  let code: usize = stdAlloc(32);
  // x0 = Arm64PsciArgs* (fid@0, arg0@8, arg1@16, arg2@24)
  store<u32>(code + 0, 0xAA0003E8 as u32);  // mov x8, x0
  store<u32>(code + 4, 0xA9410D02 as u32);  // ldp x2, x3, [x8, #16]
  store<u32>(code + 8, 0xA9400500 as u32);  // ldp x0, x1, [x8, #0]
  if (useSmc) {
    store<u32>(code + 12, 0xD4000003 as u32); // smc #0
  } else {
    store<u32>(code + 12, 0xD4000002 as u32); // hvc #0
  }
  store<u32>(code + 16, 0xD65F03C0 as u32); // ret
  ioBarrier();
  return code;
}

function buildAp1Trampoline(): usize {
  let code: usize = stdAlloc(32);
  // PSCI CPU_ON enters with x0 = contextId (Ap1Context*)
  store<u32>(code + 0, 0xF9400001 as u32);  // ldr x1, [x0, #0] (stackTop)
  store<u32>(code + 4, 0x9100003F as u32);  // mov sp, x1
  store<u32>(code + 8, 0xF9400402 as u32);  // ldr x2, [x0, #8] (ap1FnAddr)
  store<u32>(code + 12, 0xD63F0040 as u32); // blr x2 (x0 = ctxPtr preserved)
  store<u32>(code + 16, 0xD503205F as u32); // wfe
  store<u32>(code + 20, 0x17FFFFFF as u32); // b -4
  ioBarrier();
  return code;
}

function buildMpidrStub(): usize {
  let code: usize = stdAlloc(16);
  store<u32>(code + 0, 0xD53800A0 as u32);  // mrs x0, mpidr_el1
  store<u32>(code + 4, 0xD65F03C0 as u32);  // ret
  ioBarrier();
  return code;
}

function ap1Entry(ctxPtr: usize): void {
  let ctx: Ap1Context = changetype<Ap1Context>(ctxPtr);
  let schedPtr: usize = ctx.schedPtr as usize;
  let counterPtr: usize = ctx.counterPtr as usize;
  let readyFlagPtr: usize = ctx.readyFlagPtr as usize;
  let pickedTidPtr: usize = ctx.pickedTidPtr as usize;
  let curTidPtr: usize = ctx.curTidPtr as usize;
  let mpidrPtr: usize = ctx.mpidrPtr as usize;
  let mpidrStubPtr: usize = ctx.mpidrStubPtr as usize;

  let mpidrRaw: i32 = callIndirect1(mpidrStubPtr, 0 as usize);
  atomicStore<i32>(mpidrPtr, mpidrRaw & 0xFF, ORDER_RELEASE);

  let picked: i32 = microSchedTick(schedPtr, 1);
  let cur: i32 = microSchedCurrentTid(schedPtr, 1);
  atomicStore<i32>(pickedTidPtr, picked, ORDER_RELEASE);
  atomicStore<i32>(curTidPtr, cur, ORDER_RELEASE);

  // Increment shared counter from 1 -> 2
  atomicAdd<i32>(counterPtr, 1, ORDER_ACQUIRE);
  ioBarrier();
  atomicStore<i32>(readyFlagPtr, 1, ORDER_RELEASE);
  ioBarrier();

  while (true) {
    hlt();
  }
}

export fn main(): i32 {
  stdArenaInit(64);

  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  let stateBuf: usize = stdAlloc(sizeof(Arm64HalState));
  let kTtbr0: usize = alignUpPage(stdAlloc(2 * 4096));
  let ptPool: usize = alignUpPage(stdAlloc(65 * 4096));
  memZero(halPtr, sizeof(ArchHal));
  memZero(stateBuf, sizeof(Arm64HalState));
  memZero(kTtbr0, 4096);

  if (arm64HalInitAt(halPtr, stateBuf, ptPool, 64, kTtbr0, ARM64_PL011_DEFAULT, 0 as usize, 0 as usize) == 0) {
    return failCode(1, 0);
  }
  changetype<ArchHal>(halPtr).cpuCount = 2;

  // ExTable setup + arm64HalFaultFixup hit/miss verification
  let exTblPtr: usize = stdAlloc(exTableRequiredBytes(8) as i32);
  if (exTableInitAt(exTblPtr, 8) != KERR_OK) return failCode(2, 0);
  if (exTableAdd(exTblPtr, 0x403000 as usize, 0x403100 as usize, KERR_FAULT) != KERR_OK) return failCode(3, 0);
  if (exTableAdd(exTblPtr, 0x401000 as usize, 0x401100 as usize, KERR_FAULT) != KERR_OK) return failCode(4, 0);
  if (exTableAdd(exTblPtr, 0x404000 as usize, 0x404100 as usize, KERR_FAULT) != KERR_OK) return failCode(5, 0);
  if (exTableAdd(exTblPtr, 0x402000 as usize, 0x402100 as usize, KERR_FAULT) != KERR_OK) return failCode(6, 0);
  arm64HalSetExTable(halPtr, exTblPtr);

  let fixOut: usize = stdAlloc(8);
  store<usize>(fixOut, 0 as usize);
  if (arm64HalFaultFixup(halPtr, 0x401000 as usize, 0x7FFF0000 as usize, fixOut) != KERR_OK) {
    return failCode(7, 0);
  }
  if (load<usize>(fixOut) != (0x401100 as usize)) return failCode(8, 0);
  if (arm64HalFaultFixup(halPtr, 0x999999 as usize, 0x7FFF0000 as usize, fixOut) != KERR_FAULT) {
    return failCode(9, 0);
  }
  if (load<usize>(fixOut) != (0 as usize)) return failCode(10, 0);

  // 4-level TTBR0 W^X page mapping + translation verification
  let userRoot: usize = halMmCreateRootVal(halPtr);
  if (userRoot == 0) return failCode(11, 0);

  let userVa: usize = 0x20000 as usize;
  let userPa: usize = alignUpPage(stdAlloc(2 * 4096));
  if (halMmMapPage(halPtr, userRoot, userVa, userPa, MM_USER | MM_READ | MM_WRITE) != KERR_OK) {
    return failCode(12, 0);
  }
  if (halMmTranslate(halPtr, userRoot, userVa) != userPa) {
    return failCode(13, 0);
  }

  let badWxVa: usize = 0x30000 as usize;
  let wxRc: i32 = halMmMapPage(halPtr, userRoot, badWxVa, userPa, MM_WRITE | MM_EXEC);
  if (wxRc != KERR_PERM && wxRc != KERR_INVAL) {
    return failCode(14, wxRc);
  }
  if (halMmTranslate(halPtr, userRoot, badWxVa) != (0 as usize)) {
    return failCode(15, 0);
  }
  if (halMmSwitchRoot(halPtr, userRoot) != KERR_OK) return failCode(16, 0);
  if (halMmSwitchRoot(halPtr, kTtbr0) != KERR_OK) return failCode(17, 0);

  // 2-CPU MicroSched setup
  let schedPtr: usize = stdAlloc(microSchedRequiredBytes(16));
  if (microSchedInitAt(schedPtr, halPtr, 16, 2) == 0) return failCode(18, 0);

  let tid0: i32 = microThreadSpawn(schedPtr, 0, 12, kTtbr0, 0 as usize);
  let tid1: i32 = microThreadSpawn(schedPtr, 1, 15, kTtbr0, 0 as usize);
  if (tid0 < 0 || tid1 < 0) return failCode(19, 0);

  let picked0: i32 = microSchedTick(schedPtr, 0);
  if (picked0 != tid0 || microSchedCurrentTid(schedPtr, 0) != tid0) {
    return failCode(20, picked0);
  }

  // Shared atomic synchronization state (counter starts at 1; AP1 increments 1 -> 2)
  let counterPtr: usize = stdAlloc(8);
  let readyFlagPtr: usize = stdAlloc(8);
  let pickedTidPtr: usize = stdAlloc(8);
  let curTidPtr: usize = stdAlloc(8);
  let mpidrPtr: usize = stdAlloc(8);
  atomicStore<i32>(counterPtr, 1, ORDER_RELEASE);
  atomicStore<i32>(readyFlagPtr, 0, ORDER_RELEASE);
  atomicStore<i32>(pickedTidPtr, -1, ORDER_RELEASE);
  atomicStore<i32>(curTidPtr, -1, ORDER_RELEASE);
  atomicStore<i32>(mpidrPtr, -1, ORDER_RELEASE);

  // Build executable RAM stubs & AP1 context before PSCI CPU_ON
  let psciHvcStub: usize = buildPsciStub(false);
  let ap1Trampoline: usize = buildAp1Trampoline();
  let mpidrStub: usize = buildMpidrStub();
  let ap1StackBase: usize = alignUpPage(stdAlloc(20480));
  let ap1StackTop: usize = ap1StackBase + (16384 as usize);

  let ctxPtr: usize = stdAlloc(sizeof(Ap1Context));
  memZero(ctxPtr, sizeof(Ap1Context));
  let ctx: Ap1Context = changetype<Ap1Context>(ctxPtr);
  ctx.stackTop = ap1StackTop as i64;
  ctx.ap1FnAddr = fnAddr(ap1Entry) as i64;
  ctx.schedPtr = schedPtr as i64;
  ctx.counterPtr = counterPtr as i64;
  ctx.readyFlagPtr = readyFlagPtr as i64;
  ctx.pickedTidPtr = pickedTidPtr as i64;
  ctx.curTidPtr = curTidPtr as i64;
  ctx.mpidrPtr = mpidrPtr as i64;
  ctx.mpidrStubPtr = mpidrStub as i64;

  let psciArgsPtr: usize = stdAlloc(sizeof(Arm64PsciArgs));
  memZero(psciArgsPtr, sizeof(Arm64PsciArgs));
  let psci: Arm64PsciArgs = changetype<Arm64PsciArgs>(psciArgsPtr);

  // Probe PSCI_VERSION via HVC #0 conduit first
  psci.fid = PSCI_VERSION_FID;
  psci.arg0 = 0 as i64;
  psci.arg1 = 0 as i64;
  psci.arg2 = 0 as i64;
  ioBarrier();
  let psciVer: i32 = callIndirect1(psciHvcStub, psciArgsPtr);
  if (psciVer < 0) return failCode(21, psciVer);

  if ((arm64PsciCpuOnFid() & (0xFFFFFFFF as i64)) != (0xC4000003 as i64)) {
    return failCode(22, 0);
  }
  if (arm64PsciFormatCpuOn(psciArgsPtr, 1 as i64, ap1Trampoline, ctxPtr) != KERR_OK) {
    return failCode(23, 0);
  }
  // Ensure upper 32 bits of SMC64/HVC64 FID are zeroed (ARM SMCCC convention)
  psci.fid = psci.fid & (0xFFFFFFFF as i64);
  ioBarrier();

  let psciRc: i32 = callIndirect1(psciHvcStub, psciArgsPtr);
  if (psciRc != 0) return failCode(24, psciRc);

  // CPU 0 spins only with atomicLoad + ioBarrier (zero heap/HAL mutation during AP1 boot)
  let ap1Ok: i32 = 0;
  for (let w: i32 = 0; w < 20000000; w++) {
    if (atomicLoad<i32>(readyFlagPtr, ORDER_ACQUIRE) == 1) {
      ap1Ok = 1;
      break;
    }
    ioBarrier();
  }
  if (ap1Ok != 1) return failCode(25, 0);

  let seenMpidr: i32 = atomicLoad<i32>(mpidrPtr, ORDER_ACQUIRE);
  if (seenMpidr != 1) return failCode(26, seenMpidr);
  let seenPicked: i32 = atomicLoad<i32>(pickedTidPtr, ORDER_ACQUIRE);
  if (seenPicked != tid1) return failCode(27, seenPicked);
  let seenCur: i32 = atomicLoad<i32>(curTidPtr, ORDER_ACQUIRE);
  if (seenCur != tid1) return failCode(28, seenCur);
  let finalCnt: i32 = atomicLoad<i32>(counterPtr, ORDER_ACQUIRE);
  if (finalCnt != 2) return failCode(29, finalCnt);

  halConsoleWrite(halPtr, "ARM64-MMU-SMP-OK\n" as usize, 17);
  uartFlush();

  // Request clean VM shutdown via PSCI SYSTEM_OFF, fallback to WFI spin
  psci.fid = PSCI_SYSTEM_OFF_FID;
  psci.arg0 = 0 as i64;
  psci.arg1 = 0 as i64;
  psci.arg2 = 0 as i64;
  ioBarrier();
  callIndirect1(psciHvcStub, psciArgsPtr);

  while (true) {
    hlt();
  }
  return 0;
}
