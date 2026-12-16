// SPDX-License-Identifier: AGPL-3.0-or-later
// User-Space Capability-Based Zero-Copy Multimedia Graph Server.
// Communicates strictly via CSpace capabilities (Endpoint, Vmo, Notification) with zero stdAlloc in hot paths.

import {
  CAP_HANDLE_INVALID,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOTSUP,
  KERR_OK,
  memZero,
} from "../core/types";
import {
  CAP_DERIVE,
  CAP_MAP,
  CAP_READ,
  CAP_RECV,
  CAP_WRITE,
} from "../cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjGet,
} from "../cap/objects";
import {
  IORING_OP_MEDIA_RELEASE,
  IORING_OP_MEDIA_SUBMIT,
  IoBatchItemCtx,
  IoSqe,
  ioRingProcessBatch,
} from "../io/io_uring";
import {
  CapSlot,
  cspaceDelete,
  cspaceDerive,
  cspaceLastErr,
  cspaceSlotPtr,
} from "../cap/cspace";
import { Vmo, vmoPhysAt } from "../mm/vmo";
import {
  IpcMessage,
  ipcRecv,
  ipcReply,
  notifSignal,
} from "../micro/ipc";
import { MicroThread, microSchedThreadPtr } from "../micro/sched";
import { registryRegister } from "../config/registry";
import {
  mediaPoolAcquireSlotProduce,
  mediaPoolAttachSlot,
  mediaPoolCommitProduce,
  mediaPoolInitAt,
  mediaPoolReleaseConsume,
  mediaPoolRequiredBytes,
} from "../../media/pool";
import { mediaGraphTick } from "../../media/graph";
import {
  audioBackendHandleIrq,
  audioBackendSubmit,
  gpuBackendEmitBatch,
  gpuBackendMapVmo,
} from "../drv/backends";

export const MEDIA_SVC_ATTACH_VMO: i64 = 1;
export const MEDIA_SVC_SUBMIT_SLOT: i64 = 2;
export const MEDIA_SVC_DERIVE_CONSUMER: i64 = 3;
export const MEDIA_SVC_RELEASE_SLOT: i64 = 4;
export const MEDIA_SVC_TICK: i64 = 5;
export const MEDIA_SVC_STATS: i64 = 6;

export const MEDIA_SVC_MAX_SLOTS: i32 = 16;

export struct MediaServer {
  cspacePtr: usize;
  objTblPtr: usize;
  poolPtr: usize;
  graphPtr: usize;
  ioRingPtr: usize;
  schedPtr: usize;
  audioBackendPtr: usize;
  gpuBackendPtr: usize;
  captureSrcPtr: usize;
  epHandle: i32;
  ioRingHandle: i32;
  reqCount: i32;
  errCount: i32;
  framesSubmitted: i64;
  framesReleased: i64;
  // Per-slot release Notification pointers (optional fence signaled when slot returns to FREE)
  releaseNotif0: usize;
  releaseNotif1: usize;
  releaseNotif2: usize;
  releaseNotif3: usize;
  releaseNotif4: usize;
  releaseNotif5: usize;
  releaseNotif6: usize;
  releaseNotif7: usize;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  rxMsg0: i64; rxMsg1: i64; rxMsg2: i64; rxMsg3: i64;
  rxMsg4: i64; rxMsg5: i64; rxMsg6: i64; rxMsg7: i64;
  rxMsg8: i64; rxMsg9: i64; rxMsg10: i64; rxMsg11: i64;
  txMsg0: i64; txMsg1: i64; txMsg2: i64; txMsg3: i64;
  txMsg4: i64; txMsg5: i64; txMsg6: i64; txMsg7: i64;
  txMsg8: i64; txMsg9: i64; txMsg10: i64; txMsg11: i64;
}

export fn mediaServerRequiredBytes(): i32 {
  return sizeof(MediaServer) as i32;
}

@no_alloc
function capErr(csPtr: usize): i32 {
  if (csPtr == 0) return KERR_BADCAP;
  let err: i32 = cspaceLastErr(csPtr);
  return err < 0 ? err : KERR_BADCAP;
}

@no_alloc
function resolveObjCap(
  csPtr: usize,
  objTblPtr: usize,
  capHandle: i32,
  expectedKind: i32,
  reqRights: i32,
  outErr: ptr<i32>
): usize {
  let slotPtr: usize = cspaceSlotPtr(csPtr, capHandle, reqRights);
  if (slotPtr == 0) {
    outErr[0] = capErr(csPtr);
    return 0 as usize;
  }
  let slot: CapSlot = changetype<CapSlot>(slotPtr);
  if (slot.objKind != expectedKind) {
    outErr[0] = KERR_BADCAP;
    return 0 as usize;
  }
  let objPtr: usize = capObjGet(objTblPtr, slot.objId, expectedKind);
  if (objPtr == 0) {
    outErr[0] = KERR_NOENT;
    return 0 as usize;
  }
  outErr[0] = KERR_OK;
  return objPtr;
}

