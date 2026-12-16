// SPDX-License-Identifier: AGPL-3.0-or-later
// Microkernel POSIX Personality Shim: routes file & UDP syscalls over Capability Endpoints,
// Vmo shared buffers, and Salsa ServiceRegistry to user-space fs_server and net_server.
// 100% architecture-neutral, zero stdAlloc in hot paths, no Ring-0 VFS/FAT32 imports.
import {
  KERR_AGAIN,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_OK,
  memZero,
} from "../core/types";
import { halCpuPause } from "../arch/hal";
import { CAP_READ, CAP_SEND, CAP_WRITE } from "../cap/rights";
import { CAP_OBJ_ENDPOINT, CAP_OBJ_VMO, capObjGet } from "../cap/objects";
import {
  CSpace,
  CapSlot,
  cspaceLastErr,
  cspaceSlotPtr,
} from "../cap/cspace";
import { Vmo, vmoRead, vmoWrite } from "../mm/vmo";
import {
  MicroSched,
  MicroThread,
  microSchedThreadPtr,
} from "../micro/sched";
import { IpcMessage, ipcCall } from "../micro/ipc";
import { ServiceEndpointEntry, registryResolve } from "../config/registry";
import {
  FS_MAX_NAME_LEN,
  FS_OP_CLOSE,
  FS_OP_OPEN,
  FS_OP_READ,
  FS_OP_STAT,
  FS_OP_WRITE,
} from "../servers/fs_server";
import {
  NET_MAX_UDP_PAYLOAD,
  NET_OP_RECV_UDP,
  NET_OP_SEND_UDP,
  NET_OP_SET_ADDR,
} from "../servers/net_server";

const ORDER_ACQUIRE: i32 = 1;
const PUMP_MAX_ITERS: i32 = 64;
const SMP_SPIN_ITERS: i32 = 100000;

export struct MicroPosixCtx {
  schedPtr: usize;
  objTblPtr: usize;
  regPtr: usize;
  clientCSpace: usize;
  sharedVmoPtr: usize;
  pumpFnPtr: usize;
  pumpCtxPtr: usize;
  clientTid: i32;
  sharedVmoCap: i32;
  lastErr: i32;
  reqCount: i32;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  reqMsg0: i64; reqMsg1: i64; reqMsg2: i64; reqMsg3: i64;
  reqMsg4: i64; reqMsg5: i64; reqMsg6: i64; reqMsg7: i64;
  reqMsg8: i64; reqMsg9: i64; reqMsg10: i64; reqMsg11: i64;
  repMsg0: i64; repMsg1: i64; repMsg2: i64; repMsg3: i64;
  repMsg4: i64; repMsg5: i64; repMsg6: i64; repMsg7: i64;
  repMsg8: i64; repMsg9: i64; repMsg10: i64; repMsg11: i64;
}

export fn microPosixRequiredBytes(): i32 {
  return sizeof(MicroPosixCtx);
}

@no_alloc
fn packHandle(gen: i32, slotIdx: i32): i32 {
  return ((gen & 0x7FFF) << 16) | (slotIdx & 0xFFFF);
}

@no_alloc
fn resolveClientEndpoint(
  ctx: MicroPosixCtx,
  svcNamePtr: usize,
  svcNameLen: i32,
  outBadgePtr: ptr<i64>
): usize {
  let entryPtr: usize = registryResolve(ctx.regPtr, svcNamePtr, svcNameLen);
  if (entryPtr == 0) {
    ctx.lastErr = KERR_NOENT;
    return 0 as usize;
  }

  let entry: ServiceEndpointEntry = changetype<ServiceEndpointEntry>(entryPtr);
  let targetObjId: i32 = entry.endpointObjId;
  if (targetObjId < 0) {
    ctx.lastErr = KERR_NOENT;
    return 0 as usize;
  }

  let matchedSlotPtr: usize = 0 as usize;

  // Fast path: check registered capHandle directly in clientCSpace
  if (entry.capHandle >= 0) {
    let directPtr: usize = cspaceSlotPtr(ctx.clientCSpace, entry.capHandle, CAP_SEND);
    if (directPtr != 0) {
      let directSlot: CapSlot = changetype<CapSlot>(directPtr);
      if (directSlot.objKind == CAP_OBJ_ENDPOINT && directSlot.objId == targetObjId) {
        matchedSlotPtr = directPtr;
      }
    }
  }

  // Fallback: locate client's derived CAP_SEND capability matching targetObjId
  if (matchedSlotPtr == (0 as usize)) {
    let cs: CSpace = changetype<CSpace>(ctx.clientCSpace);
    if (cs.slotsPtr != 0 && cs.maxSlots > 0) {
      for (let i: i32 = 0; i < cs.maxSlots; i++) {
        let sp: usize = cs.slotsPtr + ((i * sizeof(CapSlot)) as usize);
        let s: CapSlot = changetype<CapSlot>(sp);
        if (s.used != 0 && s.objKind == CAP_OBJ_ENDPOINT && s.objId == targetObjId) {
          let h: i32 = packHandle(s.gen, i);
          let valPtr: usize = cspaceSlotPtr(ctx.clientCSpace, h, CAP_SEND);
          if (valPtr == 0) {
            let err: i32 = cspaceLastErr(ctx.clientCSpace);
            ctx.lastErr = err < 0 ? err : KERR_BADCAP;
            return 0 as usize;
          }
          matchedSlotPtr = valPtr;
          break;
        }
      }
    }
  }

  if (matchedSlotPtr == (0 as usize)) {
    ctx.lastErr = KERR_BADCAP;
    return 0 as usize;
  }

  let epPtr: usize = capObjGet(ctx.objTblPtr, targetObjId, CAP_OBJ_ENDPOINT);
  if (epPtr == 0) {
    ctx.lastErr = KERR_NOENT;
    return 0 as usize;
  }

  let matchedSlot: CapSlot = changetype<CapSlot>(matchedSlotPtr);
  outBadgePtr[0] = matchedSlot.badge;
  ctx.lastErr = KERR_OK;
  return epPtr;
}

