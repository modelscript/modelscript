// SPDX-License-Identifier: AGPL-3.0-or-later
// Structured work-stealing worker pool built on Chase-Lev deques, per-thread bump arenas,
// and live OS worker thread coordination (futex-backed wait/stop/idle synchronization).
import {
  alloc,
  arenaInitThread,
  arenaResetThread,
} from "../../stage0/arena";
import {
  ORDER_ACQUIRE,
  ORDER_RELAXED,
  ORDER_RELEASE,
  ORDER_SEQCST,
  dequeNew,
  dequePop,
  dequePush,
  dequeSize,
  dequeSteal,
} from "./deque";
import { allocThreadStack } from "./park";

const DEFAULT_DEQUE_CAP: i32 = 1024;
const DEFAULT_ARENA_BYTES: i32 = 65536;
const DEFAULT_STACK_BYTES: i32 = 65536;
const WORKER_SLOT_STRIDE: i32 = 64;
const PTR_SLOT_STRIDE: i32 = 8;
const WORKER_CTX_STRIDE: i32 = 48;
const FUTEX_WAKE_ALL: i32 = 2147483647;

// WorkPool 64-bit safe byte offsets
const OFF_DEQUES_PTR: usize = 8;
const OFF_ARENAS_PTR: usize = 16;
const OFF_ARENA_BUFS_PTR: usize = 24;
const OFF_SCRATCH_OUT_PTR: usize = 32;
const OFF_WORK_SEQ: usize = 64;
const OFF_STOP_FLAG: usize = 68;
const OFF_ACTIVE_WORKERS: usize = 72;
const OFF_PENDING_TASKS: usize = 76;
const OFF_WORKER_CTXS_PTR: usize = 80;
const OFF_WORKER_STACK_BYTES: usize = 88;
const OFF_RANGE_FN_PTR: usize = 96;
const OFF_RANGE_CTX_PTR: usize = 104;
const OFF_RANGE_DONE_COUNT: usize = 112;

// PoolWorkerCtx 64-bit safe byte offsets
const OFF_CTX_POOL_PTR: usize = 0;
const OFF_CTX_USER_ARG: usize = 8;
const OFF_CTX_STACK_TOP: usize = 16;
const OFF_CTX_WORKER_ID: usize = 24;
const OFF_CTX_ACTIVE: usize = 28;
const OFF_CTX_OS_TID: usize = 32;
const OFF_CTX_LO: usize = 36;
const OFF_CTX_HI: usize = 40;

export struct WorkPool {
  numWorkers: i32;          // offset 0
  arenaBytesPerWorker: i32; // offset 4
  dequesPtr: i64;           // offset 8
  arenasPtr: i64;           // offset 16
  arenaBufsPtr: i64;        // offset 24
  scratchOutPtr: i64;       // offset 32
  rangeStart: i32;          // offset 40
  rangeEnd: i32;            // offset 44
  chunkSize: i32;           // offset 48
  numTasks: i32;            // offset 52
  nextSubmitWorker: i32;    // offset 56
  totalSubmitted: i32;      // offset 60
  workSeq: i32;             // offset 64
  stopFlag: i32;            // offset 68
  activeWorkers: i32;       // offset 72
  pendingTasks: i32;        // offset 76
  workerCtxsPtr: i64;       // offset 80
  workerStackBytes: i32;    // offset 88
  _padTail: i32;            // offset 92
  rangeFnPtr: i64;          // offset 96
  rangeCtxPtr: i64;         // offset 104
  rangeDoneCount: i32;      // offset 112
  _padTail2: i32;           // offset 116
}

export struct PoolWorkerCtx {
  poolPtr: i64;   // offset 0
  userArg: i64;   // offset 8
  stackTop: i64;  // offset 16
  workerId: i32;  // offset 24
  active: i32;    // offset 28 (0=idle, 1=running, 2=done)
  osTid: i32;     // offset 32
  lo: i32;        // offset 36
  hi: i32;        // offset 40
  _pad: i32;      // offset 44
}