@no_alloc
function cleanupReceivedCaps(csPtr: usize, msgPtr: usize): void {
  if (csPtr == 0 || msgPtr == 0) return;
  let m: IpcMessage = changetype<IpcMessage>(msgPtr);
  if (m.capCount > 0 && m.cap0 >= 0) cspaceDelete(csPtr, m.cap0);
  if (m.capCount > 1 && m.cap1 >= 0) cspaceDelete(csPtr, m.cap1);
  if (m.capCount > 2 && m.cap2 >= 0) cspaceDelete(csPtr, m.cap2);
  if (m.capCount > 3 && m.cap3 >= 0) cspaceDelete(csPtr, m.cap3);
}

@no_alloc
function setSlotNotif(srv: MediaServer, slotIdx: i32, nPtr: usize): void {
  let base: usize = (&srv.releaseNotif0) as usize;
  if (slotIdx >= 0 && slotIdx < 8) {
    store<usize>(base + ((slotIdx * sizeof(usize)) as usize), nPtr);
  }
}

@no_alloc
function getSlotNotif(srv: MediaServer, slotIdx: i32): usize {
  let base: usize = (&srv.releaseNotif0) as usize;
  if (slotIdx >= 0 && slotIdx < 8) {
    return load<usize>(base + ((slotIdx * sizeof(usize)) as usize));
  }
  return 0 as usize;
}

