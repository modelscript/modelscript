// SPDX-License-Identifier: AGPL-3.0-or-later
// User-Space Architecture-Neutral Block Driver Server.
// Communicates strictly via CSpace capabilities (Endpoint, Vmo, IoRing, Mmio, Irq, Notification)
// and wraps the VirtIO MMIO v2 split-virtqueue block driver (virtio_mmio).
import {
  CAP_HANDLE_INVALID,
  KERR_AGAIN,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOTSUP,
  KERR_OK,
  PAGE_SIZE,
  memZero,
} from "../core/types";
import {
  CAP_READ,
  CAP_RECV,
  CAP_WRITE,
} from "../cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_IRQ,
  CAP_OBJ_MMIO,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjGet,
} from "../cap/objects";
import {
  CapSlot,
  cspaceDelete,
  cspaceLastErr,
  cspaceSlotPtr,
} from "../cap/cspace";
import {
  Vmo,
  vmoPhysAt,
  vmoRead,
  vmoWrite,
} from "../mm/vmo";
import {
  IpcMessage,
  ipcRecv,
  ipcReply,
} from "../micro/ipc";
import {
  MicroThread,
  microSchedThreadPtr,
} from "../micro/sched";
import {
  IORING_OP_BLK_READ,
  IORING_OP_BLK_WRITE,
  IoBatchItemCtx,
  IoSqe,
  ioRingProcessBatch,
} from "../io/io_uring";
import {
  VIRTIO_DEV_BLK,
  VIRTIO_MMIO_MAGIC,
  VIRTIO_MMIO_MAGIC_VALUE,
  VirtioMmioDev,
  virtioMmioAttachSimBacking,
  virtioMmioHandleIrq,
  virtioMmioInit,
  virtioMmioSimProcess,
  virtioMmioSimSetup,
  virtioMmioSubmitBlk,
} from "../drv/virtio_mmio";
import { registryRegister } from "../config/registry";

export const BLK_OP_READ: i64 = 1;
export const BLK_OP_WRITE: i64 = 2;
export const BLK_OP_INFO: i64 = 3;

export const BLK_SECTOR_SIZE: i32 = 512;

export struct BlkServer {
  cspacePtr: usize;
  objTblPtr: usize;
  halPtr: usize;
  epHandle: i32;
  mmioHandle: i32;
  irqHandle: i32;
  notifHandle: i32;
  dmaVmoHandle: i32;
  ioRingHandle: i32;
  ringPtr: usize;
  devPtr: usize;
  mmioBase: usize;
  simBackingPtr: usize;
  simBackingBytes: i32;
  sectorSize: i32;
  totalSectors: i64;
  reqCount: i32;
  errCount: i32;
  nextUserData: i64;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  rxMsg0: i64;
  rxMsg1: i64;
  rxMsg2: i64;
  rxMsg3: i64;
  rxMsg4: i64;
  rxMsg5: i64;
  rxMsg6: i64;
  rxMsg7: i64;
  rxMsg8: i64;
  rxMsg9: i64;
  rxMsg10: i64;
  rxMsg11: i64;
  txMsg0: i64;
  txMsg1: i64;
  txMsg2: i64;
  txMsg3: i64;
  txMsg4: i64;
  txMsg5: i64;
  txMsg6: i64;
  txMsg7: i64;
  txMsg8: i64;
  txMsg9: i64;
  txMsg10: i64;
  txMsg11: i64;
}

export fn blkServerRequiredBytes(): i32 {
  return sizeof(BlkServer);
}

@no_alloc
function capErr(csPtr: usize): i32 {
  if (csPtr == 0) return KERR_BADCAP;
  let err: i32 = cspaceLastErr(csPtr);
  return err < 0 ? err : KERR_BADCAP;
}

