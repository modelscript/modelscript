// SPDX-License-Identifier: AGPL-3.0-or-later
// Microkernel synchronous/asynchronous IPC: Endpoints, Notifications, and IRQ Objects.
// Zero-allocation Ring-0 implementation with capability transfer via CSpace.
import {
  CAP_HANDLE_INVALID,
  KERR_AGAIN,
  KERR_BUSY,
  KERR_INVAL,
  KERR_OK,
} from "../core/types";
import {
  ArchHal,
  halCpuId,
  halCpuPause,
  halIrqEoi,
  halIrqMask,
  halIrqRestore,
  halIrqSave,
  halIrqUnmask,
} from "../arch/hal";
import {
  cspaceDerive,
  cspaceLastErr,
} from "../cap/cspace";
import {
  MicroSched,
  MicroThread,
  TH_BLOCK_NOTIF,
  TH_BLOCK_RECV,
  TH_BLOCK_SEND,
  TH_EXITED,
  TH_UNUSED,
  microSchedBlock,
  microSchedCurrentTid,
  microSchedThreadPtr,
  microSchedUnblock,
} from "./sched";

const ORDER_RELAXED: i32 = 0;
const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;
const ORDER_SEQCST: i32 = 3;

export const IPC_MAX_CAPS: i32 = 4;

// 96-byte zero-copy IPC payload with badge and up to 4 transferred capabilities.
export struct IpcMessage {
  w0: i64;
  w1: i64;
  w2: i64;
  w3: i64;
  w4: i64;
  w5: i64;
  badge: i64;
  capCount: i32;
  cap0: i32;
  cap1: i32;
  cap2: i32;
  cap3: i32;
  rights0: i32;
  rights1: i32;
  rights2: i32;
  rights3: i32;
  senderTid: i32;
}

// Synchronous rendezvous IPC endpoint with FIFO ticket spinlock and send/recv wait queues.
export struct Endpoint {
  lockNextTicket: i32;
  lockNowServing: i32;
  sendHeadTid: i32;
  sendTailTid: i32;
  recvHeadTid: i32;
  recvTailTid: i32;
  msgCount: i32;
  _pad0: i32;
}

// Asynchronous bitmask notification object (lock at offsets 0..7, signals at offset 8).
export struct Notification {
  lockNextTicket: i32;
  lockNowServing: i32;
  signals: i64;
  waitMask: i64;
  waiterTid: i32;
  _pad0: i32;
}

// Interrupt-to-Notification bridge object.
export struct IrqObject {
  irqVec: i32;
  masked: i32;
  pendingCount: i32;
  _pad0: i32;
  notifPtr: usize;
  signalBit: i64;
}

@isr_safe
function lockIrqSave(halPtr: usize, lockPtr: usize): usize {
  let flags: usize = halIrqSave(halPtr);
  let myTicket: i32 = atomicAdd<i32>(lockPtr, 1, ORDER_ACQUIRE);
  let servingPtr: usize = lockPtr + (4 as usize);
  while (atomicLoad<i32>(servingPtr, ORDER_ACQUIRE) != myTicket) {
    if (halPtr != 0) {
      halCpuPause(halPtr);
    }
  }
  return flags;
}

@isr_safe
function unlockIrqRestore(halPtr: usize, lockPtr: usize, flags: usize): void {
  let servingPtr: usize = lockPtr + (4 as usize);
  let cur: i32 = atomicLoad<i32>(servingPtr, ORDER_RELAXED);
  atomicStore<i32>(servingPtr, cur + 1, ORDER_RELEASE);
  halIrqRestore(halPtr, flags);
}

@isr_safe
function schedHalPtr(schedPtr: usize): usize {
  if (schedPtr == 0) return 0;
  return changetype<MicroSched>(schedPtr).halPtr;
}

function msgGetCap(m: IpcMessage, idx: i32): i32 {
  if (idx == 0) return m.cap0;
  if (idx == 1) return m.cap1;
  if (idx == 2) return m.cap2;
  if (idx == 3) return m.cap3;
  return CAP_HANDLE_INVALID;
}

function msgGetRights(m: IpcMessage, idx: i32): i32 {
  if (idx == 0) return m.rights0;
  if (idx == 1) return m.rights1;
  if (idx == 2) return m.rights2;
  if (idx == 3) return m.rights3;
  return 0;
}

