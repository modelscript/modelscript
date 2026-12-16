// SPDX-License-Identifier: AGPL-3.0-or-later
// User-Space Architecture-Neutral Network Server.
// Wraps std/net/netstack (ARP, IPv4, UDP), communicates strictly via CSpace capabilities
// (Endpoint, Vmo, IoRing, Notification), and supports deterministic TX->RX loopback delivery.
import {
  CAP_HANDLE_INVALID,
  KERR_AGAIN,
  KERR_BADCAP,
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_NOTSUP,
  KERR_OK,
  PAGE_SIZE,
  memCopy,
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
  IORING_OP_NET_RX,
  IORING_OP_NET_TX,
  IoBatchItemCtx,
  IoSqe,
  ioRingProcessBatch,
} from "../io/io_uring";
import { registryRegister } from "../config/registry";
import {
  getBe16,
  getBe32,
  netBuildArpRequest,
  netBuildUdpPacket,
  netIsArpReplyFrom,
  netParseUdpPayload,
} from "../../net/netstack";

export const NET_OP_SET_ADDR: i64 = 1;
export const NET_OP_SEND_UDP: i64 = 2;
export const NET_OP_RECV_UDP: i64 = 3;
export const NET_OP_BUILD_ARP: i64 = 4;
export const NET_OP_CHECK_ARP: i64 = 5;

export const NET_MAX_RING_SLOTS: i32 = 8;
export const NET_PKT_SLOT_STRIDE: i32 = 2048;
export const NET_MAX_FRAME_BYTES: i32 = 1536;
export const NET_MAX_UDP_PAYLOAD: i32 = 1472;

export struct NetPktDesc {
  vmoOffset: i32;
  frameLen: i32;
  flags: i32;
  used: i32;
}

export struct NetServer {
  cspacePtr: usize;
  objTblPtr: usize;
  regPtr: usize;
  ringPtr: usize;
  epHandle: i32;
  pktVmoHandle: i32;
  ioRingHandle: i32;
  notifHandle: i32;
  localIp: i32;
  netmask: i32;
  gatewayIp: i32;
  loopbackEnabled: i32;
  txDescsPtr: usize;
  rxDescsPtr: usize;
  txScratchPtr: usize;
  rxScratchPtr: usize;
  txCap: i32;
  txHead: i32;
  txTail: i32;
  txCount: i32;
  rxCap: i32;
  rxHead: i32;
  rxTail: i32;
  rxCount: i32;
  txPackets: i32;
  rxPackets: i32;
  loopbackPackets: i32;
  arpReplyCount: i32;
  reqCount: i32;
  errCount: i32;
  tmpPort: i32;
  _pad0: i32;
  // 8-byte aligned MAC storage (first 6 bytes used for localMac / peerMac)
  localMacWord: i64;
  peerMacWord: i64;
  // Inline scratch IpcMessage buffers (96 bytes each = 12 * i64)
  rxMsg0: i64; rxMsg1: i64; rxMsg2: i64; rxMsg3: i64;
  rxMsg4: i64; rxMsg5: i64; rxMsg6: i64; rxMsg7: i64;
  rxMsg8: i64; rxMsg9: i64; rxMsg10: i64; rxMsg11: i64;
  txMsg0: i64; txMsg1: i64; txMsg2: i64; txMsg3: i64;
  txMsg4: i64; txMsg5: i64; txMsg6: i64; txMsg7: i64;
  txMsg8: i64; txMsg9: i64; txMsg10: i64; txMsg11: i64;
}

export fn netServerRequiredBytes(): i32 {
  return (
    sizeof(NetServer) +
    NET_MAX_RING_SLOTS * sizeof(NetPktDesc) * 2 +
    NET_PKT_SLOT_STRIDE * 2
  );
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
  if (m.capCount > 0 && m.cap0 >= 0) cspaceDelete(csPtr, m.cap0);
  if (m.capCount > 1 && m.cap1 >= 0) cspaceDelete(csPtr, m.cap1);
  if (m.capCount > 2 && m.cap2 >= 0) cspaceDelete(csPtr, m.cap2);
  if (m.capCount > 3 && m.cap3 >= 0) cspaceDelete(csPtr, m.cap3);
}