@no_alloc
function resolveVmoCap(
  csPtr: usize,
  objTblPtr: usize,
  capHandle: i32,
  reqRights: i32,
  outErr: ptr<i32>
): usize {
  let slotPtr: usize = cspaceSlotPtr(csPtr, capHandle, reqRights);
  if (slotPtr == 0) {
    outErr[0] = capErr(csPtr);
    return 0 as usize;
  }
  let slot: CapSlot = changetype<CapSlot>(slotPtr);
  if (slot.objKind != CAP_OBJ_VMO) {
    outErr[0] = KERR_BADCAP;
    return 0 as usize;
  }
  let vmoPtr: usize = capObjGet(objTblPtr, slot.objId, CAP_OBJ_VMO);
  if (vmoPtr == 0) {
    outErr[0] = KERR_NOENT;
    return 0 as usize;
  }
  outErr[0] = KERR_OK;
  return vmoPtr;
}

@no_alloc
function cleanupReceivedCaps(csPtr: usize, msgPtr: usize): void {
  if (csPtr == 0 || msgPtr == 0) return;
  let m: IpcMessage = changetype<IpcMessage>(msgPtr);
  if (m.capCount > 0 && m.cap0 >= 0) {
    cspaceDelete(csPtr, m.cap0);
  }
  if (m.capCount > 1 && m.cap1 >= 0) {
    cspaceDelete(csPtr, m.cap1);
  }
  if (m.capCount > 2 && m.cap2 >= 0) {
    cspaceDelete(csPtr, m.cap2);
  }
  if (m.capCount > 3 && m.cap3 >= 0) {
    cspaceDelete(csPtr, m.cap3);
  }
}

