// SPDX-License-Identifier: AGPL-3.0-or-later
// Architecture-neutral sorted exception-fixup table for fault-safe user memory access.
// Maps faulting IP (VirtAddr / usize) -> fixup IP (VirtAddr / usize) + KERR_* error code
// using O(log N) binary search with zero Ring-0 heap allocation.
import {
  KERR_EXIST,
  KERR_FAULT,
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
  memZero,
} from "../core/types";

export struct ExTableEntry {
  faultIp: usize;
  fixupIp: usize;
  errCode: i32;
  _pad0: i32;
}

export struct ExTable {
  entriesPtr: usize;
  capacity: i32;
  count: i32;
  fixupHits: i64;
  lastFaultIp: usize;
  lastFaultAddr: usize;
}

@no_alloc
function alignUp8Usize(v: usize): usize {
  return (((v as i64) + (7i64)) & (-8i64)) as usize;
}

@no_alloc
function exEntryPtrAt(tbl: ExTable, idx: i32): usize {
  return tbl.entriesPtr + ((idx * sizeof(ExTableEntry)) as usize);
}

export function exTableRequiredBytes(capacity: i32): usize {
  let cap: i32 = capacity if capacity > 0 else 0;
  let hdrAligned: usize = alignUp8Usize(sizeof(ExTable) as usize);
  return hdrAligned + ((cap * sizeof(ExTableEntry)) as usize);
}

export function exTableInitAt(memPtr: usize, capacity: i32): i32 {
  if (memPtr == 0 || capacity <= 0) return KERR_INVAL;
  let totalBytes: usize = exTableRequiredBytes(capacity);
  memZero(memPtr, totalBytes as i32);

  let hdrAligned: usize = alignUp8Usize(sizeof(ExTable) as usize);
  let tbl: ExTable = (memPtr as ExTable);
  tbl.entriesPtr = memPtr + hdrAligned;
  tbl.capacity = capacity;
  tbl.count = 0;
  tbl.fixupHits = 0i64;
  tbl.lastFaultIp = 0usize;
  tbl.lastFaultAddr = 0usize;
  return KERR_OK;
}

@no_alloc
export function exTableCount(tblPtr: usize): i32 {
  if (tblPtr == 0) return 0;
  return (tblPtr as ExTable).count;
}

@no_alloc
export function exTableAdd(
  tblPtr: usize,
  faultIp: usize,
  fixupIp: usize,
  errCode: i32
): i32 {
  if (tblPtr == 0 || faultIp == (0usize) || fixupIp == (0usize)) {
    return KERR_INVAL;
  }
  let tbl: ExTable = (tblPtr as ExTable);
  if (tbl.entriesPtr == 0 || tbl.capacity <= 0) return KERR_INVAL;

  let lo: i32 = 0;
  let hi: i32 = tbl.count;
  while (lo < hi) {
    let mid: i32 = lo + ((hi - lo) >> 1);
    let ent: ExTableEntry = ((exEntryPtrAt(tbl, mid)) as ExTableEntry);
    if (ent.faultIp < faultIp) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }

  if (lo < tbl.count) {
    let cur: ExTableEntry = ((exEntryPtrAt(tbl, lo)) as ExTableEntry);
    if (cur.faultIp == faultIp) {
      return KERR_EXIST;
    }
  }

  if (tbl.count >= tbl.capacity) return KERR_NOSPC;

  let i: i32 = tbl.count;
  while (i > lo) {
    let src: ExTableEntry = ((exEntryPtrAt(tbl, i - 1)) as ExTableEntry);
    let dst: ExTableEntry = ((exEntryPtrAt(tbl, i)) as ExTableEntry);
    dst.faultIp = src.faultIp;
    dst.fixupIp = src.fixupIp;
    dst.errCode = src.errCode;
    dst._pad0 = src._pad0;
    i -= 1;
  }

  let slot: ExTableEntry = ((exEntryPtrAt(tbl, lo)) as ExTableEntry);
  slot.faultIp = faultIp;
  slot.fixupIp = fixupIp;
  slot.errCode = errCode;
  slot._pad0 = 0;
  tbl.count += 1;
  return KERR_OK;
}

@no_alloc
export function exTableLookupEntry(tblPtr: usize, faultIp: usize): usize {
  if (tblPtr == 0 || faultIp == (0usize)) return 0;
  let tbl: ExTable = (tblPtr as ExTable);
  if (tbl.entriesPtr == 0 || tbl.count <= 0) return 0;

  let lo: i32 = 0;
  let hi: i32 = tbl.count - 1;
  while (lo <= hi) {
    let mid: i32 = lo + ((hi - lo) >> 1);
    let entPtr: usize = exEntryPtrAt(tbl, mid);
    let ent: ExTableEntry = (entPtr as ExTableEntry);
    if (ent.faultIp == faultIp) {
      return entPtr;
    }
    if (ent.faultIp < faultIp) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return 0;
}

@no_alloc
export function exTableLookup(tblPtr: usize, faultIp: usize): usize {
  let entPtr: usize = exTableLookupEntry(tblPtr, faultIp);
  if (entPtr == 0) return 0usize;
  return (entPtr as ExTableEntry).fixupIp;
}

@no_alloc
export function exTableLookupErrCode(tblPtr: usize, faultIp: usize): i32 {
  let entPtr: usize = exTableLookupEntry(tblPtr, faultIp);
  if (entPtr == 0) return KERR_FAULT;
  return (entPtr as ExTableEntry).errCode;
}

@no_alloc
export function exTableHandlePageFault(
  tblPtr: usize,
  faultIp: usize,
  faultAddr: usize,
  trapFramePtr: usize
): i32 {
  let entPtr: usize = exTableLookupEntry(tblPtr, faultIp);
  if (entPtr == 0) return KERR_FAULT;

  let tbl: ExTable = (tblPtr as ExTable);
  let ent: ExTableEntry = (entPtr as ExTableEntry);
  tbl.fixupHits = tbl.fixupHits + (1i64);
  tbl.lastFaultIp = faultIp;
  tbl.lastFaultAddr = faultAddr;

  // Offset 0 of TrapFrame (or an opaque outFixupIpPtr) holds the instruction pointer.
  if (trapFramePtr != 0) {
    store<usize>(trapFramePtr, ent.fixupIp);
  }
  return KERR_OK;
}
