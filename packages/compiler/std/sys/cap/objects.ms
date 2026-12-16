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

fn nextObjGen(g: i32): i32 {
  let n: i32 = (g + 1) & 0x7FFFFFFF;
  return n <= 0 ? 1 : n;
}

fn objEntryAt(entriesPtr: usize, idx: i32): usize {
  return entriesPtr + ((idx * sizeof(CapObjectEntry)) as usize);
}

export fn capObjTableRequiredBytes(maxObjs: i32): i32 {
  if (maxObjs <= 0) return 0;
  return maxObjs * sizeof(CapObjectEntry);
}

export fn capObjTableInitAt(tblPtr: usize, memPtr: usize, maxObjs: i32): usize {
  if (tblPtr == 0 || memPtr == 0 || maxObjs <= 0) return 0;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  tbl.maxObjs = maxObjs;
  tbl.freeHead = 0;
  tbl.activeCount = 0;
  tbl._pad0 = 0;
  tbl.entriesPtr = memPtr;

  for (let i: i32 = 0; i < maxObjs; i++) {
    let ep: usize = objEntryAt(memPtr, i);
    let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
    e.kind = CAP_OBJ_NONE;
    e.gen = 1;
    e.refCount = 0;
    e.flags = (i + 1 < maxObjs) ? (i + 1) : -1;
    e.ptr = 0;
    e.aux0 = 0 as i64;
    e.aux1 = 0 as i64;
  }
  return tblPtr;
}

export fn capObjAlloc(tblPtr: usize, kind: i32, objPtr: usize, aux0: i64, aux1: i64): i32 {
  if (tblPtr == 0 || kind <= CAP_OBJ_NONE) return KERR_INVAL;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  if (tbl.entriesPtr == 0 || tbl.maxObjs <= 0) return KERR_INVAL;
  let idx: i32 = tbl.freeHead;
  if (idx < 0 || idx >= tbl.maxObjs) return KERR_NOSPC;

  let ep: usize = objEntryAt(tbl.entriesPtr, idx);
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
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

export fn capObjEntryPtr(tblPtr: usize, objId: i32): usize {
  if (tblPtr == 0) return 0;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return 0;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  if (e.kind == CAP_OBJ_NONE) return 0;
  return ep;
}

export fn capObjGet(tblPtr: usize, objId: i32, expectedKind: i32): usize {
  if (expectedKind <= CAP_OBJ_NONE) return 0;
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0;
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  if (e.kind != expectedKind) return 0;
  return e.ptr;
}

export fn capObjIncRef(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return KERR_NOENT;
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  e.refCount = e.refCount + 1;
  return e.refCount;
}

export fn capObjDecRef(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return KERR_INVAL;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return KERR_NOENT;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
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
  e.aux0 = 0 as i64;
  e.aux1 = 0 as i64;
  tbl.freeHead = objId;
  if (tbl.activeCount > 0) tbl.activeCount = tbl.activeCount - 1;
  return 0;
}

export fn capObjKind(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return CAP_OBJ_NONE;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return CAP_OBJ_NONE;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  return e.kind;
}

export fn capObjGen(tblPtr: usize, objId: i32): i32 {
  if (tblPtr == 0) return 0;
  let tbl: CapObjectTable = changetype<CapObjectTable>(tblPtr);
  if (tbl.entriesPtr == 0 || objId < 0 || objId >= tbl.maxObjs) return 0;
  let ep: usize = objEntryAt(tbl.entriesPtr, objId);
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  return e.gen;
}

export fn capObjRefCount(tblPtr: usize, objId: i32): i32 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0;
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  return e.refCount;
}

export fn capObjAux0(tblPtr: usize, objId: i32): i64 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0 as i64;
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  return e.aux0;
}

export fn capObjAux1(tblPtr: usize, objId: i32): i64 {
  let ep: usize = capObjEntryPtr(tblPtr, objId);
  if (ep == 0) return 0 as i64;
  let e: CapObjectEntry = changetype<CapObjectEntry>(ep);
  return e.aux1;
}
