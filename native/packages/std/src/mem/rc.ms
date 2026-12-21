// SPDX-License-Identifier: AGPL-3.0-or-later
// Thread-safe, 64-bit-safe intrusive reference-counting runtime primitives with weak references
// and optional destructors.
// Each allocation has a 24-byte header immediately preceding the returned payload pointer:
//   [offset -24: strongCount (i32)]
//   [offset -20: weakCount (i32)]   (initialized to 1: the implicit weak ref held by all strong refs combined)
//   [offset -16: flags (i32)]       (bit 0: RC_FLAG_RAW_DTOR, bit 1: RC_FLAG_HAS_DTOR)
//   [offset -12: payloadCap (i32)]  (payload capacity in bytes for Perceus in-place reuse)
//   [offset -8:  dtorFn (usize)]    (optional destructor: closure `(usize) => void` or raw `(usize) => i32` if flags & 1)
import { alloc } from "@modelscript/std/mem/arena";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { Heap } from "@modelscript/std/mem/heap";

const RC_HEADER: usize = 24;
export const RC_FLAG_RAW_DTOR: i32 = 1;
export const RC_FLAG_HAS_DTOR: i32 = 2;
const RC_COLOR_MASK: i32 = 12; // bits 2..3
const RC_COLOR_BLACK: i32 = 0;
const RC_COLOR_PURPLE: i32 = 4;
const RC_COLOR_GRAY: i32 = 8;
const RC_COLOR_WHITE: i32 = 12;
const RC_FLAG_BUFFERED: i32 = 16;
const RC_FLAG_CYCLIC: i32 = 32;

const MAX_CYCLE_NODES: i32 = 256;
// Shared low-memory lock slot for cycle collector tables (above region.ms 544..547, below posix SCRATCH_PATH 576).
const RC_CYCLE_LOCK_ADDR: usize = 548;
const RC_SPIN_BACKOFF_MAX: i32 = 64;

function acquireRcLock(): void {
  unsafe {
    let lockPtr = RC_CYCLE_LOCK_ADDR as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let backoff: i32 = 1;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      let i: i32 = 0;
      while (i < backoff && atomicLoad<i32>(lockPtr, 0) != 0) {
        i += 1;
      }
      if (backoff < RC_SPIN_BACKOFF_MAX) backoff = backoff << 1;
    }
  }
}

function releaseRcLock(): void {
  unsafe {
    atomicStore<i32>(RC_CYCLE_LOCK_ADDR as i32*, 0, 0);
  }
}

let gCyclePtrs: usize = 0;
let gCycleTracers: usize = 0;
let gCycleCount: i32 = 0;
let gPurpleRoots: usize = 0;
let gPurpleCount: i32 = 0;
let gCycleOp: i32 = 0;
let gCollectedCount: i32 = 0;

let gRcReuseCount: i32 = 0;

function ensureCycleTables(): void {
  if (gCyclePtrs == 0) {
    gCyclePtrs = Heap.allocate((MAX_CYCLE_NODES * 8) as usize);
    gCycleTracers = Heap.allocate((MAX_CYCLE_NODES * 8) as usize);
    gPurpleRoots = Heap.allocate((MAX_CYCLE_NODES * 8) as usize);
    if (gCyclePtrs != 0) zeroBytes(gCyclePtrs, (MAX_CYCLE_NODES * 8) as usize);
    if (gCycleTracers != 0) zeroBytes(gCycleTracers, (MAX_CYCLE_NODES * 8) as usize);
    if (gPurpleRoots != 0) zeroBytes(gPurpleRoots, (MAX_CYCLE_NODES * 8) as usize);
  }
}

function getRcColor(hdr: usize): i32 {
  unsafe {
    return atomicLoad<i32>((hdr + 8) as i32*, 0) & RC_COLOR_MASK;
  }
}

function setRcColor(hdr: usize, color: i32): void {
  unsafe {
    let flagPtr = (hdr + 8) as i32*;
    while (true) {
      let cur = atomicLoad<i32>(flagPtr, 0);
      let next = (cur & (~RC_COLOR_MASK)) | color;
      if (cur == next || atomicCas<i32>(flagPtr, cur, next, 0) == cur) return;
    }
  }
}

function clearRcFlag(hdr: usize, mask: i32): void {
  unsafe {
    let flagPtr = (hdr + 8) as i32*;
    while (true) {
      let cur = atomicLoad<i32>(flagPtr, 0);
      let next = cur & (~mask);
      if (cur == next || atomicCas<i32>(flagPtr, cur, next, 0) == cur) return;
    }
  }
}