@no_alloc
function setDefaultMac(ptr: usize, lastByte: u8): void {
  store<u8>(ptr + (0 as usize), 0x02 as u8);
  store<u8>(ptr + (1 as usize), 0x00 as u8);
  store<u8>(ptr + (2 as usize), 0x00 as u8);
  store<u8>(ptr + (3 as usize), 0x00 as u8);
  store<u8>(ptr + (4 as usize), 0x00 as u8);
  store<u8>(ptr + (5 as usize), lastByte);
}

@no_alloc
export fn netServerInitAt(
  srvPtr: usize,
  cspacePtr: usize,
  objTblPtr: usize,
  regPtr: usize,
  epCap: i32,
  pktVmoCap: i32,
  ringPtr: usize
): i32 {
  if (srvPtr == 0 || cspacePtr == 0 || objTblPtr == 0) return KERR_INVAL;

  let epSlotPtr: usize = cspaceSlotPtr(cspacePtr, epCap, CAP_RECV);
  if (epSlotPtr == 0) return capErr(cspacePtr);
  let epSlot: CapSlot = changetype<CapSlot>(epSlotPtr);
  if (epSlot.objKind != CAP_OBJ_ENDPOINT) return KERR_BADCAP;
  if (capObjGet(objTblPtr, epSlot.objId, CAP_OBJ_ENDPOINT) == 0) return KERR_NOENT;

  let pktSlotPtr: usize = cspaceSlotPtr(cspacePtr, pktVmoCap, CAP_READ | CAP_WRITE);
  if (pktSlotPtr == 0) return capErr(cspacePtr);
  let pktSlot: CapSlot = changetype<CapSlot>(pktSlotPtr);
  if (pktSlot.objKind != CAP_OBJ_VMO) return KERR_BADCAP;
  let pktVmoPtr: usize = capObjGet(objTblPtr, pktSlot.objId, CAP_OBJ_VMO);
  if (pktVmoPtr == 0) return KERR_NOENT;

  let pktVmo: Vmo = changetype<Vmo>(pktVmoPtr);
  let totalSlots: i32 = (pktVmo.sizeBytes as i32) / NET_PKT_SLOT_STRIDE;
  if (totalSlots < 2) return KERR_NOSPC;
  let maxSlots: i32 = totalSlots > (NET_MAX_RING_SLOTS * 2) ? (NET_MAX_RING_SLOTS * 2) : totalSlots;
  let txCap: i32 = maxSlots / 2;
  let rxCap: i32 = maxSlots - txCap;

  let totalBytes: i32 = netServerRequiredBytes();
  memZero(srvPtr, totalBytes);

  let txDescsPtr: usize = srvPtr + (sizeof(NetServer) as usize);
  let rxDescsPtr: usize = txDescsPtr + ((NET_MAX_RING_SLOTS * sizeof(NetPktDesc)) as usize);
  let txScratchPtr: usize = rxDescsPtr + ((NET_MAX_RING_SLOTS * sizeof(NetPktDesc)) as usize);
  let rxScratchPtr: usize = txScratchPtr + (NET_PKT_SLOT_STRIDE as usize);

  let srv: NetServer = changetype<NetServer>(srvPtr);
  srv.cspacePtr = cspacePtr;
  srv.objTblPtr = objTblPtr;
  srv.regPtr = regPtr;
  srv.ringPtr = ringPtr;
  srv.epHandle = epCap;
  srv.pktVmoHandle = pktVmoCap;
  srv.ioRingHandle = CAP_HANDLE_INVALID;
  srv.notifHandle = CAP_HANDLE_INVALID;
  srv.localIp = (10 << 24) | (0 << 16) | (2 << 8) | 15; // 10.0.2.15
  srv.netmask = (255 << 24) | (255 << 16) | (255 << 8) | 0;
  srv.gatewayIp = (10 << 24) | (0 << 16) | (2 << 8) | 2;
  srv.loopbackEnabled = 1;
  srv.txDescsPtr = txDescsPtr;
  srv.rxDescsPtr = rxDescsPtr;
  srv.txScratchPtr = txScratchPtr;
  srv.rxScratchPtr = rxScratchPtr;
  srv.txCap = txCap;
  srv.txHead = 0;
  srv.txTail = 0;
  srv.txCount = 0;
  srv.rxCap = rxCap;
  srv.rxHead = 0;
  srv.rxTail = 0;
  srv.rxCount = 0;

  setDefaultMac((&srv.localMacWord) as usize, 0x01 as u8);
  setDefaultMac((&srv.peerMacWord) as usize, 0x02 as u8);

  for (let i: i32 = 0; i < txCap; i++) {
    let d: NetPktDesc = changetype<NetPktDesc>(txDescsPtr + ((i * sizeof(NetPktDesc)) as usize));
    d.vmoOffset = i * NET_PKT_SLOT_STRIDE;
    d.frameLen = 0;
    d.flags = 0;
    d.used = 0;
  }
  for (let i: i32 = 0; i < rxCap; i++) {
    let d: NetPktDesc = changetype<NetPktDesc>(rxDescsPtr + ((i * sizeof(NetPktDesc)) as usize));
    d.vmoOffset = (txCap + i) * NET_PKT_SLOT_STRIDE;
    d.frameLen = 0;
    d.flags = 0;
    d.used = 0;
  }

  if (regPtr != 0) {
    let regRc: i32 = registryRegister(
      regPtr,
      "net" as usize,
      3,
      epSlot.objId,
      epCap
    );
    if (regRc < 0) return regRc;
  }

  return KERR_OK;
}

