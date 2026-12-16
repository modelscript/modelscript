// SPDX-License-Identifier: AGPL-3.0-or-later
// User-Space Capability-Based Zero-Copy Presentation Compositor Server.
// Uses unforgeable IpcMessage.badge as surface/node ownerToken and composites client VMOs
// zero-copy into a display VMO, signaling release Notifications when buffers are retired.

import {
  CAP_HANDLE_INVALID,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOTSUP,
  KERR_OK,
  memZero,
} from "../core/types";
import { CAP_READ, CAP_RECV, CAP_SEND, CAP_WRITE } from "../cap/rights";
import {
  CAP_OBJ_ENDPOINT,
  CAP_OBJ_IORING,
  CAP_OBJ_NOTIFICATION,
  CAP_OBJ_VMO,
  capObjGet,
} from "../cap/objects";
import {
  IORING_OP_COMP_COMPOSE,
  IoBatchItemCtx,
  IoSqe,
  ioRingProcessBatch,
} from "../io/io_uring";
import {
  CapSlot,
  cspaceDelete,
  cspaceLastErr,
  cspaceSlotPtr,
} from "../cap/cspace";
import { Vmo, vmoPhysAt } from "../mm/vmo";
import { IpcMessage, ipcRecv, ipcReply, ipcTrySend } from "../micro/ipc";
import { MicroThread, microSchedThreadPtr } from "../micro/sched";
import { registryRegister } from "../config/registry";
import { MEDIA_KIND_VIDEO, PIX_FMT_RGBA8 } from "../../media/format";
import {
  MediaBufferPool,
  mediaPoolAcquireSlotProduce,
  mediaPoolAttachSlot,
  mediaPoolCommitProduce,
  mediaPoolInitAt,
  mediaPoolRequiredBytes,
} from "../../media/pool";
import {
  SCENE_NODE_OPAQUE,
  SCENE_NODE_VISIBLE,
  presentSceneBindSurface,
  presentSceneCreateNode,
  presentSceneCreateSurface,
  presentSceneInitAt,
  presentSceneSetFlags,
  presentSceneSetLayout,
} from "../../present/scene";
import {
  PresentCompositor,
  presentCompositorCommitSurface,
  presentCompositorComposeFrame,
  presentCompositorInit,
} from "../../present/compositor";
import {
  INPUT_EV_KEY_DOWN,
  INPUT_EV_KEY_UP,
  PresentInputEvent,
  PresentInputRouter,
  presentInputRegisterRoute,
  presentInputRouteEvent,
} from "../../present/input";
import { shellAckConfigure, shellConfigure, shellCreateToplevel } from "../../present/shell";
import { keymapUpdateModifier } from "../../present/keymap";
import { dataDevicePaste, dataDeviceSetSelection } from "../../present/data_device";
import { PresentOutput, presentOutputPtr } from "../../present/output";
import { DisplayBackend, inputBackendPollEvent } from "../drv/backends";

export const COMP_SVC_CREATE_SURFACE: i64 = 1;
export const COMP_SVC_SET_LAYOUT: i64 = 2;
export const COMP_SVC_COMMIT_VMO: i64 = 3;
export const COMP_SVC_COMPOSE: i64 = 4;
export const COMP_SVC_STATS: i64 = 5;
export const COMP_SVC_REGISTER_INPUT: i64 = 6;
export const COMP_SVC_SHELL_CREATE_TOPLEVEL: i64 = 7;
export const COMP_SVC_SHELL_CONFIGURE: i64 = 8;
export const COMP_SVC_SHELL_ACK_CONFIGURE: i64 = 9;
export const COMP_SVC_POLL_INPUT: i64 = 10;
export const COMP_SVC_DATA_SET_SELECTION: i64 = 11;
export const COMP_SVC_DATA_PASTE: i64 = 12;
export const COMP_SVC_OUTPUT_QUERY: i64 = 13;

export const COMP_MAX_SURFACES: i32 = 8;
export const COMP_SLOTS_PER_SURFACE: i32 = 4;