function findCycleTracer(ptr: usize): usize {
  if (gCyclePtrs == 0 || ptr == 0) return 0;
  unsafe {
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    for (let i: i32 = 0; i < gCycleCount; i += 1) {
      if (ptrs[i] == ptr) return tracers[i];
    }
  }
  return 0;
}

function removeCycleTracer(ptr: usize): void {
  if (gCyclePtrs == 0 || ptr == 0) return;
  unsafe {
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    for (let i: i32 = 0; i < gCycleCount; i += 1) {
      if (ptrs[i] == ptr) {
        gCycleCount -= 1;
        ptrs[i] = ptrs[gCycleCount];
        tracers[i] = tracers[gCycleCount];
        ptrs[gCycleCount] = 0;
        tracers[gCycleCount] = 0;
        return;
      }
    }
  }
}

function removeCycleAndPurpleLocked(ptr: usize): void {
  if (ptr == 0) return;
  acquireRcLock();
  removeCycleTracer(ptr);
  if (gPurpleRoots != 0 && gPurpleCount > 0) {
    unsafe {
      let roots = gPurpleRoots as usize*;
      for (let i: i32 = 0; i < gPurpleCount; i += 1) {
        if (roots[i] == ptr) {
          roots[i] = 0;
        }
      }
    }
  }
  releaseRcLock();
}

export function rcSetCycleTracer(ptr: usize, tracerFn: usize): void {
  if (ptr == 0 || tracerFn == 0) return;
  acquireRcLock();
  ensureCycleTables();
  if (gCyclePtrs == 0) {
    releaseRcLock();
    return;
  }
  let hdr = ptr - RC_HEADER;
  unsafe {
    atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_CYCLIC, 0);
    let ptrs = gCyclePtrs as usize*;
    let tracers = gCycleTracers as usize*;
    for (let i: i32 = 0; i < gCycleCount; i += 1) {
      if (ptrs[i] == ptr) {
        tracers[i] = tracerFn;
        releaseRcLock();
        return;
      }
    }
    if (gCycleCount < MAX_CYCLE_NODES) {
      ptrs[gCycleCount] = ptr;
      tracers[gCycleCount] = tracerFn;
      gCycleCount += 1;
    }
  }
  releaseRcLock();
}

function rcPossibleRoot(ptr: usize): void {
  acquireRcLock();
  let hdr = ptr - RC_HEADER;
  if (getRcColor(hdr) != RC_COLOR_PURPLE) {
    setRcColor(hdr, RC_COLOR_PURPLE);
    unsafe {
      let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
      if ((flags & RC_FLAG_BUFFERED) == 0) {
        ensureCycleTables();
        if (gPurpleRoots != 0 && gPurpleCount < MAX_CYCLE_NODES) {
          atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_BUFFERED, 0);
          (gPurpleRoots as usize*)[gPurpleCount] = ptr;
          gPurpleCount += 1;
        }
      }
    }
  }
  releaseRcLock();
}

function cycleMarkGray(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  if (getRcColor(hdr) != RC_COLOR_GRAY) {
    setRcColor(hdr, RC_COLOR_GRAY);
    let tr = findCycleTracer(ptr);
    if (tr != 0) {
      let prevOp = gCycleOp;
      gCycleOp = 0;
      callIndirect1(tr, ptr);
      gCycleOp = prevOp;
    }
  }
}

function cycleScanBlack(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  setRcColor(hdr, RC_COLOR_BLACK);
  let tr = findCycleTracer(ptr);
  if (tr != 0) {
    let prevOp = gCycleOp;
    gCycleOp = 1;
    callIndirect1(tr, ptr);
    gCycleOp = prevOp;
  }
}

function cycleScan(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  if (getRcColor(hdr) == RC_COLOR_GRAY) {
    let strongCount: i32 = 0;
    unsafe {
      strongCount = atomicLoad<i32>(hdr as i32*, 0);
    }
    if (strongCount > 0) {
      cycleScanBlack(ptr);
    } else {
      setRcColor(hdr, RC_COLOR_WHITE);
      let tr = findCycleTracer(ptr);
      if (tr != 0) {
        let prevOp = gCycleOp;
        gCycleOp = 2;
        callIndirect1(tr, ptr);
        gCycleOp = prevOp;
      }
    }
  }
}