@no_alloc
export fn mediaServerInitAt(
  srvPtr: usize,
  cspacePtr: usize,
  objTblPtr: usize,
  epCap: i32,
  poolPtr: usize,
  poolSlotsMem: usize,
  slotCount: i32,
  slotByteSize: i32,
  formatKind: i32,
  graphPtr: usize
): i32 {
  if (srvPtr == 0 || cspacePtr == 0 || objTblPtr == 0 || poolPtr == 0 || poolSlotsMem == 0) {
    return KERR_INVAL;
  }
  if (slotCount <= 0 || slotByteSize <= 0) return KERR_INVAL;

  let epSlotPtr: usize = cspaceSlotPtr(cspacePtr, epCap, CAP_RECV);
  if (epSlotPtr == 0) return capErr(cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  if (capObjGet(objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;

  if (mediaPoolInitAt(poolPtr, poolSlotsMem, slotCount, slotByteSize, formatKind) == 0) {
    return KERR_INVAL;
  }

  memZero(srvPtr, sizeof(MediaServer));
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  srv.cspacePtr = cspacePtr;
  srv.objTblPtr = objTblPtr;
  srv.poolPtr = poolPtr;
  srv.graphPtr = graphPtr;
  srv.ioRingPtr = 0 as usize;
  srv.schedPtr = 0 as usize;
  srv.epHandle = epCap;
  srv.ioRingHandle = CAP_HANDLE_INVALID;
  return KERR_OK;
}

@no_alloc
export fn mediaServerSetIoRing(srvPtr: usize, ioRingCap: i32): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  let rPtr: usize = resolveObjCap(
    srv.cspacePtr, srv.objTblPtr, ioRingCap, CAP_OBJ_IORING, CAP_READ | CAP_WRITE, &srv.errCount
  );
  if (rPtr == 0) return srv.errCount;
  srv.ioRingHandle = ioRingCap;
  srv.ioRingPtr = rPtr;
  return KERR_OK;
}

@no_alloc
export fn mediaServerSetAudioBackend(srvPtr: usize, audioBackendPtr: usize): i32 {
  if (srvPtr == 0 || audioBackendPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  srv.audioBackendPtr = audioBackendPtr;
  return KERR_OK;
}

@no_alloc
export fn mediaServerSetGpuBackend(srvPtr: usize, gpuBackendPtr: usize): i32 {
  if (srvPtr == 0 || gpuBackendPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  srv.gpuBackendPtr = gpuBackendPtr;
  return KERR_OK;
}

@no_alloc
export fn mediaServerSetCaptureSource(srvPtr: usize, captureSrcPtr: usize): i32 {
  if (srvPtr == 0 || captureSrcPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  srv.captureSrcPtr = captureSrcPtr;
  return KERR_OK;
}

@no_alloc
export fn mediaServerPumpAudio(
  srvPtr: usize,
  dmaPhys: usize,
  byteLen: i32,
  slotIdx: i32,
  isLast: i32
): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  if (srv.audioBackendPtr == 0) return KERR_NOTSUP;
  return audioBackendSubmit(srv.audioBackendPtr, dmaPhys, byteLen, slotIdx, isLast);
}

@no_alloc
export fn mediaServerHandleAudioIrq(srvPtr: usize, schedPtr: usize): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  if (srv.audioBackendPtr == 0) return KERR_NOTSUP;
  return audioBackendHandleIrq(srv.audioBackendPtr, schedPtr);
}

@no_alloc
export fn mediaServerRegister(srvPtr: usize, regPtr: usize): i32 {
  if (srvPtr == 0 || regPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  let epSlotPtr: usize = cspaceSlotPtr(srv.cspacePtr, srv.epHandle, CAP_RECV);
  if (epSlotPtr == 0) return capErr(srv.cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  return registryRegister(regPtr, "media" as usize, 5, epSlot.objId, srv.epHandle);
}

@no_alloc
export fn mediaServerHandleIpcOnce(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  let epSlotPtr: usize = cspaceSlotPtr(srv.cspacePtr, srv.epHandle, CAP_RECV);
  if (epSlotPtr == 0) return capErr(srv.cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  let epPtr: usize = capObjGet(srv.objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT);
  if (epPtr == 0) return KERR_NOENT;

  let rxPtr: usize = (&srv.rxMsg0) as usize;
  let txPtr: usize = (&srv.txMsg0) as usize;
  memZero(rxPtr, sizeof(IpcMessage));
  memZero(txPtr, sizeof(IpcMessage));

  let recvRc: i32 = ipcRecv(schedPtr, epPtr, serverTid, rxPtr);
  if (recvRc != KERR_OK) return recvRc;

  let rx: IpcMessage = changetype<IpcMessage>(rxPtr);
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  let op: i64 = rx.w0;
  let status: i32 = KERR_OK;
  srv.reqCount = srv.reqCount + 1;

  if (op == MEDIA_SVC_ATTACH_VMO) {
    let slotIdx: i32 = rx.w1 as i32;
    let byteLen: i32 = rx.w2 as i32;
    if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let vmoPtr: usize = resolveObjCap(
        srv.cspacePtr, srv.objTblPtr, rx.cap0, CAP_OBJ_VMO, CAP_READ | CAP_WRITE, &srv.errCount
      );
      if (vmoPtr == 0) {
        status = srv.errCount;
      } else {
        let vmo: Vmo = changetype<Vmo>(vmoPtr);
        let phys: usize = vmoPhysAt(vmoPtr, 0);
        let sz: i32 = byteLen > 0 ? byteLen : (vmo.sizeBytes as i32);
        if (phys == 0 || (sz as usize) > vmo.sizeBytes) {
          status = KERR_INVAL;
        } else {
          status = mediaPoolAttachSlot(srv.poolPtr, slotIdx, phys, sz, rx.cap0);
          if (status == KERR_OK && rx.capCount >= 2 && rx.cap1 >= 0) {
            let nPtr: usize = resolveObjCap(
              srv.cspacePtr, srv.objTblPtr, rx.cap1, CAP_OBJ_NOTIFICATION, 0, &srv.errCount
            );
            if (nPtr != 0) {
              setSlotNotif(srv, slotIdx, nPtr);
            }
          }
        }
      }
    }
    tx.w0 = status as i64;
    tx.w1 = slotIdx as i64;
  } else if (op == MEDIA_SVC_SUBMIT_SLOT) {
    let slotIdx: i32 = rx.w1 as i32;
    let ptsNs: i64 = rx.w2;
    let consumers: i32 = rx.w3 > (0 as i64) ? (rx.w3 as i32) : 1;
    let fence: i32 = rx.w4 as i32;
    status = mediaPoolAcquireSlotProduce(srv.poolPtr, slotIdx);
    if (status == KERR_OK) {
      status = mediaPoolCommitProduce(srv.poolPtr, slotIdx, ptsNs, consumers, fence);
      if (status == KERR_OK) {
        srv.framesSubmitted = srv.framesSubmitted + (1 as i64);
      }
    }
    tx.w0 = status as i64;
  } else if (op == MEDIA_SVC_DERIVE_CONSUMER) {
    if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let senderPtr: usize = microSchedThreadPtr(schedPtr, rx.senderTid);
      let dstCsPtr: usize = senderPtr != 0 ? changetype<MicroThread>(senderPtr).cspacePtr : 0;
      if (dstCsPtr == 0) {
        status = KERR_INVAL;
      } else {
        let derived: i32 = cspaceDerive(
          srv.cspacePtr, rx.cap0, dstCsPtr, CAP_READ | CAP_MAP, rx.w1
        );
        if (derived < 0) {
          status = derived;
        } else {
          tx.w1 = derived as i64;
        }
      }
    }
    tx.w0 = status as i64;
  } else if (op == MEDIA_SVC_RELEASE_SLOT) {
    let slotIdx: i32 = rx.w1 as i32;
    let relRc: i32 = mediaPoolReleaseConsume(srv.poolPtr, slotIdx);
    if (relRc < 0) {
      status = relRc;
    } else {
      status = KERR_OK;
      if (relRc == 1) {
        srv.framesReleased = srv.framesReleased + (1 as i64);
        let nPtr: usize = getSlotNotif(srv, slotIdx);
        if (nPtr != 0) {
          notifSignal(schedPtr, nPtr, 1 as i64);
        }
      }
      tx.w1 = relRc as i64;
    }
    tx.w0 = status as i64;
  } else if (op == MEDIA_SVC_TICK) {
    if (srv.graphPtr == 0) {
      status = KERR_INVAL;
    } else {
      status = mediaGraphTick(srv.graphPtr, rx.w1);
    }
    tx.w0 = status as i64;
  } else if (op == MEDIA_SVC_STATS) {
    tx.w0 = KERR_OK as i64;
    tx.w1 = srv.reqCount as i64;
    tx.w2 = srv.framesSubmitted;
    tx.w3 = srv.framesReleased;
  } else {
    status = KERR_NOTSUP;
    tx.w0 = status as i64;
  }

  if (status != KERR_OK) srv.errCount = status;
  cleanupReceivedCaps(srv.cspacePtr, rxPtr);

  let senderTid: i32 = rx.senderTid;
  if (senderTid >= 0) {
    let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
    if (senderPtr != 0 && changetype<MicroThread>(senderPtr).ipcReplyWait != 0) {
      let repRc: i32 = ipcReply(schedPtr, senderTid, txPtr);
      if (repRc < 0) return repRc;
    }
  }
  return status;
}

@no_alloc
function mediaIoRingHandler(itemCtxPtr: usize): i32 {
  if (itemCtxPtr == 0) return KERR_INVAL;
  let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(itemCtxPtr);
  let sqe: IoSqe = changetype<IoSqe>(item.sqePtr);
  let srv: MediaServer = changetype<MediaServer>(item.ctxPtr);

  if (sqe.opcode == IORING_OP_MEDIA_SUBMIT) {
    let slotIdx: i32 = sqe.bufIdx;
    let ptsNs: i64 = sqe.offset;
    let consumers: i32 = sqe.len > 0 ? sqe.len : 1;
    let fence: i32 = sqe.aux0 as i32;
    let rc: i32 = mediaPoolAcquireSlotProduce(srv.poolPtr, slotIdx);
    if (rc == KERR_OK) {
      rc = mediaPoolCommitProduce(srv.poolPtr, slotIdx, ptsNs, consumers, fence);
      if (rc == KERR_OK) {
        srv.framesSubmitted = srv.framesSubmitted + (1 as i64);
      }
    }
    item.handled = 1;
    item.res = rc as i64;
    return rc;
  }

  if (sqe.opcode == IORING_OP_MEDIA_RELEASE) {
    let slotIdx: i32 = sqe.bufIdx;
    let relRc: i32 = mediaPoolReleaseConsume(srv.poolPtr, slotIdx);
    let rc: i32 = KERR_OK;
    if (relRc < 0) {
      rc = relRc;
    } else if (relRc == 1) {
      srv.framesReleased = srv.framesReleased + (1 as i64);
      let nPtr: usize = getSlotNotif(srv, slotIdx);
      if (nPtr != 0) {
        notifSignal(srv.schedPtr, nPtr, 1 as i64);
      }
    }
    item.handled = 1;
    item.res = rc == KERR_OK ? (relRc as i64) : (rc as i64);
    return rc;
  }

  item.handled = 1;
  item.res = KERR_NOTSUP as i64;
  return KERR_NOTSUP;
}

@no_alloc
export fn mediaServerProcessIoRing(srvPtr: usize, schedPtr: usize, nowNs: i64): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: MediaServer = changetype<MediaServer>(srvPtr);
  if (srv.ioRingPtr == 0) return KERR_INVAL;
  srv.schedPtr = schedPtr;
  return ioRingProcessBatch(srv.ioRingPtr, fnAddr(mediaIoRingHandler), srvPtr, nowNs);
}