@no_alloc
export fn blkServerInitAt(
  srvPtr: usize,
  cspacePtr: usize,
  objTblPtr: usize,
  halPtr: usize,
  epCap: i32,
  dmaVmoCap: i32,
  ringPtr: usize,
  devPtr: usize,
  mmioBase: usize,
  ringMem: usize,
  qSize: i32,
  simBackingPtr: usize,
  simBackingBytes: i32
): i32 {
  if (
    srvPtr == 0 ||
    cspacePtr == 0 ||
    objTblPtr == 0 ||
    devPtr == 0 ||
    mmioBase == 0 ||
    ringMem == 0
  ) {
    return KERR_INVAL;
  }

  // Validate server Endpoint capability (CAP_RECV) and DMA VMO capability (CAP_READ | CAP_WRITE)
  let epSlotPtr: usize = cspaceSlotPtr(cspacePtr, epCap, CAP_RECV);
  if (epSlotPtr == 0) return capErr(cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  if (capObjGet(objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;

  let dmaSlotPtr: usize = cspaceSlotPtr(cspacePtr, dmaVmoCap, CAP_READ | CAP_WRITE);
  if (dmaSlotPtr == 0) return capErr(cspacePtr);
  let dmaSlot: CapSlot = changetype<CapSlot>(dmaSlotPtr);
  if (dmaSlot.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
  let dmaVmoPtr: usize = capObjGet(objTblPtr, dmaSlot.objId, CAP_OBJ_VMO);
  if (dmaVmoPtr == 0) return KERR_NOENT;
  if (vmoPhysAt(dmaVmoPtr, 0) == 0) return KERR_INVAL;

  memZero(srvPtr, sizeof(BlkServer));

  // If simulated backing is provided and MMIO magic is not yet populated, initialize virtual MMIO regs.
  if (simBackingPtr != 0) {
    let curMagic: i32 = volatileLoad<i32>(mmioBase + VIRTIO_MMIO_MAGIC_VALUE);
    if (curMagic != VIRTIO_MMIO_MAGIC) {
      virtioMmioSimSetup(mmioBase, VIRTIO_DEV_BLK, qSize > 0 ? qSize : 16);
    }
  }

  let initRc: i32 = virtioMmioInit(
    devPtr,
    mmioBase,
    ringMem,
    qSize > 0 ? qSize : 16,
    0 as usize,
    0
  );
  if (initRc != KERR_OK) return initRc;

  if (simBackingPtr != 0) {
    let bakRc: i32 = virtioMmioAttachSimBacking(devPtr, simBackingPtr, simBackingBytes);
    if (bakRc != KERR_OK) return bakRc;
  }

  let srv: BlkServer = changetype<BlkServer>(srvPtr);
  srv.cspacePtr = cspacePtr;
  srv.objTblPtr = objTblPtr;
  srv.halPtr = halPtr;
  srv.epHandle = epCap;
  srv.mmioHandle = CAP_HANDLE_INVALID;
  srv.irqHandle = CAP_HANDLE_INVALID;
  srv.notifHandle = CAP_HANDLE_INVALID;
  srv.dmaVmoHandle = dmaVmoCap;
  srv.ioRingHandle = CAP_HANDLE_INVALID;
  srv.ringPtr = ringPtr;
  srv.devPtr = devPtr;
  srv.mmioBase = mmioBase;
  srv.simBackingPtr = simBackingPtr;
  srv.simBackingBytes = simBackingBytes;
  srv.sectorSize = BLK_SECTOR_SIZE;
  srv.totalSectors =
    simBackingBytes > 0 ? ((simBackingBytes / BLK_SECTOR_SIZE) as i64) : (0 as i64);
  srv.reqCount = 0;
  srv.errCount = 0;
  srv.nextUserData = 1 as i64;
  return KERR_OK;
}

@no_alloc
export fn blkServerSetCaps(
  srvPtr: usize,
  mmioCap: i32,
  irqCap: i32,
  notifCap: i32,
  ioRingCap: i32
): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: BlkServer = changetype<BlkServer>(srvPtr);
  if (srv.cspacePtr == 0 || srv.objTblPtr == 0) return KERR_INVAL;

  if (mmioCap >= 0) {
    let sPtr: usize = cspaceSlotPtr(srv.cspacePtr, mmioCap, CAP_READ | CAP_WRITE);
    if (sPtr == 0) return capErr(srv.cspacePtr);
    let s: CapSlot = changetype<CapSlot>(sPtr);
    if (s.objKind != CAP_OBJ_MMIO) return KERR_BADCAP;
    if (capObjGet(srv.objTblPtr, s.objId, CAP_OBJ_MMIO) == 0) return KERR_NOENT;
    srv.mmioHandle = mmioCap;
  }

  if (irqCap >= 0) {
    let sPtr: usize = cspaceSlotPtr(srv.cspacePtr, irqCap, 0);
    if (sPtr == 0) return capErr(srv.cspacePtr);
    let s: CapSlot = changetype<CapSlot>(sPtr);
    if (s.objKind != CAP_OBJ_IRQ) return KERR_BADCAP;
    if (capObjGet(srv.objTblPtr, s.objId, CAP_OBJ_IRQ) == 0) return KERR_NOENT;
    srv.irqHandle = irqCap;
  }

  if (notifCap >= 0) {
    let sPtr: usize = cspaceSlotPtr(srv.cspacePtr, notifCap, 0);
    if (sPtr == 0) return capErr(srv.cspacePtr);
    let s: CapSlot = changetype<CapSlot>(sPtr);
    if (s.objKind != CAP_OBJ_NOTIFICATION) return KERR_BADCAP;
    let nPtr: usize = capObjGet(srv.objTblPtr, s.objId, CAP_OBJ_NOTIFICATION);
    if (nPtr == 0) return KERR_NOENT;
    srv.notifHandle = notifCap;
    if (srv.devPtr != 0) {
      let dev: VirtioMmioDev = changetype<VirtioMmioDev>(srv.devPtr);
      dev.irqNotifPtr = nPtr;
    }
  }

  if (ioRingCap >= 0) {
    let sPtr: usize = cspaceSlotPtr(srv.cspacePtr, ioRingCap, CAP_READ | CAP_WRITE);
    if (sPtr == 0) return capErr(srv.cspacePtr);
    let s: CapSlot = changetype<CapSlot>(sPtr);
    if (s.objKind != CAP_OBJ_IORING) return KERR_BADCAP;
    let rPtr: usize = capObjGet(srv.objTblPtr, s.objId, CAP_OBJ_IORING);
    if (rPtr == 0) return KERR_NOENT;
    srv.ioRingHandle = ioRingCap;
    srv.ringPtr = rPtr;
  }

  return KERR_OK;
}

@no_alloc
export fn blkServerRegister(srvPtr: usize, regPtr: usize): i32 {
  if (srvPtr == 0 || regPtr == 0) return KERR_INVAL;
  let srv: BlkServer = changetype<BlkServer>(srvPtr);
  let epSlotPtr: usize = cspaceSlotPtr(srv.cspacePtr, srv.epHandle, CAP_RECV);
  if (epSlotPtr == 0) return capErr(srv.cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  return registryRegister(regPtr, "blk" as usize, 3, epSlot.objId, srv.epHandle);
}

@no_alloc
function execBlkTransferViaDma(
  srv: BlkServer,
  isWrite: bool,
  sector: i64,
  clientVmoPtr: usize,
  vmoOff: usize,
  byteLen: i32
): i32 {
  if (sector < (0 as i64) || byteLen <= 0) return KERR_INVAL;

  if (srv.simBackingPtr != 0 && srv.simBackingBytes > 0) {
    let startByte: i64 = sector * (BLK_SECTOR_SIZE as i64);
    if (startByte + (byteLen as i64) > (srv.simBackingBytes as i64)) {
      return KERR_IO;
    }
  }

  let cv: Vmo = changetype<Vmo>(clientVmoPtr);
  if (vmoOff + (byteLen as usize) > cv.sizeBytes || vmoOff + (byteLen as usize) < vmoOff) {
    return KERR_INVAL;
  }

  // Resolve server DMA VMO via CSpace capability check
  let dmaVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.dmaVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (dmaVmoPtr == 0) return srv.errCount;

  let dmaVmo: Vmo = changetype<Vmo>(dmaVmoPtr);
  let dmaPhys: usize = vmoPhysAt(dmaVmoPtr, 0);
  if (dmaPhys == 0) return KERR_IO;

  let maxChunk: i32 =
    (dmaVmo.isContiguous || dmaVmo.isDma) ? (dmaVmo.sizeBytes as i32) : (PAGE_SIZE as i32);
  if (maxChunk > (PAGE_SIZE as i32) && !dmaVmo.isContiguous && !dmaVmo.isDma) {
    maxChunk = PAGE_SIZE as i32;
  }
  if (maxChunk < BLK_SECTOR_SIZE) return KERR_IO;
  maxChunk = (maxChunk / BLK_SECTOR_SIZE) * BLK_SECTOR_SIZE;

  let done: i32 = 0;
  let curSector: i64 = sector;
  let curVmoOff: usize = vmoOff;

  while (done < byteLen) {
    let rem: i32 = byteLen - done;
    let chunk: i32 = rem < maxChunk ? rem : maxChunk;

    if (isWrite) {
      let rRc: i32 = vmoRead(clientVmoPtr, curVmoOff, dmaPhys, chunk);
      if (rRc < 0) return rRc;
      if (rRc != chunk) return KERR_IO;
    }

    let ud: i64 = srv.nextUserData;
    srv.nextUserData = ud + (1 as i64);

    let subRc: i32 = virtioMmioSubmitBlk(
      srv.devPtr,
      isWrite ? 1 : 0,
      curSector,
      dmaPhys,
      chunk,
      ud
    );
    if (subRc != KERR_OK) return subRc;

    if (srv.simBackingPtr != 0) {
      virtioMmioSimProcess(srv.devPtr);
    }

    let irqDone: i32 = virtioMmioHandleIrq(srv.devPtr, 0 as usize);
    if (irqDone <= 0) return KERR_IO;

    if (!isWrite) {
      let wRc: i32 = vmoWrite(clientVmoPtr, curVmoOff, dmaPhys, chunk);
      if (wRc < 0) return wRc;
      if (wRc != chunk) return KERR_IO;
    }

    done += chunk;
    curVmoOff += chunk as usize;
    let sectorsDone: i64 = ((chunk + BLK_SECTOR_SIZE - 1) / BLK_SECTOR_SIZE) as i64;
    curSector += sectorsDone;
  }

  return KERR_OK;
}

@no_alloc
export fn blkServerHandleIpcOnce(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: BlkServer = changetype<BlkServer>(srvPtr);
  if (srv.cspacePtr == 0 || srv.objTblPtr == 0) return KERR_INVAL;

  let epSlotPtr: usize = cspaceSlotPtr(srv.cspacePtr, srv.epHandle, CAP_RECV);
  if (epSlotPtr == 0) return capErr(srv.cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  let epPtr: usize = capObjGet(srv.objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT);
  if (epPtr == 0) return KERR_NOENT;

  let rxPtr: usize = (&srv.rxMsg0) as usize;
  let txPtr: usize = (&srv.txMsg0) as usize;
  memZero(rxPtr, sizeof(IpcMessage));
  memZero(txPtr, sizeof(IpcMessage));

  let recvRc: i32 = ipcRecv(schedPtr, epPtr, serverTid, rxPtr);
  if (recvRc != KERR_OK) {
    return recvRc;
  }

  let rx: IpcMessage = changetype<IpcMessage>(rxPtr);
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  let op: i64 = rx.w0;
  let status: i32 = KERR_OK;

  srv.reqCount = srv.reqCount + 1;

  if (op == BLK_OP_INFO) {
    tx.w0 = KERR_OK as i64;
    tx.w1 = srv.totalSectors;
    tx.w2 = srv.sectorSize as i64;
    tx.w3 = srv.simBackingBytes as i64;
  } else if (op == BLK_OP_READ || op == BLK_OP_WRITE) {
    let isWrite: bool = op == BLK_OP_WRITE;
    let sector: i64 = rx.w1;
    let offsetInVmo: usize = rx.w2 as usize;
    let byteLen: i32 = rx.w3 as i32;
    let clientCap: i32 = rx.cap0;

    if (rx.w2 < (0 as i64) || byteLen <= 0 || rx.capCount < 1 || clientCap < 0) {
      status = rx.capCount < 1 || clientCap < 0 ? KERR_BADCAP : KERR_INVAL;
    } else {
      // CAP_WRITE required on client VMO for BLK_OP_READ (server writes into client VMO);
      // CAP_READ required on client VMO for BLK_OP_WRITE (server reads from client VMO).
      let reqRights: i32 = isWrite ? CAP_READ : CAP_WRITE;
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        clientCap,
        reqRights,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        status = execBlkTransferViaDma(
          srv,
          isWrite,
          sector,
          clientVmoPtr,
          offsetInVmo,
          byteLen
        );
      }
    }

    tx.w0 = status as i64;
    tx.w1 = status == KERR_OK ? (byteLen as i64) : (0 as i64);
  } else {
    status = KERR_NOTSUP;
    tx.w0 = status as i64;
  }

  if (status != KERR_OK) {
    srv.errCount = status;
  }

  // Delete transient derived capability slots transferred by this IPC message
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
function blkIoRingHandler(itemCtxPtr: usize): i32 {
  if (itemCtxPtr == 0) return KERR_INVAL;
  let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(itemCtxPtr);
  let sqe: IoSqe = changetype<IoSqe>(item.sqePtr);
  let srv: BlkServer = changetype<BlkServer>(item.ctxPtr);

  if (sqe.opcode != IORING_OP_BLK_READ && sqe.opcode != IORING_OP_BLK_WRITE) {
    item.handled = 1;
    item.res = KERR_NOTSUP as i64;
    return KERR_NOTSUP;
  }

  let isWrite: bool = sqe.opcode == IORING_OP_BLK_WRITE;
  let sector: i64 = sqe.offset;
  let byteLen: i32 = sqe.len;
  if (sector < (0 as i64) || byteLen <= 0) {
    item.handled = 1;
    item.res = KERR_INVAL as i64;
    return KERR_INVAL;
  }

  if (srv.simBackingPtr != 0 && srv.simBackingBytes > 0) {
    let startByte: i64 = sector * (BLK_SECTOR_SIZE as i64);
    if (startByte + (byteLen as i64) > (srv.simBackingBytes as i64)) {
      item.handled = 1;
      item.res = KERR_IO as i64;
      return KERR_IO;
    }
  }

  let vmoPtr: usize = 0 as usize;
  if (sqe.capHandle != CAP_HANDLE_INVALID && sqe.capHandle != 0) {
    let reqRights: i32 = isWrite ? CAP_READ : CAP_WRITE;
    vmoPtr = resolveVmoCap(
      srv.cspacePtr,
      srv.objTblPtr,
      sqe.capHandle,
      reqRights,
      &srv.errCount
    );
    if (vmoPtr == 0) {
      item.handled = 1;
      item.res = srv.errCount as i64;
      return srv.errCount;
    }
  }

  let bufPhys: usize = sqe.addr as usize;
  if (bufPhys == 0) {
    if (vmoPtr == 0) {
      item.handled = 1;
      item.res = KERR_INVAL as i64;
      return KERR_INVAL;
    }
    let v: Vmo = changetype<Vmo>(vmoPtr);
    let vmoOff: usize = sqe.aux0 >= (0 as i64) ? (sqe.aux0 as usize) : (0 as usize);
    if (vmoOff + (byteLen as usize) > v.sizeBytes) {
      item.handled = 1;
      item.res = KERR_INVAL as i64;
      return KERR_INVAL;
    }
    let pageMask: i64 = (PAGE_SIZE as i64) - (1 as i64);
    let pageIdx: i32 = (vmoOff / PAGE_SIZE) as i32;
    let pageOff: i32 = ((vmoOff as i64) & pageMask) as i32;
    if (v.isContiguous || v.isDma || pageOff + byteLen <= (PAGE_SIZE as i32)) {
      let basePa: usize = vmoPhysAt(vmoPtr, pageIdx);
      if (basePa == 0) {
        item.handled = 1;
        item.res = KERR_IO as i64;
        return KERR_IO;
      }
      bufPhys = basePa + (pageOff as usize);
    } else {
      let trRc: i32 = execBlkTransferViaDma(srv, isWrite, sector, vmoPtr, vmoOff, byteLen);
      item.handled = 1;
      item.res = trRc == KERR_OK ? (byteLen as i64) : (trRc as i64);
      return trRc;
    }
  }

  let subRc: i32 = virtioMmioSubmitBlk(
    srv.devPtr,
    isWrite ? 1 : 0,
    sector,
    bufPhys,
    byteLen,
    sqe.userData
  );
  if (subRc == KERR_AGAIN) {
    virtioMmioHandleIrq(srv.devPtr, item.ringPtr);
    subRc = virtioMmioSubmitBlk(
      srv.devPtr,
      isWrite ? 1 : 0,
      sector,
      bufPhys,
      byteLen,
      sqe.userData
    );
  }
  if (subRc != KERR_OK) {
    item.handled = 1;
    item.res = subRc as i64;
    return subRc;
  }

  srv.reqCount = srv.reqCount + 1;
  // Defer CQE completion to virtioMmioHandleIrq
  item.handled = 2;
  return KERR_OK;
}

@no_alloc
export fn blkServerProcessIoRing(srvPtr: usize, nowNs: i64): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: BlkServer = changetype<BlkServer>(srvPtr);
  if (srv.ringPtr == 0 || srv.devPtr == 0) return KERR_INVAL;

  let batchDone: i32 = ioRingProcessBatch(
    srv.ringPtr,
    fnAddr(blkIoRingHandler),
    srvPtr,
    nowNs
  );
  if (srv.simBackingPtr != 0) {
    virtioMmioSimProcess(srv.devPtr);
  }
  let irqDone: i32 = virtioMmioHandleIrq(srv.devPtr, srv.ringPtr);

  if (batchDone < 0 && irqDone <= 0) return batchDone;
  return (batchDone > 0 ? batchDone : 0) + (irqDone > 0 ? irqDone : 0);
}
