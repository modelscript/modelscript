// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral TrapFrame, FPU/SIMD context management, timer preemption,
// context switching, and syscall trap dispatch.
import {
  KERR_INVAL,
  KERR_OK,
  memCopy,
  memZero,
} from "../core/types";
import {
  ArchHal,
  halCpuId,
  halIrqEoi,
  halMmSwitchRoot,
} from "../arch/hal";
import {
  MicroSched,
  MicroThread,
  microSchedCurrentTid,
  microSchedThreadPtr,
  microSchedTick,
} from "./sched";
import { microSyscallDispatch } from "./syscall";

export const FPU_STATE_BYTES: i32 = 512;
export const FPU_DEFAULT_FCW: i32 = 0x037F;
export const FPU_DEFAULT_MXCSR: i32 = 0x1F80;

export const TRAP_KIND_NONE: i32 = 0;
export const TRAP_KIND_SYSCALL: i32 = 1;
export const TRAP_KIND_IRQ: i32 = 2;
export const TRAP_KIND_TIMER: i32 = 3;
export const TRAP_KIND_FAULT: i32 = 4;

// Architecture-neutral register / trap context.
// `ip` MUST stay at offset 0 so exTableHandlePageFault can patch the resume IP
// without creating a circular dependency between ex_table.ms and trap.ms.
export struct TrapFrame {
  ip: usize;
  sp: usize;
  flags: usize;
  faultAddr: usize;
  ret: i64;
  arg0: usize;
  arg1: usize;
  arg2: usize;
  arg3: usize;
  regs0: i64;
  regs1: i64;
  regs2: i64;
  regs3: i64;
  trapNo: i32;
  errCode: i32;
  savedCpu: i32;
  savedTid: i32;
  kind: i32;
  isUser: i32;
}

export struct FpuContext {
  statePtr: usize;
  size: i32;
  valid: i32;
  dirty: i32;
  ownerTid: i32;
  mxcsr: i32;
  fcw: i32;
}

@no_alloc
function alignUp16Usize(v: usize): usize {
  return (((v as i64) + (15 as i64)) & (-16 as i64)) as usize;
}

@no_alloc
function ensureFpuBuffer(fpu: FpuContext, fpuPtr: usize): usize {
  if (fpu.statePtr == 0) {
    fpu.statePtr = alignUp16Usize(fpuPtr + (sizeof(FpuContext) as usize));
    fpu.size = FPU_STATE_BYTES;
    fpu.mxcsr = FPU_DEFAULT_MXCSR;
    fpu.fcw = FPU_DEFAULT_FCW;
  }
  return fpu.statePtr;
}

@no_alloc
export function trapFrameRequiredBytes(): usize {
  return sizeof(TrapFrame) as usize;
}

@no_alloc
export function fpuContextRequiredBytes(): usize {
  return (sizeof(FpuContext) as usize) + (16 as usize) + (FPU_STATE_BYTES as usize);
}

@no_alloc
export function trapFrameInitAt(memPtr: usize): i32 {
  if (memPtr == 0) return KERR_INVAL;
  memZero(memPtr, sizeof(TrapFrame));
  let tf: TrapFrame = changetype<TrapFrame>(memPtr);
  tf.savedTid = -1;
  return KERR_OK;
}

@no_alloc
export function fpuContextInitAt(memPtr: usize): i32 {
  if (memPtr == 0) return KERR_INVAL;
  let totalBytes: usize = fpuContextRequiredBytes();
  memZero(memPtr, totalBytes as i32);

  let fpu: FpuContext = changetype<FpuContext>(memPtr);
  fpu.statePtr = alignUp16Usize(memPtr + (sizeof(FpuContext) as usize));
  fpu.size = FPU_STATE_BYTES;
  fpu.valid = 0;
  fpu.dirty = 0;
  fpu.ownerTid = -1;
  fpu.mxcsr = FPU_DEFAULT_MXCSR;
  fpu.fcw = FPU_DEFAULT_FCW;
  return KERR_OK;
}