export struct CompositorScanoutArgs {
  ctxPtr: usize;
  dstPtr: usize;
  width: i32;
  height: i32;
  strideBytes: i32;
  frameSeq: i32;
}

export struct CompositorServer {
  cspacePtr: usize;
  objTblPtr: usize;
  scenePtr: usize;
  compPtr: usize;
  poolsPtr: usize;
  poolSlotsPtr: usize;
  ioRingPtr: usize;
  schedPtr: usize;
  scanoutFn: usize;
  scanoutCtxPtr: usize;
  inputRouterPtr: usize;
  displayBackendPtr: usize;
  inputBackendPtr: usize;
  shellMgrPtr: usize;
  outputMgrPtr: usize;
  dataDevPtr: usize;
  keymapPtr: usize;
  epHandle: i32;
  displayVmoHandle: i32;
  ioRingHandle: i32;
  reqCount: i32;
  errCount: i32;
  poolInitMask: i32;
  scanoutCount: i64;
  inputEventsDelivered: i64;
  inOutNodeId: i32;
  inOutLocalX: i32;
  inOutLocalY: i32;
  _padIn0: i32;
  inOutToken: i64;
  // Inline CompositorScanoutArgs packet (zero-alloc scanout callback)
  scanoutArgCtxPtr: usize;
  scanoutArgDstPtr: usize;
  scanoutArgWidth: i32;
  scanoutArgHeight: i32;
  scanoutArgStride: i32;
  scanoutArgSeq: i32;
  // Inline PresentInputEvent scratch packet (zero-alloc COMP_SVC_POLL_INPUT)
  pollEvKind: i32;
  pollEvX: i32;
  pollEvY: i32;
  pollEvKeyOrBtn: i32;
  pollEvTimestampNs: i64;
  // Next round-robin pool slot index per surface (up to 8 surfaces)
  nextSlot0: i32; nextSlot1: i32; nextSlot2: i32; nextSlot3: i32;
  nextSlot4: i32; nextSlot5: i32; nextSlot6: i32; nextSlot7: i32;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  rxMsg0: i64; rxMsg1: i64; rxMsg2: i64; rxMsg3: i64;
  rxMsg4: i64; rxMsg5: i64; rxMsg6: i64; rxMsg7: i64;
  rxMsg8: i64; rxMsg9: i64; rxMsg10: i64; rxMsg11: i64;
  txMsg0: i64; txMsg1: i64; txMsg2: i64; txMsg3: i64;
  txMsg4: i64; txMsg5: i64; txMsg6: i64; txMsg7: i64;
  txMsg8: i64; txMsg9: i64; txMsg10: i64; txMsg11: i64;
}

export fn compositorServerRequiredBytes(): i32 {
  return sizeof(CompositorServer) as i32;
}

export fn compositorServerPoolsRequiredBytes(): i32 {
  return COMP_MAX_SURFACES * (sizeof(MediaBufferPool) as i32);
}