export function poolNew(numWorkers: i32, arenaBytesPerWorker: i32): usize {
  let n: i32 = numWorkers > 0 ? numWorkers : 1;
  let ab: i32 = arenaBytesPerWorker > 0 ? ((arenaBytesPerWorker + 7) & ~7) : DEFAULT_ARENA_BYTES;
  let pPtr: usize = alloc(sizeof(WorkPool));
  let p: WorkPool = changetype<WorkPool>(pPtr);
  p.numWorkers = n;
  p.arenaBytesPerWorker = ab;

  let dequesPtr: usize = alloc(n * PTR_SLOT_STRIDE);
  let arenasPtr: usize = alloc(n * WORKER_SLOT_STRIDE);
  let arenaBufsPtr: usize = alloc(n * PTR_SLOT_STRIDE);
  let scratchOutPtr: usize = alloc(n * WORKER_SLOT_STRIDE);

  store<i64>(pPtr + OFF_DEQUES_PTR, dequesPtr as i64);
  store<i64>(pPtr + OFF_ARENAS_PTR, arenasPtr as i64);
  store<i64>(pPtr + OFF_ARENA_BUFS_PTR, arenaBufsPtr as i64);
  store<i64>(pPtr + OFF_SCRATCH_OUT_PTR, scratchOutPtr as i64);

  p.rangeStart = 0;
  p.rangeEnd = 0;
  p.chunkSize = 1;
  p.numTasks = 0;
  p.nextSubmitWorker = 0;
  p.totalSubmitted = 0;
  atomicStore<i32>(pPtr + OFF_WORK_SEQ, 0, ORDER_RELAXED);
  atomicStore<i32>(pPtr + OFF_STOP_FLAG, 0, ORDER_RELAXED);
  atomicStore<i32>(pPtr + OFF_ACTIVE_WORKERS, 0, ORDER_RELAXED);
  atomicStore<i32>(pPtr + OFF_PENDING_TASKS, 0, ORDER_RELAXED);
  store<i64>(pPtr + OFF_WORKER_CTXS_PTR, 0 as i64);
  store<i32>(pPtr + OFF_WORKER_STACK_BYTES, 0);
  store<i64>(pPtr + OFF_RANGE_FN_PTR, 0 as i64);
  store<i64>(pPtr + OFF_RANGE_CTX_PTR, 0 as i64);
  atomicStore<i32>(pPtr + OFF_RANGE_DONE_COUNT, 0, ORDER_RELAXED);

  let i: i32 = 0;
  while (i < n) {
    let dq: usize = dequeNew(DEFAULT_DEQUE_CAP);
    let buf: usize = alloc(ab);
    let slot: usize = arenasPtr + ((i * WORKER_SLOT_STRIDE) as usize);
    arenaInitThread(slot, buf, ab, i);
    atomicStore<usize>(dequesPtr + ((i * PTR_SLOT_STRIDE) as usize), dq, ORDER_RELAXED);
    atomicStore<usize>(arenaBufsPtr + ((i * PTR_SLOT_STRIDE) as usize), buf, ORDER_RELAXED);
    i += 1;
  }
  fence(ORDER_RELEASE);
  return pPtr;
}

export function poolNumWorkers(poolPtr: usize): i32 {
  if (poolPtr == 0) return 0;
  return changetype<WorkPool>(poolPtr).numWorkers;
}

export function poolWorkerArena(poolPtr: usize, workerId: i32): usize {
  if (poolPtr == 0) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  if (workerId < 0 || workerId >= p.numWorkers) return 0;
  let arenasPtr: usize = load<i64>(poolPtr + OFF_ARENAS_PTR) as usize;
  return arenasPtr + ((workerId * WORKER_SLOT_STRIDE) as usize);
}

export function poolWorkerDeque(poolPtr: usize, workerId: i32): usize {
  if (poolPtr == 0) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  if (workerId < 0 || workerId >= p.numWorkers) return 0;
  let dequesPtr: usize = load<i64>(poolPtr + OFF_DEQUES_PTR) as usize;
  return atomicLoad<usize>(dequesPtr + ((workerId * PTR_SLOT_STRIDE) as usize), ORDER_RELAXED);
}

