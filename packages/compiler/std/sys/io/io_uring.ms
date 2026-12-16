// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared-memory io_uring Submission/Completion Queue (SQ/CQ) ring buffer.
// Zero-heap Ring-0 design: lives in a shared Vmo or caller-provided buffer.
import {
  KERR_AGAIN,
  KERR_CANCELED,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_NOTSUP,
  KERR_OK,
  KERR_TIMEDOUT,
  memCopy,
  memZero,
} from "../core/types";

// Memory ordering constants (matches std/sync/deque and std/sys/rtos/ringbuf)
const ORDER_RELAXED: i32 = 0;
const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;

// io_uring Opcodes
export const IORING_OP_NOP: i32 = 0;
export const IORING_OP_IPC_SEND: i32 = 1;
export const IORING_OP_IPC_RECV: i32 = 2;
export const IORING_OP_READ_BUF: i32 = 3;
export const IORING_OP_WRITE_BUF: i32 = 4;
export const IORING_OP_TIMEOUT: i32 = 5;
export const IORING_OP_CANCEL: i32 = 6;
export const IORING_OP_IRQ_WAIT: i32 = 7;
export const IORING_OP_BLK_READ: i32 = 8;
export const IORING_OP_BLK_WRITE: i32 = 9;
export const IORING_OP_NET_TX: i32 = 10;
export const IORING_OP_NET_RX: i32 = 11;
export const IORING_OP_MEDIA_SUBMIT: i32 = 12;
export const IORING_OP_MEDIA_RELEASE: i32 = 13;
export const IORING_OP_COMP_COMMIT: i32 = 14;
export const IORING_OP_COMP_COMPOSE: i32 = 15;

// SQE Flags
export const IOSQE_IO_LINK: i32 = 1;
export const IOSQE_FIXED_BUF: i32 = 2;

// CQE Flags
export const IORING_CQE_F_MORE: i32 = 1;
export const IORING_CQE_F_LINKED: i32 = 2;

const IORING_MAX_TIMERS: i32 = 16;

// Cache-line offsets inside IoRingHeader
const OFF_SQ_HEAD: usize = 0 as usize;
const OFF_SQ_TAIL: usize = 4 as usize;
const OFF_CQ_HEAD: usize = 64 as usize;
const OFF_CQ_TAIL: usize = 68 as usize;

// Submission Queue Entry (64 bytes)
export struct IoSqe {
  opcode: i32;
  flags: i32;
  capHandle: i32;
  bufIdx: i32;
  userData: i64;
  offset: i64;
  addr: i64;
  len: i32;
  status: i32;
  aux0: i64;
  aux1: i64;
}

// Completion Queue Entry (32 bytes)
export struct IoCqe {
  userData: i64;
  res: i64;
  flags: i32;
  opcode: i32;
  _pad0: i64;
}

// Registered fixed buffer descriptor (16 bytes)
export struct IoRegBuf {
  ptr: usize;
  len: i32;
  flags: i32;
  _pad0: i32;
}

// Internal pending timeout slot (24 bytes)
export struct IoPendingTimer {
  deadlineNs: i64;
  userData: i64;
  active: i32;
  flags: i32;
}

// Argument packet passed via callIndirect1(handlerFnPtr, itemCtxPtr)
export struct IoBatchItemCtx {
  ringPtr: usize;
  sqePtr: usize;
  ctxPtr: usize;
  cqeFlags: i32;
  nowNs: i64;
  res: i64;
  handled: i32;
  _pad0: i32;
}

// Cache-line padded shared-memory IoRing header
export struct IoRingHeader {
  // Cache line 0: Submission Queue pointers
  sqHead: i32;
  sqTail: i32;
  sqMask: i32;
  sqCap: i32;
  _sqPad0: i64;
  _sqPad1: i64;
  _sqPad2: i64;
  _sqPad3: i64;
  _sqPad4: i64;
  _sqPad5: i64;

  // Cache line 1: Completion Queue pointers
  cqHead: i32;
  cqTail: i32;
  cqMask: i32;
  cqCap: i32;
  _cqPad0: i64;
  _cqPad1: i64;
  _cqPad2: i64;
  _cqPad3: i64;
  _cqPad4: i64;
  _cqPad5: i64;

  // Cache line 2: Registered buffer table, async notification, cancel & scratch pointers
  sqesPtr: usize;
  cqesPtr: usize;
  regBufsPtr: usize;
  regBufCount: i32;
  notifPtr: usize;
  notifBit: i32;
  pendingCancelCount: i32;
  timersPtr: usize;
  batchCtxPtr: usize;
  flags: i32;
  _pad2_0: i64;
  _pad2_1: i64;
  _pad2_2: i64;
}