@no_alloc
export function trapBuildUserFrame(
  tfPtr: usize,
  entryIp: usize,
  userSp: usize,
  arg0: usize,
  flags: usize
): void {
  if (tfPtr == 0) return;
  memZero(tfPtr, sizeof(TrapFrame));
  let tf: TrapFrame = changetype<TrapFrame>(tfPtr);
  tf.ip = entryIp;
  tf.sp = userSp;
  tf.flags = flags;
  tf.arg0 = arg0;
  tf.savedTid = -1;
  tf.kind = TRAP_KIND_NONE;
  tf.isUser = 1;
}

@isr_safe
export function trapFrameGetIp(tfPtr: usize): usize {
  if (tfPtr == 0) return 0 as usize;
  return changetype<TrapFrame>(tfPtr).ip;
}

@isr_safe
export function trapFrameSetIp(tfPtr: usize, ip: usize): void {
  if (tfPtr == 0) return;
  changetype<TrapFrame>(tfPtr).ip = ip;
}

@isr_safe
export function trapFrameGetRet(tfPtr: usize): i64 {
  if (tfPtr == 0) return 0 as i64;
  return changetype<TrapFrame>(tfPtr).ret;
}

@isr_safe
export function trapFrameSetRet(tfPtr: usize, val: i64): void {
  if (tfPtr == 0) return;
  changetype<TrapFrame>(tfPtr).ret = val;
}

@no_alloc
export function trapSaveFpu(fpuPtr: usize, srcBuf: usize): i32 {
  if (fpuPtr == 0 || srcBuf == 0) return KERR_INVAL;
  let fpu: FpuContext = changetype<FpuContext>(fpuPtr);
  let statePtr: usize = ensureFpuBuffer(fpu, fpuPtr);
  let copyBytes: i32 = fpu.size > 0 ? fpu.size : FPU_STATE_BYTES;
  memCopy(statePtr, srcBuf, copyBytes);
  fpu.valid = 1;
  fpu.dirty = 0;
  return KERR_OK;
}

@no_alloc
export function trapRestoreFpu(fpuPtr: usize, dstBuf: usize): i32 {
  if (fpuPtr == 0 || dstBuf == 0) return KERR_INVAL;
  let fpu: FpuContext = changetype<FpuContext>(fpuPtr);
  if (fpu.valid == 0 || fpu.statePtr == 0) return KERR_INVAL;
  let copyBytes: i32 = fpu.size > 0 ? fpu.size : FPU_STATE_BYTES;
  memCopy(dstBuf, fpu.statePtr, copyBytes);
  return KERR_OK;
}

@isr_safe
export function trapContextSwitch(
  schedPtr: usize,
  halPtr: usize,
  cpuId: i32,
  curTfPtr: usize,
  nextTfPtr: usize
): i32 {
  if (schedPtr == 0) return KERR_INVAL;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return KERR_INVAL;

  let effHalPtr: usize = halPtr != 0 ? halPtr : st.halPtr;
  let activeTid: i32 = microSchedCurrentTid(schedPtr, cpuId);

  let prevTid: i32 = activeTid;
  if (curTfPtr != 0) {
    let curTf: TrapFrame = changetype<TrapFrame>(curTfPtr);
    if (curTf.savedTid >= 0) prevTid = curTf.savedTid;
  }

  let nextTid: i32 = activeTid;
  if (nextTfPtr != 0) {
    let nextTf: TrapFrame = changetype<TrapFrame>(nextTfPtr);
    if (nextTf.savedTid >= 0) nextTid = nextTf.savedTid;
  }

  let prevAspace: usize = 0 as usize;
  if (prevTid >= 0) {
    let prevThPtr: usize = microSchedThreadPtr(schedPtr, prevTid);
    if (prevThPtr != 0) {
      prevAspace = changetype<MicroThread>(prevThPtr).aspaceRootPhys;
    }
  }

  let nextAspace: usize = 0 as usize;
  if (nextTid >= 0) {
    let nextThPtr: usize = microSchedThreadPtr(schedPtr, nextTid);
    if (nextThPtr != 0) {
      nextAspace = changetype<MicroThread>(nextThPtr).aspaceRootPhys;
    }
  }

  if (effHalPtr != 0 && nextAspace != (0 as usize) && nextAspace != prevAspace) {
    let hal: ArchHal = changetype<ArchHal>(effHalPtr);
    if (hal.mmSwitchRootFn != 0) {
      let swRc: i32 = halMmSwitchRoot(effHalPtr, nextAspace);
      if (swRc != KERR_OK) return swRc;
    }
  }

  if (curTfPtr != 0 && nextTfPtr != 0 && curTfPtr != nextTfPtr) {
    memCopy(curTfPtr, nextTfPtr, sizeof(TrapFrame));
  }
  if (curTfPtr != 0) {
    let outTf: TrapFrame = changetype<TrapFrame>(curTfPtr);
    outTf.savedCpu = cpuId;
    if (nextTid >= 0) outTf.savedTid = nextTid;
  }

  return KERR_OK;
}

