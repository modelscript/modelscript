// SPDX-License-Identifier: AGPL-3.0-or-later
// Per-thread allocation buffer (TLAB), shared GC low-memory control slots,
// 8-byte GC object header helpers, and `GcTypeDesc` registry.
//
// Low-memory control slots owned by `packages/std/src/mem/gc/` (552..575):
//   552..555 (4B, i32):   GC_GLOBAL_LOCK_ADDR   - global GC spin/futex lock
//   556..559 (4B, i32):   GC_EPOCH_ADDR         - global safepoint epoch
//   560..567 (8B, usize): GC_RUNTIME_PTR_ADDR   - pointer to runtime state struct
//   568..575 (8B, usize): GC_CARD_TABLE_PTR_ADDR - pointer to card table byte array
// Strictly above `rc.ms` (548..551) and below POSIX `SCRATCH_PATH` (576).
//
// GC object header (8 bytes immediately preceding payload pointer `obj`):
//   offset -8 (u16): typeId    - index into `GcTypeDesc` registry (0xFFFF = dead filler)
//   offset -6 (u8):  age       - survival count (promoted to old gen at age >= 2)
//   offset -5 (u8):  flags     - GC_FLAG_* bitmask
//   offset -4 (u32): sizeBytes - payload size in bytes, aligned up to 8 (min 8 bytes)
// When GC_FLAG_FORWARDED is set, payload offset 0 stores the forwarding pointer (usize).
//
// `GcTypeDesc` record layout (24 bytes, 8-byte aligned):
//   offset  0 (u32):   sizeBytes - default payload size in bytes
//   offset  4 (u32):   flags     - bit 0 = GC_TYPE_FLAG_REF_ARRAY
//   offset  8 (u64):   ptrBitmap - bit i = 1 iff 8-byte payload slot i holds a GC ref
//   offset 16 (usize): finalizer - optional `(usize) => void/i32` hook (0 if none)

import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";

// Shared low-memory control slots (552..575).
export const GC_GLOBAL_LOCK_ADDR: usize = 552;
export const GC_EPOCH_ADDR: usize = 556;
export const GC_RUNTIME_PTR_ADDR: usize = 560;
export const GC_CARD_TABLE_PTR_ADDR: usize = 568;

const GC_SPIN_BACKOFF_MAX: i32 = 64;

// Object header constants.
export const GC_HDR_SIZE: usize = 8;
export const GC_MIN_PAYLOAD_SIZE: usize = 8;
export const GC_FLAG_FORWARDED: u8 = 1u8;
export const GC_FLAG_OLD: u8 = 2u8;
export const GC_FLAG_MARKED: u8 = 4u8;
export const GC_FLAG_PINNED: u8 = 8u8;
export const GC_FLAG_LARGE: u8 = 16u8;
export const GC_PROMOTE_AGE: u8 = 2u8;
export const GC_TYPE_DEAD: u16 = 0xFFFFu16;

// Type descriptor constants.
export const GC_TYPE_DESC_STRIDE: usize = 24;
export const GC_TYPE_FLAG_REF_ARRAY: u32 = 1u32;
const GC_TYPE_INITIAL_CAP: i32 = 256;

// TLAB constants and layout (24 bytes: cursor, limit, start).
export const GC_TLAB_SIZE: usize = 65536;
export const GC_TLAB_STRUCT_SIZE: usize = 24;
const TLAB_CURSOR_OFF: usize = 0;
const TLAB_LIMIT_OFF: usize = 8;
const TLAB_START_OFF: usize = 16;

// Public GC statistics value struct.
export struct GcStats {
  minorCount: i32;
  majorCount: i32;
  nurseryLiveBytes: usize;
  oldLiveBytes: usize;
  promotedBytes: usize;
  totalAllocatedBytes: usize;
}

// Type descriptor registry state (backed by `memory.grow`, never leaks into arena).
let gTypeTable: usize = 0;
let gTypeCap: i32 = 0;
let gTypeCount: i32 = 0;