function msgSetCap(m: IpcMessage, idx: i32, capHandle: i32, rights: i32): void {
  if (idx == 0) { m.cap0 = capHandle; m.rights0 = rights; }
  else if (idx == 1) { m.cap1 = capHandle; m.rights1 = rights; }
  else if (idx == 2) { m.cap2 = capHandle; m.rights2 = rights; }
  else if (idx == 3) { m.cap3 = capHandle; m.rights3 = rights; }
}

function transferMessage(
  srcCsPtr: usize,
  dstCsPtr: usize,
  srcMsgPtr: usize,
  dstMsgPtr: usize,
  badge: i64,
  senderTid: i32
): i32 {
  if (dstMsgPtr == 0) return KERR_OK;
  let dst: IpcMessage = changetype<IpcMessage>(dstMsgPtr);
  dst.badge = badge;
  dst.senderTid = senderTid;
  dst.capCount = 0;
  dst.cap0 = CAP_HANDLE_INVALID;
  dst.cap1 = CAP_HANDLE_INVALID;
  dst.cap2 = CAP_HANDLE_INVALID;
  dst.cap3 = CAP_HANDLE_INVALID;
  dst.rights0 = 0;
  dst.rights1 = 0;
  dst.rights2 = 0;
  dst.rights3 = 0;

  if (srcMsgPtr == 0) {
    dst.w0 = 0 as i64;
    dst.w1 = 0 as i64;
    dst.w2 = 0 as i64;
    dst.w3 = 0 as i64;
    dst.w4 = 0 as i64;
    dst.w5 = 0 as i64;
    return KERR_OK;
  }

  let src: IpcMessage = changetype<IpcMessage>(srcMsgPtr);
  if (src.capCount < 0 || src.capCount > IPC_MAX_CAPS) return KERR_INVAL;

  dst.w0 = src.w0;
  dst.w1 = src.w1;
  dst.w2 = src.w2;
  dst.w3 = src.w3;
  dst.w4 = src.w4;
  dst.w5 = src.w5;

  let cnt: i32 = src.capCount;
  for (let i: i32 = 0; i < cnt; i++) {
    let sCap: i32 = msgGetCap(src, i);
    let sRights: i32 = msgGetRights(src, i);
    if (srcCsPtr != 0 && dstCsPtr != 0 && sCap >= 0) {
      let newCap: i32 = cspaceDerive(srcCsPtr, sCap, dstCsPtr, sRights, 0 as i64);
      if (newCap < 0) {
        let err: i32 = cspaceLastErr(srcCsPtr);
        return err < 0 ? err : newCap;
      }
      msgSetCap(dst, i, newCap, sRights);
    } else {
      msgSetCap(dst, i, sCap, sRights);
    }
    dst.capCount = i + 1;
  }
  return KERR_OK;
}

function epPushSend(schedPtr: usize, ep: Endpoint, tid: i32): void {
  let th: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tid));
  th.ipcNextTid = -1;
  if (ep.sendTailTid < 0) {
    ep.sendHeadTid = tid;
    ep.sendTailTid = tid;
  } else {
    let tailTh: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, ep.sendTailTid));
    tailTh.ipcNextTid = tid;
    ep.sendTailTid = tid;
  }
}

function epPopSend(schedPtr: usize, ep: Endpoint): i32 {
  let tid: i32 = ep.sendHeadTid;
  if (tid < 0) return -1;
  let th: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tid));
  let nxt: i32 = th.ipcNextTid;
  th.ipcNextTid = -1;
  ep.sendHeadTid = nxt;
  if (nxt < 0) {
    ep.sendTailTid = -1;
  }
  return tid;
}

function epPushRecv(schedPtr: usize, ep: Endpoint, tid: i32): void {
  let th: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tid));
  th.ipcNextTid = -1;
  if (ep.recvTailTid < 0) {
    ep.recvHeadTid = tid;
    ep.recvTailTid = tid;
  } else {
    let tailTh: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, ep.recvTailTid));
    tailTh.ipcNextTid = tid;
    ep.recvTailTid = tid;
  }
}

