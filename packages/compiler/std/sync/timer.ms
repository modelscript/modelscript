// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-heap / single-arena timer wheel for stackless coroutines & deadlines.
import { stdAlloc } from "../alloc/arena";
import { coroComplete } from "../../src/passes/async-lower";

const DEFAULT_TIMER_CAP: i32 = 64;
const TIMER_ENTRY_STRIDE: i32 = 24;

export struct TimerEntry {
  deadline: i64;
  framePtr: usize;
  active: i32;
  id: i32;
}

export struct TimerWheel {
  entriesPtr: usize;
  cap: i32;
  count: i32;
  nowTicks: i64;
  nextId: i32;
  expiredCount: i32;
}

export function timerWheelNew(cap: i32): usize {
  let c: i32 = cap if cap > 0 else DEFAULT_TIMER_CAP;
  let twPtr: usize = stdAlloc(sizeof(TimerWheel));
  let entriesPtr: usize = stdAlloc(c * TIMER_ENTRY_STRIDE);
  let w: TimerWheel = (twPtr as TimerWheel);
  w.entriesPtr = entriesPtr;
  w.cap = c;
  w.count = 0;
  store<i64>(twPtr + 16, 0i64);
  w.nextId = 1;
  w.expiredCount = 0;
  return twPtr;
}

export function timerSchedule(twPtr: usize, delayTicks: i64, framePtr: usize): i32 {
  if (twPtr == 0) return -1;
  let w: TimerWheel = (twPtr as TimerWheel);
  if (w.count >= w.cap) return -1;
  let delay: i64 = delayTicks if delayTicks > (0i64) else (0i64);
  let now: i64 = load<i64>(twPtr + 16);
  let i: i32 = 0;
  while (i < w.cap) {
    let ePtr: usize = w.entriesPtr + ((i * TIMER_ENTRY_STRIDE) as usize);
    let e: TimerEntry = (ePtr as TimerEntry);
    if (e.active == 0) {
      let id: i32 = w.nextId;
      w.nextId = id + 1;
      if (w.nextId <= 0) w.nextId = 1;
      store<i64>(ePtr, now + delay);
      e.framePtr = framePtr;
      e.active = 1;
      e.id = id;
      w.count = w.count + 1;
      return id;
    }
    i += 1;
  }
  return -1;
}

export function timerCancel(twPtr: usize, id: i32): bool {
  if (twPtr == 0 || id <= 0) return false;
  let w: TimerWheel = (twPtr as TimerWheel);
  let i: i32 = 0;
  while (i < w.cap) {
    let ePtr: usize = w.entriesPtr + ((i * TIMER_ENTRY_STRIDE) as usize);
    let e: TimerEntry = (ePtr as TimerEntry);
    if (e.active != 0 && e.id == id) {
      e.active = 0;
      e.framePtr = 0;
      if (w.count > 0) w.count = w.count - 1;
      return true;
    }
    i += 1;
  }
  return false;
}

export function timerAdvance(twPtr: usize, deltaTicks: i64): i32 {
  if (twPtr == 0) return 0;
  let w: TimerWheel = (twPtr as TimerWheel);
  let dt: i64 = deltaTicks if deltaTicks > (0i64) else (0i64);
  let now: i64 = load<i64>(twPtr + 16) + dt;
  store<i64>(twPtr + 16, now);

  let newlyExpired: i32 = 0;
  let i: i32 = 0;
  while (i < w.cap) {
    let ePtr: usize = w.entriesPtr + ((i * TIMER_ENTRY_STRIDE) as usize);
    let e: TimerEntry = (ePtr as TimerEntry);
    if (e.active != 0) {
      let dl: i64 = load<i64>(ePtr);
      if (dl <= now) {
        let fPtr: usize = e.framePtr;
        e.active = 0;
        e.framePtr = 0;
        if (w.count > 0) w.count = w.count - 1;
        w.expiredCount = w.expiredCount + 1;
        newlyExpired += 1;
        if (fPtr != 0) {
          coroComplete(fPtr, -2);
        }
      }
    }
    i += 1;
  }
  return newlyExpired;
}

export function timerNextDeadline(twPtr: usize): i64 {
  if (twPtr == 0) return -1i64;
  let w: TimerWheel = (twPtr as TimerWheel);
  let found: bool = false;
  let minDl: i64 = 0i64;
  let i: i32 = 0;
  while (i < w.cap) {
    let ePtr: usize = w.entriesPtr + ((i * TIMER_ENTRY_STRIDE) as usize);
    let e: TimerEntry = (ePtr as TimerEntry);
    if (e.active != 0) {
      let dl: i64 = load<i64>(ePtr);
      if (!found || dl < minDl) {
        minDl = dl;
        found = true;
      }
    }
    i += 1;
  }
  return minDl if found else (-1i64);
}

export function timerExpiredCount(twPtr: usize): i32 {
  if (twPtr == 0) return 0;
  return (twPtr as TimerWheel).expiredCount;
}

export function timerNow(twPtr: usize): i64 {
  if (twPtr == 0) return 0i64;
  return load<i64>(twPtr + 16);
}