export function acquireGcLock(): void {
  unsafe {
    let lockPtr = GC_GLOBAL_LOCK_ADDR as i32*;
    if (atomicCas<i32>(lockPtr, 0, 1, 0) == 0) return;
    let backoff: i32 = 1;
    while (atomicCas<i32>(lockPtr, 0, 1, 0) != 0) {
      let i: i32 = 0;
      while (i < backoff && atomicLoad<i32>(lockPtr, 0) != 0) {
        i += 1;
      }
      if (backoff < GC_SPIN_BACKOFF_MAX) backoff = backoff << 1;
    }
  }
}

export function releaseGcLock(): void {
  unsafe {
    atomicStore<i32>(GC_GLOBAL_LOCK_ADDR as i32*, 0, 0);
  }
}

// Thread-safe linear memory growth returning byte base address (or 0 on failure).
// Serialized with `GC_GLOBAL_LOCK_ADDR`; caller must NOT hold the global GC lock.
export function gcGrowPages(pages: i32): usize {
  if (pages <= 0) return 0;
  acquireGcLock();
  let prevPages = memory.grow(pages);
  releaseGcLock();
  if (prevPages < 0) return 0;
  let base = (prevPages as usize) << 16;
  let bytes = (pages as usize) << 16;
  zeroBytes(base, bytes);
  return base;
}

// Same as `gcGrowPages`, for callers already holding `GC_GLOBAL_LOCK_ADDR`.
export function gcGrowPagesUnlocked(pages: i32): usize {
  if (pages <= 0) return 0;
  let prevPages = memory.grow(pages);
  if (prevPages < 0) return 0;
  let base = (prevPages as usize) << 16;
  let bytes = (pages as usize) << 16;
  zeroBytes(base, bytes);
  return base;
}

export function gcPagesForBytes(bytes: usize): i32 {
  if (bytes == 0) return 0;
  let rounded = bytes + 65535;
  if (rounded < bytes) return -1;
  return (rounded >> 16) as i32;
}

// Align payload size up to 8 bytes with minimum 8 bytes (ensures space for forwarding pointer).
export function gcAlignPayloadSize(sizeBytes: usize): usize {
  if (sizeBytes <= GC_MIN_PAYLOAD_SIZE) return GC_MIN_PAYLOAD_SIZE;
  let aligned = (sizeBytes + 7) & ~7;
  if (aligned < sizeBytes) return 0;
  return aligned;
}

// ---------------------------------------------------------------------------
// 8-byte GC object header accessors
// ---------------------------------------------------------------------------

export function gcObjTypeId(obj: usize): u16 {
  unsafe {
    return ((obj - GC_HDR_SIZE) as u16*)[0];
  }
}

export function gcObjSetTypeId(obj: usize, typeId: u16): void {
  unsafe {
    ((obj - GC_HDR_SIZE) as u16*)[0] = typeId;
  }
}

export function gcObjAge(obj: usize): u8 {
  unsafe {
    return ((obj - 6) as u8*)[0];
  }
}

export function gcObjSetAge(obj: usize, age: u8): void {
  unsafe {
    ((obj - 6) as u8*)[0] = age;
  }
}

export function gcObjFlags(obj: usize): u8 {
  unsafe {
    return ((obj - 5) as u8*)[0];
  }
}

export function gcObjSetFlags(obj: usize, flags: u8): void {
  unsafe {
    ((obj - 5) as u8*)[0] = flags;
  }
}

export function gcObjSizeBytes(obj: usize): u32 {
  unsafe {
    return ((obj - 4) as u32*)[0];
  }
}

export function gcObjSetSizeBytes(obj: usize, sizeBytes: u32): void {
  unsafe {
    ((obj - 4) as u32*)[0] = sizeBytes;
  }
}

export function gcObjInitHeader(obj: usize, typeId: u16, age: u8, flags: u8, sizeBytes: u32): void {
  unsafe {
    let hdr = obj - GC_HDR_SIZE;
    (hdr as u16*)[0] = typeId;
    ((hdr + 2) as u8*)[0] = age;
    ((hdr + 3) as u8*)[0] = flags;
    ((hdr + 4) as u32*)[0] = sizeBytes;
  }
}