@no_alloc
fn microPosixCallServer(
  ctx: MicroPosixCtx,
  svcNamePtr: usize,
  svcNameLen: i32
): i32 {
  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  let repPtr: usize = (&ctx.repMsg0) as usize;
  memZero(repPtr, sizeof(IpcMessage));

  let epPtr: usize = resolveClientEndpoint(ctx, svcNamePtr, svcNameLen, &ctx.repMsg11);
  if (epPtr == 0) {
    return ctx.lastErr;
  }

  let badge: i64 = ctx.repMsg11;
  ctx.repMsg11 = 0 as i64;

  let clientPtr: usize = microSchedThreadPtr(ctx.schedPtr, ctx.clientTid);
  if (clientPtr == 0) return KERR_INVAL;
  let clientTh: MicroThread = changetype<MicroThread>(clientPtr);

  let callRc: i32 = ipcCall(
    ctx.schedPtr,
    epPtr,
    ctx.clientTid,
    reqPtr,
    repPtr,
    badge
  );
  if (callRc < 0) return callRc;

  if (ctx.pumpFnPtr != 0) {
    let iter: i32 = 0;
    while (clientTh.ipcReplyWait != 0 && iter < PUMP_MAX_ITERS) {
      callIndirect1(ctx.pumpFnPtr, ctx.pumpCtxPtr);
      iter += 1;
    }
    if (clientTh.ipcReplyWait != 0) {
      return KERR_AGAIN;
    }
  } else if (clientTh.ipcReplyWait != 0) {
    let sched: MicroSched = changetype<MicroSched>(ctx.schedPtr);
    if (sched.numCpus > 1) {
      let waitFieldPtr: usize = (&clientTh.ipcReplyWait) as usize;
      let spin: i32 = 0;
      while (atomicLoad<i32>(waitFieldPtr, ORDER_ACQUIRE) != 0 && spin < SMP_SPIN_ITERS) {
        if (sched.halPtr != 0) {
          halCpuPause(sched.halPtr);
        }
        spin += 1;
      }
    }
    if (clientTh.ipcReplyWait != 0) {
      return KERR_AGAIN;
    }
  }

  ctx.reqCount = ctx.reqCount + 1;
  return KERR_OK;
}

