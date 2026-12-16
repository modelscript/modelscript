// SPDX-License-Identifier: AGPL-3.0-or-later
// Microkernel SMP-safe O(1) 32-priority bitmap scheduler.
// Zero-allocation Ring-0 implementation using HAL IRQ save/restore + per-CPU ticket spinlocks.
import {
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  memZero,
} from "../core/types";
import {
  halCpuPause,
  halIrqRestore,
  halIrqSave,
  halMmSwitchRoot,
} from "../arch/hal";

export const MAX_CPUS: i32 = 8;
export const MAX_THREADS: i32 = 64;
export const MAX_PRIOS: i32 = 32;

export const TH_UNUSED: i32 = 0;
export const TH_READY: i32 = 1;
export const TH_RUN: i32 = 2;
export const TH_BLOCK_SEND: i32 = 3;
export const TH_BLOCK_RECV: i32 = 4;
export const TH_BLOCK_NOTIF: i32 = 5;
export const TH_BLOCK_IORING: i32 = 6;
export const TH_EXITED: i32 = 7;

const ORDER_RELAXED: i32 = 0;
const ORDER_ACQUIRE: i32 = 1;
const ORDER_RELEASE: i32 = 2;

const RUNQUEUE_STRIDE: i32 = 64;

// 64-byte cache-line aligned per-CPU runqueue.
// lockNextTicket (offset 0) and lockNowServing (offset 4) form an SMP FIFO ticket spinlock.
export struct PerCpuRunqueue {
  lockNextTicket: i32;
  lockNowServing: i32;
  readyMask: i32;
  currentTid: i32;
  idleTid: i32;
  tickCount: i32;
  prioHeadPtr: usize;
  prioTailPtr: usize;
  _pad0: i64;
  _pad1: i64;
  _pad2: i64;
}

export struct MicroThread {
  tid: i32;
  state: i32;
  priority: i32;
  cpuId: i32;
  nextTid: i32;
  ipcNextTid: i32;
  aspaceRootPhys: usize;
  cspacePtr: usize;
  replyEpPtr: usize;
  replyOutPtr: usize;
  ipcMsgPtr: usize;
  ipcBadge: i64;
  blockedBits: i64;
  notifMask: i64;
  ticksRun: i32;
  ipcReplyWait: i32;
  ipcStatus: i32;
  _pad0: i32;
}

// MicroSched begins with lockNextTicket/lockNowServing for SMP thread-table allocation.
export struct MicroSched {
  lockNextTicket: i32;
  lockNowServing: i32;
  halPtr: usize;
  numCpus: i32;
  maxThreads: i32;
  threadCount: i32;
  _pad0: i32;
  runqueuesPtr: usize;
  threadsPtr: usize;
  prioHeadsPtr: usize;
  prioTailsPtr: usize;
}

