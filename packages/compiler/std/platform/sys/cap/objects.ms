// SPDX-License-Identifier: AGPL-3.0-or-later
// Kernel Capability Object Table: O(1) Freelist, Generation Counters, and Reference Counting.
// Zero-allocation Ring-0 safe: operates exclusively on caller-provided buffers.

import {
  KERR_INVAL,
  KERR_NOENT,
  KERR_NOSPC,
} from "../core/types";

export const CAP_OBJ_NONE: i32 = 0;
export const CAP_OBJ_ENDPOINT: i32 = 1;
export const CAP_OBJ_NOTIFICATION: i32 = 2;
export const CAP_OBJ_VMO: i32 = 3;
export const CAP_OBJ_ASPACE: i32 = 4;
export const CAP_OBJ_THREAD: i32 = 5;
export const CAP_OBJ_IRQ: i32 = 6;
export const CAP_OBJ_MMIO: i32 = 7;
export const CAP_OBJ_IORING: i32 = 8;

export struct CapObjectEntry {
  kind: i32;
  gen: i32;
  refCount: i32;
  flags: i32;    // While free (kind == CAP_OBJ_NONE), holds next free objId or -1
  ptr: usize;
  aux0: i64;
  aux1: i64;
}

export struct CapObjectTable {
  maxObjs: i32;
  freeHead: i32;
  activeCount: i32;
  _pad0: i32;
  entriesPtr: usize;
}

function nextObjGen(g: i32): i32 {
  let n: i32 = (g + 1) & 0x7FFFFFFF;
  return 1 if n <= 0 else n;
}

function objEntryAt(entriesPtr: usize, idx: i32): usize {
  return entriesPtr + ((idx * sizeof(CapObjectEntry)) as usize);
}

export function capObjTableRequiredBytes(maxObjs: i32): i32 {
  if (maxObjs <= 0) return 0;
  return maxObjs * sizeof(CapObjectEntry);
}

export function capObjTableInitAt(tblPtr: usize, memPtr: usize, maxObjs: i32): usize {
  if (tblPtr == 0 || memPtr == 0 || maxObjs <= 0) return 0;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  tbl.maxObjs = maxObjs;
  tbl.freeHead = 0;
  tbl.activeCount = 0;
  tbl._pad0 = 0;
  tbl.entriesPtr = memPtr;

  for (let i: i32 = 0; i < maxObjs; i++) {
    let ep: usize = objEntryAt(memPtr, i);
    let e: CapObjectEntry = (ep as CapObjectEntry);
    e.kind = CAP_OBJ_NONE;
    e.gen = 1;
    e.refCount = 0;
    e.flags = (i + 1) if (i + 1 < maxObjs) else -1;
    e.ptr = 0;
    e.aux0 = 0i64;
    e.aux1 = 0i64;
  }
  return tblPtr;
}

export function capObjAlloc(tblPtr: usize, kind: i32, objPtr: usize, aux0: i64, aux1: i64): i32 {
  if (tblPtr == 0 || kind <= CAP_OBJ_NONE) return KERR_INVAL;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  if (tbl.entriesPtr == 0 || tbl.maxObjs <= 0) return KERR_INVAL;
  let idx: i32 = tbl.freeHead;
  if (idx < 0 || idx >= tbl.maxObjs) return KERR_NOSPC;

  let ep: usize = objEntryAt(tbl.entriesPtr, idx);
  let e: CapObjectEntry = (ep as CapObjectEntry);
  tbl.freeHead = e.flags;
  tbl.activeCount = tbl.activeCount + 1;

  if (e.gen <= 0) e.gen = 1;
  e.kind = kind;
  e.refCount = 1;
  e.flags = 0;
  e.ptr = objPtr;
  e.aux0 = aux0;
  e.aux1 = aux1;
  return idx;
}

export function capObjEntryPtr(tblPtr: usize, objId: i32): usize {
  if (tblPtr == 0) return 0;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return 0;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = (ep as CapObjectEntry);
  if (e.kind == CAP_OBJ_NONE) return 0;
  return ep;
}

export function capObjGet(tblPtr: usize, objId: i32, expectedKind: i32): usize {
  if (expectedKind <= CAP_OBJ_NONE) return 0;
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0;
  let e: CapObjectEntry = (ep as CapObjectEntry);
  if (e.kind != expectedKind) return 0;
  return e.ptr;
}

export function capObjIncRef(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return KERR_NOENT;
  let e: CapObjectEntry = (ep as CapObjectEntry);
  e.refCount = e.refCount + 1;
  return e.refCount;
}

export function capObjDecRef(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return KERR_NOENT;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = (ep as CapObjectEntry);
  if (e.kind == CAP_OBJ_NONE) return KERR_NOENT;

  if (e.refCount > 1) {
    e.refCount = e.refCount - 1;
    return e.refCount;
  }

  e.kind = CAP_OBJ_NONE;
  e.gen = nextObjGen(e.gen);
  e.refCount = 0;
  e.flags = tbl.freeHead;
  e.ptr = 0;
  e.aux0 = 0i64;
  e.aux1 = 0i64;
  tbl.freeHead = objId;
  if (tbl.activeCount > 0) tbl.activeCount = tbl.activeCount - 1;
  return 0;
}

export function capObjKind(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return CAP_OBJ_NONE;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return CAP_OBJ_NONE;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = (ep as CapObjectEntry);
  return e.kind;
}

export function capObjGen(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return 0;
  let tbl: CapObjectTable = (tblPtr as CapObjectTable);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return 0;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = (ep as CapObjectEntry);
  return e.gen;
}

export function capObjRefCount(tblPtr: usize, objId: i32): i32 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0;
  let e: CapObjectEntry = (ep as CapObjectEntry);
  return e.refCount;
}

export function capObjAux0(tblPtr: usize, objId: i32): i64 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0i64;
  let e: CapObjectEntry = (ep as CapObjectEntry);
  return e.aux0;
}

export function capObjAux1(tblPtr: usize, objId: i32): i64 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0i64;
  let e: CapObjectEntry = (ep as CapObjectEntry);
  return e.aux1;
}
