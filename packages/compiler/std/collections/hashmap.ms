// SPDX-License-Identifier: AGPL-3.0-or-later
// Single-threaded open-addressing HashMap (i32 -> i64) & fixed-capacity RingBufF32.
// Allocates via std/alloc/allocator (no stage0 dependency).

import { allocBytes } from "../alloc/allocator";

const HM_EMPTY: i32 = 0;
const HM_FULL: i32 = 1;
const HM_TOMB: i32 = 2;

export struct HashMapI32 {
  cap: i32;
  len: i32;
  tombstones: i32;
  statesPtr: ptr<i32>;
  keysPtr: ptr<i32>;
  valsPtr: ptr<i64>;
  allocPtr: usize;
}

function hashI32(k: i32): i32 {
  let x: u32 = k as u32;
  x = ((x >> (16 as u32)) ^ x) * (0x45d9f3b as u32);
  x = ((x >> (16 as u32)) ^ x) * (0x45d9f3b as u32);
  x = (x >> (16 as u32)) ^ x;
  return (x as i32) & 0x7FFFFFFF;
}

export fn hashMapNew(allocPtr: usize, initCapPow2: i32): usize {
  let cap: i32 = 16;
  while (cap < initCapPow2) cap = cap << 1;
  let mp: usize = allocBytes(allocPtr, sizeof(HashMapI32));
  let m: HashMapI32 = changetype<HashMapI32>(mp);
  m.cap = cap;
  m.len = 0;
  m.tombstones = 0;
  m.allocPtr = allocPtr;
  m.statesPtr = allocBytes(allocPtr, cap * 4) as ptr<i32>;
  m.keysPtr = allocBytes(allocPtr, cap * 4) as ptr<i32>;
  m.valsPtr = allocBytes(allocPtr, cap * 8) as ptr<i64>;
  for (let i: i32 = 0; i < cap; i += 1) m.statesPtr[i] = HM_EMPTY;
  return mp;
}

function hashMapRehash(m: HashMapI32, newCap: i32): void {
  let oldCap: i32 = m.cap;
  let oldStates: ptr<i32> = m.statesPtr;
  let oldKeys: ptr<i32> = m.keysPtr;
  let oldVals: ptr<i64> = m.valsPtr;

  m.cap = newCap;
  m.len = 0;
  m.tombstones = 0;
  m.statesPtr = allocBytes(m.allocPtr, newCap * 4) as ptr<i32>;
  m.keysPtr = allocBytes(m.allocPtr, newCap * 4) as ptr<i32>;
  m.valsPtr = allocBytes(m.allocPtr, newCap * 8) as ptr<i64>;
  for (let i: i32 = 0; i < newCap; i += 1) m.statesPtr[i] = HM_EMPTY;

  let mask: i32 = newCap - 1;
  for (let i: i32 = 0; i < oldCap; i += 1) {
    if (oldStates[i] == HM_FULL) {
      let key: i32 = oldKeys[i];
      let slot: i32 = hashI32(key) & mask;
      while (m.statesPtr[slot] == HM_FULL) slot = (slot + 1) & mask;
      m.statesPtr[slot] = HM_FULL;
      m.keysPtr[slot] = key;
      m.valsPtr[slot] = oldVals[i];
      m.len += 1;
    }
  }
}

export fn hashMapPut(mp: usize, key: i32, val: i64): bool {
  if (mp == 0) return false;
  let m: HashMapI32 = changetype<HashMapI32>(mp);
  if ((m.len + m.tombstones + 1) * 10 >= m.cap * 7) {
    hashMapRehash(m, m.cap * 2);
  }
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashI32(key) & mask;
  let firstTomb: i32 = -1;
  for (let p: i32 = 0; p < m.cap; p += 1) {
    let st: i32 = m.statesPtr[slot];
    if (st == HM_EMPTY) {
      let dst: i32 = firstTomb >= 0 ? firstTomb : slot;
      if (firstTomb >= 0) m.tombstones -= 1;
      m.statesPtr[dst] = HM_FULL;
      m.keysPtr[dst] = key;
      m.valsPtr[dst] = val;
      m.len += 1;
      return true;
    }
    if (st == HM_FULL && m.keysPtr[slot] == key) {
      m.valsPtr[slot] = val;
      return true;
    }
    if (st == HM_TOMB && firstTomb < 0) firstTomb = slot;
    slot = (slot + 1) & mask;
  }
  return false;
}

export fn hashMapGet(mp: usize, key: i32, outVal: ptr<i64>): bool {
  if (mp == 0) return false;
  let m: HashMapI32 = changetype<HashMapI32>(mp);
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashI32(key) & mask;
  for (let p: i32 = 0; p < m.cap; p += 1) {
    let st: i32 = m.statesPtr[slot];
    if (st == HM_EMPTY) return false;
    if (st == HM_FULL && m.keysPtr[slot] == key) {
      if ((outVal as usize) != 0) outVal[0] = m.valsPtr[slot];
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

export fn hashMapDelete(mp: usize, key: i32): bool {
  if (mp == 0) return false;
  let m: HashMapI32 = changetype<HashMapI32>(mp);
  let mask: i32 = m.cap - 1;
  let slot: i32 = hashI32(key) & mask;
  for (let p: i32 = 0; p < m.cap; p += 1) {
    let st: i32 = m.statesPtr[slot];
    if (st == HM_EMPTY) return false;
    if (st == HM_FULL && m.keysPtr[slot] == key) {
      m.statesPtr[slot] = HM_TOMB;
      m.len -= 1;
      m.tombstones += 1;
      return true;
    }
    slot = (slot + 1) & mask;
  }
  return false;
}

export fn hashMapLen(mp: usize): i32 {
  return mp != 0 ? changetype<HashMapI32>(mp).len : 0;
}

// --- Ring Buffer (f32) ---

export struct RingBufF32 {
  cap: i32;
  head: i32;
  tail: i32;
  len: i32;
  dataPtr: ptr<f32>;
}

export fn ringBufF32New(allocPtr: usize, cap: i32): usize {
  let c: i32 = cap > 0 ? cap : 16;
  let rp: usize = allocBytes(allocPtr, sizeof(RingBufF32));
  let r: RingBufF32 = changetype<RingBufF32>(rp);
  r.cap = c;
  r.head = 0;
  r.tail = 0;
  r.len = 0;
  r.dataPtr = allocBytes(allocPtr, c * 4) as ptr<f32>;
  return rp;
}

export fn ringBufF32Push(rp: usize, val: f32): bool {
  if (rp == 0) return false;
  let r: RingBufF32 = changetype<RingBufF32>(rp);
  if (r.len >= r.cap) return false;
  r.dataPtr[r.tail] = val;
  r.tail = (r.tail + 1) % r.cap;
  r.len += 1;
  return true;
}

export fn ringBufF32Pop(rp: usize, outVal: ptr<f32>): bool {
  if (rp == 0) return false;
  let r: RingBufF32 = changetype<RingBufF32>(rp);
  if (r.len <= 0) return false;
  if ((outVal as usize) != 0) outVal[0] = r.dataPtr[r.head];
  r.head = (r.head + 1) % r.cap;
  r.len -= 1;
  return true;
}
