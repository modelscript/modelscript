// SPDX-License-Identifier: AGPL-3.0-or-later
// Monotonic Timeline Fence with Microkernel Notification & GPU Handle Interop.
// Zero-allocation: operates strictly on caller-provided MediaTimelineFence structs.

import { KERR_INVAL, KERR_OK } from "../sys/core/types";
import { notifSignal } from "../sys/micro/ipc";

export struct MediaTimelineFence {
  value: i64;
  pendingWaitVal: i64;
  notifPtr: usize;
  notifBit: i64;
  gpuFenceHandle: i64;
  signalCount: i64;
}

@no_alloc
export function mediaTimelineInit(fPtr: usize, initialVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = (fPtr as MediaTimelineFence);
  f.value = initialVal;
  f.pendingWaitVal = 0i64;
  f.notifPtr = 0usize;
  f.notifBit = 1i64;
  f.gpuFenceHandle = 0i64;
  f.signalCount = 0i64;
  return KERR_OK;
}

@no_alloc
export function mediaTimelineBindNotif(fPtr: usize, notifPtr: usize, notifBit: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = (fPtr as MediaTimelineFence);
  f.notifPtr = notifPtr;
  f.notifBit = notifBit if notifBit != (0i64) else (1i64);
  return KERR_OK;
}

@no_alloc
export function mediaTimelineBindGpuHandle(fPtr: usize, handle: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = (fPtr as MediaTimelineFence);
  f.gpuFenceHandle = handle;
  return KERR_OK;
}

@no_alloc
export function mediaTimelineValue(fPtr: usize): i64 {
  if (fPtr == 0) return -1i64;
  return (fPtr as MediaTimelineFence).value;
}

@no_alloc
export function mediaTimelineIsReached(fPtr: usize, targetVal: i64): i32 {
  if (fPtr == 0) return 0;
  return 1 if (fPtr as MediaTimelineFence).value >= targetVal else 0;
}

@no_alloc
export function mediaTimelineArmWait(fPtr: usize, schedPtr: usize, targetVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = (fPtr as MediaTimelineFence);
  f.pendingWaitVal = targetVal;
  if (f.value >= targetVal && f.notifPtr != 0) {
    f.pendingWaitVal = 0i64;
    notifSignal(schedPtr, f.notifPtr, f.notifBit);
    return 1;
  }
  return 0;
}

@no_alloc
export function mediaTimelineSignal(fPtr: usize, schedPtr: usize, newVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = (fPtr as MediaTimelineFence);
  if (newVal < f.value) return KERR_INVAL;
  f.value = newVal;
  f.signalCount = f.signalCount + (1i64);
  if (f.pendingWaitVal > (0i64) && newVal >= f.pendingWaitVal) {
    f.pendingWaitVal = 0i64;
    if (f.notifPtr != 0) {
      notifSignal(schedPtr, f.notifPtr, f.notifBit);
    }
  }
  return KERR_OK;
}