export function poolSubmitRange(poolPtr: usize, start: i32, end: i32, chunkSize: i32): i32 {
  if (poolPtr == 0 || end <= start) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  let n: i32 = p.numWorkers;
  if (n <= 0) return 0;
  let cs: i32 = chunkSize > 0 ? chunkSize : 1;
  let total: i32 = end - start;
  let numTasks: i32 = (total + cs - 1) / cs;

  p.rangeStart = start;
  p.rangeEnd = end;
  p.chunkSize = cs;
  p.numTasks = numTasks;
  fence(ORDER_RELEASE);

  let dequesPtr: usize = load<i64>(poolPtr + OFF_DEQUES_PTR) as usize;
  let pushed: i32 = 0;
  let baseW: i32 = p.nextSubmitWorker;
  let taskId: i32 = 0;
  while (taskId < numTasks) {
    let w: i32 = (baseW + taskId) % n;
    let ok: bool = false;
    let probe: i32 = 0;
    while (probe < n) {
      let targetW: i32 = (w + probe) % n;
      let dq: usize = atomicLoad<usize>(dequesPtr + ((targetW * PTR_SLOT_STRIDE) as usize), ORDER_RELAXED);
      if (dequePush(dq, taskId)) {
        ok = true;
        break;
      }
      probe += 1;
    }
    if (ok) {
      pushed += 1;
    }
    taskId += 1;
  }
  p.nextSubmitWorker = (baseW + numTasks) % n;
  p.totalSubmitted += pushed;
  if (pushed > 0) {
    atomicAdd<i32>(poolPtr + OFF_PENDING_TASKS, pushed, ORDER_RELEASE);
    atomicAdd<i32>(poolPtr + OFF_WORK_SEQ, 1, ORDER_SEQCST);
    atomicNotify(poolPtr + OFF_WORK_SEQ, FUTEX_WAKE_ALL);
  }
  return pushed;
}

export function poolStealOrPop(
  poolPtr: usize,
  workerId: i32,
  outLoPtr: usize,
  outHiPtr: usize
): bool {
  if (poolPtr == 0) return false;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  let n: i32 = p.numWorkers;
  if (workerId < 0 || workerId >= n) return false;

  let dequesPtr: usize = load<i64>(poolPtr + OFF_DEQUES_PTR) as usize;
  let scratchOutPtr: usize = load<i64>(poolPtr + OFF_SCRATCH_OUT_PTR) as usize;
  let taskOut: usize = scratchOutPtr + ((workerId * WORKER_SLOT_STRIDE) as usize);
  let ownDq: usize = atomicLoad<usize>(dequesPtr + ((workerId * PTR_SLOT_STRIDE) as usize), ORDER_RELAXED);
  let got: bool = dequePop(ownDq, taskOut);

  if (!got && n > 1) {
    let k: i32 = 0;
    while (k < n - 1) {
      let victim: i32 = (workerId + 1 + k) % n;
      let vDq: usize = atomicLoad<usize>(dequesPtr + ((victim * PTR_SLOT_STRIDE) as usize), ORDER_RELAXED);
      if (dequeSteal(vDq, taskOut)) {
        got = true;
        break;
      }
      if (dequeSize(vDq) > 0 && dequeSteal(vDq, taskOut)) {
        got = true;
        break;
      }
      k += 1;
    }
  }

  if (!got) return false;

  let taskId: i32 = load<i32>(taskOut);
  let lo: i32 = p.rangeStart + taskId * p.chunkSize;
  let hi: i32 = lo + p.chunkSize;
  if (hi > p.rangeEnd) {
    hi = p.rangeEnd;
  }
  if (outLoPtr != 0) {
    store<i32>(outLoPtr, lo);
  }
  if (outHiPtr != 0) {
    store<i32>(outHiPtr, hi);
  }
  return true;
}

export function poolDrainCount(poolPtr: usize, workerId: i32): i32 {
  if (poolPtr == 0) return 0;
  let count: i32 = 0;
  while (poolStealOrPop(poolPtr, workerId, 0, 0)) {
    count += 1;
  }
  return count;
}

export function poolTotalSubmitted(poolPtr: usize): i32 {
  if (poolPtr == 0) return 0;
  return changetype<WorkPool>(poolPtr).totalSubmitted;
}

export function poolResetWorkerArenas(poolPtr: usize): void {
  if (poolPtr == 0) return;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  let arenasPtr: usize = load<i64>(poolPtr + OFF_ARENAS_PTR) as usize;
  let arenaBufsPtr: usize = load<i64>(poolPtr + OFF_ARENA_BUFS_PTR) as usize;
  let i: i32 = 0;
  while (i < p.numWorkers) {
    let slot: usize = arenasPtr + ((i * WORKER_SLOT_STRIDE) as usize);
    let base: usize = atomicLoad<usize>(arenaBufsPtr + ((i * PTR_SLOT_STRIDE) as usize), ORDER_RELAXED);
    arenaResetThread(slot, base);
    i += 1;
  }
}

// --- Live OS Worker Thread Coordination ---