@isr_safe
function spinLockIrqSave(halPtr: usize, lockPtr: usize): usize {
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
function spinUnlockIrqRestore(halPtr: usize, lockPtr: usize, flags: usize): void {
  let servingPtr: usize = lockPtr + (4 as usize);
  let cur: i32 = atomicLoad<i32>(servingPtr, ORDER_RELAXED);
  atomicStore<i32>(servingPtr, cur + 1, ORDER_RELEASE);
  halIrqRestore(halPtr, flags);
}

@isr_safe
function highestPriority(mask: i32): i32 {
  if (mask == 0) return -1;
  let p: i32 = 0;
  let m: i32 = mask;
  if ((m & (0xFFFF0000 as i32)) != 0) { p += 16; m = (m >> 16) & 0xFFFF; }
  if ((m & 0xFF00) != 0) { p += 8; m = m >> 8; }
  if ((m & 0xF0) != 0) { p += 4; m = m >> 4; }
  if ((m & 0x0C) != 0) { p += 2; m = m >> 2; }
  if ((m & 0x02) != 0) { p += 1; }
  return p;
}

@isr_safe
function rqPtrForCpu(st: MicroSched, cpuId: i32): usize {
  return st.runqueuesPtr + ((cpuId * RUNQUEUE_STRIDE) as usize);
}

@isr_safe
function threadPtrAt(threadsPtr: usize, tid: i32): usize {
  return threadsPtr + ((tid * sizeof(MicroThread)) as usize);
}

@isr_safe
function rqEnqueue(rq: PerCpuRunqueue, threadsPtr: usize, th: MicroThread): void {
  let prio: i32 = th.priority;
  if (prio < 0) prio = 0;
  if (prio >= MAX_PRIOS) prio = MAX_PRIOS - 1;
  th.nextTid = -1;
  let off: usize = (prio * 4) as usize;
  let tailTid: i32 = load<i32>(rq.prioTailPtr + off);
  if (tailTid < 0) {
    store<i32>(rq.prioHeadPtr + off, th.tid);
    store<i32>(rq.prioTailPtr + off, th.tid);
  } else {
    let tailTh: MicroThread = changetype<MicroThread>(threadPtrAt(threadsPtr, tailTid));
    tailTh.nextTid = th.tid;
    store<i32>(rq.prioTailPtr + off, th.tid);
  }
  rq.readyMask = rq.readyMask | (1 << prio);
}

@isr_safe
function rqDequeueHighest(rq: PerCpuRunqueue, threadsPtr: usize): i32 {
  let prio: i32 = highestPriority(rq.readyMask);
  if (prio < 0) return -1;
  let off: usize = (prio * 4) as usize;
  let tid: i32 = load<i32>(rq.prioHeadPtr + off);
  if (tid < 0) return -1;
  let th: MicroThread = changetype<MicroThread>(threadPtrAt(threadsPtr, tid));
  let nxt: i32 = th.nextTid;
  th.nextTid = -1;
  store<i32>(rq.prioHeadPtr + off, nxt);
  if (nxt < 0) {
    store<i32>(rq.prioTailPtr + off, -1);
    rq.readyMask = rq.readyMask & ~(1 << prio);
  }
  return tid;
}

@isr_safe
function rqRemoveThread(rq: PerCpuRunqueue, threadsPtr: usize, targetTid: i32, prio: i32): void {
  if (prio < 0 || prio >= MAX_PRIOS) return;
  let off: usize = (prio * 4) as usize;
  let curTid: i32 = load<i32>(rq.prioHeadPtr + off);
  let prevTid: i32 = -1;
  while (curTid >= 0) {
    let curTh: MicroThread = changetype<MicroThread>(threadPtrAt(threadsPtr, curTid));
    let nxtTid: i32 = curTh.nextTid;
    if (curTid == targetTid) {
      if (prevTid < 0) {
        store<i32>(rq.prioHeadPtr + off, nxtTid);
      } else {
        let prevTh: MicroThread = changetype<MicroThread>(threadPtrAt(threadsPtr, prevTid));
        prevTh.nextTid = nxtTid;
      }
      if (nxtTid < 0) {
        store<i32>(rq.prioTailPtr + off, prevTid);
      }
      curTh.nextTid = -1;
      if (load<i32>(rq.prioHeadPtr + off) < 0) {
        rq.readyMask = rq.readyMask & ~(1 << prio);
      }
      return;
    }
    prevTid = curTid;
    curTid = nxtTid;
  }
}

export function microSchedRequiredBytes(maxThreads: i32): i32 {
  let mt: i32 = maxThreads;
  if (mt <= 0 || mt > MAX_THREADS) mt = MAX_THREADS;
  let schedSz: i32 = sizeof(MicroSched);
  let rqBytes: i32 = MAX_CPUS * RUNQUEUE_STRIDE;
  let thBytes: i32 = mt * sizeof(MicroThread);
  let prioBytes: i32 = MAX_CPUS * MAX_PRIOS * 4 * 2;
  return schedSz + RUNQUEUE_STRIDE + rqBytes + 8 + thBytes + prioBytes;
}

export function microSchedInitAt(
  memPtr: usize,
  halPtr: usize,
  maxThreads: i32,
  numCpus: i32
): usize {
  if (memPtr == 0) return 0;
  let mt: i32 = maxThreads;
  if (mt <= 0 || mt > MAX_THREADS) mt = MAX_THREADS;
  let nc: i32 = numCpus;
  if (nc <= 0) nc = 1;
  if (nc > MAX_CPUS) nc = MAX_CPUS;

  let totalBytes: i32 = microSchedRequiredBytes(mt);
  memZero(memPtr, totalBytes);

  let rawRq: usize = memPtr + (sizeof(MicroSched) as usize);
  let rqMask: i64 = (RUNQUEUE_STRIDE as i64) - (1 as i64);
  let rqAligned: usize = (((rawRq as i64) + rqMask) & (rqMask ^ (-1 as i64))) as usize;
  let threadsPtr: usize = rqAligned + ((MAX_CPUS * RUNQUEUE_STRIDE) as usize);
  let prioHeadsPtr: usize = threadsPtr + ((mt * sizeof(MicroThread)) as usize);
  let prioTailsPtr: usize = prioHeadsPtr + ((MAX_CPUS * MAX_PRIOS * 4) as usize);

  let st: MicroSched = changetype<MicroSched>(memPtr);
  st.lockNextTicket = 0;
  st.lockNowServing = 0;
  st.halPtr = halPtr;
  st.numCpus = nc;
  st.maxThreads = mt;
  st.threadCount = 0;
  st.runqueuesPtr = rqAligned;
  st.threadsPtr = threadsPtr;
  st.prioHeadsPtr = prioHeadsPtr;
  st.prioTailsPtr = prioTailsPtr;

  for (let c: i32 = 0; c < MAX_CPUS; c++) {
    let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqAligned + ((c * RUNQUEUE_STRIDE) as usize));
    rq.lockNextTicket = 0;
    rq.lockNowServing = 0;
    rq.readyMask = 0;
    rq.currentTid = -1;
    rq.idleTid = -1;
    rq.tickCount = 0;
    rq.prioHeadPtr = prioHeadsPtr + ((c * MAX_PRIOS * 4) as usize);
    rq.prioTailPtr = prioTailsPtr + ((c * MAX_PRIOS * 4) as usize);
    for (let p: i32 = 0; p < MAX_PRIOS; p++) {
      let off: usize = (p * 4) as usize;
      store<i32>(rq.prioHeadPtr + off, -1);
      store<i32>(rq.prioTailPtr + off, -1);
    }
  }

  for (let i: i32 = 0; i < mt; i++) {
    let th: MicroThread = changetype<MicroThread>(threadPtrAt(threadsPtr, i));
    th.tid = i;
    th.state = TH_UNUSED;
    th.priority = 0;
    th.cpuId = 0;
    th.nextTid = -1;
    th.ipcNextTid = -1;
    th.aspaceRootPhys = 0;
    th.cspacePtr = 0;
    th.replyEpPtr = 0;
    th.replyOutPtr = 0;
    th.ipcMsgPtr = 0;
    th.ipcBadge = 0 as i64;
    th.blockedBits = 0 as i64;
    th.notifMask = 0 as i64;
    th.ticksRun = 0;
    th.ipcReplyWait = 0;
    th.ipcStatus = KERR_OK;
  }

  return memPtr;
}