function roundUpPow2(v: i32): i32 {
  let req: i32 = v > 2 ? v : 2;
  let cap: i32 = 2;
  while (cap < req) {
    cap = cap << 1;
  }
  return cap;
}

export function ioRingRequiredBytes(sqPow2: i32, cqPow2: i32, maxRegBufs: i32): i32 {
  let sqCap: i32 = roundUpPow2(sqPow2);
  let cqCap: i32 = roundUpPow2(cqPow2);
  let regCap: i32 = maxRegBufs > 0 ? maxRegBufs : 0;
  return (
    sizeof(IoRingHeader) +
    sqCap * sizeof(IoSqe) +
    cqCap * sizeof(IoCqe) +
    regCap * sizeof(IoRegBuf) +
    IORING_MAX_TIMERS * sizeof(IoPendingTimer) +
    sizeof(IoBatchItemCtx)
  );
}

@no_alloc
export function ioRingInitAt(ringMem: usize, sqPow2: i32, cqPow2: i32, maxRegBufs: i32): usize {
  if (ringMem == 0) return 0 as usize;
  let sqCap: i32 = roundUpPow2(sqPow2);
  let cqCap: i32 = roundUpPow2(cqPow2);
  let regCap: i32 = maxRegBufs > 0 ? maxRegBufs : 0;
  let totalBytes: i32 = ioRingRequiredBytes(sqCap, cqCap, regCap);

  memZero(ringMem, totalBytes);

  let sqesOff: usize = sizeof(IoRingHeader) as usize;
  let cqesOff: usize = sqesOff + ((sqCap * sizeof(IoSqe)) as usize);
  let regOff: usize = cqesOff + ((cqCap * sizeof(IoCqe)) as usize);
  let timersOff: usize = regOff + ((regCap * sizeof(IoRegBuf)) as usize);
  let batchOff: usize = timersOff + ((IORING_MAX_TIMERS * sizeof(IoPendingTimer)) as usize);

  let h: IoRingHeader = changetype<IoRingHeader>(ringMem);
  h.sqHead = 0;
  h.sqTail = 0;
  h.sqMask = sqCap - 1;
  h.sqCap = sqCap;
  h.cqHead = 0;
  h.cqTail = 0;
  h.cqMask = cqCap - 1;
  h.cqCap = cqCap;
  h.sqesPtr = ringMem + sqesOff;
  h.cqesPtr = ringMem + cqesOff;
  h.regBufsPtr = regCap > 0 ? (ringMem + regOff) : (0 as usize);
  h.regBufCount = regCap;
  h.notifPtr = 0 as usize;
  h.notifBit = 0;
  h.pendingCancelCount = 0;
  h.timersPtr = ringMem + timersOff;
  h.batchCtxPtr = ringMem + batchOff;
  h.flags = 0;
  fence(ORDER_RELEASE);
  return ringMem;
}

@no_alloc
export function ioRingAttachNotif(ringPtr: usize, notifPtr: usize, bit: i32): i32 {
  if (ringPtr == 0) return KERR_INVAL;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  h.notifPtr = notifPtr;
  h.notifBit = bit & 31;
  fence(ORDER_RELEASE);
  return KERR_OK;
}

@no_alloc
export function ioRingRegisterBuf(ringPtr: usize, idx: i32, bufPtr: usize, bufLen: i32): i32 {
  if (ringPtr == 0 || bufLen < 0) return KERR_INVAL;
  if (bufPtr == 0 && bufLen > 0) return KERR_INVAL;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.regBufsPtr == 0 || idx < 0 || idx >= h.regBufCount) return KERR_INVAL;
  let slot: usize = h.regBufsPtr + ((idx * sizeof(IoRegBuf)) as usize);
  let rb: IoRegBuf = changetype<IoRegBuf>(slot);
  rb.ptr = bufPtr;
  rb.len = bufLen;
  rb.flags = bufPtr != 0 ? 1 : 0;
  rb._pad0 = 0;
  return KERR_OK;
}

@no_alloc
export function ioRingGetRegBufPtr(ringPtr: usize, idx: i32): usize {
  if (ringPtr == 0) return 0 as usize;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.regBufsPtr == 0 || idx < 0 || idx >= h.regBufCount) return 0 as usize;
  let rb: IoRegBuf = changetype<IoRegBuf>(h.regBufsPtr + ((idx * sizeof(IoRegBuf)) as usize));
  return rb.ptr;
}