@isr_safe
export function trapHandleTimer(
  schedPtr: usize,
  halPtr: usize,
  cpuId: i32,
  vec: i32,
  curTfPtr: usize
): i32 {
  if (schedPtr == 0) return KERR_INVAL;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return KERR_INVAL;

  let effHalPtr: usize = halPtr != 0 ? halPtr : st.halPtr;
  let prevTid: i32 = microSchedCurrentTid(schedPtr, cpuId);
  let prevAspace: usize = 0 as usize;
  if (prevTid >= 0) {
    let prevThPtr: usize = microSchedThreadPtr(schedPtr, prevTid);
    if (prevThPtr != 0) {
      prevAspace = changetype<MicroThread>(prevThPtr).aspaceRootPhys;
    }
  }

  if (curTfPtr != 0) {
    let tf: TrapFrame = changetype<TrapFrame>(curTfPtr);
    tf.trapNo = vec;
    tf.savedCpu = cpuId;
    tf.kind = TRAP_KIND_TIMER;
    if (tf.savedTid < 0 && prevTid >= 0) {
      tf.savedTid = prevTid;
    }
  }

  let nextTid: i32 = microSchedTick(schedPtr, cpuId);
  if (effHalPtr != 0) {
    let hal: ArchHal = changetype<ArchHal>(effHalPtr);
    if (hal.irqEoiFn != 0) {
      halIrqEoi(effHalPtr, vec);
    }
  }

  if (nextTid >= 0) {
    if (st.halPtr == 0 && effHalPtr != 0 && nextTid != prevTid) {
      let nxtThPtr: usize = microSchedThreadPtr(schedPtr, nextTid);
      if (nxtThPtr != 0) {
        let nextAspace: usize = changetype<MicroThread>(nxtThPtr).aspaceRootPhys;
        if (nextAspace != (0 as usize) && nextAspace != prevAspace) {
          let hal: ArchHal = changetype<ArchHal>(effHalPtr);
          if (hal.mmSwitchRootFn != 0) {
            halMmSwitchRoot(effHalPtr, nextAspace);
          }
        }
      }
    }
    if (curTfPtr != 0) {
      let tf: TrapFrame = changetype<TrapFrame>(curTfPtr);
      tf.savedCpu = cpuId;
      tf.savedTid = nextTid;
    }
  }

  return nextTid;
}

export function trapHandleSyscall(
  schedPtr: usize,
  objTblPtr: usize,
  halPtr: usize,
  callerTid: i32,
  tfPtr: usize,
  sysno: i32,
  a0: usize,
  a1: usize,
  a2: usize,
  a3: usize
): i64 {
  if (tfPtr != 0) {
    let tf: TrapFrame = changetype<TrapFrame>(tfPtr);
    tf.kind = TRAP_KIND_SYSCALL;
    tf.savedTid = callerTid;
    tf.arg0 = a0;
    tf.arg1 = a1;
    tf.arg2 = a2;
    tf.arg3 = a3;
    if (halPtr != 0 && changetype<ArchHal>(halPtr).cpuIdFn != 0) {
      tf.savedCpu = halCpuId(halPtr);
    }
  }

  let res: i64 = microSyscallDispatch(
    schedPtr,
    objTblPtr,
    halPtr,
    callerTid,
    sysno as i64,
    a0 as i64,
    a1 as i64,
    a2 as i64,
    a3 as i64
  );

  if (tfPtr != 0) {
    let tf: TrapFrame = changetype<TrapFrame>(tfPtr);
    tf.ret = res;
    tf.errCode = res < (0 as i64) ? (res as i32) : KERR_OK;
  }

  return res;
}
