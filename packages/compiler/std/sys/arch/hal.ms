// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-Neutral Kernel Hardware Abstraction Layer (ArchHal).
// All target backends (x86_64, aarch64, riscv32, wasm_sim) implement this contract
// via @Provide singletons using callIndirect1(fnPtr, argsPtr) for 100% cross-backend portability.
import {
  KERR_INVAL,
  KERR_NOTSUP,
  KERR_OK,
  mmFlagsValidWx,
} from "../core/types";

export const ARCH_X86_64: i32 = 1;
export const ARCH_AARCH64: i32 = 2;
export const ARCH_RISCV32: i32 = 3;
export const ARCH_WASM_SIM: i32 = 4;

// Packed argument packet passed to all ArchHal indirect callbacks via callIndirect1(fnPtr, argsPtr).
// Using a single pointer-sized argument keeps indirect calls portable across WASM, x86-64, AArch64, and RISC-V32.
export struct HalCallArgs {
  a0: i64;
  a1: i64;
  a2: i64;
  a3: i64;
  ret: i64;
}

export struct ArchHal {
  archId: i32;
  pageSize: i32;
  addrBits: i32;
  cpuCount: i32;
  userVaMin: usize;
  userVaMax: usize;
  statePtr: usize;

  // Memory Management (MMU) callbacks: fn(argsPtr: usize) -> i32
  mmCreateRootFn: usize;    // out: ret = rootPhys
  mmDestroyRootFn: usize;   // a0 = rootPhys
  mmMapPageFn: usize;       // a0 = rootPhys, a1 = va, a2 = pa, a3 = mmFlags -> KERR_*
  mmUnmapPageFn: usize;     // a0 = rootPhys, a1 = va -> KERR_*
  mmTranslateFn: usize;     // a0 = rootPhys, a1 = va; out: ret = pa (0 if unmapped)
  mmSwitchRootFn: usize;    // a0 = rootPhys
  mmTlbFlushPageFn: usize;  // a0 = va
  mmTlbShootdownFn: usize;  // a0 = va, a1 = cpuMask

  // Interrupt, CPU & Timer callbacks: fn(argsPtr: usize) -> i32
  irqSaveFn: usize;         // out: ret = savedFlags
  irqRestoreFn: usize;      // a0 = savedFlags
  irqMaskFn: usize;         // a0 = irqVec
  irqUnmaskFn: usize;       // a0 = irqVec
  irqEoiFn: usize;          // a0 = irqVec
  cpuIdFn: usize;           // out: ret = cpuId
  cpuPauseFn: usize;        // no args
  cpuSendIpiFn: usize;      // a0 = targetCpu, a1 = vector
  timerNowNsFn: usize;      // out: ret = monotonic ns

  // User-space memory boundary validation & fault-safe copy: fn(argsPtr: usize) -> i32
  userValidateFn: usize;    // a0 = userVa, a1 = len, a2 = isWrite -> ret = 1 if valid else 0
  copyFromUserFn: usize;    // a0 = kernelDst, a1 = userSrc, a2 = len -> KERR_*
  copyToUserFn: usize;      // a0 = userDst, a1 = kernelSrc, a2 = len -> KERR_*

  // Console / early debug output: fn(argsPtr: usize) -> i32
  consoleWriteFn: usize;    // a0 = ptr, a1 = len -> bytes written
}

@unsafe
function makeHalArgs(a0: i64, a1: i64, a2: i64, a3: i64, ret: i64): HalCallArgs {
  let pkt: HalCallArgs = HalCallArgs {};
  pkt.a0 = a0;
  pkt.a1 = a1;
  pkt.a2 = a2;
  pkt.a3 = a3;
  pkt.ret = ret;
  return pkt;
}

@unsafe
function callHalNoRet(halPtr: usize, fnPtr: usize, a0: i64, a1: i64, a2: i64, a3: i64): i32 {
  if (halPtr == 0 || fnPtr == 0) return KERR_NOTSUP;
  let pkt: HalCallArgs = makeHalArgs(a0, a1, a2, a3, halPtr as i64);
  return callIndirect1(fnPtr, pkt as usize);
}

export function halMmCreateRoot(halPtr: usize, outRootPtr: ptr<usize>): i32 {
  if (halPtr == 0 || (outRootPtr as usize) == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.mmCreateRootFn == 0) return KERR_NOTSUP;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.mmCreateRootFn, pkt as usize);
  if (rc == KERR_OK) outRootPtr[0] = pkt.ret as usize;
  return rc;
}

export function halMmCreateRootVal(halPtr: usize): usize {
  if (halPtr == 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.mmCreateRootFn == 0) return 0;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.mmCreateRootFn, pkt as usize);
  return rc == KERR_OK ? (pkt.ret as usize) : 0;
}

export function halMmDestroyRoot(halPtr: usize, rootPhys: usize): i32 {
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.mmDestroyRootFn, rootPhys as i64, 0 as i64, 0 as i64, 0 as i64);
}

export function halMmMapPage(halPtr: usize, rootPhys: usize, va: usize, pa: usize, mmFlags: i32): i32 {
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  if (!mmFlagsValidWx(mmFlags)) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.mmMapPageFn, rootPhys as i64, va as i64, pa as i64, mmFlags as i64);
}