@no_alloc
export function ioRingGetRegBufLen(ringPtr: usize, idx: i32): i32 {
  if (ringPtr == 0) return 0;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.regBufsPtr == 0 || idx < 0 || idx >= h.regBufCount) return 0;
  let rb: IoRegBuf = changetype<IoRegBuf>(h.regBufsPtr + ((idx * sizeof(IoRegBuf)) as usize));
  return rb.len;
}

@isr_safe
export function ioRingPendingSq(ringPtr: usize): i32 {
  if (ringPtr == 0) return 0;
  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_TAIL, ORDER_ACQUIRE);
  let head: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_HEAD, ORDER_ACQUIRE);
  let d: i32 = tail - head;
  return d > 0 ? d : 0;
}

@isr_safe
export function ioRingPendingCq(ringPtr: usize): i32 {
  if (ringPtr == 0) return 0;
  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_TAIL, ORDER_ACQUIRE);
  let head: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_HEAD, ORDER_ACQUIRE);
  let d: i32 = tail - head;
  return d > 0 ? d : 0;
}

@no_alloc
export function ioRingPushSqe(ringPtr: usize, sqePtr: usize): i32 {
  if (ringPtr == 0 || sqePtr == 0) return KERR_INVAL;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.sqesPtr == 0 || h.sqCap <= 0) return KERR_INVAL;
  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_TAIL, ORDER_RELAXED);
  let head: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_HEAD, ORDER_ACQUIRE);
  if (tail - head >= h.sqCap) return KERR_AGAIN;

  let slot: usize = h.sqesPtr + (((tail & h.sqMask) * sizeof(IoSqe)) as usize);
  memCopy(slot, sqePtr, sizeof(IoSqe));
  fence(ORDER_RELEASE);
  atomicStore<i32>(ringPtr + OFF_SQ_TAIL, tail + 1, ORDER_RELEASE);
  return KERR_OK;
}

@isr_safe
export function ioRingPopCqe(ringPtr: usize, outCqePtr: usize): bool {
  if (ringPtr == 0) return false;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.cqesPtr == 0 || h.cqCap <= 0) return false;
  let head: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_HEAD, ORDER_RELAXED);
  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_TAIL, ORDER_ACQUIRE);
  if (tail - head <= 0) return false;

  let slot: usize = h.cqesPtr + (((head & h.cqMask) * sizeof(IoCqe)) as usize);
  if (outCqePtr != 0) {
    memCopy(outCqePtr, slot, sizeof(IoCqe));
  }
  fence(ORDER_RELEASE);
  atomicStore<i32>(ringPtr + OFF_CQ_HEAD, head + 1, ORDER_RELEASE);
  return true;
}

@isr_safe
export function ioRingComplete(
  ringPtr: usize,
  userData: i64,
  res: i64,
  flags: i32,
  opcode: i32
): bool {
  if (ringPtr == 0) return false;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.cqesPtr == 0 || h.cqCap <= 0) return false;

  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_TAIL, ORDER_RELAXED);
  let head: i32 = atomicLoad<i32>(ringPtr + OFF_CQ_HEAD, ORDER_ACQUIRE);
  if (tail - head >= h.cqCap) return false;

  let slot: usize = h.cqesPtr + (((tail & h.cqMask) * sizeof(IoCqe)) as usize);
  let cqe: IoCqe = changetype<IoCqe>(slot);
  cqe.userData = userData;
  cqe.res = res;
  cqe.flags = flags;
  cqe.opcode = opcode;
  cqe._pad0 = 0 as i64;

  fence(ORDER_RELEASE);
  atomicStore<i32>(ringPtr + OFF_CQ_TAIL, tail + 1, ORDER_RELEASE);

  if (h.notifPtr != 0) {
    let bitMask: i32 = 1 << (h.notifBit & 31);
    atomicOr<i32>(h.notifPtr, bitMask, ORDER_RELEASE);
    atomicNotify(h.notifPtr, 1);
  }
  return true;
}

@no_alloc
function flushExpiredTimers(ringPtr: usize, nowNs: i64): i32 {
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.timersPtr == 0) return 0;
  let completed: i32 = 0;
  let i: i32 = 0;
  while (i < IORING_MAX_TIMERS) {
    let tPtr: usize = h.timersPtr + ((i * sizeof(IoPendingTimer)) as usize);
    let t: IoPendingTimer = changetype<IoPendingTimer>(tPtr);
    if (t.active != 0 && nowNs >= t.deadlineNs) {
      let ud: i64 = t.userData;
      t.active = 0;
      if (ioRingComplete(ringPtr, ud, KERR_TIMEDOUT as i64, 0, IORING_OP_TIMEOUT)) {
        completed += 1;
      }
    }
    i += 1;
  }
  return completed;
}