@no_alloc
export fn netServerSetCaps(srvPtr: usize, ioRingCap: i32, notifCap: i32): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: NetServer = changetype<NetServer>(srvPtr);
  if (srv.cspacePtr == 0 || srv.objTblPtr == 0) return KERR_INVAL;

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

  if (notifCap >= 0) {
    let sPtr: usize = cspaceSlotPtr(srv.cspacePtr, notifCap, 0);
    if (sPtr == 0) return capErr(srv.cspacePtr);
    let s: CapSlot = changetype<CapSlot>(sPtr);
    if (s.objKind != CAP_OBJ_NOTIFICATION) return KERR_BADCAP;
    if (capObjGet(srv.objTblPtr, s.objId, CAP_OBJ_NOTIFICATION) == 0) return KERR_NOENT;
    srv.notifHandle = notifCap;
  }

  return KERR_OK;
}

@no_alloc
export fn netServerSetLoopback(srvPtr: usize, enabled: i32): void {
  if (srvPtr == 0) return;
  changetype<NetServer>(srvPtr).loopbackEnabled = enabled != 0 ? 1 : 0;
}

@no_alloc
function enqueueTxFrame(srv: NetServer, framePtr: usize, frameLen: i32): i32 {
  if (frameLen <= 0 || frameLen > NET_MAX_FRAME_BYTES) return KERR_INVAL;

  let pktVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.pktVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (pktVmoPtr == 0) return srv.errCount;

  if (srv.txCount >= srv.txCap && srv.loopbackEnabled != 0) {
    netServerPumpLoopback(srv as usize);
  }
  if (srv.txCount >= srv.txCap) return KERR_NOSPC;

  let slotIdx: i32 = srv.txTail;
  let d: NetPktDesc = changetype<NetPktDesc>(
    srv.txDescsPtr + ((slotIdx * sizeof(NetPktDesc)) as usize)
  );
  let wRc: i32 = vmoWrite(pktVmoPtr, d.vmoOffset as usize, framePtr, frameLen);
  if (wRc < 0) return wRc;
  if (wRc != frameLen) return KERR_IO;

  d.frameLen = frameLen;
  d.used = 1;
  srv.txTail = (slotIdx + 1) % srv.txCap;
  srv.txCount = srv.txCount + 1;
  srv.txPackets = srv.txPackets + 1;
  return KERR_OK;
}