export function gcObjIsForwarded(obj: usize): bool {
  return (gcObjFlags(obj) & GC_FLAG_FORWARDED) != 0u8;
}

export function gcObjForwardPtr(obj: usize): usize {
  unsafe {
    return (obj as usize*)[0];
  }
}

export function gcObjSetForwarded(obj: usize, newAddr: usize): void {
  unsafe {
    let curFlags = ((obj - 5) as u8*)[0];
    ((obj - 5) as u8*)[0] = curFlags | GC_FLAG_FORWARDED;
    (obj as usize*)[0] = newAddr;
  }
}

// ---------------------------------------------------------------------------
// `GcTypeDesc` registry
// ---------------------------------------------------------------------------

function ensureTypeTableCapacity(needed: i32): bool {
  if (gTypeTable != 0 && needed <= gTypeCap) return true;
  let newCap = gTypeCap if gTypeCap > 0 else GC_TYPE_INITIAL_CAP;
  while (newCap < needed) {
    newCap = newCap * 2;
  }
  let byteLen = (newCap as usize) * GC_TYPE_DESC_STRIDE;
  let pages = gcPagesForBytes(byteLen);
  if (pages <= 0) return false;
  let newBuf = gcGrowPagesUnlocked(pages);
  if (newBuf == 0) return false;
  if (gTypeTable != 0 && gTypeCount > 0) {
    copyBytes(newBuf, gTypeTable, (gTypeCount as usize) * GC_TYPE_DESC_STRIDE);
  }
  gTypeTable = newBuf;
  gTypeCap = (((pages as usize) << 16) / GC_TYPE_DESC_STRIDE) as i32;
  return true;
}

export function gcTypeRegistryInit(): void {
  acquireGcLock();
  if (gTypeTable == 0) {
    ensureTypeTableCapacity(GC_TYPE_INITIAL_CAP);
  }
  releaseGcLock();
}

export function gcRegisterType(
  sizeBytes: u32,
  ptrBitmap: u64,
  isRefArray: bool,
  finalizer: usize,
): u16 {
  acquireGcLock();
  if (!ensureTypeTableCapacity(gTypeCount + 1) || gTypeCount >= 65534) {
    releaseGcLock();
    return GC_TYPE_DEAD;
  }
  let id = gTypeCount;
  gTypeCount += 1;
  let entry = gTypeTable + (id as usize) * GC_TYPE_DESC_STRIDE;
  let alignedSize = gcAlignPayloadSize(sizeBytes as usize) as u32;
  let flags: u32 = GC_TYPE_FLAG_REF_ARRAY if isRefArray else 0u32;
  unsafe {
    (entry as u32*)[0] = alignedSize;
    ((entry + 4) as u32*)[0] = flags;
    ((entry + 8) as u64*)[0] = ptrBitmap;
    ((entry + 16) as usize*)[0] = finalizer;
  }
  releaseGcLock();
  return id as u16;
}

// Copies `count` 24-byte `GcTypeDesc` entries from `tablePtr` into slots `0..count-1`.
export function gcRegisterTypeTable(tablePtr: usize, count: i32): void {
  if (tablePtr == 0 || count <= 0) return;
  let clamped = count;
  if (clamped > 65534) clamped = 65534;
  acquireGcLock();
  if (!ensureTypeTableCapacity(clamped)) {
    releaseGcLock();
    return;
  }
  copyBytes(gTypeTable, tablePtr, (clamped as usize) * GC_TYPE_DESC_STRIDE);
  if (clamped > gTypeCount) gTypeCount = clamped;
  releaseGcLock();
}

export function gcTypeCount(): i32 {
  return gTypeCount;
}

export function gcGetTypeDesc(typeId: u16): usize {
  let id = typeId as i32;
  if (gTypeTable == 0 || id < 0 || id >= gTypeCount) return 0;
  return gTypeTable + (id as usize) * GC_TYPE_DESC_STRIDE;
}

export function gcTypeSizeBytes(typeId: u16): u32 {
  let desc = gcGetTypeDesc(typeId);
  if (desc == 0) return 0u32;
  unsafe {
    return (desc as u32*)[0];
  }
}