@no_alloc
export fn microPosixInitAt(
  ctxPtr: usize,
  schedPtr: usize,
  objTblPtr: usize,
  regPtr: usize,
  clientTid: i32,
  clientCSpace: usize,
  sharedVmoCap: i32,
  sharedVmoPtr: usize
): i32 {
  if (
    ctxPtr == 0 ||
    schedPtr == 0 ||
    objTblPtr == 0 ||
    regPtr == 0 ||
    clientCSpace == 0 ||
    sharedVmoCap < 0
  ) {
    return KERR_INVAL;
  }
  if (microSchedThreadPtr(schedPtr, clientTid) == 0) return KERR_INVAL;

  let vmoSlotPtr: usize = cspaceSlotPtr(clientCSpace, sharedVmoCap, 0);
  if (vmoSlotPtr == 0) {
    let err: i32 = cspaceLastErr(clientCSpace);
    return err < 0 ? err : KERR_BADCAP;
  }
  let vmoSlot: CapSlot = changetype<CapSlot>(vmoSlotPtr);
  if (vmoSlot.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
  let objVmoPtr: usize = capObjGet(objTblPtr, vmoSlot.objId, CAP_OBJ_VMO);
  if (objVmoPtr == 0) return KERR_NOENT;
  let effVmoPtr: usize = sharedVmoPtr != 0 ? sharedVmoPtr : objVmoPtr;
  if (sharedVmoPtr != 0 && sharedVmoPtr != objVmoPtr) return KERR_INVAL;

  memZero(ctxPtr, sizeof(MicroPosixCtx));
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  ctx.schedPtr = schedPtr;
  ctx.objTblPtr = objTblPtr;
  ctx.regPtr = regPtr;
  ctx.clientCSpace = clientCSpace;
  ctx.sharedVmoPtr = effVmoPtr;
  ctx.pumpFnPtr = 0 as usize;
  ctx.pumpCtxPtr = 0 as usize;
  ctx.clientTid = clientTid;
  ctx.sharedVmoCap = sharedVmoCap;
  ctx.lastErr = KERR_OK;
  ctx.reqCount = 0;
  return KERR_OK;
}

@no_alloc
export fn microPosixAttachPump(
  ctxPtr: usize,
  pumpFnPtr: usize,
  pumpCtxPtr: usize
): void {
  if (ctxPtr == 0) return;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  ctx.pumpFnPtr = pumpFnPtr;
  ctx.pumpCtxPtr = pumpCtxPtr;
}

@no_alloc
export fn microPosixOpen(
  ctxPtr: usize,
  pathPtr: usize,
  pathLen: i32,
  flags: i32
): i32 {
  if (ctxPtr == 0 || pathPtr == 0 || pathLen <= 0 || pathLen > FS_MAX_NAME_LEN) {
    return KERR_INVAL;
  }
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  if ((pathLen as usize) > v.sizeBytes) return KERR_INVAL;

  let wRc: i32 = vmoWrite(ctx.sharedVmoPtr, 0 as usize, pathPtr, pathLen);
  if (wRc < 0) return wRc;
  if (wRc != pathLen) return KERR_IO;

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = FS_OP_OPEN;
  req.w1 = flags as i64;
  req.w2 = 0 as i64;
  req.w3 = pathLen as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_READ;

  let ipcRc: i32 = microPosixCallServer(ctx, "fs" as usize, 2);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;
  return rep.w1 as i32;
}

@no_alloc
export fn microPosixWrite(
  ctxPtr: usize,
  fd: i32,
  bufPtr: usize,
  len: i32
): i32 {
  if (ctxPtr == 0 || fd < 0 || len < 0) return KERR_INVAL;
  if (len > 0 && bufPtr == 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  if ((len as usize) > v.sizeBytes) return KERR_INVAL;

  if (len > 0) {
    let wRc: i32 = vmoWrite(ctx.sharedVmoPtr, 0 as usize, bufPtr, len);
    if (wRc < 0) return wRc;
    if (wRc != len) return KERR_IO;
  }

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = FS_OP_WRITE;
  req.w1 = fd as i64;
  req.w2 = 0 as i64;
  req.w3 = len as i64;
  req.w4 = -1 as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_READ;

  let ipcRc: i32 = microPosixCallServer(ctx, "fs" as usize, 2);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;
  return rep.w1 as i32;
}

@no_alloc
export fn microPosixRead(
  ctxPtr: usize,
  fd: i32,
  outBuf: usize,
  maxLen: i32
): i32 {
  if (ctxPtr == 0 || fd < 0 || maxLen < 0) return KERR_INVAL;
  if (maxLen > 0 && outBuf == 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  let reqMaxLen: i32 = (maxLen as usize) <= v.sizeBytes ? maxLen : (v.sizeBytes as i32);

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = FS_OP_READ;
  req.w1 = fd as i64;
  req.w2 = 0 as i64;
  req.w3 = reqMaxLen as i64;
  req.w4 = -1 as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_WRITE;

  let ipcRc: i32 = microPosixCallServer(ctx, "fs" as usize, 2);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;

  let nRead: i32 = rep.w1 as i32;
  if (nRead > maxLen) nRead = maxLen;
  if (nRead > 0) {
    let rRc: i32 = vmoRead(ctx.sharedVmoPtr, 0 as usize, outBuf, nRead);
    if (rRc < 0) return rRc;
    if (rRc != nRead) return KERR_IO;
  }
  return nRead;
}

@no_alloc
export fn microPosixClose(ctxPtr: usize, fd: i32): i32 {
  if (ctxPtr == 0 || fd < 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = FS_OP_CLOSE;
  req.w1 = fd as i64;

  let ipcRc: i32 = microPosixCallServer(ctx, "fs" as usize, 2);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  return rep.w0 as i32;
}

@no_alloc
export fn microPosixStat(
  ctxPtr: usize,
  pathPtr: usize,
  pathLen: i32,
  outSizePtr: usize
): i32 {
  if (ctxPtr == 0 || pathPtr == 0 || pathLen <= 0 || pathLen > FS_MAX_NAME_LEN) {
    return KERR_INVAL;
  }
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  if ((pathLen as usize) > v.sizeBytes) return KERR_INVAL;

  let wRc: i32 = vmoWrite(ctx.sharedVmoPtr, 0 as usize, pathPtr, pathLen);
  if (wRc < 0) return wRc;
  if (wRc != pathLen) return KERR_IO;

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = FS_OP_STAT;
  req.w1 = -1 as i64;
  req.w2 = 0 as i64;
  req.w3 = pathLen as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_READ;

  let ipcRc: i32 = microPosixCallServer(ctx, "fs" as usize, 2);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;

  if (outSizePtr != 0) {
    store<i32>(outSizePtr, rep.w1 as i32);
  }
  return KERR_OK;
}

@no_alloc
export fn microPosixSetNetAddr(ctxPtr: usize, ip: i32, macPtr: usize): i32 {
  if (ctxPtr == 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);

  let macWord: i64 = 0 as i64;
  if (macPtr != 0) {
    for (let i: i32 = 0; i < 6; i++) {
      let b: i64 = (load<u8>(macPtr + (i as usize)) as i64) & (0xFF as i64);
      macWord = macWord | (b << ((i * 8) as i64));
    }
  }

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = NET_OP_SET_ADDR;
  req.w1 = ip as i64;
  req.w2 = macWord;

  let ipcRc: i32 = microPosixCallServer(ctx, "net" as usize, 3);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  return rep.w0 as i32;
}

@no_alloc
export fn microPosixSendUdp(
  ctxPtr: usize,
  dstIp: i32,
  srcPort: i32,
  dstPort: i32,
  payloadPtr: usize,
  len: i32
): i32 {
  if (ctxPtr == 0 || len < 0 || len > NET_MAX_UDP_PAYLOAD || dstPort <= 0) {
    return KERR_INVAL;
  }
  if (len > 0 && payloadPtr == 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  if ((len as usize) > v.sizeBytes) return KERR_INVAL;

  if (len > 0) {
    let wRc: i32 = vmoWrite(ctx.sharedVmoPtr, 0 as usize, payloadPtr, len);
    if (wRc < 0) return wRc;
    if (wRc != len) return KERR_IO;
  }

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = NET_OP_SEND_UDP;
  req.w1 = dstIp as i64;
  req.w2 = 0 as i64;
  req.w3 = len as i64;
  req.w4 = (dstPort & 0xFFFF) as i64;
  req.w5 = (srcPort > 0 ? srcPort : 0) as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_READ;

  let ipcRc: i32 = microPosixCallServer(ctx, "net" as usize, 3);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;
  return rep.w1 as i32;
}

@no_alloc
export fn microPosixRecvUdp(
  ctxPtr: usize,
  outSrcPortPtr: usize,
  outPayloadPtr: usize,
  maxLen: i32
): i32 {
  if (ctxPtr == 0 || maxLen <= 0 || outPayloadPtr == 0) return KERR_INVAL;
  let ctx: MicroPosixCtx = changetype<MicroPosixCtx>(ctxPtr);
  let v: Vmo = changetype<Vmo>(ctx.sharedVmoPtr);
  let reqMaxLen: i32 = (maxLen as usize) <= v.sizeBytes ? maxLen : (v.sizeBytes as i32);

  let reqPtr: usize = (&ctx.reqMsg0) as usize;
  memZero(reqPtr, sizeof(IpcMessage));
  let req: IpcMessage = changetype<IpcMessage>(reqPtr);
  req.w0 = NET_OP_RECV_UDP;
  req.w1 = 0 as i64;
  req.w2 = 0 as i64;
  req.w3 = reqMaxLen as i64;
  req.capCount = 1;
  req.cap0 = ctx.sharedVmoCap;
  req.rights0 = CAP_WRITE;

  let ipcRc: i32 = microPosixCallServer(ctx, "net" as usize, 3);
  if (ipcRc < 0) return ipcRc;

  let rep: IpcMessage = changetype<IpcMessage>((&ctx.repMsg0) as usize);
  let status: i32 = rep.w0 as i32;
  if (status < 0) return status;

  let nCopy: i32 = rep.w1 as i32;
  if (nCopy > maxLen) nCopy = maxLen;
  if (nCopy > 0) {
    let rRc: i32 = vmoRead(ctx.sharedVmoPtr, 0 as usize, outPayloadPtr, nCopy);
    if (rRc < 0) return rRc;
    if (rRc != nCopy) return KERR_IO;
  }
  if (outSrcPortPtr != 0) {
    store<i32>(outSrcPortPtr, rep.w4 as i32);
  }
  return nCopy;
}