function cycleCollectWhite(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let flags: i32 = 0;
  unsafe {
    flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
  }
  if (getRcColor(hdr) == RC_COLOR_WHITE && (flags & RC_FLAG_BUFFERED) == 0) {
    setRcColor(hdr, RC_COLOR_BLACK);
    let tr = findCycleTracer(ptr);
    if (tr != 0) {
      let prevOp = gCycleOp;
      gCycleOp = 3;
      callIndirect1(tr, ptr);
      gCycleOp = prevOp;
    }
    removeCycleTracer(ptr);
    if ((flags & RC_FLAG_HAS_DTOR) != 0) {
      let dtorFn: usize = 0;
      unsafe {
        dtorFn = ((hdr + 16) as usize*)[0];
      }
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let prevWeak: i32 = 0;
    unsafe {
      let weakPtr = (hdr + 4) as i32*;
      prevWeak = atomicSub<i32>(weakPtr, 1, 0);
    }
    if (prevWeak <= 1) {
      Heap.deallocate(hdr);
    }
    gCollectedCount += 1;
  }
}

export function rcCycleVisitChild(child: usize): void {
  if (child == 0) return;
  let hdr = child - RC_HEADER;
  unsafe {
    let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    if ((flags & RC_FLAG_CYCLIC) == 0) return;
    if (gCycleOp == 0) {
      atomicSub<i32>(hdr as i32*, 1, 0);
      cycleMarkGray(child);
    } else if (gCycleOp == 1) {
      atomicAdd<i32>(hdr as i32*, 1, 0);
      if (getRcColor(hdr) != RC_COLOR_BLACK) {
        cycleScanBlack(child);
      }
    } else if (gCycleOp == 2) {
      cycleScan(child);
    } else if (gCycleOp == 3) {
      cycleCollectWhite(child);
    }
  }
}

// Runs Bacon-Rajan 3-phase trial-deletion on buffered cyclic RC candidates.
// Returns the number of unreachable cyclic objects reclaimed.
export function rcCollectCycles(): i32 {
  acquireRcLock();
  if (gPurpleCount == 0 || gPurpleRoots == 0) {
    releaseRcLock();
    return 0;
  }
  let n = gPurpleCount;
  gCollectedCount = 0;

  unsafe {
    let roots = gPurpleRoots as usize*;

    // Phase 1: MarkGray
    let keep: i32 = 0;
    for (let i: i32 = 0; i < n; i += 1) {
      let p = roots[i];
      if (p == 0) continue;
      let hdr = p - RC_HEADER;
      if (getRcColor(hdr) == RC_COLOR_PURPLE) {
        cycleMarkGray(p);
        roots[keep] = p;
        keep += 1;
      } else {
        clearRcFlag(hdr, RC_FLAG_BUFFERED);
      }
    }

    // Phase 2: Scan
    for (let i: i32 = 0; i < keep; i += 1) {
      cycleScan(roots[i]);
    }

    // Phase 3: CollectWhite (clear BUFFERED on all roots first so white children aren't deferred until after parent free)
    gPurpleCount = 0;
    for (let i: i32 = 0; i < keep; i += 1) {
      let p = roots[i];
      if (p == 0) continue;
      let hdr = p - RC_HEADER;
      clearRcFlag(hdr, RC_FLAG_BUFFERED);
    }
    for (let i: i32 = 0; i < keep; i += 1) {
      let p = roots[i];
      roots[i] = 0;
      if (p == 0) continue;
      cycleCollectWhite(p);
    }
  }
  let collected = gCollectedCount;
  releaseRcLock();
  return collected;
}

function invokeRcDtor(dtor: (usize) => void, ptr: usize): void {
  dtor(ptr);
}

export function rcAllocDtor(bytes: usize, dtorFn: usize): usize {
  let total = bytes + RC_HEADER;
  if (total < bytes) return 0;
  let hdr = Heap.allocate(total);
  if (hdr == 0) return 0;
  let flags: i32 = RC_FLAG_HAS_DTOR if dtorFn != 0 else 0;
  unsafe {
    atomicStore<i32>(hdr as i32*, 1, 0);
    atomicStore<i32>((hdr + 4) as i32*, 1, 0);
    atomicStore<i32>((hdr + 8) as i32*, flags, 0);
    ((hdr + 12) as i32*)[0] = bytes as i32;
    ((hdr + 16) as usize*)[0] = dtorFn;
  }
  return hdr + RC_HEADER;
}

export function rcAlloc(bytes: usize): usize {
  return rcAllocDtor(bytes, 0);
}

export function rcReuseCount(): i32 {
  return gRcReuseCount;
}

export function rcResetReuseCount(): void {
  gRcReuseCount = 0;
}

export function rcReuseOrAlloc(oldPtr: usize, bytes: usize, dtorFn: usize): usize {
  if (oldPtr != 0) {
    let hdr = oldPtr - RC_HEADER;
    unsafe {
      let strongPtr = hdr as i32*;
      let weakPtr = (hdr + 4) as i32*;
      let cap = ((hdr + 12) as i32*)[0];
      let flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
      if (
        atomicLoad<i32>(strongPtr, 0) == 1 &&
        atomicLoad<i32>(weakPtr, 0) == 1 &&
        (flags & (RC_FLAG_CYCLIC | RC_FLAG_BUFFERED)) == 0 &&
        cap >= 0 &&
        bytes <= (cap as usize)
      ) {
        if ((flags & RC_FLAG_HAS_DTOR) != 0) {
          let oldDtorFn = ((hdr + 16) as usize*)[0];
          if ((flags & RC_FLAG_RAW_DTOR) != 0) {
            callIndirect1(oldDtorFn, oldPtr);
          } else {
            invokeRcDtor(oldDtorFn as (usize) => void, oldPtr);
          }
        }
        zeroBytes(oldPtr, bytes);
        let newFlags: i32 = RC_FLAG_HAS_DTOR if dtorFn != 0 else 0;
        atomicStore<i32>((hdr + 8) as i32*, newFlags, 0);
        ((hdr + 16) as usize*)[0] = dtorFn;
        atomicStore<i32>(strongPtr, 1, 0);
        atomicStore<i32>(weakPtr, 1, 0);
        acquireRcLock();
        gRcReuseCount += 1;
        releaseRcLock();
        return oldPtr;
      }
    }
    rcRelease(oldPtr);
  }
  return rcAllocDtor(bytes, dtorFn);
}

export function rcSetRawDtor(ptr: usize, dtorFn: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  unsafe {
    ((hdr + 16) as usize*)[0] = dtorFn;
    atomicOr<i32>((hdr + 8) as i32*, RC_FLAG_RAW_DTOR | RC_FLAG_HAS_DTOR, 0);
  }
}

export function rcHasDtor(ptr: usize): bool {
  if (ptr == 0) return false;
  let hdr = ptr - RC_HEADER;
  unsafe {
    return (atomicLoad<i32>((hdr + 8) as i32*, 0) & RC_FLAG_HAS_DTOR) != 0;
  }
}

export function rcRetain(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let isCyclic = false;
  unsafe {
    let strongPtr = hdr as i32*;
    atomicAdd<i32>(strongPtr, 1, 0);
    isCyclic = (atomicLoad<i32>((hdr + 8) as i32*, 0) & RC_FLAG_CYCLIC) != 0;
  }
  if (isCyclic) {
    setRcColor(hdr, RC_COLOR_BLACK);
  }
}

export function rcRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let cur: i32 = 0;
  unsafe {
    let strongPtr = hdr as i32*;
    cur = atomicLoad<i32>(strongPtr, 0);
    while (true) {
      if (cur <= 0) return;
      let prev = atomicCas<i32>(strongPtr, cur, cur - 1, 0);
      if (prev == cur) break;
      cur = prev;
    }
  }
  if (cur == 1) {
    let flags: i32 = 0;
    unsafe {
      flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    }
    if ((flags & (RC_FLAG_CYCLIC | RC_FLAG_BUFFERED)) != 0) {
      removeCycleAndPurpleLocked(ptr);
    }
    if ((flags & RC_FLAG_HAS_DTOR) != 0) {
      let dtorFn: usize = 0;
      unsafe {
        dtorFn = ((hdr + 16) as usize*)[0];
      }
      if ((flags & RC_FLAG_RAW_DTOR) != 0) {
        callIndirect1(dtorFn, ptr);
      } else {
        invokeRcDtor(dtorFn as (usize) => void, ptr);
      }
    }
    let prevWeak: i32 = 0;
    unsafe {
      let weakPtr = (hdr + 4) as i32*;
      prevWeak = atomicSub<i32>(weakPtr, 1, 0);
    }
    if (prevWeak <= 1) {
      Heap.deallocate(hdr);
    }
  } else {
    let flags: i32 = 0;
    unsafe {
      flags = atomicLoad<i32>((hdr + 8) as i32*, 0);
    }
    if ((flags & RC_FLAG_CYCLIC) != 0) {
      rcPossibleRoot(ptr);
    }
  }
}

