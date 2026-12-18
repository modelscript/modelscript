// SPDX-License-Identifier: AGPL-3.0-or-later
// Thread-safe, 64-bit-safe intrusive reference-counting runtime primitives with weak references
// and optional destructors.
// Each allocation has a 24-byte header immediately preceding the returned payload pointer:
//   [offset -24: strongCount (i32)]
//   [offset -20: weakCount (i32)]   (initialized to 1: the implicit weak ref held by all strong refs combined)
//   [offset -16: flags (i32)]       (bit 0: RC_FLAG_RAW_DTOR, bit 1: RC_FLAG_HAS_DTOR)
//   [offset -12: _pad (i32)]
//   [offset -8:  dtorFn (usize)]    (optional destructor: closure `(usize) => void` or raw `(usize) => i32` if flags & 1)
import { Heap } from "@modelscript/std/mem/heap";

const RC_HEADER: usize = 24;
export const RC_FLAG_RAW_DTOR: i32 = 1;
export const RC_FLAG_HAS_DTOR: i32 = 2;

function invokeRcDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export function rcAllocDtor(bytes: usize, dtorFn: usize): usize {
  let total = bytes + RC_HEADER;
  if (total < bytes) return 0;
  let hdr = Heap.allocate(total);
  if (hdr == 0) return 0;
  atomicStore<i32>(hdr as i32*, 1, 0);
  atomicStore<i32>((hdr + 4) as i32*, 1, 0);
  let flags: i32 = RC_FLAG_HAS_DTOR if dtorFn != 0 else 0;
  atomicStore<i32>((hdr + 8) as i32*, flags, 0);
  ((hdr + 12) as i32*)[0] = 0;
  ((hdr + 16) as usize*)[0] = dtorFn;
  return hdr + RC_HEADER;
}

export function rcAlloc(bytes: usize): usize {
  return rcAllocDtor(bytes, 0);
}

export function rcSetRawDtor(ptr: usize, dtorFn: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  ((hdr + 16) as usize*)[0] = dtorFn;
  atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_RAW_DTOR | RC_FLAG_HAS_DTOR, 0);
}

export function rcHasDtor(ptr: usize): bool {
  if (ptr == 0) return false;
  let hdr = ptr - RC_HEADER;
  return (atomicLoad<i32>((hdr + 8) as i32*, 0) & RC_FLAG_HAS_DTOR) != 0;
}

export function rcRetain(ptr: usize): void {
  if (ptr == 0) return;
  let strongPtr = (ptr - RC_HEADER) as i32*;
  atomicAdd<i32>(strongPtr, 1, 0);
}

export function rcRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let strongPtr = hdr as i32*;
  let cur = atomicLoad<i32>(strongPtr, 0);
  while (true) {
    if (cur <= 0) return;
    let prev = atomicCas<i32>(strongPtr, cur, cur - 1, 0);
    if (prev == cur) break;
    cur = prev;
  }
  if (cur == 1) {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags & RC_FLAG_HAS_DTOR) != 0) {
      let dtorFn = ((hdr + 16) as usize*)[0];
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let weakPtr = (hdr + 4) as i32*;
    let prevWeak = atomicSub<i32>(weakPtr, 1, 0);
    if (prevWeak <= 1) {
      Heap.deallocate(hdr);
    }
  }
}

export function rcStrongCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  return atomicLoad<i32>((ptr - RC_HEADER) as i32*, 0);
}

export function rcWeakCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  let hdr = ptr - RC_HEADER;
  let strongCount = atomicLoad<i32>(hdr as i32*, 0);
  let weakCount = atomicLoad<i32>((hdr + 4) as i32*, 0);
  let implicit = 1 if strongCount > 0 else 0;
  let ext = weakCount - implicit;
  return ext if ext > 0 else 0;
}

export function rcWeakRetain(ptr: usize): void {
  if (ptr == 0) return;
  let weakPtr = (ptr - RC_HEADER + 4) as i32*;
  atomicAdd<i32>(weakPtr, 1, 0);
}

export function rcWeakRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let weakPtr = (hdr + 4) as i32*;
  let cur = atomicLoad<i32>(weakPtr, 0);
  while (true) {
    if (cur <= 0) return;
    let prev = atomicCas<i32>(weakPtr, cur, cur - 1, 0);
    if (prev == cur) break;
    cur = prev;
  }
  if (cur == 1) {
    Heap.deallocate(hdr);
  }
}

export function rcWeakUpgrade(ptr: usize): usize {
  if (ptr == 0) return 0;
  let strongPtr = (ptr - RC_HEADER) as i32*;
  let cur = atomicLoad<i32>(strongPtr, 0);
  while (cur > 0) {
    let prev = atomicCas<i32>(strongPtr, cur, cur + 1, 0);
    if (prev == cur) return ptr;
    cur = prev;
  }
  return 0;
}

export class Weak<T> {
  ptr: usize;

  constructor(ptr: usize) {
    this.ptr = ptr;
  }

  static downgrade(val: T): Weak<T> {
    let p = val as usize;
    rcWeakRetain(p);
    return new Weak<T>(p);
  }

  upgrade(): T? {
    let p = rcWeakUpgrade(this.ptr);
    if (p == 0) return null;
    return p as T;
  }

  isAlive(): bool {
    return this.ptr != 0 && rcStrongCount(this.ptr) > 0;
  }

  destructor() {
    if (this.ptr != 0) {
      rcWeakRelease(this.ptr);
      this.ptr = 0;
    }
  }
}
