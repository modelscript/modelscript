// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-leak scoped thread manager with reusable stacks, task slots, and futex join barrier.
import { stdAlloc } from "../alloc/arena";
import { ORDER_ACQUIRE, ORDER_RELAXED, ORDER_RELEASE, ORDER_SEQCST } from "./deque";
import { allocThreadStack } from "./park";

const DEFAULT_SCOPE_THREADS: i32 = 8;
const DEFAULT_SCOPE_STACK_BYTES: i32 = 65536;
const FUTEX_WAKE_ALL: i32 = 2147483647;
const PTR_SLOT_STRIDE: i32 = 8;
const SCOPED_TASK_STRIDE: i32 = 48;

const TASK_FREE: i32 = 0;
const TASK_ACTIVE: i32 = 1;
const TASK_DONE: i32 = 2;

// ThreadScope byte offsets (64-bit safe)
const OFF_SCOPE_MAX_THREADS: usize = 0;
const OFF_SCOPE_STACK_SIZE: usize = 4;
const OFF_SCOPE_ACTIVE_COUNT: usize = 8;
const OFF_SCOPE_TOTAL_SPAWNED: usize = 12;
const OFF_SCOPE_NEXT_SLOT: usize = 16;
const OFF_SCOPE_TASKS_PTR: usize = 24;
const OFF_SCOPE_STACKS_PTR: usize = 32;

// ScopedTask byte offsets (64-bit safe)
const OFF_TASK_SCOPE_PTR: usize = 0;
const OFF_TASK_ARG: usize = 8;
const OFF_TASK_STACK_TOP: usize = 16;
const OFF_TASK_RESULT: usize = 24;
const OFF_TASK_INDEX: usize = 32;
const OFF_TASK_STATE: usize = 36;
const OFF_TASK_FN_PTR: usize = 40;

export struct ScopedTask {
  scopePtr: i64; // offset 0
  arg: i64;      // offset 8
  stackTop: i64; // offset 16
  result: i64;   // offset 24
  index: i32;    // offset 32
  state: i32;    // offset 36 (0=free, 1=active, 2=done)
  fnPtr: i64;    // offset 40
}

export struct ThreadScope {
  maxThreads: i32;   // offset 0
  stackSize: i32;    // offset 4
  activeCount: i32;  // offset 8 (futex word)
  totalSpawned: i32; // offset 12
  nextSlot: i32;     // offset 16
  _pad0: i32;        // offset 20
  tasksPtr: i64;     // offset 24
  stacksPtr: i64;    // offset 32
}

function getOrAllocSlotStack(scopePtr: usize, idx: i32): usize {
  let stacksPtr: usize = load<i64>(scopePtr + OFF_SCOPE_STACKS_PTR) as usize;
  let slotPtr: usize = stacksPtr + ((idx * PTR_SLOT_STRIDE) as usize);
  let stackTop: usize = atomicLoad<usize>(slotPtr, ORDER_ACQUIRE);
  if (stackTop != 0) return stackTop;

  let stackSize: i32 = load<i32>(scopePtr + OFF_SCOPE_STACK_SIZE);
  let fresh: usize = allocThreadStack(stackSize);
  let prev: usize = atomicCas<usize>(slotPtr, 0, fresh, ORDER_SEQCST);
  return prev != 0 ? prev : fresh;
}

export function scopeNew(maxThreads: i32, stackSize: i32): usize {
  let mt: i32 = maxThreads > 0 ? maxThreads : DEFAULT_SCOPE_THREADS;
  let ss: i32 = stackSize > 0 ? stackSize : DEFAULT_SCOPE_STACK_BYTES;
  let scopePtr: usize = stdAlloc(sizeof(ThreadScope));
  let tasksPtr: usize = stdAlloc(mt * SCOPED_TASK_STRIDE);
  let stacksPtr: usize = stdAlloc(mt * PTR_SLOT_STRIDE);

  store<i32>(scopePtr + OFF_SCOPE_MAX_THREADS, mt);
  store<i32>(scopePtr + OFF_SCOPE_STACK_SIZE, ss);
  atomicStore<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, 0, ORDER_RELAXED);
  atomicStore<i32>(scopePtr + OFF_SCOPE_TOTAL_SPAWNED, 0, ORDER_RELAXED);
  atomicStore<i32>(scopePtr + OFF_SCOPE_NEXT_SLOT, 0, ORDER_RELAXED);
  store<i64>(scopePtr + OFF_SCOPE_TASKS_PTR, tasksPtr as i64);
  store<i64>(scopePtr + OFF_SCOPE_STACKS_PTR, stacksPtr as i64);
  fence(ORDER_RELEASE);
  return scopePtr;
}