@isr_safe
export function microSchedThreadPtr(schedPtr: usize, tid: i32): usize {
  if (schedPtr == 0 || tid < 0) return 0;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (tid >= st.maxThreads) return 0;
  return threadPtrAt(st.threadsPtr, tid);
}

export function microThreadSpawn(
  schedPtr: usize,
  cpuId: i32,
  prio: i32,
  aspaceRootPhys: usize,
  cspacePtr: usize
): i32 {
  if (schedPtr == 0) return KERR_INVAL;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return KERR_INVAL;

  let clampedPrio: i32 = prio;
  if (clampedPrio < 0) clampedPrio = 0;
  if (clampedPrio >= MAX_PRIOS) clampedPrio = MAX_PRIOS - 1;

  let allocFlags: usize = spinLockIrqSave(st.halPtr, schedPtr);
  let chosenTid: i32 = -1;
  for (let i: i32 = 0; i < st.maxThreads; i++) {
    let th: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, i));
    if (th.state == TH_UNUSED) {
      th.tid = i;
      th.state = TH_READY;
      th.priority = clampedPrio;
      th.cpuId = cpuId;
      th.nextTid = -1;
      th.ipcNextTid = -1;
      th.aspaceRootPhys = aspaceRootPhys;
      th.cspacePtr = cspacePtr;
      th.replyEpPtr = 0;
      th.replyOutPtr = 0;
      th.ipcMsgPtr = 0;
      th.ipcBadge = 0 as i64;
      th.blockedBits = 0 as i64;
      th.notifMask = 0 as i64;
      th.ticksRun = 0;
      th.ipcReplyWait = 0;
      th.ipcStatus = KERR_OK;
      st.threadCount += 1;
      chosenTid = i;
      break;
    }
  }
  spinUnlockIrqRestore(st.halPtr, schedPtr, allocFlags);

  if (chosenTid < 0) return KERR_NOSPC;

  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let rqFlags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);
  let th: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, chosenTid));
  rqEnqueue(rq, st.threadsPtr, th);
  spinUnlockIrqRestore(st.halPtr, rqPtr, rqFlags);

  return chosenTid;
}

