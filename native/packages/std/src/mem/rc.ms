// SPDX-License-Identifier: AGPL-3.0-or-later
// Intrusive reference-counting runtime primitives with weak references and optional destructors.
// Each allocation has a 16-byte header immediately preceding the returned payload pointer:
//   [offset -16: strongCount (i32)]
//   [offset -12: weakCount (i32)]   (initialized to 1: the implicit weak ref held by all strong refs combined)
//   [offset -8:  dtorFn (usize)]    (optional destructor: closure `(usize) => void` or raw `(usize) => i32` if flags & 1)
//   [offset -4:  flags (i32)]       (bit 0: RC_FLAG_RAW_DTOR)
import { Heap } from "@modelscript/std/mem/heap";

const RC_HEADER: usize = 16;
const RC_FLAG_RAW_DTOR: i32 = 1;

function invokeRcDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export function rcAllocDtor(bytes: usize, dtorFn: usize): usize {
  let hdr = Heap.allocate(bytes + RC_HEADER);
  if (hdr == 0) return 0;
  (hdr as i32*)[0] = 1;
  ((hdr + 4) as i32*)[0] = 1;
  ((hdr + 8) as usize*)[0] = dtorFn;
  ((hdr + 12) as i32*)[0] = 0;
  return hdr + RC_HEADER;
}

export function rcAlloc(bytes: usize): usize {
  return rcAllocDtor(bytes, 0);
}

export function rcSetRawDtor(ptr: usize, dtorFn: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  ((hdr + 8) as usize*)[0] = dtorFn;
  let flagsPtr = (hdr + 12) as i32*;
  flagsPtr[0] = flagsPtr[0] | RC_FLAG_RAW_DTOR;
}

export function rcRetain(ptr: usize): void {
  if (ptr == 0) return;
  let cnt = (ptr - RC_HEADER) as i32*;
  cnt[0] = cnt[0] + 1;
}

export function rcRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let strongPtr = hdr as i32*;
  let nextStrong = strongPtr[0] - 1;
  strongPtr[0] = nextStrong;
  if (nextStrong == 0) {
    let dtorFn = ((hdr + 8) as usize*)[0];
    let flags = ((hdr + 12) as i32*)[0];
    if (dtorFn != 0) {
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let weakPtr = (hdr + 4) as i32*;
    let nextWeak = weakPtr[0] - 1;
    weakPtr[0] = nextWeak;
    if (nextWeak <= 0) {
      Heap.deallocate(hdr);
    }
  }
}

export function rcStrongCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  return ((ptr - RC_HEADER) as i32*)[0];
}

export function rcWeakCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  let hdr = ptr - RC_HEADER;
  let strongCount = (hdr as i32*)[0];
  let weakCount = ((hdr + 4) as i32*)[0];
  let implicit = 1 if strongCount > 0 else 0;
  let ext = weakCount - implicit;
  return ext if ext > 0 else 0;
}

export function rcWeakRetain(ptr: usize): void {
  if (ptr == 0) return;
  let weakPtr = (ptr - RC_HEADER + 4) as i32*;
  weakPtr[0] = weakPtr[0] + 1;
}

export function rcWeakRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let strongCount = (hdr as i32*)[0];
  let weakPtr = (hdr + 4) as i32*;
  let nextWeak = weakPtr[0] - 1;
  weakPtr[0] = nextWeak;
  if (nextWeak <= 0 && strongCount <= 0) {
    Heap.deallocate(hdr);
  }
}

export function rcWeakUpgrade(ptr: usize): usize {
  if (ptr == 0) return 0;
  let strongPtr = (ptr - RC_HEADER) as i32*;
  if (strongPtr[0] > 0) {
    strongPtr[0] = strongPtr[0] + 1;
    return ptr;
  }
  return 0;
}

export struct Weak<T> {
  ptr: usize;

  static downgrade(val: T): Weak<T> {
    let p = val as usize;
    rcWeakRetain(p);
    return Weak<T> { ptr: p };
  }

  static create(val: T): Weak<T> {
    return Weak<T>.downgrade(val);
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