export function poolPrepareWorkers(poolPtr: usize, stackBytes: i32, userArg: usize): i32 {
  if (poolPtr == 0) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  let n: i32 = p.numWorkers;
  if (n <= 0) return 0;

  let reqStack: i32 = stackBytes > 0 ? stackBytes : DEFAULT_STACK_BYTES;
  let ctxsPtr: usize = load<i64>(poolPtr + OFF_WORKER_CTXS_PTR) as usize;
  if (ctxsPtr == 0) {
    ctxsPtr = alloc(n * WORKER_CTX_STRIDE);
    store<i64>(poolPtr + OFF_WORKER_CTXS_PTR, ctxsPtr as i64);
  }
  store<i32>(poolPtr + OFF_WORKER_STACK_BYTES, reqStack);
  atomicStore<i32>(poolPtr + OFF_STOP_FLAG, 0, ORDER_RELEASE);
  atomicStore<i32>(poolPtr + OFF_ACTIVE_WORKERS, 0, ORDER_RELEASE);

  let i: i32 = 0;
  while (i < n) {
    let ctxPtr: usize = ctxsPtr + ((i * WORKER_CTX_STRIDE) as usize);
    let existingStack: usize = load<i64>(ctxPtr + OFF_CTX_STACK_TOP) as usize;
    if (existingStack == 0) {
      existingStack = allocThreadStack(reqStack);
    }
    store<i64>(ctxPtr + OFF_CTX_POOL_PTR, poolPtr as i64);
    store<i64>(ctxPtr + OFF_CTX_USER_ARG, userArg as i64);
    store<i64>(ctxPtr + OFF_CTX_STACK_TOP, existingStack as i64);
    store<i32>(ctxPtr + OFF_CTX_WORKER_ID, i);
    atomicStore<i32>(ctxPtr + OFF_CTX_ACTIVE, 0, ORDER_RELAXED);
    store<i32>(ctxPtr + OFF_CTX_OS_TID, 0);
    store<i32>(ctxPtr + OFF_CTX_LO, 0);
    store<i32>(ctxPtr + OFF_CTX_HI, 0);
    i += 1;
  }
  fence(ORDER_RELEASE);
  return n;
}

export function poolWorkerCtx(poolPtr: usize, workerId: i32): usize {
  if (poolPtr == 0) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  if (workerId < 0 || workerId >= p.numWorkers) return 0;
  let ctxsPtr: usize = load<i64>(poolPtr + OFF_WORKER_CTXS_PTR) as usize;
  if (ctxsPtr == 0) return 0;
  return ctxsPtr + ((workerId * WORKER_CTX_STRIDE) as usize);
}

export function poolWorkerStack(poolPtr: usize, workerId: i32): usize {
  let ctxPtr: usize = poolWorkerCtx(poolPtr, workerId);
  if (ctxPtr == 0) return 0;
  return load<i64>(ctxPtr + OFF_CTX_STACK_TOP) as usize;
}

export function poolWorkerCtxPool(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  return load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
}

export function poolWorkerCtxId(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return -1;
  return load<i32>(ctxPtr + OFF_CTX_WORKER_ID);
}

export function poolWorkerCtxUserArg(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  return load<i64>(ctxPtr + OFF_CTX_USER_ARG) as usize;
}

export function poolWorkerCtxArena(ctxPtr: usize): usize {
  if (ctxPtr == 0) return 0;
  let poolPtr: usize = load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
  let wid: i32 = load<i32>(ctxPtr + OFF_CTX_WORKER_ID);
  return poolWorkerArena(poolPtr, wid);
}

export function poolWorkerLo(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return load<i32>(ctxPtr + OFF_CTX_LO);
}

export function poolWorkerHi(ctxPtr: usize): i32 {
  if (ctxPtr == 0) return 0;
  return load<i32>(ctxPtr + OFF_CTX_HI);
}

export function poolBeginWorker(poolPtr: usize, workerId: i32): usize {
  let ctxPtr: usize = poolWorkerCtx(poolPtr, workerId);
  if (ctxPtr == 0) return 0;
  atomicStore<i32>(ctxPtr + OFF_CTX_ACTIVE, 1, ORDER_RELEASE);
  atomicAdd<i32>(poolPtr + OFF_ACTIVE_WORKERS, 1, ORDER_SEQCST);
  return ctxPtr;
}

export function poolSetWorkerTid(ctxPtr: usize, tid: i32): void {
  if (ctxPtr == 0) return;
  store<i32>(ctxPtr + OFF_CTX_OS_TID, tid);
}

