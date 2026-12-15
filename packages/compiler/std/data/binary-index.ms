// SPDX-License-Identifier: AGPL-3.0-or-later
// Tagged Binary Offset Index Table (`BIDX`) Serializer & Lookup.
import { stdAlloc } from "../alloc/arena";
import { bufLen, bufU32 } from "../../src/buf";

export const BIDX_MAGIC: i32 = 0x58444942; // "BIDX"

export struct BinIndexEntry {
  tag: i32;
  offset: i32;
  length: i32;
}

export struct BinIndex {
  entriesPtr: usize;
  count: i32;
  cap: i32;
}

export function binIdxNew(cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 64;
  let ip: usize = stdAlloc(sizeof(BinIndex));
  let idx: BinIndex = changetype<BinIndex>(ip);
  idx.cap = c;
  idx.count = 0;
  idx.entriesPtr = stdAlloc(c * sizeof(BinIndexEntry));
  return ip;
}

export function binIdxAdd(idxPtr: usize, tag: i32, offset: i32, length: i32): bool {
  if (idxPtr == 0) return false;
  let idx: BinIndex = changetype<BinIndex>(idxPtr);
  if (idx.count >= idx.cap) return false;
  let e: BinIndexEntry = changetype<BinIndexEntry>(idx.entriesPtr + ((idx.count * sizeof(BinIndexEntry)) as usize));
  e.tag = tag;
  e.offset = offset;
  e.length = length;
  idx.count += 1;
  return true;
}

export function binIdxSerialize(idxPtr: usize, outBuf: usize): i32 {
  if (idxPtr == 0 || outBuf == 0) return 0;
  let idx: BinIndex = changetype<BinIndex>(idxPtr);
  bufU32(outBuf, BIDX_MAGIC);
  bufU32(outBuf, idx.count);
  for (let i: i32 = 0; i < idx.count; i++) {
    let e: BinIndexEntry = changetype<BinIndexEntry>(idx.entriesPtr + ((i * sizeof(BinIndexEntry)) as usize));
    bufU32(outBuf, e.tag);
    bufU32(outBuf, e.offset);
    bufU32(outBuf, e.length);
  }
  return bufLen(outBuf);
}

export function binIdxFind(
  blobPtr: usize,
  blobLen: i32,
  tag: i32,
  outOff: ptr<i32>,
  outLen: ptr<i32>
): bool {
  if (blobPtr == 0 || blobLen < 8) return false;
  let magic: i32 = load<i32>(blobPtr);
  if (magic != BIDX_MAGIC) return false;
  let cnt: i32 = load<i32>(blobPtr + 4);
  if (cnt < 0 || 8 + cnt * 12 > blobLen) return false;
  for (let i: i32 = 0; i < cnt; i++) {
    let base: usize = blobPtr + ((8 + i * 12) as usize);
    if (load<i32>(base) == tag) {
      outOff[0] = load<i32>(base + 4);
      outLen[0] = load<i32>(base + 8);
      return true;
    }
  }
  return false;
}