function epPushRecvFront(schedPtr: usize, ep: Endpoint, tid: i32): void {
  let th: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tid));
  th.ipcNextTid = ep.recvHeadTid;
  ep.recvHeadTid = tid;
  if (ep.recvTailTid < 0) {
    ep.recvTailTid = tid;
  }
}

function epPopRecv(schedPtr: usize, ep: Endpoint): i32 {
  let tid: i32 = ep.recvHeadTid;
  if (tid < 0) return -1;
  let th: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, tid));
  let nxt: i32 = th.ipcNextTid;
  th.ipcNextTid = -1;
  ep.recvHeadTid = nxt;
  if (nxt < 0) {
    ep.recvTailTid = -1;
  }
  return tid;
}

export function ipcEndpointInit(epPtr: usize): void {
  if (epPtr == 0) return;
  let ep: Endpoint = changetype<Endpoint>(epPtr);
  ep.lockNextTicket = 0;
  ep.lockNowServing = 0;
  ep.sendHeadTid = -1;
  ep.sendTailTid = -1;
  ep.recvHeadTid = -1;
  ep.recvTailTid = -1;
  ep.msgCount = 0;
}

export function ipcTrySend(
  schedPtr: usize,
  epPtr: usize,
  senderTid: i32,
  msgPtr: usize,
  badge: i64
): i32 {
  if (schedPtr == 0 || epPtr == 0) return KERR_INVAL;
  let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
  if (senderPtr == 0) return KERR_INVAL;
  let sender: MicroThread = changetype<MicroThread>(senderPtr);
  if (sender.state == TH_UNUSED || sender.state == TH_EXITED) return KERR_INVAL;

  if (msgPtr != 0) {
    let sm: IpcMessage = changetype<IpcMessage>(msgPtr);
    if (sm.capCount < 0 || sm.capCount > IPC_MAX_CAPS) return KERR_INVAL;
  }

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, epPtr);
  let ep: Endpoint = changetype<Endpoint>(epPtr);

  let recvTid: i32 = epPopRecv(schedPtr, ep);
  if (recvTid < 0) {
    unlockIrqRestore(halPtr, epPtr, flags);
    return KERR_AGAIN;
  }

  let recv: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, recvTid));
  let rc: i32 = transferMessage(sender.cspacePtr, recv.cspacePtr, msgPtr, recv.ipcMsgPtr, badge, senderTid);
  if (rc < 0) {
    epPushRecvFront(schedPtr, ep, recvTid);
    unlockIrqRestore(halPtr, epPtr, flags);
    return rc;
  }
  ep.msgCount += 1;
  recv.ipcStatus = KERR_OK;
  microSchedUnblock(schedPtr, recvTid);
  unlockIrqRestore(halPtr, epPtr, flags);
  return KERR_OK;
}

export function ipcSend(
  schedPtr: usize,
  epPtr: usize,
  senderTid: i32,
  msgPtr: usize,
  badge: i64
): i32 {
  if (schedPtr == 0 || epPtr == 0) return KERR_INVAL;
  let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
  if (senderPtr == 0) return KERR_INVAL;
  let sender: MicroThread = changetype<MicroThread>(senderPtr);
  if (sender.state == TH_UNUSED || sender.state == TH_EXITED) return KERR_INVAL;

  if (msgPtr != 0) {
    let sm: IpcMessage = changetype<IpcMessage>(msgPtr);
    if (sm.capCount < 0 || sm.capCount > IPC_MAX_CAPS) return KERR_INVAL;
  }

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, epPtr);
  let ep: Endpoint = changetype<Endpoint>(epPtr);

  let recvTid: i32 = epPopRecv(schedPtr, ep);
  if (recvTid >= 0) {
    let recv: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, recvTid));
    let rc: i32 = transferMessage(sender.cspacePtr, recv.cspacePtr, msgPtr, recv.ipcMsgPtr, badge, senderTid);
    if (rc < 0) {
      epPushRecvFront(schedPtr, ep, recvTid);
      unlockIrqRestore(halPtr, epPtr, flags);
      return rc;
    }
    ep.msgCount += 1;
    recv.ipcStatus = KERR_OK;
    microSchedUnblock(schedPtr, recvTid);
    unlockIrqRestore(halPtr, epPtr, flags);
    return KERR_OK;
  }

  sender.ipcMsgPtr = msgPtr;
  sender.ipcBadge = badge;
  sender.ipcReplyWait = 0;
  sender.replyEpPtr = epPtr;
  sender.replyOutPtr = 0;
  sender.ipcStatus = KERR_OK;
  epPushSend(schedPtr, ep, senderTid);
  microSchedBlock(schedPtr, senderTid, TH_BLOCK_SEND);
  unlockIrqRestore(halPtr, epPtr, flags);
  return 1;
}

