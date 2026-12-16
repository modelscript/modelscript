// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap @async CoroFrame reactor integrating with IoRing and stackless coroutines.
import {
  CORO_PENDING,
  CORO_READY,
  CoroFrame,
  coroComplete,
  coroInit,
  coroIsReady,
  coroResult,
  coroSetWaker,
  coroWakerTag,
} from "../../../src/passes/async-lower";
import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../core/types";
import { IoCqe, IoSqe, ioRingPopCqe, ioRingPushSqe } from "./io_uring";

export const REACTOR_TASK_FREE: i32 = 0;
export const REACTOR_TASK_RUNNABLE: i32 = 1;
export const REACTOR_TASK_WAITING: i32 = 2;
export const REACTOR_TASK_DONE: i32 = 3;

// Per-task slot in caller-provided reactor arena (40 bytes)
export struct ReactorTask {
  userData: i64;
  lastRes: i64;
  framePtr: usize;
  pollFnPtr: usize;
  state: i32;
  cqeFlags: i32;
  lastOpcode: i32;
  _pad0: i32;
}

// Zero-heap IoReactor header (40 bytes)
export struct IoReactor {
  ringPtr: usize;
  tasksPtr: usize;
  maxTasks: i32;
  activeCount: i32;
  completedCount: i32;
  _pad0: i32;
  nextUserData: i64;
  scratchSqePtr: usize;
  scratchCqePtr: usize;
}

export function reactorRequiredBytes(maxTasks: i32): i32 {
  let cap: i32 = maxTasks > 0 ? maxTasks : 1;
  return sizeof(IoReactor) + sizeof(IoSqe) + sizeof(IoCqe) + cap * sizeof(ReactorTask);
}

@no_alloc
export function reactorInitAt(rPtr: usize, ringPtr: usize, maxTasks: i32): usize {
  if (rPtr == 0 || ringPtr == 0 || maxTasks <= 0) return 0 as usize;
  let totalBytes: i32 = reactorRequiredBytes(maxTasks);
  memZero(rPtr, totalBytes);

  let sqePtr: usize = rPtr + (sizeof(IoReactor) as usize);
  let cqePtr: usize = sqePtr + (sizeof(IoSqe) as usize);
  let tasksPtr: usize = cqePtr + (sizeof(IoCqe) as usize);

  let r: IoReactor = changetype<IoReactor>(rPtr);
  r.ringPtr = ringPtr;
  r.tasksPtr = tasksPtr;
  r.maxTasks = maxTasks;
  r.activeCount = 0;
  r.completedCount = 0;
  r._pad0 = 0;
  r.nextUserData = 1 as i64;
  r.scratchSqePtr = sqePtr;
  r.scratchCqePtr = cqePtr;
  return rPtr;
}

@no_alloc
export function reactorSpawn(
  rPtr: usize,
  framePtr: usize,
  pollFnPtr: usize,
  userData: i64
): i32 {
  if (rPtr == 0 || framePtr == 0) return KERR_INVAL;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.tasksPtr == 0 || r.maxTasks <= 0) return KERR_INVAL;

  let i: i32 = 0;
  while (i < r.maxTasks) {
    let tPtr: usize = r.tasksPtr + ((i * sizeof(ReactorTask)) as usize);
    let t: ReactorTask = changetype<ReactorTask>(tPtr);
    if (t.state == REACTOR_TASK_FREE) {
      let ud: i64 = userData;
      if (ud == (0 as i64)) {
        ud = r.nextUserData;
        r.nextUserData = ud + (1 as i64);
        if (r.nextUserData == (0 as i64)) r.nextUserData = 1 as i64;
      }
      t.userData = ud;
      t.lastRes = 0 as i64;
      t.framePtr = framePtr;
      t.pollFnPtr = pollFnPtr;
      t.state = REACTOR_TASK_RUNNABLE;
      t.cqeFlags = 0;
      t.lastOpcode = 0;
      t._pad0 = 0;
      r.activeCount = r.activeCount + 1;
      coroSetWaker(framePtr, rPtr, i);
      return i;
    }
    i += 1;
  }
  return KERR_NOSPC;
}