@no_alloc
function enqueueRxFrame(srv: NetServer, framePtr: usize, frameLen: i32): i32 {
  if (frameLen <= 0 || frameLen > NET_MAX_FRAME_BYTES) return KERR_INVAL;
  if (srv.rxCount >= srv.rxCap) return KERR_NOSPC;

  let pktVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.pktVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (pktVmoPtr == 0) return srv.errCount;

  let slotIdx: i32 = srv.rxTail;
  let d: NetPktDesc = changetype<NetPktDesc>(
    srv.rxDescsPtr + ((slotIdx * sizeof(NetPktDesc)) as usize)
  );
  let wRc: i32 = vmoWrite(pktVmoPtr, d.vmoOffset as usize, framePtr, frameLen);
  if (wRc < 0) return wRc;
  if (wRc != frameLen) return KERR_IO;

  d.frameLen = frameLen;
  d.used = 1;
  srv.rxTail = (slotIdx + 1) % srv.rxCap;
  srv.rxCount = srv.rxCount + 1;
  srv.rxPackets = srv.rxPackets + 1;
  return KERR_OK;
}

@no_alloc
export fn netServerPumpLoopback(srvPtr: usize): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: NetServer = changetype<NetServer>(srvPtr);
  let pktVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.pktVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (pktVmoPtr == 0) return srv.errCount;

  let moved: i32 = 0;
  while (srv.txCount > 0 && srv.rxCount < srv.rxCap) {
    let txSlot: i32 = srv.txHead;
    let txDesc: NetPktDesc = changetype<NetPktDesc>(
      srv.txDescsPtr + ((txSlot * sizeof(NetPktDesc)) as usize)
    );
    let flen: i32 = txDesc.frameLen;
    if (flen > 0 && flen <= NET_MAX_FRAME_BYTES) {
      let rRc: i32 = vmoRead(pktVmoPtr, txDesc.vmoOffset as usize, srv.rxScratchPtr, flen);
      if (rRc != flen) break;

      if (netIsArpReplyFrom(srv.rxScratchPtr, flen, srv.localIp) != 0) {
        srv.arpReplyCount = srv.arpReplyCount + 1;
      }

      let rxSlot: i32 = srv.rxTail;
      let rxDesc: NetPktDesc = changetype<NetPktDesc>(
        srv.rxDescsPtr + ((rxSlot * sizeof(NetPktDesc)) as usize)
      );
      let wRc: i32 = vmoWrite(pktVmoPtr, rxDesc.vmoOffset as usize, srv.rxScratchPtr, flen);
      if (wRc != flen) break;

      rxDesc.frameLen = flen;
      rxDesc.used = 1;
      srv.rxTail = (rxSlot + 1) % srv.rxCap;
      srv.rxCount = srv.rxCount + 1;
      srv.rxPackets = srv.rxPackets + 1;
      srv.loopbackPackets = srv.loopbackPackets + 1;
      moved += 1;
    }

    txDesc.used = 0;
    txDesc.frameLen = 0;
    srv.txHead = (txSlot + 1) % srv.txCap;
    srv.txCount = srv.txCount - 1;
  }

  return moved;
}