export function scopeOnSpawn(scopePtr: usize): void {
  if (scopePtr == 0) return;
  atomicAdd<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, 1, ORDER_SEQCST);
  atomicAdd<i32>(scopePtr + OFF_SCOPE_TOTAL_SPAWNED, 1, ORDER_RELAXED);
}

export function scopeRegisterChild(scopePtr: usize): void {
  scopeOnSpawn(scopePtr);
}

export function scopeOnExit(scopePtr: usize): void {
  if (scopePtr == 0) return;
  let prev: i32 = atomicAdd<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, -1, ORDER_SEQCST);
  if (prev <= 1) {
    atomicNotify(scopePtr + OFF_SCOPE_ACTIVE_COUNT, FUTEX_WAKE_ALL);
  }
}

export function scopeNextStack(scopePtr: usize): usize {
  if (scopePtr == 0) return 0;
  let mt: i32 = load<i32>(scopePtr + OFF_SCOPE_MAX_THREADS);
  if (mt <= 0) return 0;
  let seq: i32 = atomicAdd<i32>(scopePtr + OFF_SCOPE_NEXT_SLOT, 1, ORDER_RELAXED);
  let idx: i32 = seq % mt;
  if (idx < 0) idx += mt;
  return getOrAllocSlotStack(scopePtr, idx);
}

export function scopePrepareTask(scopePtr: usize, userArg: usize): usize {
  if (scopePtr == 0) return 0;
  let mt: i32 = load<i32>(scopePtr + OFF_SCOPE_MAX_THREADS);
  let idx: i32 = atomicAdd<i32>(scopePtr + OFF_SCOPE_NEXT_SLOT, 1, ORDER_ACQUIRE);
  if (idx < 0 || idx >= mt) {
    return 0;
  }

  let tasksPtr: usize = load<i64>(scopePtr + OFF_SCOPE_TASKS_PTR) as usize;
  let taskPtr: usize = tasksPtr + ((idx * SCOPED_TASK_STRIDE) as usize);
  let stackTop: usize = getOrAllocSlotStack(scopePtr, idx);

  store<i64>(taskPtr + OFF_TASK_SCOPE_PTR, scopePtr as i64);
  store<i64>(taskPtr + OFF_TASK_ARG, userArg as i64);
  store<i64>(taskPtr + OFF_TASK_STACK_TOP, stackTop as i64);
  store<i64>(taskPtr + OFF_TASK_RESULT, 0 as i64);
  store<i32>(taskPtr + OFF_TASK_INDEX, idx);
  store<i64>(taskPtr + OFF_TASK_FN_PTR, 0 as i64);
  atomicStore<i32>(taskPtr + OFF_TASK_STATE, TASK_ACTIVE, ORDER_RELEASE);

  scopeOnSpawn(scopePtr);
  return taskPtr;
}

export function scopeAllocCtx(scopePtr: usize, userArg: usize): usize {
  return scopePrepareTask(scopePtr, userArg);
}

export function scopeSignalDone(taskPtr: usize): void {
  if (taskPtr == 0) return;
  let scopePtr: usize = load<i64>(taskPtr + OFF_TASK_SCOPE_PTR) as usize;
  atomicStore<i32>(taskPtr + OFF_TASK_STATE, TASK_DONE, ORDER_RELEASE);
  scopeOnExit(scopePtr);
}

export function scopeChildDone(taskPtr: usize): void {
  scopeSignalDone(taskPtr);
}

export function scopeJoinAll(scopePtr: usize): void {
  if (scopePtr == 0) return;
  while (true) {
    let cur: i32 = atomicLoad<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, ORDER_ACQUIRE);
    if (cur <= 0) return;
    atomicWait32(scopePtr + OFF_SCOPE_ACTIVE_COUNT, cur, -1 as i64);
  }
}

