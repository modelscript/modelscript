// SPDX-License-Identifier: AGPL-3.0-or-later
// Lock-free wait-free Single-Producer Single-Consumer (SPSC) ring buffer for ISR <-> Task IPC.
import { stdAlloc } from "../../alloc/arena";

export const SPSC_RELAXED: i32 = 0;
export const SPSC_ACQUIRE: i32 = 1;
export const SPSC_RELEASE: i32 = 2;

export struct SpscRing {
  head: i32;       // offset 0 (producer write index)
  mask: i32;       // offset 4
  cap: i32;        // offset 8
  _pad0: i32;      // offset 12
  _pad1: i64;      // offset 16
  _pad2: i64;      // offset 24
  _pad3: i64;      // offset 32
  _pad4: i64;      // offset 40
  _pad5: i64;      // offset 48
  _pad6: i64;      // offset 56
  tail: i32;       // offset 64 (consumer read index, separate 64B cache line)
  _pad7: i32;      // offset 68
  bufPtr: usize;   // offset 72
}

export function spscRingInitAt(rPtr: usize, bufPtr: usize, pow2Cap: i32): usize {
  if (rPtr == 0 || bufPtr == 0 || pow2Cap < 2) return 0;
  let cap: i32 = 2;
  while (cap < pow2Cap) {
    cap = cap << 1;
  }
  let r: SpscRing = changetype<SpscRing>(rPtr);
  r.head = 0;
  r.mask = cap - 1;
  r.cap = cap;
  r.tail = 0;
  r.bufPtr = bufPtr;
  return rPtr;
}

export function spscRingNew(pow2Cap: i32): usize {
  let cap: i32 = 2;
  let req: i32 = pow2Cap > 2 ? pow2Cap : 2;
  while (cap < req) {
    cap = cap << 1;
  }
  let rPtr: usize = stdAlloc(sizeof(SpscRing));
  let bufPtr: usize = stdAlloc(cap * 8);
  return spscRingInitAt(rPtr, bufPtr, cap);
}

export function spscLen(rPtr: usize): i32 {
  if (rPtr == 0) return 0;
  let h: i32 = atomicLoad<i32>(rPtr, SPSC_ACQUIRE);
  let t: i32 = atomicLoad<i32>(rPtr + 64, SPSC_ACQUIRE);
  let d: i32 = h - t;
  return d > 0 ? d : 0;
}

@isr_safe
export function spscPushI64(rPtr: usize, val: i64): bool {
  if (rPtr == 0) return false;
  let r: SpscRing = changetype<SpscRing>(rPtr);
  let h: i32 = atomicLoad<i32>(rPtr, SPSC_RELAXED);
  let t: i32 = atomicLoad<i32>(rPtr + 64, SPSC_ACQUIRE);
  if (h - t >= r.cap) return false;
  let slot: usize = r.bufPtr + (((h & r.mask) * 8) as usize);
  store<i64>(slot, val);
  fence(SPSC_RELEASE);
  atomicStore<i32>(rPtr, h + 1, SPSC_RELEASE);
  return true;
}

@isr_safe
export function spscPopI64(rPtr: usize, outValPtr: ptr<i64>): bool {
  if (rPtr == 0) return false;
  let r: SpscRing = changetype<SpscRing>(rPtr);
  let t: i32 = atomicLoad<i32>(rPtr + 64, SPSC_RELAXED);
  let h: i32 = atomicLoad<i32>(rPtr, SPSC_ACQUIRE);
  if (h - t <= 0) return false;
  let slot: usize = r.bufPtr + (((t & r.mask) * 8) as usize);
  let v: i64 = load<i64>(slot);
  if (outValPtr != 0) outValPtr[0] = v;
  fence(SPSC_RELEASE);
  atomicStore<i32>(rPtr + 64, t + 1, SPSC_RELEASE);
  return true;
}