@no_alloc
export function reactorSpawnInit(
  rPtr: usize,
  framePtr: usize,
  envPtr: usize,
  pollFnPtr: usize,
  userData: i64
): i32 {
  if (framePtr == 0) return KERR_INVAL;
  coroInit(framePtr, envPtr);
  return reactorSpawn(rPtr, framePtr, pollFnPtr, userData);
}

@no_alloc
export function reactorSubmitOp(
  rPtr: usize,
  taskIdx: i32,
  opcode: i32,
  flags: i32,
  capHandle: i32,
  bufIdx: i32,
  offset: i64,
  addr: i64,
  len: i32
): i32 {
  if (rPtr == 0) return KERR_INVAL;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.ringPtr == 0 || r.tasksPtr == 0 || r.scratchSqePtr == 0) return KERR_INVAL;
  if (taskIdx < 0 || taskIdx >= r.maxTasks) return KERR_INVAL;

  let tPtr: usize = r.tasksPtr + ((taskIdx * sizeof(ReactorTask)) as usize);
  let t: ReactorTask = changetype<ReactorTask>(tPtr);
  if (t.state == REACTOR_TASK_FREE || t.state == REACTOR_TASK_DONE) return KERR_INVAL;

  let sqe: IoSqe = changetype<IoSqe>(r.scratchSqePtr);
  sqe.opcode = opcode;
  sqe.flags = flags;
  sqe.capHandle = capHandle;
  sqe.bufIdx = bufIdx;
  sqe.userData = t.userData;
  sqe.offset = offset;
  sqe.addr = addr;
  sqe.len = len;
  sqe.status = 0;
  sqe.aux0 = taskIdx as i64;
  sqe.aux1 = 0 as i64;

  let rc: i32 = ioRingPushSqe(r.ringPtr, r.scratchSqePtr);
  if (rc == KERR_OK) {
    t.state = REACTOR_TASK_WAITING;
    if (t.framePtr != 0) {
      coroSetWaker(t.framePtr, rPtr, taskIdx);
    }
  }
  return rc;
}

@no_alloc
function pollReactorTask(rPtr: usize, taskIdx: i32): i32 {
  let r: IoReactor = changetype<IoReactor>(rPtr);
  let tPtr: usize = r.tasksPtr + ((taskIdx * sizeof(ReactorTask)) as usize);
  let t: ReactorTask = changetype<ReactorTask>(tPtr);
  let fPtr: usize = t.framePtr;
  if (fPtr == 0) {
    t.state = REACTOR_TASK_DONE;
    if (r.activeCount > 0) r.activeCount = r.activeCount - 1;
    r.completedCount = r.completedCount + 1;
    return 1;
  }

  if (t.pollFnPtr != 0) {
    t.state = REACTOR_TASK_RUNNABLE;
    let pollRc: i32 = callIndirect1(t.pollFnPtr, fPtr);
    if (coroIsReady(fPtr) || pollRc == CORO_READY) {
      if (!coroIsReady(fPtr)) {
        coroComplete(fPtr, coroResult(fPtr));
      }
      t.state = REACTOR_TASK_DONE;
      if (r.activeCount > 0) r.activeCount = r.activeCount - 1;
      r.completedCount = r.completedCount + 1;
      return 1;
    }
    return 0;
  }

  coroComplete(fPtr, t.lastRes as i32);
  t.state = REACTOR_TASK_DONE;
  if (r.activeCount > 0) r.activeCount = r.activeCount - 1;
  r.completedCount = r.completedCount + 1;
  return 1;
}