export function microSchedSetIdle(schedPtr: usize, cpuId: i32, tid: i32): i32 {
  if (schedPtr == 0) return KERR_INVAL;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus || tid < 0 || tid >= st.maxThreads) return KERR_INVAL;
  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);
  let th: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, tid));
  if (th.state == TH_READY) {
    rqRemoveThread(rq, st.threadsPtr, tid, th.priority);
  }
  rq.idleTid = tid;
  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);
  return KERR_OK;
}

@isr_safe
function schedSelectNextLocked(
  st: MicroSched,
  rq: PerCpuRunqueue,
  isTick: bool
): i32 {
  if (isTick) {
    rq.tickCount += 1;
  }
  let curTid: i32 = rq.currentTid;
  if (curTid >= 0 && curTid < st.maxThreads) {
    let cur: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, curTid));
    if (isTick) {
      cur.ticksRun += 1;
    }
    if (curTid == rq.idleTid) {
      if (rq.readyMask != 0) {
        cur.state = TH_READY;
        let nxtTid: i32 = rqDequeueHighest(rq, st.threadsPtr);
        if (nxtTid >= 0) {
          let nxt: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, nxtTid));
          nxt.state = TH_RUN;
          rq.currentTid = nxtTid;
          return nxtTid;
        }
      }
      if (cur.state == TH_RUN) return curTid;
    } else if (cur.state == TH_RUN) {
      let bestPrio: i32 = highestPriority(rq.readyMask);
      if (bestPrio >= cur.priority) {
        cur.state = TH_READY;
        rqEnqueue(rq, st.threadsPtr, cur);
        let nxtTid: i32 = rqDequeueHighest(rq, st.threadsPtr);
        if (nxtTid >= 0) {
          let nxt: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, nxtTid));
          nxt.state = TH_RUN;
          rq.currentTid = nxtTid;
          return nxtTid;
        }
      }
      return curTid;
    }
  }

  let nxtTid: i32 = rqDequeueHighest(rq, st.threadsPtr);
  if (nxtTid >= 0) {
    let nxt: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, nxtTid));
    nxt.state = TH_RUN;
    rq.currentTid = nxtTid;
    return nxtTid;
  }

  if (rq.idleTid >= 0 && rq.idleTid < st.maxThreads) {
    let idleTh: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, rq.idleTid));
    if (idleTh.state != TH_UNUSED && idleTh.state != TH_EXITED) {
      idleTh.state = TH_RUN;
      rq.currentTid = rq.idleTid;
      return rq.idleTid;
    }
  }

  rq.currentTid = -1;
  return -1;
}