export function poolWorkerDone(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let poolPtr: usize = load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
  atomicStore<i32>(ctxPtr + OFF_CTX_ACTIVE, 2, ORDER_RELEASE);
  if (poolPtr != 0) {
    let prev: i32 = atomicAdd<i32>(poolPtr + OFF_ACTIVE_WORKERS, -1, ORDER_SEQCST);
    if (prev <= 1) {
      atomicNotify(poolPtr + OFF_ACTIVE_WORKERS, FUTEX_WAKE_ALL);
    }
  }
}

export function poolWorkerAcquireTask(
  ctxPtr: usize,
  outLoPtr: usize,
  outHiPtr: usize
): bool {
  if (ctxPtr == 0) return false;
  let poolPtr: usize = load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
  let wid: i32 = load<i32>(ctxPtr + OFF_CTX_WORKER_ID);
  let loDst: usize = outLoPtr != 0 ? outLoPtr : (ctxPtr + OFF_CTX_LO);
  let hiDst: usize = outHiPtr != 0 ? outHiPtr : (ctxPtr + OFF_CTX_HI);
  return poolStealOrPop(poolPtr, wid, loDst, hiDst);
}

export function poolWorkerWaitAcquire(
  ctxPtr: usize,
  outLoPtr: usize,
  outHiPtr: usize
): bool {
  if (ctxPtr == 0) return false;
  let poolPtr: usize = load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
  if (poolPtr == 0) return false;
  let wid: i32 = load<i32>(ctxPtr + OFF_CTX_WORKER_ID);
  let loDst: usize = outLoPtr != 0 ? outLoPtr : (ctxPtr + OFF_CTX_LO);
  let hiDst: usize = outHiPtr != 0 ? outHiPtr : (ctxPtr + OFF_CTX_HI);

  while (true) {
    let seq: i32 = atomicLoad<i32>(poolPtr + OFF_WORK_SEQ, ORDER_SEQCST);
    if (poolStealOrPop(poolPtr, wid, loDst, hiDst)) {
      return true;
    }
    if (atomicLoad<i32>(poolPtr + OFF_STOP_FLAG, ORDER_ACQUIRE) != 0) {
      return poolStealOrPop(poolPtr, wid, loDst, hiDst);
    }
    atomicWait32(poolPtr + OFF_WORK_SEQ, seq, -1 as i64);
  }
  return false;
}

export function poolWorkerCompleteTask(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let poolPtr: usize = load<i64>(ctxPtr + OFF_CTX_POOL_PTR) as usize;
  if (poolPtr == 0) return;
  let prev: i32 = atomicAdd<i32>(poolPtr + OFF_PENDING_TASKS, -1, ORDER_SEQCST);
  if (prev <= 1) {
    atomicNotify(poolPtr + OFF_PENDING_TASKS, FUTEX_WAKE_ALL);
  }
}

export function poolWaitTasks(poolPtr: usize): void {
  if (poolPtr == 0) return;
  while (true) {
    let rem: i32 = atomicLoad<i32>(poolPtr + OFF_PENDING_TASKS, ORDER_ACQUIRE);
    if (rem <= 0) return;
    atomicWait32(poolPtr + OFF_PENDING_TASKS, rem, -1 as i64);
  }
}

export function poolStopWorkers(poolPtr: usize): void {
  if (poolPtr == 0) return;
  atomicStore<i32>(poolPtr + OFF_STOP_FLAG, 1, ORDER_RELEASE);
  atomicAdd<i32>(poolPtr + OFF_WORK_SEQ, 1, ORDER_SEQCST);
  atomicNotify(poolPtr + OFF_WORK_SEQ, FUTEX_WAKE_ALL);
}

export function poolWaitIdle(poolPtr: usize): void {
  if (poolPtr == 0) return;
  while (true) {
    let act: i32 = atomicLoad<i32>(poolPtr + OFF_ACTIVE_WORKERS, ORDER_ACQUIRE);
    if (act <= 0) return;
    atomicWait32(poolPtr + OFF_ACTIVE_WORKERS, act, -1 as i64);
  }
}

export function poolActiveWorkers(poolPtr: usize): i32 {
  if (poolPtr == 0) return 0;
  return atomicLoad<i32>(poolPtr + OFF_ACTIVE_WORKERS, ORDER_ACQUIRE);
}