@no_alloc
function addPendingTimer(ringPtr: usize, deadlineNs: i64, userData: i64, flags: i32): bool {
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.timersPtr == 0) return false;
  let i: i32 = 0;
  while (i < IORING_MAX_TIMERS) {
    let tPtr: usize = h.timersPtr + ((i * sizeof(IoPendingTimer)) as usize);
    let t: IoPendingTimer = changetype<IoPendingTimer>(tPtr);
    if (t.active == 0) {
      t.deadlineNs = deadlineNs;
      t.userData = userData;
      t.active = 1;
      t.flags = flags;
      return true;
    }
    i += 1;
  }
  return false;
}

@no_alloc
function tryCancelPendingTarget(ringPtr: usize, targetUd: i64, curHead: i32, sqTail: i32): i32 {
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  let canceledCount: i32 = 0;

  // 1. Check pending timer table
  if (h.timersPtr != 0) {
    let ti: i32 = 0;
    while (ti < IORING_MAX_TIMERS) {
      let tPtr: usize = h.timersPtr + ((ti * sizeof(IoPendingTimer)) as usize);
      let t: IoPendingTimer = changetype<IoPendingTimer>(tPtr);
      if (t.active != 0 && t.userData == targetUd) {
        t.active = 0;
        ioRingComplete(ringPtr, targetUd, KERR_CANCELED as i64, 0, IORING_OP_TIMEOUT);
        canceledCount += 1;
      }
      ti += 1;
    }
  }

  // 2. Scan remaining queued SQEs ahead of curHead
  let idx: i32 = curHead;
  while (idx < sqTail) {
    let slot: usize = h.sqesPtr + (((idx & h.sqMask) * sizeof(IoSqe)) as usize);
    let s: IoSqe = changetype<IoSqe>(slot);
    if (s.userData == targetUd && s.status != KERR_CANCELED) {
      s.status = KERR_CANCELED;
      h.pendingCancelCount = h.pendingCancelCount + 1;
      canceledCount += 1;
    }
    idx += 1;
  }

  return canceledCount;
}

