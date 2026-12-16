// SPDX-License-Identifier: AGPL-3.0-or-later
// Capability-gated microkernel syscall dispatcher.
// Validates caller CSpace capability handles, object kinds, and rights before every Ring-0 action.
import {
  KERR_BADCAP,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSYS,
  KERR_OK,
  KERR_PERM,
  MM_EXEC,
  MM_READ,
  MM_WRITE,
  isPageAligned,
  mmFlagsValidWx,
} from "../core/types";
import {
  ArchHal,
  halCpuId,
  halMmMapPage,
  halMmUnmapPage,
  halUserValidate,
} from "../arch/hal";
import {
  CAP_DERIVE,
  CAP_EXEC,
  CAP_GRANT,
  CAP_IRQ_ACK,
  CAP_MAP,
  CAP_READ,
  CAP_RECV,
  CAP_REVOKE,
  CAP_SEND,
  CAP_WAIT,
  CAP_WRITE,
} from "../cap/rights";
import {
  CAP_OBJ_ASPACE,
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_IRQ,
  CAP_OBJ_MMIO,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_THREAD,
  CAP_OBJ_VMO,
  capObjGet,
} from "../cap/objects";
import {
  CapSlot,
  cspaceDerive,
  cspaceLastErr,
  cspaceRevoke,
  cspaceSlotPtr,
} from "../cap/cspace";
import {
  MicroThread,
  TH_EXITED,
  TH_UNUSED,
  microSchedThreadPtr,
  microSchedYield,
} from "./sched";
import {
  IpcMessage,
  ipcCall,
  ipcRecv,
  ipcReply,
  ipcSend,
  irqObjectAck,
  notifSignal,
  notifWait,
} from "./ipc";

export const MSYS_YIELD: i64 = 0;
export const MSYS_IPC_SEND: i64 = 1;
export const MSYS_IPC_RECV: i64 = 2;
export const MSYS_IPC_CALL: i64 = 3;
export const MSYS_IPC_REPLY: i64 = 4;
export const MSYS_NOTIF_SIGNAL: i64 = 5;
export const MSYS_NOTIF_WAIT: i64 = 6;
export const MSYS_CAP_DERIVE: i64 = 7;
export const MSYS_CAP_REVOKE: i64 = 8;
export const MSYS_IRQ_ACK: i64 = 9;
export const MSYS_VMO_MAP: i64 = 10;
export const MSYS_VMO_UNMAP: i64 = 11;
export const MSYS_IORING_SUBMIT: i64 = 12;

function capLookupError(csPtr: usize): i64 {
  if (csPtr == 0) return KERR_BADCAP as i64;
  let err: i32 = cspaceLastErr(csPtr);
  return (err < 0 ? err : KERR_BADCAP) as i64;
}

function validateUserPtr(halPtr: usize, ptrVal: usize, byteLen: i32, isWrite: bool): bool {
  if (ptrVal == 0) return false;
  if (halPtr == 0) return true;
  let hal: ArchHal = changetype<ArchHal>(halPtr);
  if (hal.userVaMax == 0) return true;
  return halUserValidate(halPtr, ptrVal, byteLen, isWrite);
}

function resolveObj(objTblPtr: usize, objId: i32, expectedKind: i32): usize {
  if (objTblPtr == 0) return 0;
  return capObjGet(objTblPtr, objId, expectedKind);
}

