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
export fn mediaTimelineInit(fPtr: usize, initialVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = changetype<MediaTimelineFence>(fPtr);
  f.value = initialVal;
  f.pendingWaitVal = 0 as i64;
  f.notifPtr = 0 as usize;
  f.notifBit = 1 as i64;
  f.gpuFenceHandle = 0 as i64;
  f.signalCount = 0 as i64;
  return KERR_OK;
}

@no_alloc
export fn mediaTimelineBindNotif(fPtr: usize, notifPtr: usize, notifBit: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = changetype<MediaTimelineFence>(fPtr);
  f.notifPtr = notifPtr;
  f.notifBit = notifBit != (0 as i64) ? notifBit : (1 as i64);
  return KERR_OK;
}

@no_alloc
export fn mediaTimelineBindGpuHandle(fPtr: usize, handle: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = changetype<MediaTimelineFence>(fPtr);
  f.gpuFenceHandle = handle;
  return KERR_OK;
}

@no_alloc
export fn mediaTimelineValue(fPtr: usize): i64 {
  if (fPtr == 0) return -1 as i64;
  return changetype<MediaTimelineFence>(fPtr).value;
}

@no_alloc
export fn mediaTimelineIsReached(fPtr: usize, targetVal: i64): i32 {
  if (fPtr == 0) return 0;
  return changetype<MediaTimelineFence>(fPtr).value >= targetVal ? 1 : 0;
}

@no_alloc
export fn mediaTimelineArmWait(fPtr: usize, schedPtr: usize, targetVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = changetype<MediaTimelineFence>(fPtr);
  f.pendingWaitVal = targetVal;
  if (f.value >= targetVal && f.notifPtr != 0) {
    f.pendingWaitVal = 0 as i64;
    notifSignal(schedPtr, f.notifPtr, f.notifBit);
    return 1;
  }
  return 0;
}

@no_alloc
export fn mediaTimelineSignal(fPtr: usize, schedPtr: usize, newVal: i64): i32 {
  if (fPtr == 0) return KERR_INVAL;
  let f: MediaTimelineFence = changetype<MediaTimelineFence>(fPtr);
  if (newVal < f.value) return KERR_INVAL;
  f.value = newVal;
  f.signalCount = f.signalCount + (1 as i64);
  if (f.pendingWaitVal > (0 as i64) && newVal >= f.pendingWaitVal) {
    f.pendingWaitVal = 0 as i64;
    if (f.notifPtr != 0) {
      notifSignal(schedPtr, f.notifPtr, f.notifBit);
    }
  }
  return KERR_OK;
}
