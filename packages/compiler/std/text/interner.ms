// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-copy UTF-8 StringInterner (slice (ptr, len) -> u32 ID) backed by linear memory.

import { allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

function siAlloc(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return stdAlloc(bytes);
}

function fnv1aSlice(p: usize, len: i32): i32 {
  let h: u32 = 2166136261 as u32;
  for (let i: i32 = 0; i < len; i += 1) {
    h = h ^ (load<u8>(p + (i as usize)) as u32);
    h = h * (16777619 as u32);
  }
  return (h as i32) & 0x7FFFFFFF;
}

function bytesEq(a: usize, b: usize, len: i32): bool {
  let i: i32 = 0;
  while (i + 8 <= len) {
    if (load<u64>(a + (i as usize)) != load<u64>(b + (i as usize))) return false;
    i += 8;
  }
  while (i < len) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
    i += 1;
  }
  return true;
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
  allocPtr: usize;
}

export fn stringInternerNew(allocPtr: usize, initEntries: i32, initBytes: i32): usize {
  let eCap: i32 = initEntries > 64 ? initEntries : 64;
  let dCap: i32 = initBytes > 4096 ? initBytes : 4096;
  let bCap: i32 = 128;
  while (bCap < eCap * 2) bCap = bCap << 1;

  let ip: usize = siAlloc(allocPtr, sizeof(StringInterner));
  let si: StringInterner = changetype<StringInterner>(ip);
  si.count = 0;
  si.entryCap = eCap;
  si.offsPtr = siAlloc(allocPtr, eCap * 4) as ptr<i32>;
  si.lensPtr = siAlloc(allocPtr, eCap * 4) as ptr<i32>;
  si.hashesPtr = siAlloc(allocPtr, eCap * 4) as ptr<i32>;
  si.dataPtr = siAlloc(allocPtr, dCap) as ptr<u8>;
  si.dataLen = 0;
  si.dataCap = dCap;
  si.bucketsPtr = siAlloc(allocPtr, bCap * 4) as ptr<i32>;
  si.bucketCap = bCap;
  si.allocPtr = allocPtr;
  for (let i: i32 = 0; i < bCap; i += 1) si.bucketsPtr[i] = -1;
  return ip;
}

function stringInternerRehash(si: StringInterner, newBCap: i32): void {
  let nb: ptr<i32> = siAlloc(si.allocPtr, newBCap * 4) as ptr<i32>;
  for (let i: i32 = 0; i < newBCap; i += 1) nb[i] = -1;
  let mask: i32 = newBCap - 1;
  for (let id: i32 = 0; id < si.count; id += 1) {
    let slot: i32 = si.hashesPtr[id] & mask;
    while (nb[slot] >= 0) slot = (slot + 1) & mask;
    nb[slot] = id;
  }
  si.bucketsPtr = nb;
  si.bucketCap = newBCap;
}

export fn stringInternerLookup(ip: usize, p: usize, len: i32): i32 {
  if (ip == 0 || len < 0) return -1;
  let si: StringInterner = changetype<StringInterner>(ip);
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

export fn stringInternerIntern(ip: usize, p: usize, len: i32): i32 {
  if (ip == 0 || len < 0) return -1;
  let si: StringInterner = changetype<StringInterner>(ip);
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
    for (let i: i32 = 0; i < si.count; i += 1) {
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
    for (let i: i32 = 0; i < si.dataLen; i += 1) nd[i] = si.dataPtr[i];
    si.dataPtr = nd;
    si.dataCap = newDCap;
  }

  let off: i32 = si.dataLen;
  let dst: usize = (si.dataPtr as usize) + (off as usize);
  for (let i: i32 = 0; i < len; i += 1) {
    store<u8>(dst + (i as usize), load<u8>(p + (i as usize)));
  }
  store<u8>(dst + (len as usize), 0 as u8);
  si.dataLen = needed;

  let newId: i32 = si.count;
  si.offsPtr[newId] = off;
  si.lensPtr[newId] = len;
  si.hashesPtr[newId] = h;
  si.bucketsPtr[slot] = newId;
  si.count = newId + 1;
  return newId;
}

export fn stringInternerPtr(ip: usize, id: i32): usize {
  if (ip == 0 || id < 0) return 0;
  let si: StringInterner = changetype<StringInterner>(ip);
  if (id >= si.count) return 0;
  return (si.dataPtr as usize) + (si.offsPtr[id] as usize);
}

export fn stringInternerLen(ip: usize, id: i32): i32 {
  if (ip == 0 || id < 0) return 0;
  let si: StringInterner = changetype<StringInterner>(ip);
  if (id >= si.count) return 0;
  return si.lensPtr[id];
}

export fn stringInternerEqSlice(ip: usize, id: i32, p: usize, len: i32): bool {
  if (ip == 0 || id < 0 || len < 0) return false;
  let si: StringInterner = changetype<StringInterner>(ip);
  if (id >= si.count || si.lensPtr[id] != len) return false;
  return bytesEq((si.dataPtr as usize) + (si.offsPtr[id] as usize), p, len);
}

export fn stringInternerCount(ip: usize): i32 {
  return ip != 0 ? changetype<StringInterner>(ip).count : 0;
}