export function poolPendingTasks(poolPtr: usize): i32 {
  if (poolPtr == 0) return 0;
  return atomicLoad<i32>(poolPtr + OFF_PENDING_TASKS, ORDER_ACQUIRE);
}

export function poolIsStopped(poolPtr: usize): bool {
  if (poolPtr == 0) return true;
  return atomicLoad<i32>(poolPtr + OFF_STOP_FLAG, ORDER_ACQUIRE) != 0;
}

export function poolRangeWorker(workerCtxPtr: usize): i32 {
  if (workerCtxPtr == 0) return 0;
  let poolPtr: usize = load<i64>(workerCtxPtr + OFF_CTX_POOL_PTR) as usize;
  if (poolPtr == 0) {
    poolWorkerDone(workerCtxPtr);
    return 0;
  }
  let rangeFnPtr: usize = load<i64>(poolPtr + OFF_RANGE_FN_PTR) as usize;
  let userCtxPtr: usize = load<i64>(poolPtr + OFF_RANGE_CTX_PTR) as usize;
  let loPtr: usize = workerCtxPtr + OFF_CTX_LO;
  let hiPtr: usize = workerCtxPtr + OFF_CTX_HI;
  let count: i32 = 0;

  while (poolWorkerWaitAcquire(workerCtxPtr, loPtr, hiPtr)) {
    let chunkLo: i32 = load<i32>(loPtr);
    let chunkHi: i32 = load<i32>(hiPtr);
    if (rangeFnPtr != 0) {
      callIndirectRange(rangeFnPtr, chunkLo, chunkHi, userCtxPtr);
    }
    atomicAdd<i32>(poolPtr + OFF_RANGE_DONE_COUNT, 1, ORDER_RELAXED);
    poolWorkerCompleteTask(workerCtxPtr);
    count += 1;
  }
  poolWorkerDone(workerCtxPtr);
  return count;
}

export function poolParallelFor(
  poolPtr: usize,
  lo: i32,
  hi: i32,
  chunkSize: i32,
  rangeFnPtr: usize,
  ctxPtr: usize
): i32 {
  if (poolPtr == 0 || hi <= lo) return 0;
  let p: WorkPool = changetype<WorkPool>(poolPtr);
  let n: i32 = p.numWorkers;
  if (n <= 0) return 0;

  store<i64>(poolPtr + OFF_RANGE_FN_PTR, rangeFnPtr as i64);
  store<i64>(poolPtr + OFF_RANGE_CTX_PTR, ctxPtr as i64);
  atomicStore<i32>(poolPtr + OFF_RANGE_DONE_COUNT, 0, ORDER_RELAXED);

  poolPrepareWorkers(poolPtr, DEFAULT_STACK_BYTES, ctxPtr);
  let submitted: i32 = poolSubmitRange(poolPtr, lo, hi, chunkSize);
  if (submitted <= 0) return 0;

  let spawned: i32 = 0;
  let w: i32 = 0;
  while (w < n) {
    let wCtx: usize = poolBeginWorker(poolPtr, w);
    let wStack: usize = poolWorkerStack(poolPtr, w);
    let tid: i32 = threadSpawn(poolRangeWorker, wStack, wCtx);
    if (tid > 0) {
      spawned += 1;
    } else {
      poolWorkerDone(wCtx);
      if (spawned == 0) {
        break;
      }
    }
    w += 1;
  }

  if (spawned > 0) {
    poolWaitTasks(poolPtr);
    poolStopWorkers(poolPtr);
    poolWaitIdle(poolPtr);
    return atomicLoad<i32>(poolPtr + OFF_RANGE_DONE_COUNT, ORDER_ACQUIRE);
  }

  let wCtx0: usize = poolWorkerCtx(poolPtr, 0);
  let loBox: usize = wCtx0 + OFF_CTX_LO;
  let hiBox: usize = wCtx0 + OFF_CTX_HI;
  let done: i32 = 0;
  while (poolStealOrPop(poolPtr, 0, loBox, hiBox)) {
    let chunkLo: i32 = load<i32>(loBox);
    let chunkHi: i32 = load<i32>(hiBox);
    if (rangeFnPtr != 0) {
      callIndirectRange(rangeFnPtr, chunkLo, chunkHi, ctxPtr);
    }
    atomicAdd<i32>(poolPtr + OFF_PENDING_TASKS, -1, ORDER_RELEASE);
    done += 1;
  }
  atomicStore<i32>(poolPtr + OFF_RANGE_DONE_COUNT, done, ORDER_RELEASE);
  return done;
}