export function rcStrongCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  unsafe {
    return atomicLoad<i32>((ptr - RC_HEADER) as i32*, 0);
  }
}

export function rcWeakCount(ptr: usize): i32 {
  if (ptr == 0) return 0;
  let hdr = ptr - RC_HEADER;
  let strongCount: i32 = 0;
  let weakCount: i32 = 0;
  unsafe {
    strongCount = atomicLoad<i32>(hdr as i32*, 0);
    weakCount = atomicLoad<i32>((hdr + 4) as i32*, 0);
  }
  let implicit = 1 if strongCount > 0 else 0;
  let ext = weakCount - implicit;
  return ext if ext > 0 else 0;
}

export function rcWeakRetain(ptr: usize): void {
  if (ptr == 0) return;
  unsafe {
    let weakPtr = (ptr - RC_HEADER + 4) as i32*;
    atomicAdd<i32>(weakPtr, 1, 0);
  }
}

export function rcWeakRelease(ptr: usize): void {
  if (ptr == 0) return;
  let hdr = ptr - RC_HEADER;
  let cur: i32 = 0;
  unsafe {
    let weakPtr = (hdr + 4) as i32*;
    cur = atomicLoad<i32>(weakPtr, 0);
    while (true) {
      if (cur <= 0) return;
      let prev = atomicCas<i32>(weakPtr, cur, cur - 1, 0);
      if (prev == cur) break;
      cur = prev;
    }
  }
  if (cur == 1) {
    Heap.deallocate(hdr);
  }
}