export function ipcCall(
  schedPtr: usize,
  epPtr: usize,
  senderTid: i32,
  msgPtr: usize,
  replyOutPtr: usize,
  badge: i64
): i32 {
  if (schedPtr == 0 || epPtr == 0) return KERR_INVAL;
  let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
  if (senderPtr == 0) return KERR_INVAL;
  let sender: MicroThread = changetype<MicroThread>(senderPtr);
  if (sender.state == TH_UNUSED || sender.state == TH_EXITED) return KERR_INVAL;

  if (msgPtr != 0) {
    let sm: IpcMessage = changetype<IpcMessage>(msgPtr);
    if (sm.capCount < 0 || sm.capCount > IPC_MAX_CAPS) return KERR_INVAL;
  }

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, epPtr);
  let ep: Endpoint = changetype<Endpoint>(epPtr);

  let recvTid: i32 = epPopRecv(schedPtr, ep);
  if (recvTid >= 0) {
    let recv: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, recvTid));
    let rc: i32 = transferMessage(sender.cspacePtr, recv.cspacePtr, msgPtr, recv.ipcMsgPtr, badge, senderTid);
    if (rc < 0) {
      epPushRecvFront(schedPtr, ep, recvTid);
      unlockIrqRestore(halPtr, epPtr, flags);
      return rc;
    }
    ep.msgCount += 1;
    sender.ipcReplyWait = 1;
    sender.replyEpPtr = epPtr;
    sender.replyOutPtr = replyOutPtr;
    sender.ipcStatus = KERR_OK;
    microSchedBlock(schedPtr, senderTid, TH_BLOCK_RECV);
    recv.ipcStatus = KERR_OK;
    microSchedUnblock(schedPtr, recvTid);
    unlockIrqRestore(halPtr, epPtr, flags);
    return 1;
  }

  sender.ipcMsgPtr = msgPtr;
  sender.ipcBadge = badge;
  sender.ipcReplyWait = 1;
  sender.replyEpPtr = epPtr;
  sender.replyOutPtr = replyOutPtr;
  sender.ipcStatus = KERR_OK;
  epPushSend(schedPtr, ep, senderTid);
  microSchedBlock(schedPtr, senderTid, TH_BLOCK_SEND);
  unlockIrqRestore(halPtr, epPtr, flags);
  return 1;
}

export function ipcRecv(
  schedPtr: usize,
  epPtr: usize,
  recvTid: i32,
  outMsgPtr: usize
): i32 {
  if (schedPtr == 0 || epPtr == 0) return KERR_INVAL;
  let recvPtr: usize = microSchedThreadPtr(schedPtr, recvTid);
  if (recvPtr == 0) return KERR_INVAL;
  let recv: MicroThread = changetype<MicroThread>(recvPtr);
  if (recv.state == TH_UNUSED || recv.state == TH_EXITED) return KERR_INVAL;

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, epPtr);
  let ep: Endpoint = changetype<Endpoint>(epPtr);

  let senderTid: i32 = epPopSend(schedPtr, ep);
  if (senderTid >= 0) {
    let sender: MicroThread = changetype<MicroThread>(microSchedThreadPtr(schedPtr, senderTid));
    let rc: i32 = transferMessage(sender.cspacePtr, recv.cspacePtr, sender.ipcMsgPtr, outMsgPtr, sender.ipcBadge, senderTid);
    if (rc < 0) {
      sender.ipcReplyWait = 0;
      sender.ipcStatus = rc;
      microSchedUnblock(schedPtr, senderTid);
      unlockIrqRestore(halPtr, epPtr, flags);
      return rc;
    }
    ep.msgCount += 1;
    if (sender.ipcReplyWait != 0) {
      microSchedBlock(schedPtr, senderTid, TH_BLOCK_RECV);
    } else {
      sender.ipcStatus = KERR_OK;
      microSchedUnblock(schedPtr, senderTid);
    }
    unlockIrqRestore(halPtr, epPtr, flags);
    return KERR_OK;
  }

  recv.ipcMsgPtr = outMsgPtr;
  recv.ipcReplyWait = 0;
  recv.replyEpPtr = epPtr;
  recv.ipcStatus = KERR_OK;
  epPushRecv(schedPtr, ep, recvTid);
  microSchedBlock(schedPtr, recvTid, TH_BLOCK_RECV);
  unlockIrqRestore(halPtr, epPtr, flags);
  return 1;
}