@no_alloc
export function reactorTick(rPtr: usize): i32 {
  if (rPtr == 0) return 0;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.ringPtr == 0 || r.tasksPtr == 0 || r.scratchCqePtr == 0) return 0;

  let completedNow: i32 = 0;

  // 1. Poll any already-runnable tasks (if they have a pollFnPtr)
  let ri: i32 = 0;
  while (ri < r.maxTasks) {
    let rtPtr: usize = r.tasksPtr + ((ri * sizeof(ReactorTask)) as usize);
    let rt: ReactorTask = changetype<ReactorTask>(rtPtr);
    if (rt.state == REACTOR_TASK_RUNNABLE && rt.pollFnPtr != 0) {
      completedNow += pollReactorTask(rPtr, ri);
    }
    ri += 1;
  }

  // 2. Drain all CQEs from IoRing and wake matching CoroFrames
  while (ioRingPopCqe(r.ringPtr, r.scratchCqePtr)) {
    let cqe: IoCqe = changetype<IoCqe>(r.scratchCqePtr);
    let ud: i64 = cqe.userData;
    let ti: i32 = 0;
    while (ti < r.maxTasks) {
      let tPtr: usize = r.tasksPtr + ((ti * sizeof(ReactorTask)) as usize);
      let t: ReactorTask = changetype<ReactorTask>(tPtr);
      if (
        (t.state == REACTOR_TASK_WAITING || t.state == REACTOR_TASK_RUNNABLE) &&
        t.userData == ud
      ) {
        t.lastRes = cqe.res;
        t.cqeFlags = cqe.flags;
        t.lastOpcode = cqe.opcode;
        if (t.framePtr != 0) {
          let f: CoroFrame = changetype<CoroFrame>(t.framePtr);
          f.result = cqe.res as i32;
          coroSetWaker(t.framePtr, rPtr, ti);
        }
        completedNow += pollReactorTask(rPtr, ti);
        break;
      }
      ti += 1;
    }
  }

  return completedNow;
}

@no_alloc
export function reactorCompletedCount(rPtr: usize): i32 {
  if (rPtr == 0) return 0;
  return changetype<IoReactor>(rPtr).completedCount;
}

@no_alloc
export function reactorActiveCount(rPtr: usize): i32 {
  if (rPtr == 0) return 0;
  return changetype<IoReactor>(rPtr).activeCount;
}

@no_alloc
export function reactorTaskResult(rPtr: usize, taskIdx: i32): i64 {
  if (rPtr == 0) return 0 as i64;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.tasksPtr == 0 || taskIdx < 0 || taskIdx >= r.maxTasks) return 0 as i64;
  let t: ReactorTask = changetype<ReactorTask>(r.tasksPtr + ((taskIdx * sizeof(ReactorTask)) as usize));
  return t.lastRes;
}

@no_alloc
export function reactorTaskWakerTag(rPtr: usize, taskIdx: i32): i32 {
  if (rPtr == 0) return -1;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.tasksPtr == 0 || taskIdx < 0 || taskIdx >= r.maxTasks) return -1;
  let t: ReactorTask = changetype<ReactorTask>(r.tasksPtr + ((taskIdx * sizeof(ReactorTask)) as usize));
  if (t.framePtr == 0) return -1;
  return coroWakerTag(t.framePtr);
}

@no_alloc
export function reactorReapTask(rPtr: usize, taskIdx: i32): i32 {
  if (rPtr == 0) return KERR_INVAL;
  let r: IoReactor = changetype<IoReactor>(rPtr);
  if (r.tasksPtr == 0 || taskIdx < 0 || taskIdx >= r.maxTasks) return KERR_INVAL;
  let t: ReactorTask = changetype<ReactorTask>(r.tasksPtr + ((taskIdx * sizeof(ReactorTask)) as usize));
  if (t.state != REACTOR_TASK_DONE) return KERR_INVAL;
  t.state = REACTOR_TASK_FREE;
  t.framePtr = 0 as usize;
  t.pollFnPtr = 0 as usize;
  t.userData = 0 as i64;
  return KERR_OK;
}
