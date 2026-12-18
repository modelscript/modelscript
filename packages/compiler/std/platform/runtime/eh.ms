// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable Shadow-Frame Structured Exception Handling + RAII Cleanup Stack (C++ / Java)
import { stdAlloc } from "../../alloc/arena";

const EH_MAX_FRAMES: i32 = 64;
const EH_MAX_CLEANUPS: i32 = 256;

struct EhFrame {
  catchTag: i32; // 0 = catch-all
  cleanupBase: i32;
}

struct EhCleanup {
  cleanupId: i32;
  ctxPtr: usize;
}

export struct EhContext {
  frameDepth: i32;
  cleanupDepth: i32;
  unwoundCleanups: i32;
  activeTag: i32;
  activePayload: usize;
  framesPtr: usize;
  cleanupsPtr: usize;
}

export function ehNew(): usize {
  let ep: usize = stdAlloc(sizeof(EhContext));
  let e: EhContext = (ep as EhContext);
  e.frameDepth = 0;
  e.cleanupDepth = 0;
  e.unwoundCleanups = 0;
  e.activeTag = 0;
  e.activePayload = 0;
  e.framesPtr = stdAlloc(EH_MAX_FRAMES * sizeof(EhFrame));
  e.cleanupsPtr = stdAlloc(EH_MAX_CLEANUPS * sizeof(EhCleanup));
  return ep;
}

export function ehPushTry(ePtr: usize, catchTag: i32): i32 {
  if (ePtr == 0) return -1;
  let e: EhContext = (ePtr as EhContext);
  if (e.frameDepth >= EH_MAX_FRAMES) return -1;
  let idx: i32 = e.frameDepth;
  e.frameDepth += 1;
  let f: EhFrame = ((e.framesPtr + ((idx * sizeof(EhFrame)) as usize)) as EhFrame);
  f.catchTag = catchTag;
  f.cleanupBase = e.cleanupDepth;
  return idx;
}

export function ehRegisterDefer(ePtr: usize, cleanupId: i32, ctxPtr: usize): bool {
  if (ePtr == 0) return false;
  let e: EhContext = (ePtr as EhContext);
  if (e.cleanupDepth >= EH_MAX_CLEANUPS) return false;
  let c: EhCleanup = ((e.cleanupsPtr + ((e.cleanupDepth * sizeof(EhCleanup)) as usize)) as EhCleanup);
  c.cleanupId = cleanupId;
  c.ctxPtr = ctxPtr;
  e.cleanupDepth += 1;
  return true;
}

export function ehPopTry(ePtr: usize): void {
  if (ePtr == 0) return;
  let e: EhContext = (ePtr as EhContext);
  if (e.frameDepth <= 0) return;
  e.frameDepth -= 1;
  let f: EhFrame = ((e.framesPtr + ((e.frameDepth * sizeof(EhFrame)) as usize)) as EhFrame);
  e.cleanupDepth = f.cleanupBase;
}

export function ehThrow(ePtr: usize, tag: i32, payload: usize): i32 {
  if (ePtr == 0 || tag == 0) return 0;
  let e: EhContext = (ePtr as EhContext);
  e.activeTag = tag;
  e.activePayload = payload;
  e.unwoundCleanups = 0;

  // Unwind frames until a matching catchTag (or catch-all 0) is found, recording LIFO cleanups
  while (e.frameDepth > 0) {
    let fIdx: i32 = e.frameDepth - 1;
    let f: EhFrame = ((e.framesPtr + ((fIdx * sizeof(EhFrame)) as usize)) as EhFrame);
    while (e.cleanupDepth > f.cleanupBase) {
      e.cleanupDepth -= 1;
      e.unwoundCleanups += 1;
    }
    if (f.catchTag == 0 || f.catchTag == tag) {
      e.frameDepth = fIdx;
      return e.unwoundCleanups;
    }
    e.frameDepth = fIdx;
  }
  return e.unwoundCleanups;
}

export function ehCatch(ePtr: usize, tag: i32): bool {
  if (ePtr == 0) return false;
  let e: EhContext = (ePtr as EhContext);
  if (e.activeTag == 0) return false;
  if (tag == 0 || e.activeTag == tag) {
    e.activeTag = 0;
    return true;
  }
  return false;
}

export function ehActiveTag(ePtr: usize): i32 {
  if (ePtr == 0) return 0;
  return (ePtr as EhContext).activeTag;
}

export function ehUnwoundCount(ePtr: usize): i32 {
  if (ePtr == 0) return 0;
  return (ePtr as EhContext).unwoundCleanups;
}