export function gcTypeIsRefArray(typeId: u16): bool {
  let desc = gcGetTypeDesc(typeId);
  if (desc == 0) return false;
  unsafe {
    return (((desc + 4) as u32*)[0] & GC_TYPE_FLAG_REF_ARRAY) != 0u32;
  }
}

export function gcTypePtrBitmap(typeId: u16): u64 {
  let desc = gcGetTypeDesc(typeId);
  if (desc == 0) return 0 as u64;
  unsafe {
    return ((desc + 8) as u64*)[0];
  }
}

export function gcTypeFinalizer(typeId: u16): usize {
  let desc = gcGetTypeDesc(typeId);
  if (desc == 0) return 0;
  unsafe {
    return ((desc + 16) as usize*)[0];
  }
}

// ---------------------------------------------------------------------------
// Per-thread allocation buffer (TLAB)
// ---------------------------------------------------------------------------

export function gcTlabInit(tlab: usize, start: usize, size: usize): void {
  if (tlab == 0) return;
  let alignedStart = (start + 7) & ~7;
  let end = start + size;
  if (end < start || alignedStart > end) {
    alignedStart = 0;
    end = 0;
  }
  unsafe {
    ((tlab + TLAB_CURSOR_OFF) as usize*)[0] = alignedStart;
    ((tlab + TLAB_LIMIT_OFF) as usize*)[0] = end;
    ((tlab + TLAB_START_OFF) as usize*)[0] = alignedStart;
  }
}

export function gcTlabReset(tlab: usize): void {
  if (tlab == 0) return;
  unsafe {
    ((tlab + TLAB_CURSOR_OFF) as usize*)[0] = 0;
    ((tlab + TLAB_LIMIT_OFF) as usize*)[0] = 0;
    ((tlab + TLAB_START_OFF) as usize*)[0] = 0;
  }
}

export function gcTlabCursor(tlab: usize): usize {
  if (tlab == 0) return 0;
  unsafe {
    return ((tlab + TLAB_CURSOR_OFF) as usize*)[0];
  }
}

export function gcTlabLimit(tlab: usize): usize {
  if (tlab == 0) return 0;
  unsafe {
    return ((tlab + TLAB_LIMIT_OFF) as usize*)[0];
  }
}

export function gcTlabRemaining(tlab: usize): usize {
  if (tlab == 0) return 0;
  let cur = gcTlabCursor(tlab);
  let lim = gcTlabLimit(tlab);
  if (cur >= lim) return 0;
  return lim - cur;
}

export function gcTlabUsed(tlab: usize): usize {
  if (tlab == 0) return 0;
  unsafe {
    let cur = ((tlab + TLAB_CURSOR_OFF) as usize*)[0];
    let st = ((tlab + TLAB_START_OFF) as usize*)[0];
    if (cur <= st) return 0;
    return cur - st;
  }
}

// Fast bump-pointer allocation inside a TLAB.
// Returns payload pointer (zero-initialized, header populated) or `0` if exhausted.
export function gcTlabAlloc(tlab: usize, sizeBytes: usize, typeId: u16): usize {
  if (tlab == 0) return 0;
  let payloadSize = gcAlignPayloadSize(sizeBytes);
  if (payloadSize == 0) return 0;
  let total = GC_HDR_SIZE + payloadSize;
  if (total < payloadSize) return 0;

  let hdrAddr: usize = 0;
  unsafe {
    let cur = ((tlab + TLAB_CURSOR_OFF) as usize*)[0];
    let lim = ((tlab + TLAB_LIMIT_OFF) as usize*)[0];
    if (cur == 0 || lim <= cur) return 0;
    let next = cur + total;
    if (next < cur || next > lim) return 0;
    ((tlab + TLAB_CURSOR_OFF) as usize*)[0] = next;
    hdrAddr = cur;
  }

  let obj = hdrAddr + GC_HDR_SIZE;
  zeroBytes(obj, payloadSize);
  gcObjInitHeader(obj, typeId, 0u8, 0u8, payloadSize as u32);
  return obj;
}