@no_alloc
export function ioRingProcessBatch(
  ringPtr: usize,
  handlerFnPtr: usize,
  ctxPtr: usize,
  nowNs: i64
): i32 {
  if (ringPtr == 0) return KERR_INVAL;
  let h: IoRingHeader = changetype<IoRingHeader>(ringPtr);
  if (h.sqesPtr == 0 || h.cqesPtr == 0) return KERR_INVAL;

  let completed: i32 = flushExpiredTimers(ringPtr, nowNs);

  let head: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_HEAD, ORDER_RELAXED);
  let tail: i32 = atomicLoad<i32>(ringPtr + OFF_SQ_TAIL, ORDER_ACQUIRE);

  let linkBroken: bool = false;

  while (head < tail) {
    let slot: usize = h.sqesPtr + (((head & h.sqMask) * sizeof(IoSqe)) as usize);
    let sqe: IoSqe = changetype<IoSqe>(slot);
    let op: i32 = sqe.opcode;
    let flags: i32 = sqe.flags;
    let ud: i64 = sqe.userData;
    let isLinked: bool = (flags & IOSQE_IO_LINK) != 0;
    let nextHead: i32 = head + 1;

    // Pre-canceled via IORING_OP_CANCEL earlier in the batch
    if (sqe.status == KERR_CANCELED) {
      sqe.status = 0;
      if (h.pendingCancelCount > 0) {
        h.pendingCancelCount = h.pendingCancelCount - 1;
      }
      if (ioRingComplete(ringPtr, ud, KERR_CANCELED as i64, 0, op)) {
        completed += 1;
      }
      linkBroken = isLinked;
      head = nextHead;
      atomicStore<i32>(ringPtr + OFF_SQ_HEAD, head, ORDER_RELEASE);
      continue;
    }

    // Short-circuit remaining SQEs in a failed IOSQE_IO_LINK chain
    if (linkBroken) {
      if (ioRingComplete(ringPtr, ud, KERR_CANCELED as i64, IORING_CQE_F_LINKED, op)) {
        completed += 1;
      }
      linkBroken = isLinked;
      head = nextHead;
      atomicStore<i32>(ringPtr + OFF_SQ_HEAD, head, ORDER_RELEASE);
      continue;
    }

    // Validate IOSQE_FIXED_BUF if set
    let fixedBufErr: i32 = KERR_OK;
    if ((flags & IOSQE_FIXED_BUF) != 0) {
      if (h.regBufsPtr == 0 || sqe.bufIdx < 0 || sqe.bufIdx >= h.regBufCount) {
        fixedBufErr = KERR_FAULT;
      } else {
        let rb: IoRegBuf = changetype<IoRegBuf>(h.regBufsPtr + ((sqe.bufIdx * sizeof(IoRegBuf)) as usize));
        if (rb.ptr == 0 || sqe.len < 0 || sqe.len > rb.len) {
          fixedBufErr = KERR_FAULT;
        } else if (sqe.addr == (0 as i64)) {
          sqe.addr = rb.ptr as i64;
        }
      }
    }

    if (fixedBufErr != KERR_OK) {
      if (ioRingComplete(ringPtr, ud, fixedBufErr as i64, 0, op)) {
        completed += 1;
      }
      linkBroken = isLinked;
      head = nextHead;
      atomicStore<i32>(ringPtr + OFF_SQ_HEAD, head, ORDER_RELEASE);
      continue;
    }

    if (op == IORING_OP_NOP) {
      if (ioRingComplete(ringPtr, ud, KERR_OK as i64, 0, op)) {
        completed += 1;
      }
      linkBroken = false;
    } else if (op == IORING_OP_TIMEOUT) {
      let deadlineNs: i64 = sqe.offset != (0 as i64) ? sqe.offset : sqe.aux0;
      if (nowNs >= deadlineNs) {
        if (ioRingComplete(ringPtr, ud, KERR_TIMEDOUT as i64, 0, op)) {
          completed += 1;
        }
        if (isLinked) linkBroken = true;
      } else {
        if (!addPendingTimer(ringPtr, deadlineNs, ud, flags)) {
          if (ioRingComplete(ringPtr, ud, KERR_NOSPC as i64, 0, op)) {
            completed += 1;
          }
          if (isLinked) linkBroken = true;
        }
      }
    } else if (op == IORING_OP_CANCEL) {
      let targetUd: i64 = sqe.addr != (0 as i64) ? sqe.addr : sqe.aux0;
      let nCanceled: i32 = tryCancelPendingTarget(ringPtr, targetUd, nextHead, tail);
      let cancelRes: i64 = nCanceled > 0 ? (KERR_OK as i64) : (KERR_NOENT as i64);
      if (nCanceled == 0 && handlerFnPtr != 0 && h.batchCtxPtr != 0) {
        let item: IoBatchItemCtx = changetype<IoBatchItemCtx>(h.batchCtxPtr);
        item.ringPtr = ringPtr;
        item.sqePtr = slot;
        item.ctxPtr = ctxPtr;
        item.cqeFlags = 0;
        item.nowNs = nowNs;
        item.res = 0 as i64;
        item.handled = 0;
        callIndirect1(handlerFnPtr, h.batchCtxPtr);
        if (item.handled == 1) {
          cancelRes = item.res;
        } else if (item.handled == 2) {
          cancelRes = 0 as i64;
        }
      }
      if (ioRingComplete(ringPtr, ud, cancelRes, 0, op)) {
        completed += 1;
      }
      if (cancelRes < (0 as i64) && isLinked) {
        linkBroken = true;
      }
    } else {
      let resVal: i64 = KERR_NOTSUP as i64;
      let cqeFl: i32 = 0;
      let deferred: bool = false;

      if (handlerFnPtr != 0 && h.batchCtxPtr != 0) {
        let item2: IoBatchItemCtx = changetype<IoBatchItemCtx>(h.batchCtxPtr);
        item2.ringPtr = ringPtr;
        item2.sqePtr = slot;
        item2.ctxPtr = ctxPtr;
        item2.cqeFlags = 0;
        item2.nowNs = nowNs;
        item2.res = 0 as i64;
        item2.handled = 0;
        let rc: i32 = callIndirect1(handlerFnPtr, h.batchCtxPtr);
        if (item2.handled == 2) {
          deferred = true;
        } else if (item2.handled == 1) {
          resVal = item2.res;
          cqeFl = item2.cqeFlags;
        } else {
          resVal = rc as i64;
          cqeFl = item2.cqeFlags;
        }
      }

      if (!deferred) {
        if (ioRingComplete(ringPtr, ud, resVal, cqeFl, op)) {
          completed += 1;
        }
        if (resVal < (0 as i64) && isLinked) {
          linkBroken = true;
        }
      }
    }

    head = nextHead;
    atomicStore<i32>(ringPtr + OFF_SQ_HEAD, head, ORDER_RELEASE);
  }

  return completed;
}