export function microSyscallDispatch(
  schedPtr: usize,
  objTblPtr: usize,
  halPtr: usize,
  callerTid: i32,
  sysno: i64,
  a0: i64,
  a1: i64,
  a2: i64,
  a3: i64
): i64 {
  if (schedPtr == 0) return KERR_INVAL as i64;
  let callerPtr: usize = microSchedThreadPtr(schedPtr, callerTid);
  if (callerPtr == 0) return KERR_INVAL as i64;
  let caller: MicroThread = changetype<MicroThread>(callerPtr);
  if (caller.state == TH_UNUSED || caller.state == TH_EXITED) return KERR_INVAL as i64;

  if (sysno == MSYS_YIELD) {
    let cpuId: i32 = caller.cpuId;
    if (halPtr != 0 && changetype<ArchHal>(halPtr).cpuIdFn != 0) {
      cpuId = halCpuId(halPtr);
    }
    return microSchedYield(schedPtr, cpuId) as i64;
  }

  let csPtr: usize = caller.cspacePtr;
  if (csPtr == 0) return KERR_BADCAP as i64;

  if (sysno == MSYS_IPC_SEND) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_SEND);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP as i64;
    let epPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_ENDPOINT);
    if (epPtr == 0) return KERR_NOENT as i64;
    let msgPtr: usize = a1 as usize;
    if (msgPtr != 0 && !validateUserPtr(halPtr, msgPtr, sizeof(IpcMessage), false)) {
      return KERR_FAULT as i64;
    }
    return ipcSend(schedPtr, epPtr, callerTid, msgPtr, slot.badge) as i64;
  }

  if (sysno == MSYS_IPC_RECV) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_RECV);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP as i64;
    let epPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_ENDPOINT);
    if (epPtr == 0) return KERR_NOENT as i64;
    let outMsgPtr: usize = a1 as usize;
    if (outMsgPtr != 0 && !validateUserPtr(halPtr, outMsgPtr, sizeof(IpcMessage), true)) {
      return KERR_FAULT as i64;
    }
    return ipcRecv(schedPtr, epPtr, callerTid, outMsgPtr) as i64;
  }

  if (sysno == MSYS_IPC_CALL) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_SEND);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP as i64;
    let epPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_ENDPOINT);
    if (epPtr == 0) return KERR_NOENT as i64;
    let msgPtr: usize = a1 as usize;
    let replyPtr: usize = a2 as usize;
    if (msgPtr != 0 && !validateUserPtr(halPtr, msgPtr, sizeof(IpcMessage), false)) {
      return KERR_FAULT as i64;
    }
    if (replyPtr != 0 && !validateUserPtr(halPtr, replyPtr, sizeof(IpcMessage), true)) {
      return KERR_FAULT as i64;
    }
    return ipcCall(schedPtr, epPtr, callerTid, msgPtr, replyPtr, slot.badge) as i64;
  }

  if (sysno == MSYS_IPC_REPLY) {
    // a0 = server endpoint cap (requires CAP_RECV), a1 = target caller tid, a2 = replyMsgPtr
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_RECV);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP as i64;
    let epPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_ENDPOINT);
    if (epPtr == 0) return KERR_NOENT as i64;
    let targetTid: i32 = a1 as i32;
    let targetPtr: usize = microSchedThreadPtr(schedPtr, targetTid);
    if (targetPtr == 0) return KERR_INVAL as i64;
    let target: MicroThread = changetype<MicroThread>(targetPtr);
    if (target.replyEpPtr != 0 && target.replyEpPtr != epPtr) return KERR_PERM as i64;
    let replyMsgPtr: usize = a2 as usize;
    if (replyMsgPtr != 0 && !validateUserPtr(halPtr, replyMsgPtr, sizeof(IpcMessage), false)) {
      return KERR_FAULT as i64;
    }
    return ipcReply(schedPtr, targetTid, replyMsgPtr) as i64;
  }

  if (sysno == MSYS_NOTIF_SIGNAL) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_SEND);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_NOTIFICATION) return KERR_BADCAP as i64;
    let nPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_NOTIFICATION);
    if (nPtr == 0) return KERR_NOENT as i64;
    return notifSignal(schedPtr, nPtr, a1) as i64;
  }

  if (sysno == MSYS_NOTIF_WAIT) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_WAIT);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_NOTIFICATION) return KERR_BADCAP as i64;
    let nPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_NOTIFICATION);
    if (nPtr == 0) return KERR_NOENT as i64;
    let outPtr: usize = a2 as usize;
    if (outPtr != 0 && !validateUserPtr(halPtr, outPtr, 8, true)) {
      return KERR_FAULT as i64;
    }
    return notifWait(schedPtr, nPtr, callerTid, a1, outPtr as ptr<i64>) as i64;
  }

  if (sysno == MSYS_CAP_DERIVE) {
    // a0 = srcHandle, a1 = dstThreadCapHandle (< 0 for self), a2 = maskRights, a3 = newBadge
    let srcHandle: i32 = a0 as i32;
    let srcSlotPtr: usize = cspaceSlotPtr(csPtr, srcHandle, CAP_DERIVE);
    if (srcSlotPtr == 0) return capLookupError(csPtr);

    let dstCsPtr: usize = csPtr;
    let dstThreadCap: i32 = a1 as i32;
    if (dstThreadCap >= 0) {
      let thCapSlotPtr: usize = cspaceSlotPtr(csPtr, dstThreadCap, CAP_GRANT);
      if (thCapSlotPtr == 0) return capLookupError(csPtr);
      let thCapSlot: CapSlot = changetype<CapSlot>(thCapSlotPtr);
      if (thCapSlot.objKind != CAP_OBJ_THREAD) return KERR_BADCAP as i64;
      let dstThreadPtr: usize = resolveObj(objTblPtr, thCapSlot.objId, CAP_OBJ_THREAD);
      if (dstThreadPtr == 0) return KERR_NOENT as i64;
      dstCsPtr = changetype<MicroThread>(dstThreadPtr).cspacePtr;
      if (dstCsPtr == 0) return KERR_BADCAP as i64;
    }
    return cspaceDerive(csPtr, srcHandle, dstCsPtr, a2 as i32, a3) as i64;
  }

  if (sysno == MSYS_CAP_REVOKE) {
    let handle: i32 = a0 as i32;
    let slotPtr: usize = cspaceSlotPtr(csPtr, handle, CAP_REVOKE);
    if (slotPtr == 0) return capLookupError(csPtr);
    return cspaceRevoke(csPtr, handle) as i64;
  }

  if (sysno == MSYS_IRQ_ACK) {
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_IRQ_ACK);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_IRQ) return KERR_BADCAP as i64;
    let irqPtr: usize = resolveObj(objTblPtr, slot.objId, CAP_OBJ_IRQ);
    if (irqPtr == 0) return KERR_NOENT as i64;
    return irqObjectAck(irqPtr, halPtr) as i64;
  }

  if (sysno == MSYS_VMO_MAP) {
    // a0 = VMO/MMIO cap handle, a1 = va, a2 = pa, a3 = mmFlags
    let mmFlags: i32 = a3 as i32;
    if (!mmFlagsValidWx(mmFlags)) return KERR_INVAL as i64;
    let va: usize = a1 as usize;
    let pa: usize = a2 as usize;
    if (!isPageAligned(va) || !isPageAligned(pa)) return KERR_INVAL as i64;

    let reqRights: i32 = CAP_MAP;
    if ((mmFlags & MM_READ) != 0) reqRights = reqRights | CAP_READ;
    if ((mmFlags & MM_WRITE) != 0) reqRights = reqRights | CAP_WRITE;
    if ((mmFlags & MM_EXEC) != 0) reqRights = reqRights | CAP_EXEC;

    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, reqRights);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_VMO && slot.objKind != CAP_OBJ_MMIO) return KERR_BADCAP as i64;
    if (resolveObj(objTblPtr, slot.objId, slot.objKind) == 0) return KERR_NOENT as i64;
    if (caller.aspaceRootPhys == 0) return KERR_INVAL as i64;
    return halMmMapPage(halPtr, caller.aspaceRootPhys, va, pa, mmFlags) as i64;
  }

  if (sysno == MSYS_VMO_UNMAP) {
    // a0 = VMO/MMIO/ASpace cap handle, a1 = va
    let va: usize = a1 as usize;
    if (!isPageAligned(va)) return KERR_INVAL as i64;
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_MAP);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (
      slot.objKind != CAP_OBJ_VMO &&
      slot.objKind != CAP_OBJ_MMIO &&
      slot.objKind != CAP_OBJ_ASPACE
    ) {
      return KERR_BADCAP as i64;
    }
    if (resolveObj(objTblPtr, slot.objId, slot.objKind) == 0) return KERR_NOENT as i64;
    if (caller.aspaceRootPhys == 0) return KERR_INVAL as i64;
    return halMmUnmapPage(halPtr, caller.aspaceRootPhys, va) as i64;
  }

  if (sysno == MSYS_IORING_SUBMIT) {
    // a0 = ioRingCapHandle (requires CAP_WRITE), a1 = submitCount, a2 = optional notifCapHandle (<0 if none), a3 = signalBits
    let slotPtr: usize = cspaceSlotPtr(csPtr, a0 as i32, CAP_WRITE);
    if (slotPtr == 0) return capLookupError(csPtr);
    let slot: CapSlot = changetype<CapSlot>(slotPtr);
    if (slot.objKind != CAP_OBJ_IORING) return KERR_BADCAP as i64;
    if (resolveObj(objTblPtr, slot.objId, CAP_OBJ_IORING) == 0) return KERR_NOENT as i64;
    let notifHandle: i32 = a2 as i32;
    if (notifHandle >= 0) {
      let nSlotPtr: usize = cspaceSlotPtr(csPtr, notifHandle, CAP_SEND);
      if (nSlotPtr == 0) return capLookupError(csPtr);
      let nSlot: CapSlot = changetype<CapSlot>(nSlotPtr);
      if (nSlot.objKind != CAP_OBJ_NOTIFICATION) return KERR_BADCAP as i64;
      let nPtr: usize = resolveObj(objTblPtr, nSlot.objId, CAP_OBJ_NOTIFICATION);
      if (nPtr == 0) return KERR_NOENT as i64;
      let sRc: i32 = notifSignal(schedPtr, nPtr, a3);
      if (sRc < 0) return sRc as i64;
    }
    return a1 >= (0 as i64) ? a1 : (KERR_OK as i64);
  }

  return KERR_NOSYS as i64;
}