@isr_safe
export function microSchedTick(schedPtr: usize, cpuId: i32): i32 {
  if (schedPtr == 0) return -1;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return -1;

  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);

  let prevTid: i32 = rq.currentTid;
  let prevAspace: usize = 0;
  if (prevTid >= 0 && prevTid < st.maxThreads) {
    prevAspace = changetype<MicroThread>(threadPtrAt(st.threadsPtr, prevTid)).aspaceRootPhys;
  }

  let nxtTid: i32 = schedSelectNextLocked(st, rq, true);
  let nextAspace: usize = 0;
  if (nxtTid >= 0 && nxtTid < st.maxThreads) {
    nextAspace = changetype<MicroThread>(threadPtrAt(st.threadsPtr, nxtTid)).aspaceRootPhys;
  }
  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);

  if (nxtTid >= 0 && nxtTid != prevTid && nextAspace != 0 && nextAspace != prevAspace && st.halPtr != 0) {
    halMmSwitchRoot(st.halPtr, nextAspace);
  }
  return nxtTid;
}

export function microSchedYield(schedPtr: usize, cpuId: i32): i32 {
  if (schedPtr == 0) return -1;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return -1;

  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);

  let prevTid: i32 = rq.currentTid;
  let prevAspace: usize = 0;
  if (prevTid >= 0 && prevTid < st.maxThreads) {
    prevAspace = changetype<MicroThread>(threadPtrAt(st.threadsPtr, prevTid)).aspaceRootPhys;
  }

  let nxtTid: i32 = schedSelectNextLocked(st, rq, false);
  let nextAspace: usize = 0;
  if (nxtTid >= 0 && nxtTid < st.maxThreads) {
    nextAspace = changetype<MicroThread>(threadPtrAt(st.threadsPtr, nxtTid)).aspaceRootPhys;
  }
  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);

  if (nxtTid >= 0 && nxtTid != prevTid && nextAspace != 0 && nextAspace != prevAspace && st.halPtr != 0) {
    halMmSwitchRoot(st.halPtr, nextAspace);
  }
  return nxtTid;
}

@isr_safe
export function microSchedBlock(schedPtr: usize, tid: i32, newState: i32): void {
  if (schedPtr == 0 || tid < 0) return;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (tid >= st.maxThreads) return;
  let th: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, tid));
  if (th.state == TH_UNUSED || th.state == TH_EXITED) return;

  let cpuId: i32 = th.cpuId;
  if (cpuId < 0 || cpuId >= st.numCpus) return;
  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);

  if (th.state == TH_READY) {
    rqRemoveThread(rq, st.threadsPtr, tid, th.priority);
  }
  th.state = newState;
  if (rq.currentTid == tid) {
    rq.currentTid = -1;
  }

  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);
}

@isr_safe
export function microSchedUnblock(schedPtr: usize, tid: i32): i32 {
  if (schedPtr == 0 || tid < 0) return KERR_INVAL;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (tid >= st.maxThreads) return KERR_INVAL;
  let th: MicroThread = changetype<MicroThread>(threadPtrAt(st.threadsPtr, tid));
  if (th.state == TH_UNUSED || th.state == TH_EXITED) return KERR_INVAL;

  let cpuId: i32 = th.cpuId;
  if (cpuId < 0 || cpuId >= st.numCpus) return KERR_INVAL;
  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let rq: PerCpuRunqueue = changetype<PerCpuRunqueue>(rqPtr);

  let s: i32 = th.state;
  if (s == TH_BLOCK_SEND || s == TH_BLOCK_RECV || s == TH_BLOCK_NOTIF || s == TH_BLOCK_IORING) {
    th.state = TH_READY;
    if (tid != rq.idleTid) {
      rqEnqueue(rq, st.threadsPtr, th);
    }
    spinUnlockIrqRestore(st.halPtr, rqPtr, flags);
    return KERR_OK;
  }

  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);
  return KERR_INVAL;
}

@isr_safe
export function microSchedCurrentTid(schedPtr: usize, cpuId: i32): i32 {
  if (schedPtr == 0) return -1;
  let st: MicroSched = changetype<MicroSched>(schedPtr);
  if (cpuId < 0 || cpuId >= st.numCpus) return -1;
  let rqPtr: usize = rqPtrForCpu(st, cpuId);
  let flags: usize = spinLockIrqSave(st.halPtr, rqPtr);
  let tid: i32 = changetype<PerCpuRunqueue>(rqPtr).currentTid;
  spinUnlockIrqRestore(st.halPtr, rqPtr, flags);
  return tid;
}
