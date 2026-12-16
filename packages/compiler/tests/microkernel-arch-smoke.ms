// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-Neutral Microkernel Boot Smoke Test.
// Exercises KernelConfig + kernelBootFromConfig + CSpace + MicroSched + IoRing
// using only the abstract ArchHal contract, linkable with x86_64, aarch64, riscv32, or wasm_sim HALs.

import { stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_OK,
  KERR_REVOKED,
  MM_READ,
  MM_WRITE,
  PAGE_SIZE,
  alignUpPage,
  memZero,
} from "../std/sys/core/types";
import {
  ArchHal,
  HalCallArgs,
  halConsoleWrite,
} from "../std/sys/arch/hal";
import {
  CAP_ALL,
  CAP_DERIVE,
  CAP_READ,
  CAP_RECV,
  CAP_REVOKE,
  CAP_SEND,
} from "../std/sys/cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  capObjAlloc,
} from "../std/sys/cap/objects";
import {
  CapSlot,
  cspaceDerive,
  cspaceLookup,
  cspaceRevoke,
  cspaceMint,
} from "../std/sys/cap/cspace";
import {
  Endpoint,
  ipcEndpointInit,
} from "../std/sys/micro/ipc";
import {
  microSchedCurrentTid,
  microSchedTick,
  microThreadSpawn,
} from "../std/sys/micro/sched";
import {
  IORING_OP_NOP,
  IoCqe,
  IoSqe,
  ioRingInitAt,
  ioRingPopCqe,
  ioRingProcessBatch,
  ioRingPushSqe,
  ioRingRequiredBytes,
} from "../std/sys/io/io_uring";
import {
  MEM_KIND_RAM,
  kernelConfigAddRegion,
  kernelConfigAddService,
  kernelConfigDefaultBufferAt,
  kernelConfigRequiredBytes,
  validateKernelConfig,
} from "../std/sys/config/config";
import {
  MicroKernel,
  kernelBootFromConfig,
  kernelBootRequiredBytes,
  kernelGetLastBooted,
} from "../std/sys/config/boot";

let gSmokeRootSeq: usize = 0x200000 as usize;
let gSmokeIrqDepth: i32 = 0;

function smokeNullCreateRoot(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  gSmokeRootSeq = gSmokeRootSeq + PAGE_SIZE;
  pkt.ret = gSmokeRootSeq as i64;
  return KERR_OK;
}

function smokeNullOk(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  pkt.ret = 0 as i64;
  return KERR_OK;
}

function smokeNullIrqSave(argsPtr: usize): i32 {
  let pkt: HalCallArgs = changetype<HalCallArgs>(argsPtr);
  let prev: i64 = gSmokeIrqDepth == 0 ? (1 as i64) : (0 as i64);
  gSmokeIrqDepth = gSmokeIrqDepth + 1;
  pkt.ret = prev;
  return KERR_OK;
}

function smokeNullIrqRestore(argsPtr: usize): i32 {
  if (gSmokeIrqDepth > 0) gSmokeIrqDepth = gSmokeIrqDepth - 1;
  return KERR_OK;
}

