// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy UTF-8 StringInterner (slice (ptr, len) -> u32 ID) backed by linear memory.

import { bytesEq } from "../core/mem";
import { Allocator, allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

function siAlloc(a: Allocator, bytes: i32): usize {
  if ((a as usize) != 0) return allocBytes(a, bytes);
  return stdAlloc(bytes);
}

function fnv1aSlice(p: usize, len: i32): i32 {
  let h: u32 = 2166136261u32;
  for (i in 0..len) {
    h = h ^ (load<u8>(p + (i as usize)) as u32);
    h = h * (16777619u32);
  }
  return (h as i32) & 0x7FFFFFFF;
}

export struct StringInterner {
  count: i32;
  entryCap: i32;
  offsPtr: ptr<i32>;
  lensPtr: ptr<i32>;
  hashesPtr: ptr<i32>;
  dataPtr: ptr<u8>;
  dataLen: i32;
  dataCap: i32;
  bucketsPtr: ptr<i32>;
  bucketCap: i32;
  allocPtr: Allocator;
}

export function stringInternerNew(a: Allocator, initEntries: i32, initBytes: i32): StringInterner {
  let eCap: i32 = initEntries if initEntries > 64 else 64;
  let dCap: i32 = initBytes if initBytes > 4096 else 4096;
  let bCap: i32 = 128;
  while (bCap < eCap * 2) bCap = bCap << 1;

  let si: StringInterner = siAlloc(a, sizeof(StringInterner)) as StringInterner;
  si.count = 0;
  si.entryCap = eCap;
  si.offsPtr = siAlloc(a, eCap * 4) as ptr<i32>;
  si.lensPtr = siAlloc(a, eCap * 4) as ptr<i32>;
  si.hashesPtr = siAlloc(a, eCap * 4) as ptr<i32>;
  si.dataPtr = siAlloc(a, dCap) as ptr<u8>;
  si.dataLen = 0;
  si.dataCap = dCap;
  si.bucketsPtr = siAlloc(a, bCap * 4) as ptr<i32>;
  si.bucketCap = bCap;
  si.allocPtr = a;
  for (i in 0..bCap) si.bucketsPtr[i] = -1;
  return si;
}

function stringInternerRehash(si: StringInterner, newBCap: i32): void {
  let nb: ptr<i32> = siAlloc(si.allocPtr, newBCap * 4) as ptr<i32>;
  for (i in 0..newBCap) nb[i] = -1;
  let mask: i32 = newBCap - 1;
  for (id in 0..si.count) {
    let slot: i32 = si.hashesPtr[id] & mask;
    while (nb[slot] >= 0) slot = (slot + 1) & mask;
    nb[slot] = id;
  }
  si.bucketsPtr = nb;
  si.bucketCap = newBCap;
}

export function stringInternerLookup(si: StringInterner, p: usize, len: i32): i32 {
  if ((si as usize) == 0 || len < 0) return -1;
  let h: i32 = fnv1aSlice(p, len);
  let mask: i32 = si.bucketCap - 1;
  let slot: i32 = h & mask;
  while (true) {
    let id: i32 = si.bucketsPtr[slot];
    if (id < 0) return -1;
    if (si.hashesPtr[id] == h && si.lensPtr[id] == len) {
      let existing: usize = (si.dataPtr as usize) + (si.offsPtr[id] as usize);
      if (bytesEq(existing, p, len)) return id;
    }
    slot = (slot + 1) & mask;
  }
}

export function stringInternerIntern(si: StringInterner, p: usize, len: i32): i32 {
  if ((si as usize) == 0 || len < 0) return -1;
  let h: i32 = fnv1aSlice(p, len);
  let mask: i32 = si.bucketCap - 1;
  let slot: i32 = h & mask;
  while (true) {
    let id: i32 = si.bucketsPtr[slot];
    if (id < 0) break;
    if (si.hashesPtr[id] == h && si.lensPtr[id] == len) {
      let existing: usize = (si.dataPtr as usize) + (si.offsPtr[id] as usize);
      if (bytesEq(existing, p, len)) return id;
    }
    slot = (slot + 1) & mask;
  }

  if (si.count >= si.entryCap) {
    let newECap: i32 = si.entryCap * 2;
    let no: ptr<i32> = siAlloc(si.allocPtr, newECap * 4) as ptr<i32>;
    let nl: ptr<i32> = siAlloc(si.allocPtr, newECap * 4) as ptr<i32>;
    let nh: ptr<i32> = siAlloc(si.allocPtr, newECap * 4) as ptr<i32>;
    for (i in 0..si.count) {
      no[i] = si.offsPtr[i];
      nl[i] = si.lensPtr[i];
      nh[i] = si.hashesPtr[i];
    }
    si.offsPtr = no;
    si.lensPtr = nl;
    si.hashesPtr = nh;
    si.entryCap = newECap;
  }

  if ((si.count + 1) * 10 >= si.bucketCap * 7) {
    stringInternerRehash(si, si.bucketCap * 2);
    mask = si.bucketCap - 1;
    slot = h & mask;
    while (si.bucketsPtr[slot] >= 0) slot = (slot + 1) & mask;
  }

  let needed: i32 = si.dataLen + len + 1;
  if (needed > si.dataCap) {
    let newDCap: i32 = si.dataCap * 2;
    while (newDCap < needed) newDCap *= 2;
    let nd: ptr<u8> = siAlloc(si.allocPtr, newDCap) as ptr<u8>;
    for (i in 0..si.dataLen) nd[i] = si.dataPtr[i];
    si.dataPtr = nd;
    si.dataCap = newDCap;
  }

  let off: i32 = si.dataLen;
  let dst: usize = (si.dataPtr as usize) + (off as usize);
  for (i in 0..len) {
    store<u8>(dst + (i as usize), load<u8>(p + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0u8);
  si.dataLen = needed;

  let newId: i32 = si.count;
  si.offsPtr[newId] = off;
  si.lensPtr[newId] = len;
  si.hashesPtr[newId] = h;
  si.bucketsPtr[slot] = newId;
  si.count = newId + 1;
  return newId;
}

export function stringInternerPtr(si: StringInterner, id: i32): usize {
  if ((si as usize) == 0 || id < 0 || id >= si.count) return 0;
  return (si.dataPtr as usize) + (si.offsPtr[id] as usize);
}

export function stringInternerLen(si: StringInterner, id: i32): i32 {
  if ((si as usize) == 0 || id < 0 || id >= si.count) return 0;
  return si.lensPtr[id];
}

export function stringInternerEqSlice(si: StringInterner, id: i32, p: usize, len: i32): bool {
  if ((si as usize) == 0 || id < 0 || len < 0 || id >= si.count || si.lensPtr[id] != len) return false;
  return bytesEq((si.dataPtr as usize) + (si.offsPtr[id] as usize), p, len);
}

export function stringInternerCount(si: StringInterner): i32 {
  if ((si as usize) == 0) return 0;
  return si.count;
}
