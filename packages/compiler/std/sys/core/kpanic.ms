// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral, zero-allocation Ring-0 Kernel Panic handler.
// Records panic state, logs KLOG_FATAL, flushes KLog to HAL console, and optionally halts CPU.
import {
  memCopy,
  memZero,
} from "./types";
import {
  KLOG_FATAL,
  klogFlushToHal,
  klogWrite,
} from "./klog";
import {
  halConsoleWrite,
  halCpuId,
  halCpuPause,
  halIrqRestore,
  halIrqSave,
  halTimerNowNs,
} from "../arch/hal";

export const KPANIC_MAX_MSG: i32 = 48;

const ORDER_ACQUIRE: i32 = 1;
const ORDER_SEQCST: i32 = 3;

export struct KPanicState {
  triggered: i32;
  code: i32;
  cpuId: i32;
  haltOnPanic: i32;
  timestampNs: i64;
  halPtr: usize;
  klogPtr: usize;
  msgLen: i32;
  _pad0: i32;
  w0: i64;
  w1: i64;
  w2: i64;
  w3: i64;
  w4: i64;
  w5: i64;
}

export fn kpanicRequiredBytes(): i32 {
  return sizeof(KPanicState);
}

export fn kpanicMsgPtr(pPtr: usize): usize {
  if (pPtr == 0) return 0 as usize;
  return pPtr + ((sizeof(KPanicState) - KPANIC_MAX_MSG) as usize);
}

@unsafe
export fn kpanicInitAt(
  pPtr: usize,
  halPtr: usize,
  klogPtr: usize,
  haltOnPanic: i32
): usize {
  if (pPtr == 0) return 0 as usize;
  memZero(pPtr, sizeof(KPanicState));

  let ps: KPanicState = changetype<KPanicState>(pPtr);
  ps.triggered = 0;
  ps.code = 0;
  ps.cpuId = 0;
  ps.haltOnPanic = haltOnPanic;
  ps.timestampNs = 0 as i64;
  ps.halPtr = halPtr;
  ps.klogPtr = klogPtr;
  ps.msgLen = 0;
  return pPtr;
}

@unsafe
export fn kpanicTrigger(
  pPtr: usize,
  code: i32,
  msgPtr: usize,
  msgLen: i32
): i32 {
  if (pPtr == 0) return code;
  let ps: KPanicState = changetype<KPanicState>(pPtr);
  let halPtr: usize = ps.halPtr;

  if (atomicCas<i32>(pPtr, 0, 1, ORDER_SEQCST) != 0) {
    if (ps.haltOnPanic != 0) {
      let _flags: usize = halIrqSave(halPtr);
      while (true) {
        halCpuPause(halPtr);
      }
    }
    return ps.code;
  }

  let savedFlags: usize = halPtr != 0 ? halIrqSave(halPtr) : (0 as usize);

  ps.code = code;
  ps.cpuId = halCpuId(halPtr);
  ps.timestampNs = halTimerNowNs(halPtr);

  let copyLen: i32 = msgLen;
  if (msgPtr == 0 || copyLen < 0) copyLen = 0;
  if (copyLen > KPANIC_MAX_MSG) copyLen = KPANIC_MAX_MSG;
  ps.msgLen = copyLen;
  ps.w0 = 0 as i64;
  ps.w1 = 0 as i64;
  ps.w2 = 0 as i64;
  ps.w3 = 0 as i64;
  ps.w4 = 0 as i64;
  ps.w5 = 0 as i64;

  let msgDst: usize = kpanicMsgPtr(pPtr);
  if (copyLen > 0) {
    memCopy(msgDst, msgPtr, copyLen);
  }

  if (ps.klogPtr != 0) {
    klogWrite(ps.klogPtr, KLOG_FATAL, msgDst, copyLen);
    if (halPtr != 0) {
      klogFlushToHal(ps.klogPtr, halPtr);
    }
  }

  if (halPtr != 0) {
    halConsoleWrite(halPtr, "PANIC: " as usize, 7);
    if (copyLen > 0) {
      halConsoleWrite(halPtr, msgDst, copyLen);
    }
    halConsoleWrite(halPtr, "\n" as usize, 1);
  }

  if (ps.haltOnPanic != 0) {
    let _haltFlags: usize = halIrqSave(halPtr);
    while (true) {
      halCpuPause(halPtr);
    }
  }

  if (halPtr != 0) {
    halIrqRestore(halPtr, savedFlags);
  }
  return code;
}

export fn kpanicTriggered(pPtr: usize): bool {
  if (pPtr == 0) return false;
  return atomicLoad<i32>(pPtr, ORDER_ACQUIRE) != 0;
}

export fn kpanicCode(pPtr: usize): i32 {
  if (pPtr == 0) return 0;
  let ps: KPanicState = changetype<KPanicState>(pPtr);
  return ps.code;
}