export function ipcReply(
  schedPtr: usize,
  senderTid: i32,
  replyMsgPtr: usize
): i32 {
  if (schedPtr == 0) return KERR_INVAL;
  let senderPtr: usize = microSchedThreadPtr(schedPtr, senderTid);
  if (senderPtr == 0) return KERR_INVAL;
  let sender: MicroThread = changetype<MicroThread>(senderPtr);
  if (sender.state != TH_BLOCK_RECV || sender.ipcReplyWait == 0) return KERR_INVAL;

  if (replyMsgPtr != 0) {
    let rm: IpcMessage = changetype<IpcMessage>(replyMsgPtr);
    if (rm.capCount < 0 || rm.capCount > IPC_MAX_CAPS) return KERR_INVAL;
  }

  let halPtr: usize = schedHalPtr(schedPtr);
  let cpuId: i32 = (halPtr != 0 && changetype<ArchHal>(halPtr).cpuIdFn != 0) ? halCpuId(halPtr) : sender.cpuId;
  let replierTid: i32 = microSchedCurrentTid(schedPtr, cpuId);
  let replierCsPtr: usize = 0;
  if (replierTid >= 0) {
    let rPtr: usize = microSchedThreadPtr(schedPtr, replierTid);
    if (rPtr != 0) {
      replierCsPtr = changetype<MicroThread>(rPtr).cspacePtr;
    }
  }

  let rc: i32 = KERR_OK;
  if (sender.replyOutPtr != 0) {
    let replyBadge: i64 = replyMsgPtr != 0 ? changetype<IpcMessage>(replyMsgPtr).badge : (0 as i64);
    rc = transferMessage(replierCsPtr, sender.cspacePtr, replyMsgPtr, sender.replyOutPtr, replyBadge, replierTid);
  }

  sender.ipcReplyWait = 0;
  sender.replyOutPtr = 0;
  sender.replyEpPtr = 0;
  sender.ipcStatus = rc;
  microSchedUnblock(schedPtr, senderTid);
  return rc;
}

export function notifInit(nPtr: usize): void {
  if (nPtr == 0) return;
  let n: Notification = changetype<Notification>(nPtr);
  n.lockNextTicket = 0;
  n.lockNowServing = 0;
  atomicStore<i64>(nPtr + (8 as usize), 0 as i64, ORDER_RELEASE);
  n.waitMask = 0 as i64;
  n.waiterTid = -1;
}

@isr_safe
export function notifSignal(schedPtr: usize, nPtr: usize, bits: i64): i32 {
  if (nPtr == 0) return KERR_INVAL;
  if (bits == (0 as i64)) return KERR_OK;

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, nPtr);
  let sigPtr: usize = nPtr + (8 as usize);
  let prev: i64 = atomicOr<i64>(sigPtr, bits, ORDER_SEQCST);
  let cur: i64 = prev | bits;
  let n: Notification = changetype<Notification>(nPtr);

  if (schedPtr != 0 && n.waiterTid >= 0) {
    let matched: i64 = cur & n.waitMask;
    if (matched != (0 as i64)) {
      while (true) {
        let c: i64 = atomicLoad<i64>(sigPtr, ORDER_ACQUIRE);
        let nextVal: i64 = c ^ (c & matched);
        if (atomicCas<i64>(sigPtr, c, nextVal, ORDER_SEQCST) == c) {
          break;
        }
      }
      let wTid: i32 = n.waiterTid;
      n.waiterTid = -1;
      n.waitMask = 0 as i64;
      let thPtr: usize = microSchedThreadPtr(schedPtr, wTid);
      if (thPtr != 0) {
        let th: MicroThread = changetype<MicroThread>(thPtr);
        th.blockedBits = matched;
        if (th.replyOutPtr != 0) {
          store<i64>(th.replyOutPtr, matched);
        }
      }
      microSchedUnblock(schedPtr, wTid);
    }
  }

  unlockIrqRestore(halPtr, nPtr, flags);
  return KERR_OK;
}