export fn compositorServerPoolSlotsRequiredBytes(): i32 {
  return COMP_MAX_SURFACES * mediaPoolRequiredBytes(COMP_SLOTS_PER_SURFACE);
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
function surfacePoolPtr(srv: CompositorServer, sid: i32): usize {
  return srv.poolsPtr + ((sid * (sizeof(MediaBufferPool) as i32)) as usize);
}

@no_alloc
function surfacePoolSlotsPtr(srv: CompositorServer, sid: i32): usize {
  let perPool: i32 = mediaPoolRequiredBytes(COMP_SLOTS_PER_SURFACE);
  return srv.poolSlotsPtr + ((sid * perPool) as usize);
}

@no_alloc
function nextSurfaceSlot(srv: CompositorServer, sid: i32): i32 {
  let base: usize = (&srv.nextSlot0) as usize;
  let off: usize = (sid * 4) as usize;
  let cur: i32 = load<i32>(base + off);
  let nxt: i32 = (cur + 1) % COMP_SLOTS_PER_SURFACE;
  store<i32>(base + off, nxt);
  return cur;
}

@no_alloc
export fn compositorServerInitAt(
  srvPtr: usize,
  cspacePtr: usize,
  objTblPtr: usize,
  schedPtr: usize,
  epCap: i32,
  displayVmoCap: i32,
  dstWidth: i32,
  dstHeight: i32,
  dstStride: i32,
  clearRgba8: i32,
  scenePtr: usize,
  sceneMemPtr: usize,
  maxNodes: i32,
  maxSurfaces: i32,
  compPtr: usize,
  poolsPtr: usize,
  poolSlotsPtr: usize
): i32 {
  if (
    srvPtr == 0 || cspacePtr == 0 || objTblPtr == 0 || scenePtr == 0 ||
    sceneMemPtr == 0 || compPtr == 0 || poolsPtr == 0 || poolSlotsPtr == 0
  ) {
    return KERR_INVAL;
  }

  let epSlotPtr: usize = cspaceSlotPtr(cspacePtr, epCap, CAP_RECV);
  if (epSlotPtr == 0) return capErr(cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  if (capObjGet(objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;

  let dispSlotPtr: usize = cspaceSlotPtr(cspacePtr, displayVmoCap, CAP_READ | CAP_WRITE);
  if (dispSlotPtr == 0) return capErr(cspacePtr);
  let dispSlot: CapSlot = changetype<CapSlot>(dispSlotPtr);
  if (dispSlot.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
  let dispVmoPtr: usize = capObjGet(objTblPtr, dispSlot.objId, CAP_OBJ_VMO);
  if (dispVmoPtr == 0) return KERR_NOENT;
  let dispPhys: usize = vmoPhysAt(dispVmoPtr, 0);
  if (dispPhys == 0) return KERR_INVAL;
  let dispVmo: Vmo = changetype<Vmo>(dispVmoPtr);
  if ((dstStride * dstHeight) as usize > dispVmo.sizeBytes) return KERR_INVAL;

  if (presentSceneInitAt(scenePtr, sceneMemPtr, maxNodes, maxSurfaces) == 0) {
    return KERR_INVAL;
  }
  let cRc: i32 = presentCompositorInit(
    compPtr, scenePtr, 0 as usize, dispPhys, dstWidth, dstHeight, dstStride, clearRgba8, schedPtr
  );
  if (cRc != KERR_OK) return cRc;

  memZero(srvPtr, sizeof(CompositorServer));
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.cspacePtr = cspacePtr;
  srv.objTblPtr = objTblPtr;
  srv.scenePtr = scenePtr;
  srv.compPtr = compPtr;
  srv.poolsPtr = poolsPtr;
  srv.poolSlotsPtr = poolSlotsPtr;
  srv.epHandle = epCap;
  srv.displayVmoHandle = displayVmoCap;
  srv.ioRingHandle = CAP_HANDLE_INVALID;
  srv.schedPtr = schedPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetScanout(
  srvPtr: usize,
  scanoutFn: usize,
  scanoutCtxPtr: usize
): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.scanoutFn = scanoutFn;
  srv.scanoutCtxPtr = scanoutCtxPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetIoRing(srvPtr: usize, ioRingCap: i32): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  let rPtr: usize = resolveObjCap(
    srv.cspacePtr, srv.objTblPtr, ioRingCap, CAP_OBJ_IORING, CAP_READ | CAP_WRITE, &srv.errCount
  );
  if (rPtr == 0) return srv.errCount;
  srv.ioRingHandle = ioRingCap;
  srv.ioRingPtr = rPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetInputRouter(srvPtr: usize, routerPtr: usize): i32 {
  if (srvPtr == 0 || routerPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.inputRouterPtr = routerPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetDisplayBackend(srvPtr: usize, dispBackendPtr: usize): i32 {
  if (srvPtr == 0 || dispBackendPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  let db: DisplayBackend = changetype<DisplayBackend>(dispBackendPtr);
  srv.displayBackendPtr = dispBackendPtr;
  srv.scanoutFn = db.scanoutFn;
  srv.scanoutCtxPtr = db.devPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetInputBackend(srvPtr: usize, inBackendPtr: usize): i32 {
  if (srvPtr == 0 || inBackendPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.inputBackendPtr = inBackendPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetShell(srvPtr: usize, shellMgrPtr: usize): i32 {
  if (srvPtr == 0 || shellMgrPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.shellMgrPtr = shellMgrPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetOutputMgr(srvPtr: usize, outMgrPtr: usize): i32 {
  if (srvPtr == 0 || outMgrPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.outputMgrPtr = outMgrPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetDataDevice(srvPtr: usize, dataDevPtr: usize): i32 {
  if (srvPtr == 0 || dataDevPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.dataDevPtr = dataDevPtr;
  return KERR_OK;
}

@no_alloc
export fn compositorServerSetKeymap(srvPtr: usize, keymapPtr: usize): i32 {
  if (srvPtr == 0 || keymapPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  srv.keymapPtr = keymapPtr;
  return KERR_OK;
}

@no_alloc
function maybeInvokeScanout(srv: CompositorServer): void {
  if (srv.scanoutFn == 0 || srv.compPtr == 0) return;
  let comp: PresentCompositor = changetype<PresentCompositor>(srv.compPtr);
  srv.scanoutArgCtxPtr = srv.scanoutCtxPtr;
  srv.scanoutArgDstPtr = comp.dstPtr;
  srv.scanoutArgWidth = comp.dstWidth;
  srv.scanoutArgHeight = comp.dstHeight;
  srv.scanoutArgStride = comp.dstStride;
  srv.scanoutArgSeq = comp.framesComposed as i32;
  callIndirect1(srv.scanoutFn, (&srv.scanoutArgCtxPtr) as usize);
  srv.scanoutCount = srv.scanoutCount + (1 as i64);
}

@no_alloc
export fn compositorServerRegister(srvPtr: usize, regPtr: usize): i32 {
  if (srvPtr == 0 || regPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  let epSlotPtr: usize = cspaceSlotPtr(srv.cspacePtr, srv.epHandle, CAP_RECV);
  if (epSlotPtr == 0) return capErr(srv.cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  return registryRegister(regPtr, "compositor" as usize, 10, epSlot.objId, srv.epHandle);
}

@no_alloc
export fn compositorServerHandleIpcOnce(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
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
  let ownerToken: i64 = rx.badge;
  let status: i32 = KERR_OK;
  srv.reqCount = srv.reqCount + 1;

  if (op == COMP_SVC_CREATE_SURFACE) {
    let w: i32 = rx.w1 as i32;
    let h: i32 = rx.w2 as i32;
    let stride: i32 = rx.w3 > (0 as i64) ? (rx.w3 as i32) : (w * 4);
    let pixFmt: i32 = rx.w4 > (0 as i64) ? (rx.w4 as i32) : PIX_FMT_RGBA8;
    let sid: i32 = presentSceneCreateSurface(srv.scenePtr, w, h, stride, pixFmt, ownerToken);
    if (sid < 0 || sid >= COMP_MAX_SURFACES) {
      status = sid < 0 ? sid : KERR_INVAL;
    } else {
      let nid: i32 = presentSceneCreateNode(srv.scenePtr, 0, ownerToken);
      if (nid < 0) {
        status = nid;
      } else {
        let bRc: i32 = presentSceneBindSurface(srv.scenePtr, nid, sid, ownerToken);
        if (bRc != KERR_OK) {
          status = bRc;
        } else {
          let poolPtr: usize = surfacePoolPtr(srv, sid);
          let slotsPtr: usize = surfacePoolSlotsPtr(srv, sid);
          mediaPoolInitAt(poolPtr, slotsPtr, COMP_SLOTS_PER_SURFACE, stride * h, MEDIA_KIND_VIDEO);
          srv.poolInitMask = srv.poolInitMask | (1 << sid);
          tx.w1 = sid as i64;
          tx.w2 = nid as i64;
        }
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_SET_LAYOUT) {
    let nodeId: i32 = rx.w1 as i32;
    let x: i32 = rx.w2 as i32;
    let y: i32 = rx.w3 as i32;
    let w: i32 = (rx.w4 >> 32) as i32;
    let h: i32 = (rx.w4 & (0xFFFFFFFF as i64)) as i32;
    let zOrder: i32 = (rx.w5 >> 32) as i32;
    let opacity255: i32 = (rx.w5 & (0xFFFF as i64)) as i32;
    let opaqueFlag: i32 = ((rx.w5 >> 16) & (1 as i64)) as i32;
    let opacity: i32 = opacity255 > 0 ? opacity255 : 255;

    status = presentSceneSetLayout(srv.scenePtr, nodeId, ownerToken, x, y, w, h, zOrder, opacity);
    if (status == KERR_OK && opaqueFlag != 0) {
      presentSceneSetFlags(srv.scenePtr, nodeId, ownerToken, SCENE_NODE_VISIBLE | SCENE_NODE_OPAQUE);
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_COMMIT_VMO) {
    let sid: i32 = rx.w1 as i32;
    let byteLen: i32 = rx.w2 as i32;
    if (sid < 0 || sid >= COMP_MAX_SURFACES || (srv.poolInitMask & (1 << sid)) == 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let vmoPtr: usize = resolveObjCap(
        srv.cspacePtr, srv.objTblPtr, rx.cap0, CAP_OBJ_VMO, CAP_READ, &srv.errCount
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
          let relNotifPtr: usize = 0 as usize;
          if (rx.capCount >= 2 && rx.cap1 >= 0) {
            relNotifPtr = resolveObjCap(
              srv.cspacePtr, srv.objTblPtr, rx.cap1, CAP_OBJ_NOTIFICATION, 0, &srv.errCount
            );
          }
          let poolPtr: usize = surfacePoolPtr(srv, sid);
          let slotIdx: i32 = nextSurfaceSlot(srv, sid);
          status = mediaPoolAttachSlot(poolPtr, slotIdx, phys, sz, rx.cap0);
          if (status == KERR_OK) {
            status = mediaPoolAcquireSlotProduce(poolPtr, slotIdx);
            if (status == KERR_OK) {
              status = mediaPoolCommitProduce(poolPtr, slotIdx, rx.w3, 1, 1);
            }
            if (status == KERR_OK) {
              status = presentCompositorCommitSurface(
                srv.compPtr, sid, ownerToken, poolPtr, slotIdx, relNotifPtr
              );
            }
          }
        }
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_COMPOSE) {
    let rc: i32 = presentCompositorComposeFrame(srv.compPtr, rx.w1);
    if (rc < 0) {
      status = rc;
    } else {
      if (rc == 1) {
        maybeInvokeScanout(srv);
      }
      status = KERR_OK;
      tx.w1 = rc as i64;
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_STATS) {
    let comp: PresentCompositor = changetype<PresentCompositor>(srv.compPtr);
    tx.w0 = KERR_OK as i64;
    tx.w1 = comp.framesComposed;
    tx.w2 = comp.framesSkipped;
    tx.w3 = srv.reqCount as i64;
  } else if (op == COMP_SVC_REGISTER_INPUT) {
    if (srv.inputRouterPtr == 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let inputEpPtr: usize = resolveObjCap(
        srv.cspacePtr, srv.objTblPtr, rx.cap0, CAP_OBJ_ENDPOINT, CAP_SEND, &srv.errCount
      );
      if (inputEpPtr == 0) {
        status = srv.errCount;
      } else {
        status = presentInputRegisterRoute(srv.inputRouterPtr, ownerToken, inputEpPtr);
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_SHELL_CREATE_TOPLEVEL) {
    if (srv.shellMgrPtr == 0) {
      status = KERR_INVAL;
    } else {
      let nodeId: i32 = rx.w1 as i32;
      let surfId: i32 = rx.w2 as i32;
      let shId: i32 = shellCreateToplevel(srv.shellMgrPtr, nodeId, surfId, ownerToken);
      if (shId < 0) {
        status = shId;
      } else {
        tx.w1 = shId as i64;
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_SHELL_CONFIGURE) {
    if (srv.shellMgrPtr == 0) {
      status = KERR_INVAL;
    } else {
      let shId: i32 = rx.w1 as i32;
      let cw: i32 = rx.w2 as i32;
      let ch: i32 = rx.w3 as i32;
      let stFlags: i32 = rx.w4 as i32;
      let serial: i32 = shellConfigure(srv.shellMgrPtr, shId, cw, ch, stFlags);
      if (serial < 0) {
        status = serial;
      } else {
        tx.w1 = serial as i64;
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_SHELL_ACK_CONFIGURE) {
    if (srv.shellMgrPtr == 0) {
      status = KERR_INVAL;
    } else {
      let shId: i32 = rx.w1 as i32;
      let serial: i32 = rx.w2 as i32;
      status = shellAckConfigure(srv.shellMgrPtr, shId, ownerToken, serial);
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_POLL_INPUT) {
    if (srv.inputBackendPtr == 0) {
      status = KERR_INVAL;
    } else {
      let evPtr: usize = (&srv.pollEvKind) as usize;
      let pRc: i32 = inputBackendPollEvent(srv.inputBackendPtr, evPtr, rx.w1);
      if (pRc < 0) {
        status = pRc;
      } else if (pRc == 0) {
        tx.w1 = 0 as i64;
      } else {
        tx.w1 = srv.pollEvKind as i64;
        tx.w2 = srv.pollEvKeyOrBtn as i64;
        tx.w3 = -1 as i64;
        if (srv.keymapPtr != 0 && (srv.pollEvKind == INPUT_EV_KEY_DOWN || srv.pollEvKind == INPUT_EV_KEY_UP)) {
          keymapUpdateModifier(
            srv.keymapPtr,
            srv.pollEvKeyOrBtn,
            srv.pollEvKind == INPUT_EV_KEY_DOWN ? 1 : 0
          );
        }
        if (srv.inputRouterPtr != 0) {
          let rEp: usize = presentInputRouteEvent(
            srv.inputRouterPtr,
            srv.scenePtr,
            evPtr,
            &srv.inOutNodeId,
            &srv.inOutToken,
            &srv.inOutLocalX,
            &srv.inOutLocalY
          );
          if (rEp != 0) {
            tx.w3 = srv.inOutNodeId as i64;
            srv.inputEventsDelivered = srv.inputEventsDelivered + (1 as i64);
          }
        }
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_DATA_SET_SELECTION) {
    if (srv.dataDevPtr == 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let focusedTok: i64 = ownerToken;
      if (srv.inputRouterPtr != 0) {
        let fTok: i64 = changetype<PresentInputRouter>(srv.inputRouterPtr).focusedToken;
        if (fTok != (0 as i64)) focusedTok = fTok;
      }
      status = dataDeviceSetSelection(
        srv.dataDevPtr,
        ownerToken,
        focusedTok,
        rx.cap0,
        rx.w1 as i32,
        rx.w2 as i32,
        rx.w3 as i32
      );
      if (status == KERR_OK) {
        // Keep transferred clipboard VMO capability alive in srv.cspacePtr for later paste derivation
        rx.cap0 = CAP_HANDLE_INVALID;
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_DATA_PASTE) {
    if (srv.dataDevPtr == 0) {
      status = KERR_INVAL;
    } else {
      let focusedTok: i64 = ownerToken;
      if (srv.inputRouterPtr != 0) {
        let fTok: i64 = changetype<PresentInputRouter>(srv.inputRouterPtr).focusedToken;
        if (fTok != (0 as i64)) focusedTok = fTok;
      }
      let sTid: i32 = rx.senderTid;
      let sPtr: usize = sTid >= 0 ? microSchedThreadPtr(schedPtr, sTid) : (0 as usize);
      let dstCs: usize = sPtr != 0 ? changetype<MicroThread>(sPtr).cspacePtr : srv.cspacePtr;
      srv.inOutLocalX = 0;
      let capOrErr: i32 = dataDevicePaste(
        srv.dataDevPtr,
        ownerToken,
        focusedTok,
        dstCs,
        rx.w1 as i32,
        &srv.inOutLocalX
      );
      if (capOrErr < 0) {
        status = capOrErr;
      } else {
        tx.w1 = capOrErr as i64;
        tx.w2 = srv.inOutLocalX as i64;
      }
    }
    tx.w0 = status as i64;
  } else if (op == COMP_SVC_OUTPUT_QUERY) {
    if (srv.outputMgrPtr == 0) {
      status = KERR_INVAL;
    } else {
      let opPtr: usize = presentOutputPtr(srv.outputMgrPtr, rx.w1 as i32);
      if (opPtr == 0) {
        status = KERR_NOENT;
      } else {
        let o: PresentOutput = changetype<PresentOutput>(opPtr);
        tx.w1 = ((o.width as i64) << 32) | ((o.height as i64) & (0xFFFFFFFF as i64));
        tx.w2 = o.refreshMhz as i64;
        tx.w3 = ((o.scaleNum as i64) << 16) | ((o.scaleDen as i64) & (0xFFFF as i64));
      }
    }
    tx.w0 = status as i64;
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
function compositorIoRingHandler(itemCtxPtr: usize): i32 {
  if (itemCtxPtr == 0) return KERR_INVAL;
  let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(itemCtxPtr);
  let sqe: IoSqe = changetype<IoSqe>(item.sqePtr);
  let srv: CompositorServer = changetype<CompositorServer>(item.ctxPtr);

  if (sqe.opcode == IORING_OP_COMP_COMPOSE) {
    let tsNs: i64 = sqe.offset != (0 as i64) ? sqe.offset : item.nowNs;
    let rc: i32 = presentCompositorComposeFrame(srv.compPtr, tsNs);
    if (rc == 1) {
      maybeInvokeScanout(srv);
    }
    item.handled = 1;
    item.res = rc as i64;
    return rc < 0 ? rc : KERR_OK;
  }

  item.handled = 1;
  item.res = KERR_NOTSUP as i64;
  return KERR_NOTSUP;
}

@no_alloc
export fn compositorServerProcessIoRing(srvPtr: usize, schedPtr: usize, nowNs: i64): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  if (srv.ioRingPtr == 0) return KERR_INVAL;
  srv.schedPtr = schedPtr;
  return ioRingProcessBatch(srv.ioRingPtr, fnAddr(compositorIoRingHandler), srvPtr, nowNs);
}

@no_alloc
export fn compositorServerDispatchInput(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32,
  evPtr: usize
): i32 {
  if (srvPtr == 0 || schedPtr == 0 || evPtr == 0) return KERR_INVAL;
  let srv: CompositorServer = changetype<CompositorServer>(srvPtr);
  if (srv.inputRouterPtr == 0 || srv.scenePtr == 0) return KERR_INVAL;

  let targetEpPtr: usize = presentInputRouteEvent(
    srv.inputRouterPtr,
    srv.scenePtr,
    evPtr,
    &srv.inOutNodeId,
    &srv.inOutToken,
    &srv.inOutLocalX,
    &srv.inOutLocalY
  );
  if (targetEpPtr == 0) return KERR_NOENT;

  let ev: PresentInputEvent = changetype<PresentInputEvent>(evPtr);
  let txPtr: usize = (&srv.txMsg0) as usize;
  memZero(txPtr, sizeof(IpcMessage));
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  tx.w0 = ev.kind as i64;
  tx.w1 = srv.inOutLocalX as i64;
  tx.w2 = srv.inOutLocalY as i64;
  tx.w3 = ev.keyOrBtn as i64;
  tx.w4 = srv.inOutNodeId as i64;
  tx.w5 = ev.timestampNs;

  let rc: i32 = ipcTrySend(schedPtr, targetEpPtr, serverTid, txPtr, srv.inOutToken);
  if (rc == KERR_OK) {
    srv.inputEventsDelivered = srv.inputEventsDelivered + (1 as i64);
  }
  return rc;
}