export fn smokeMicrokernelWithHal(halPtr: usize, ramBase: usize, ramSize: usize): i32 {
  if (halPtr == 0 || ramBase == 0 || ramSize < (65536 as usize)) return 10;

  let cfgBytes: i32 = kernelConfigRequiredBytes(4, 2);
  let cfgMem: usize = stdAlloc(cfgBytes);
  if (cfgMem == 0) return 11;
  let cfgPtr: usize = kernelConfigDefaultBufferAt(cfgMem, 4, 2);
  if (cfgPtr == 0) return 12;

  if (kernelConfigAddRegion(cfgPtr, ramBase, ramSize, MEM_KIND_RAM, MM_READ | MM_WRITE) < 0) {
    return 13;
  }
  if (kernelConfigAddService(cfgPtr, "smoke" as usize, 5, 16, 0, 0 as usize, 0 as usize) < 0) {
    return 14;
  }
  if (validateKernelConfig(cfgPtr) != KERR_OK) return 15;

  let bootNeed: i32 = kernelBootRequiredBytes(cfgPtr);
  if (bootNeed <= 0) return 16;
  let workMem: usize = stdAlloc(bootNeed + 64);
  if (workMem == 0) return 17;

  let bootRc: i32 = kernelBootFromConfig(cfgPtr, halPtr, workMem, bootNeed + 64);
  if (bootRc != KERR_OK) return 18;

  let mkPtr: usize = kernelGetLastBooted();
  if (mkPtr == 0) return 19;
  let mk: MicroKernel = changetype<MicroKernel>(mkPtr);
  if (mk.serviceCount != 1) return 20;

  // CSpace mint + derive + lookup + revoke smoke check
  let epPtr: usize = stdAlloc(sizeof(Endpoint));
  ipcEndpointInit(epPtr);
  let epObjId: i32 = capObjAlloc(mk.objTablePtr, CAP_OBJ_ENDPOINT, epPtr, 0 as i64, 0 as i64);
  if (epObjId < 0) return 21;

  let rootCap: i32 = cspaceMint(mk.kernelCSpacePtr, CAP_OBJ_ENDPOINT, epObjId, CAP_ALL, 42 as i64);
  if (rootCap < 0) return 22;

  let childCap: i32 = cspaceDerive(
    mk.kernelCSpacePtr,
    rootCap,
    mk.kernelCSpacePtr,
    CAP_SEND | CAP_READ,
    0 as i64
  );
  if (childCap < 0) return 23;

  let slotOut: usize = stdAlloc(sizeof(CapSlot));
  if (cspaceLookup(mk.kernelCSpacePtr, childCap, CAP_SEND, slotOut) != KERR_OK) return 24;
  if (cspaceLookup(mk.kernelCSpacePtr, childCap, CAP_RECV, slotOut) == KERR_OK) return 25;

  let revCnt: i32 = cspaceRevoke(mk.kernelCSpacePtr, rootCap);
  if (revCnt != 1) return 26;
  if (cspaceLookup(mk.kernelCSpacePtr, childCap, CAP_SEND, slotOut) != KERR_REVOKED) return 27;

  // MicroSched spawn + tick smoke check
  let tid: i32 = microThreadSpawn(mk.schedPtr, 0, 20, 0 as usize, mk.kernelCSpacePtr);
  if (tid < 0) return 28;
  let picked: i32 = microSchedTick(mk.schedPtr, 0);
  if (picked != tid) return 29;
  if (microSchedCurrentTid(mk.schedPtr, 0) != tid) return 30;

  // IoRing NOP batch + CQE pop smoke check
  let ringMem: usize = stdAlloc(ioRingRequiredBytes(8, 8, 2));
  let ringPtr: usize = ioRingInitAt(ringMem, 8, 8, 2);
  if (ringPtr == 0) return 31;

  let sqePtr: usize = stdAlloc(sizeof(IoSqe));
  memZero(sqePtr, sizeof(IoSqe));
  let sqe: IoSqe = changetype<IoSqe>(sqePtr);
  sqe.opcode = IORING_OP_NOP;
  sqe.userData = 0x1234 as i64;
  if (ioRingPushSqe(ringPtr, sqePtr) != KERR_OK) return 32;

  let done: i32 = ioRingProcessBatch(ringPtr, 0 as usize, 0 as usize, 1000 as i64);
  if (done != 1) return 33;

  let cqePtr: usize = stdAlloc(sizeof(IoCqe));
  if (!ioRingPopCqe(ringPtr, cqePtr)) return 34;
  let cqe: IoCqe = changetype<IoCqe>(cqePtr);
  if (cqe.userData != (0x1234 as i64) || cqe.res != (KERR_OK as i64)) return 35;

  halConsoleWrite(halPtr, "MICROKERNEL-ARCH-SMOKE OK\n" as usize, 26);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(64);

  let halPtr: usize = stdAlloc(sizeof(ArchHal));
  memZero(halPtr, sizeof(ArchHal));
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  hal.archId = 4;
  hal.pageSize = 4096;
  hal.addrBits = 32;
  hal.cpuCount = 1;
  hal.userVaMin = 0x1000 as usize;
  hal.userVaMax = 0x7FFFEFFF as usize;
  hal.mmCreateRootFn = fnAddr(smokeNullCreateRoot);
  hal.mmDestroyRootFn = fnAddr(smokeNullOk);
  hal.mmMapPageFn = fnAddr(smokeNullOk);
  hal.mmUnmapPageFn = fnAddr(smokeNullOk);
  hal.mmSwitchRootFn = fnAddr(smokeNullOk);
  hal.irqSaveFn = fnAddr(smokeNullIrqSave);
  hal.irqRestoreFn = fnAddr(smokeNullIrqRestore);
  hal.cpuIdFn = fnAddr(smokeNullOk);
  hal.cpuPauseFn = fnAddr(smokeNullOk);
  hal.timerNowNsFn = fnAddr(smokeNullOk);
  hal.consoleWriteFn = fnAddr(smokeNullOk);

  let rawRam: usize = stdAlloc(131072 + 4096);
  let ramBase: usize = alignUpPage(rawRam);
  return smokeMicrokernelWithHal(halPtr, ramBase, 131072 as usize);
}