export function notifTryPoll(nPtr: usize, mask: i64): i64 {
  if (nPtr == 0 || mask == (0 as i64)) return 0 as i64;
  let sigPtr: usize = nPtr + (8 as usize);
  while (true) {
    let cur: i64 = atomicLoad<i64>(sigPtr, ORDER_ACQUIRE);
    let hit: i64 = cur & mask;
    if (hit == (0 as i64)) return 0 as i64;
    let nextVal: i64 = cur ^ hit;
    if (atomicCas<i64>(sigPtr, cur, nextVal, ORDER_SEQCST) == cur) {
      return hit;
    }
  }
  return 0 as i64;
}

export function notifWait(
  schedPtr: usize,
  nPtr: usize,
  tid: i32,
  mask: i64,
  outBitsPtr: ptr<i64>
): i32 {
  if (schedPtr == 0 || nPtr == 0 || mask == (0 as i64)) return KERR_INVAL;
  let thPtr: usize = microSchedThreadPtr(schedPtr, tid);
  if (thPtr == 0) return KERR_INVAL;
  let th: MicroThread = changetype<MicroThread>(thPtr);
  if (th.state == TH_UNUSED || th.state == TH_EXITED) return KERR_INVAL;

  let halPtr: usize = schedHalPtr(schedPtr);
  let flags: usize = lockIrqSave(halPtr, nPtr);
  let hit: i64 = notifTryPoll(nPtr, mask);
  if (hit != (0 as i64)) {
    unlockIrqRestore(halPtr, nPtr, flags);
    if ((outBitsPtr as usize) != 0) {
      outBitsPtr[0] = hit;
    }
    return KERR_OK;
  }

  let n: Notification = changetype<Notification>(nPtr);
  if (n.waiterTid >= 0 && n.waiterTid != tid) {
    unlockIrqRestore(halPtr, nPtr, flags);
    return KERR_BUSY;
  }

  n.waiterTid = tid;
  n.waitMask = mask;
  th.notifMask = mask;
  th.blockedBits = 0 as i64;
  th.replyOutPtr = outBitsPtr as usize;
  microSchedBlock(schedPtr, tid, TH_BLOCK_NOTIF);
  unlockIrqRestore(halPtr, nPtr, flags);
  return 1;
}

export function irqObjectInit(
  irqPtr: usize,
  vec: i32,
  notifPtr: usize,
  signalBit: i64
): void {
  if (irqPtr == 0) return;
  let irq: IrqObject = changetype<IrqObject>(irqPtr);
  irq.irqVec = vec;
  irq.masked = 0;
  irq.pendingCount = 0;
  irq.notifPtr = notifPtr;
  irq.signalBit = signalBit;
}

@isr_safe
export function irqHandleTrap(schedPtr: usize, irqPtr: usize, halPtr: usize): i32 {
  if (irqPtr == 0) return KERR_INVAL;
  let irq: IrqObject = changetype<IrqObject>(irqPtr);
  if (halPtr != 0) {
    halIrqMask(halPtr, irq.irqVec);
    halIrqEoi(halPtr, irq.irqVec);
  }
  irq.masked = 1;
  atomicAdd<i32>(irqPtr + (8 as usize), 1, ORDER_RELAXED);
  if (irq.notifPtr != 0) {
    return notifSignal(schedPtr, irq.notifPtr, irq.signalBit);
  }
  return KERR_OK;
}

export function irqObjectAck(irqPtr: usize, halPtr: usize): i32 {
  if (irqPtr == 0) return KERR_INVAL;
  let irq: IrqObject = changetype<IrqObject>(irqPtr);
  irq.masked = 0;
  if (halPtr != 0) {
    return halIrqUnmask(halPtr, irq.irqVec);
  }
  return KERR_OK;
}