@no_alloc
export fn netServerHandleIpcOnce(
  srvPtr: usize,
  schedPtr: usize,
  serverTid: i32
): i32 {
  if (srvPtr == 0 || schedPtr == 0) return KERR_INVAL;
  let srv: NetServer = changetype<NetServer>(srvPtr);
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
  if (recvRc != KERR_OK) return recvRc;

  let rx: IpcMessage = changetype<IpcMessage>(rxPtr);
  let tx: IpcMessage = changetype<IpcMessage>(txPtr);
  let op: i64 = rx.w0;
  let status: i32 = KERR_OK;

  srv.reqCount = srv.reqCount + 1;

  if (op == NET_OP_SET_ADDR) {
    srv.localIp = rx.w1 as i32;
    if (rx.w2 != (0 as i64)) {
      srv.localMacWord = rx.w2;
    }
    if (rx.w3 != (0 as i64)) {
      srv.netmask = rx.w3 as i32;
    }
    if (rx.w4 != (0 as i64)) {
      srv.gatewayIp = rx.w4 as i32;
    }
    tx.w1 = srv.localIp as i64;
  } else if (op == NET_OP_SEND_UDP) {
    let dstIp: i32 = rx.w1 as i32;
    let vmoOff: usize = rx.w2 as usize;
    let payloadLen: i32 = rx.w3 as i32;
    let rawPort: i64 = rx.w4;
    let srcPort: i32 = rx.w5 > (0 as i64) ? (rx.w5 as i32) : 49152;
    let dstPort: i32 = (rawPort & (0xFFFF as i64)) as i32;
    if (rx.w5 == (0 as i64) && ((rawPort >> 16) & (0xFFFF as i64)) != (0 as i64)) {
      srcPort = ((rawPort >> 16) & (0xFFFF as i64)) as i32;
    }

    if (rx.w2 < (0 as i64) || payloadLen < 0 || payloadLen > NET_MAX_UDP_PAYLOAD || dstPort <= 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        rx.cap0,
        CAP_READ,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        let cv: Vmo = changetype<Vmo>(clientVmoPtr);
        if (vmoOff + (payloadLen as usize) > cv.sizeBytes || vmoOff + (payloadLen as usize) < vmoOff) {
          status = KERR_INVAL;
        } else {
          let rRc: i32 = payloadLen > 0
            ? vmoRead(clientVmoPtr, vmoOff, srv.rxScratchPtr, payloadLen)
            : 0;
          if (rRc < 0) {
            status = rRc;
          } else {
            let frameLen: i32 = netBuildUdpPacket(
              srv.txScratchPtr,
              (&srv.localMacWord) as usize,
              (&srv.peerMacWord) as usize,
              srv.localIp,
              dstIp,
              srcPort,
              dstPort,
              srv.rxScratchPtr,
              payloadLen
            );
            status = enqueueTxFrame(srv, srv.txScratchPtr, frameLen);
            if (status == KERR_OK && (srv.loopbackEnabled != 0 || dstIp == srv.localIp || dstIp == 0x7F000001)) {
              netServerPumpLoopback(srvPtr);
            }
            if (status == KERR_OK) {
              tx.w1 = payloadLen as i64;
              tx.w2 = frameLen as i64;
            }
          }
        }
      }
    }
  } else if (op == NET_OP_RECV_UDP) {
    let expectedPort: i32 = rx.w1 as i32;
    let vmoOff: usize = rx.w2 as usize;
    let maxLen: i32 = rx.w3 as i32;

    if (rx.w2 < (0 as i64) || maxLen <= 0) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        rx.cap0,
        CAP_WRITE,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        let cv: Vmo = changetype<Vmo>(clientVmoPtr);
        if (vmoOff + (maxLen as usize) > cv.sizeBytes || vmoOff + (maxLen as usize) < vmoOff) {
          status = KERR_INVAL;
        } else {
          if (srv.rxCount == 0 && srv.txCount > 0 && srv.loopbackEnabled != 0) {
            netServerPumpLoopback(srvPtr);
          }
          if (srv.rxCount <= 0) {
            status = KERR_AGAIN;
          } else {
            let pktVmoPtr: usize = resolveVmoCap(
              srv.cspacePtr,
              srv.objTblPtr,
              srv.pktVmoHandle,
              CAP_READ | CAP_WRITE,
              &srv.errCount
            );
            if (pktVmoPtr == 0) {
              status = srv.errCount;
            } else {
              let rxSlot: i32 = srv.rxHead;
              let rxDesc: NetPktDesc = changetype<NetPktDesc>(
                srv.rxDescsPtr + ((rxSlot * sizeof(NetPktDesc)) as usize)
              );
              let flen: i32 = rxDesc.frameLen;
              let rRc: i32 = vmoRead(pktVmoPtr, rxDesc.vmoOffset as usize, srv.rxScratchPtr, flen);
              if (rRc != flen) {
                status = KERR_IO;
              } else {
                srv.tmpPort = 0;
                let pLen: i32 = netParseUdpPayload(
                  srv.rxScratchPtr,
                  flen,
                  (&srv.tmpPort) as usize,
                  srv.txScratchPtr
                );
                if (pLen < 0) {
                  status = KERR_AGAIN;
                } else if (expectedPort > 0 && srv.tmpPort != expectedPort) {
                  status = KERR_AGAIN;
                } else {
                  let copyLen: i32 = pLen <= maxLen ? pLen : maxLen;
                  let wRc: i32 = copyLen > 0
                    ? vmoWrite(clientVmoPtr, vmoOff, srv.txScratchPtr, copyLen)
                    : 0;
                  if (wRc < 0) {
                    status = wRc;
                  } else {
                    let srcIp: i32 = getBe32(srv.rxScratchPtr, 26);
                    let srcPort: i32 = getBe16(srv.rxScratchPtr, 34);
                    rxDesc.used = 0;
                    rxDesc.frameLen = 0;
                    srv.rxHead = (rxSlot + 1) % srv.rxCap;
                    srv.rxCount = srv.rxCount - 1;
                    tx.w1 = copyLen as i64;
                    tx.w2 = srv.tmpPort as i64;
                    tx.w3 = srcIp as i64;
                    tx.w4 = srcPort as i64;
                  }
                }
              }
            }
          }
        }
      }
    }
  } else if (op == NET_OP_BUILD_ARP) {
    let targetIp: i32 = rx.w1 as i32;
    let vmoOff: usize = rx.w2 as usize;
    let maxLen: i32 = rx.w3 as i32;

    if (rx.w2 < (0 as i64) || maxLen < 42) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        rx.cap0,
        CAP_WRITE,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        let cv: Vmo = changetype<Vmo>(clientVmoPtr);
        if (vmoOff + (42 as usize) > cv.sizeBytes || vmoOff + (42 as usize) < vmoOff) {
          status = KERR_INVAL;
        } else {
          let arpLen: i32 = netBuildArpRequest(
            srv.txScratchPtr,
            (&srv.localMacWord) as usize,
            srv.localIp,
            targetIp
          );
          let wRc: i32 = vmoWrite(clientVmoPtr, vmoOff, srv.txScratchPtr, arpLen);
          if (wRc < 0) {
            status = wRc;
          } else {
            if (rx.w4 != (0 as i64)) {
              enqueueTxFrame(srv, srv.txScratchPtr, arpLen);
            }
            tx.w1 = arpLen as i64;
          }
        }
      }
    }
  } else if (op == NET_OP_CHECK_ARP) {
    let expectedIp: i32 = rx.w1 as i32;
    let vmoOff: usize = rx.w2 as usize;
    let frameLen: i32 = rx.w3 as i32;
    if (rx.w2 < (0 as i64) || frameLen < 0 || frameLen > NET_MAX_FRAME_BYTES) {
      status = KERR_INVAL;
    } else if (rx.capCount < 1 || rx.cap0 < 0) {
      status = KERR_BADCAP;
    } else {
      let clientVmoPtr: usize = resolveVmoCap(
        srv.cspacePtr,
        srv.objTblPtr,
        rx.cap0,
        CAP_READ,
        &srv.errCount
      );
      if (clientVmoPtr == 0) {
        status = srv.errCount;
      } else {
        let rRc: i32 = vmoRead(clientVmoPtr, vmoOff, srv.rxScratchPtr, frameLen);
        if (rRc < 0) {
          status = rRc;
        } else {
          let isReply: i32 = netIsArpReplyFrom(srv.rxScratchPtr, rRc, expectedIp);
          if (isReply != 0) srv.arpReplyCount = srv.arpReplyCount + 1;
          tx.w1 = isReply as i64;
        }
      }
    }
  } else {
    status = KERR_NOTSUP;
  }

  cleanupReceivedCaps(srv.cspacePtr, rxPtr);

  if (status != KERR_OK) {
    srv.errCount = status;
  }
  tx.w0 = status as i64;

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
function netIoRingHandler(itemCtxPtr: usize): i32 {
  if (itemCtxPtr == 0) return KERR_INVAL;
  let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(itemCtxPtr);
  let sqe: IoSqe = changetype<IoSqe>(item.sqePtr);
  let srv: NetServer = changetype<NetServer>(item.ctxPtr);

  if (sqe.opcode != IORING_OP_NET_TX && sqe.opcode != IORING_OP_NET_RX) {
    item.handled = 1;
    item.res = KERR_NOTSUP as i64;
    return KERR_NOTSUP;
  }

  let isTx: bool = sqe.opcode == IORING_OP_NET_TX;
  let byteLen: i32 = sqe.len;
  if (byteLen <= 0 || byteLen > NET_MAX_FRAME_BYTES) {
    item.handled = 1;
    item.res = KERR_INVAL as i64;
    return KERR_INVAL;
  }

  let vmoPtr: usize = 0 as usize;
  if (sqe.capHandle != CAP_HANDLE_INVALID && sqe.capHandle != 0) {
    let reqRights: i32 = isTx ? CAP_READ : CAP_WRITE;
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

  if (isTx) {
    if (vmoPtr != 0) {
      let off: usize = sqe.offset >= (0 as i64) ? (sqe.offset as usize) : (0 as usize);
      let rRc: i32 = vmoRead(vmoPtr, off, srv.txScratchPtr, byteLen);
      if (rRc != byteLen) {
        let err: i32 = rRc < 0 ? rRc : KERR_IO;
        item.handled = 1;
        item.res = err as i64;
        return err;
      }
    } else if (sqe.addr != (0 as i64)) {
      memCopy(srv.txScratchPtr, sqe.addr as usize, byteLen);
    } else {
      item.handled = 1;
      item.res = KERR_INVAL as i64;
      return KERR_INVAL;
    }

    let enqRc: i32 = enqueueTxFrame(srv, srv.txScratchPtr, byteLen);
    if (enqRc == KERR_OK && srv.loopbackEnabled != 0) {
      netServerPumpLoopback(srv as usize);
    }
    srv.reqCount = srv.reqCount + 1;
    item.handled = 1;
    item.res = enqRc == KERR_OK ? (byteLen as i64) : (enqRc as i64);
    return enqRc;
  }

  // IORING_OP_NET_RX
  if (srv.rxCount == 0 && srv.txCount > 0 && srv.loopbackEnabled != 0) {
    netServerPumpLoopback(srv as usize);
  }
  if (srv.rxCount <= 0) {
    item.handled = 1;
    item.res = KERR_AGAIN as i64;
    return KERR_AGAIN;
  }

  let pktVmoPtr: usize = resolveVmoCap(
    srv.cspacePtr,
    srv.objTblPtr,
    srv.pktVmoHandle,
    CAP_READ | CAP_WRITE,
    &srv.errCount
  );
  if (pktVmoPtr == 0) {
    item.handled = 1;
    item.res = srv.errCount as i64;
    return srv.errCount;
  }

  let rxSlot: i32 = srv.rxHead;
  let rxDesc: NetPktDesc = changetype<NetPktDesc>(
    srv.rxDescsPtr + ((rxSlot * sizeof(NetPktDesc)) as usize)
  );
  let flen: i32 = rxDesc.frameLen;
  let copyLen: i32 = flen <= byteLen ? flen : byteLen;

  let rRc: i32 = vmoRead(pktVmoPtr, rxDesc.vmoOffset as usize, srv.rxScratchPtr, copyLen);
  if (rRc != copyLen) {
    item.handled = 1;
    item.res = KERR_IO as i64;
    return KERR_IO;
  }

  if (vmoPtr != 0) {
    let off: usize = sqe.offset >= (0 as i64) ? (sqe.offset as usize) : (0 as usize);
    let wRc: i32 = vmoWrite(vmoPtr, off, srv.rxScratchPtr, copyLen);
    if (wRc != copyLen) {
      let err: i32 = wRc < 0 ? wRc : KERR_IO;
      item.handled = 1;
      item.res = err as i64;
      return err;
    }
  } else if (sqe.addr != (0 as i64)) {
    memCopy(sqe.addr as usize, srv.rxScratchPtr, copyLen);
  } else {
    item.handled = 1;
    item.res = KERR_INVAL as i64;
    return KERR_INVAL;
  }

  rxDesc.used = 0;
  rxDesc.frameLen = 0;
  srv.rxHead = (rxSlot + 1) % srv.rxCap;
  srv.rxCount = srv.rxCount - 1;
  srv.reqCount = srv.reqCount + 1;

  item.handled = 1;
  item.res = copyLen as i64;
  return KERR_OK;
}

@no_alloc
export fn netServerProcessIoRing(srvPtr: usize, nowNs: i64): i32 {
  if (srvPtr == 0) return KERR_INVAL;
  let srv: NetServer = changetype<NetServer>(srvPtr);
  if (srv.ringPtr == 0) return KERR_INVAL;
  let done: i32 = ioRingProcessBatch(
    srv.ringPtr,
    fnAddr(netIoRingHandler),
    srvPtr,
    nowNs
  );
  if (srv.txCount > 0 && srv.loopbackEnabled != 0) {
    netServerPumpLoopback(srvPtr);
  }
  return done;
}