export function rcWeakUpgrade(ptr: usize): usize {
  if (ptr == 0) return 0;
  unsafe {
    let strongPtr = (ptr - RC_HEADER) as i32*;
    let cur = atomicLoad<i32>(strongPtr, 0);
    while (cur > 0) {
      let prev = atomicCas<i32>(strongPtr, cur, cur + 1, 0);
      if (prev == cur) return ptr;
      cur = prev;
    }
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
    unsafe {
      return p as T;
    }
  }

  isAlive(): bool {
    return this.ptr != 0 && rcStrongCount(this.ptr) > 0;
  }

  @closes
  release(): void {
    if (this.ptr != 0) {
      rcWeakRelease(this.ptr);
      this.ptr = 0;
    }
  }
}

// Typed reference-counted handle wrapping `rcAlloc`/`rcRetain`/`rcRelease`/`rcStrongCount`/`rcWeakCount`.
// Payload storage of type `T` lives on the TLSF `Heap` with the 24-byte RC header.
export class Rc<T> {
  ptr: usize;

  constructor(value: T) {
    let raw = rcAlloc(sizeof(T) as usize);
    if (raw != 0) {
      unsafe {
        let slot = raw as T*;
        slot[0] = value;
      }
    }
    this.ptr = raw;
  }

  static fromRaw(ptr: usize): Rc<T> {
    unsafe {
      let r = alloc(sizeof(Rc<T>) as usize) as Rc<T>;
      r.ptr = ptr;
      return r;
    }
  }

  get(): T {
    unsafe {
      return (this.ptr as T*)[0];
    }
  }

  set(value: T): void {
    if (this.ptr != 0) {
      unsafe {
        let slot = this.ptr as T*;
        slot[0] = value;
      }
    }
  }

  raw(): usize {
    return this.ptr;
  }

  retain(): void {
    if (this.ptr != 0) {
      rcRetain(this.ptr);
    }
  }

  clone(): Rc<T> {
    if (this.ptr != 0) {
      rcRetain(this.ptr);
    }
    return Rc<T>.fromRaw(this.ptr);
  }

  // Returns a `Weak<T>` tracking the same RC header (`isAlive()`, `weakCount()`).
  // For value types `T`, prefer `weak.isAlive()` and `rcWeakUpgrade(rc.raw())` over casting payload address as `T`.
  downgrade(): Weak<T> {
    if (this.ptr != 0) {
      rcWeakRetain(this.ptr);
    }
    return new Weak<T>(this.ptr);
  }

  strongCount(): i32 {
    return rcStrongCount(this.ptr);
  }

  weakCount(): i32 {
    return rcWeakCount(this.ptr);
  }

  @closes
  release(): void {
    if (this.ptr != 0) {
      rcRelease(this.ptr);
      this.ptr = 0;
    }
  }
}