export function halMmUnmapPage(halPtr: usize, rootPhys: usize, va: usize): i32 {
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.mmUnmapPageFn, rootPhys as i64, va as i64, 0 as i64, 0 as i64);
}

export function halMmTranslate(halPtr: usize, rootPhys: usize, va: usize): usize {
  if (halPtr == 0 || rootPhys == 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.mmTranslateFn == 0) return 0;
  let pkt: HalCallArgs = makeHalArgs(rootPhys as i64, va as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.mmTranslateFn, pkt as usize);
  if (rc != KERR_OK) return 0;
  return pkt.ret as usize;
}

export function halMmSwitchRoot(halPtr: usize, rootPhys: usize): i32 {
  if (halPtr == 0 || rootPhys == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.mmSwitchRootFn, rootPhys as i64, 0 as i64, 0 as i64, 0 as i64);
}

export function halMmTlbFlushPage(halPtr: usize, va: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  callHalNoRet(halPtr, hal.mmTlbFlushPageFn, va as i64, 0 as i64, 0 as i64, 0 as i64);
}

export function halMmTlbShootdown(halPtr: usize, va: usize, cpuMask: i64): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  callHalNoRet(halPtr, hal.mmTlbShootdownFn, va as i64, cpuMask, 0 as i64, 0 as i64);
}

@isr_safe
export function halIrqSave(halPtr: usize): usize {
  if (halPtr == 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.irqSaveFn == 0) return 0;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  callIndirect1(hal.irqSaveFn, pkt as usize);
  return pkt.ret as usize;
}

@isr_safe
export function halIrqRestore(halPtr: usize, savedFlags: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.irqRestoreFn == 0) return;
  let pkt: HalCallArgs = makeHalArgs(savedFlags as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  callIndirect1(hal.irqRestoreFn, pkt as usize);
}

@isr_safe
export function halIrqMask(halPtr: usize, vec: i32): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.irqMaskFn, vec as i64, 0 as i64, 0 as i64, 0 as i64);
}

@isr_safe
export function halIrqUnmask(halPtr: usize, vec: i32): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.irqUnmaskFn, vec as i64, 0 as i64, 0 as i64, 0 as i64);
}

@isr_safe
export function halIrqEoi(halPtr: usize, vec: i32): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.irqEoiFn, vec as i64, 0 as i64, 0 as i64, 0 as i64);
}

@isr_safe
export function halCpuId(halPtr: usize): i32 {
  if (halPtr == 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.cpuIdFn == 0) return 0;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.cpuIdFn, pkt as usize);
  return rc == KERR_OK ? (pkt.ret as i32) : 0;
}

@isr_safe
export function halCpuPause(halPtr: usize): void {
  if (halPtr == 0) return;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.cpuPauseFn == 0) return;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  callIndirect1(hal.cpuPauseFn, pkt as usize);
}

export function halCpuSendIpi(halPtr: usize, targetCpu: i32, vec: i32): i32 {
  if (halPtr == 0) return KERR_INVAL;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.cpuSendIpiFn, targetCpu as i64, vec as i64, 0 as i64, 0 as i64);
}

export function halTimerNowNs(halPtr: usize): i64 {
  if (halPtr == 0) return 0 as i64;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.timerNowNsFn == 0) return 0 as i64;
  let pkt: HalCallArgs = makeHalArgs(0 as i64, 0 as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.timerNowNsFn, pkt as usize);
  return rc == KERR_OK ? pkt.ret : (0 as i64);
}

export function halUserValidate(halPtr: usize, va: usize, len: i32, isWrite: bool): bool {
  if (halPtr == 0 || va == 0 || len <= 0) return false;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (va < hal.userVaMin || va > hal.userVaMax) return false;
  let end: usize = va + (len as usize);
  if (end < va || end - (1 as usize) > hal.userVaMax) return false;
  if (hal.userValidateFn == 0) return true;
  let pkt: HalCallArgs = makeHalArgs(
    va as i64,
    len as i64,
    isWrite ? (1 as i64) : (0 as i64),
    0 as i64,
    halPtr as i64
  );
  let rc: i32 = callIndirect1(hal.userValidateFn, pkt as usize);
  return rc == KERR_OK && pkt.ret != (0 as i64);
}

export function halCopyFromUser(halPtr: usize, kernelDst: usize, userSrc: usize, len: i32): i32 {
  if (halPtr == 0 || kernelDst == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.copyFromUserFn, kernelDst as i64, userSrc as i64, len as i64, 0 as i64);
}

export function halCopyToUser(halPtr: usize, userDst: usize, kernelSrc: usize, len: i32): i32 {
  if (halPtr == 0 || kernelSrc == 0 || len < 0) return KERR_INVAL;
  if (len == 0) return KERR_OK;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  return callHalNoRet(halPtr, hal.copyToUserFn, userDst as i64, kernelSrc as i64, len as i64, 0 as i64);
}

export function halConsoleWrite(halPtr: usize, ptr: usize, len: i32): i32 {
  if (halPtr == 0 || ptr == 0 || len <= 0) return 0;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.consoleWriteFn == 0) return KERR_NOTSUP;
  let pkt: HalCallArgs = makeHalArgs(ptr as i64, len as i64, 0 as i64, 0 as i64, halPtr as i64);
  let rc: i32 = callIndirect1(hal.consoleWriteFn, pkt as usize);
  return rc >= 0 ? (pkt.ret as i32) : rc;
}