export function scopeReset(scopePtr: usize): bool {
  if (scopePtr == 0) return false;
  if (atomicLoad<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, ORDER_ACQUIRE) > 0) {
    return false;
  }
  let mt: i32 = load<i32>(scopePtr + OFF_SCOPE_MAX_THREADS);
  let tasksPtr: usize = load<i64>(scopePtr + OFF_SCOPE_TASKS_PTR) as usize;
  let i: i32 = 0;
  while (i < mt) {
    let taskPtr: usize = tasksPtr + ((i * SCOPED_TASK_STRIDE) as usize);
    atomicStore<i32>(taskPtr + OFF_TASK_STATE, TASK_FREE, ORDER_RELAXED);
    store<i64>(taskPtr + OFF_TASK_RESULT, 0 as i64);
    store<i64>(taskPtr + OFF_TASK_ARG, 0 as i64);
    store<i64>(taskPtr + OFF_TASK_FN_PTR, 0 as i64);
    i += 1;
  }
  atomicStore<i32>(scopePtr + OFF_SCOPE_TOTAL_SPAWNED, 0, ORDER_RELAXED);
  atomicStore<i32>(scopePtr + OFF_SCOPE_NEXT_SLOT, 0, ORDER_RELEASE);
  return true;
}

export function scopeActiveCount(scopePtr: usize): i32 {
  if (scopePtr == 0) return 0;
  return atomicLoad<i32>(scopePtr + OFF_SCOPE_ACTIVE_COUNT, ORDER_ACQUIRE);
}

export function scopeTotalSpawned(scopePtr: usize): i32 {
  if (scopePtr == 0) return 0;
  return atomicLoad<i32>(scopePtr + OFF_SCOPE_TOTAL_SPAWNED, ORDER_ACQUIRE);
}

export function scopeGetTask(scopePtr: usize, index: i32): usize {
  if (scopePtr == 0) return 0;
  let mt: i32 = load<i32>(scopePtr + OFF_SCOPE_MAX_THREADS);
  if (index < 0 || index >= mt) return 0;
  let tasksPtr: usize = load<i64>(scopePtr + OFF_SCOPE_TASKS_PTR) as usize;
  return tasksPtr + ((index * SCOPED_TASK_STRIDE) as usize);
}

export function scopeTaskStack(taskPtr: usize): usize {
  if (taskPtr == 0) return 0;
  return load<i64>(taskPtr + OFF_TASK_STACK_TOP) as usize;
}

export function scopeTaskArg(taskPtr: usize): usize {
  if (taskPtr == 0) return 0;
  return load<i64>(taskPtr + OFF_TASK_ARG) as usize;
}

export function scopeTaskScope(taskPtr: usize): usize {
  if (taskPtr == 0) return 0;
  return load<i64>(taskPtr + OFF_TASK_SCOPE_PTR) as usize;
}

export function scopeTaskIndex(taskPtr: usize): i32 {
  if (taskPtr == 0) return -1;
  return load<i32>(taskPtr + OFF_TASK_INDEX);
}

export function scopeTaskState(taskPtr: usize): i32 {
  if (taskPtr == 0) return TASK_FREE;
  return atomicLoad<i32>(taskPtr + OFF_TASK_STATE, ORDER_ACQUIRE);
}

export function scopeTaskSetResult(taskPtr: usize, res: i64): void {
  if (taskPtr == 0) return;
  atomicStore<i64>(taskPtr + OFF_TASK_RESULT, res, ORDER_RELEASE);
}

export function scopeTaskResult(taskPtr: usize): i64 {
  if (taskPtr == 0) return 0 as i64;
  return atomicLoad<i64>(taskPtr + OFF_TASK_RESULT, ORDER_ACQUIRE);
}

export function scopeFnWorker(taskPtr: usize): i32 {
  if (taskPtr == 0) return 0;
  let fnPtr: usize = load<i64>(taskPtr + OFF_TASK_FN_PTR) as usize;
  let userArg: usize = load<i64>(taskPtr + OFF_TASK_ARG) as usize;
  let res: i32 = 0;
  if (fnPtr != 0) {
    res = callIndirect1(fnPtr, userArg);
  }
  scopeTaskSetResult(taskPtr, res as i64);
  scopeSignalDone(taskPtr);
  return res;
}

export function scopeSpawnFn(scopePtr: usize, fnPtr: usize, userArg: usize): i32 {
  if (scopePtr == 0) return 0;
  let taskPtr: usize = scopePrepareTask(scopePtr, userArg);
  if (taskPtr == 0) return 0;
  store<i64>(taskPtr + OFF_TASK_FN_PTR, fnPtr as i64);
  fence(ORDER_RELEASE);
  let tid: i32 = threadSpawn(scopeFnWorker, scopeTaskStack(taskPtr), taskPtr);
  if (tid <= 0) {
    scopeFnWorker(taskPtr);
    return 1;
  }
  return tid;
}
