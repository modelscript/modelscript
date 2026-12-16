// SPDX-License-Identifier: AGPL-3.0-or-later
// Open-addressing HashMap (u64 -> i64) and Set (u64) for packed locators and composite keys.
// Allocates via std/alloc/allocator (or stdAlloc when allocPtr == 0).

import { allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

const HM64_EMPTY: i32 = 0;
const HM64_FULL: i32 = 1;
const HM64_TOMB: i32 = 2;

function hm64Alloc(allocPtr: usize, bytes: i32): usize {
  if (allocPtr != 0) return allocBytes(allocPtr, bytes);
  return stdAlloc(bytes);
}

function hashU64(k: u64): i32 {
  let x: u64 = k;
  x = (x ^ (x >> (30 as u64))) * (0xbf58476d1ce4e5b9 as u64);
  x = (x ^ (x >> (27 as u64))) * (0x94d049bb133111eb as u64);
  x = x ^ (x >> (31 as u64));
  return ((x as i64) & 0x7FFFFFFF) as i32;
}

export struct HashMapU64 {
  cap: i32;
  len: i32;
  tombstones: i32;
  statesPtr: ptr<i32>;
  keysPtr: ptr<u64>;
  valsPtr: ptr<i64>;
  allocPtr: usize;
}

export fn hashMapU64New(allocPtr: usize, initCapPow2: i32): usize {
  let cap: i32 = 16;
  while (cap < initCapPow2) cap = cap << 1;
  let mp: usize = hm64Alloc(allocPtr, sizeof(HashMapU64));
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  m.cap = cap;
  m.len = 0;
  m.tombstones = 0;
  m.allocPtr = allocPtr;
  m.statesPtr = hm64Alloc(allocPtr, cap * 4) as ptr<i32>;
  m.keysPtr = hm64Alloc(allocPtr, cap * 8) as ptr<u64>;
  m.valsPtr = hm64Alloc(allocPtr, cap * 8) as ptr<i64>;
  for (let i: i32 = 0; i < cap; i += 1) m.statesPtr[i] = HM64_EMPTY;
  return mp;
}

function hashMapU64Rehash(m: HashMapU64, newCap: i32): void {
  let oldCap: i32 = m.cap;
  let oldStates: ptr<i32> = m.statesPtr;
  let oldKeys: ptr<u64> = m.keysPtr;
  let oldVals: ptr<i64> = m.valsPtr;

  m.cap = newCap;
  m.len = 0;
  m.tombstones = 0;
  m.statesPtr = hm64Alloc(m.allocPtr, newCap * 4) as ptr<i32>;
  m.keysPtr = hm64Alloc(m.allocPtr, newCap * 8) as ptr<u64>;
  m.valsPtr = hm64Alloc(m.allocPtr, newCap * 8) as ptr<i64>;
  for (let i: i32 = 0; i < newCap; i += 1) m.statesPtr[i] = HM64_EMPTY;

  let mask: i32 = newCap - 1;
  for (let i: i32 = 0; i < oldCap; i += 1) {
    if (oldStates[i] == HM64_FULL) {
      let key: u64 = oldKeys[i];
      let val: i64 = oldVals[i];
      let idx: i32 = hashU64(key) & mask;
      while (m.statesPtr[idx] == HM64_FULL) idx = (idx + 1) & mask;
      m.statesPtr[idx] = HM64_FULL;
      m.keysPtr[idx] = key;
      m.valsPtr[idx] = val;
      m.len += 1;
    }
  }
}

export fn hashMapU64Set(mp: usize, key: u64, val: i64): void {
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  if ((m.len + m.tombstones + 1) * 10 >= m.cap * 7) {
    let nextCap: i32 = (m.len * 2 > m.cap) ? (m.cap * 2) : (m.cap < 64 ? 64 : m.cap * 2);
    hashMapU64Rehash(m, nextCap);
  }
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) {
      let target: i32 = firstTomb >= 0 ? firstTomb : idx;
      if (m.statesPtr[target] == HM64_TOMB) m.tombstones -= 1;
      m.statesPtr[target] = HM64_FULL;
      m.keysPtr[target] = key;
      m.valsPtr[target] = val;
      m.len += 1;
      return;
    }
    if (st == HM64_FULL && m.keysPtr[idx] == key) {
      m.valsPtr[idx] = val;
      return;
    }
    if (st == HM64_TOMB && firstTomb < 0) firstTomb = idx;
    idx = (idx + 1) & mask;
  }
}

export fn hashMapU64Get(mp: usize, key: u64, defaultVal: i64): i64 {
  if (mp == 0) return defaultVal;
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) return defaultVal;
    if (st == HM64_FULL && m.keysPtr[idx] == key) return m.valsPtr[idx];
    idx = (idx + 1) & mask;
  }
}

export fn hashMapU64Has(mp: usize, key: u64): bool {
  if (mp == 0) return false;
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && m.keysPtr[idx] == key) return true;
    idx = (idx + 1) & mask;
  }
}

export fn hashMapU64Delete(mp: usize, key: u64): bool {
  if (mp == 0) return false;
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && m.keysPtr[idx] == key) {
      m.statesPtr[idx] = HM64_TOMB;
      m.len -= 1;
      m.tombstones += 1;
      return true;
    }
    idx = (idx + 1) & mask;
  }
}

export fn hashMapU64Clear(mp: usize): void {
  if (mp == 0) return;
  let m: HashMapU64 = changetype<HashMapU64>(mp);
  for (let i: i32 = 0; i < m.cap; i += 1) m.statesPtr[i] = HM64_EMPTY;
  m.len = 0;
  m.tombstones = 0;
}

export fn hashMapU64Len(mp: usize): i32 {
  return mp != 0 ? changetype<HashMapU64>(mp).len : 0;
}

export struct SetU64 {
  cap: i32;
  len: i32;
  tombstones: i32;
  statesPtr: ptr<i32>;
  keysPtr: ptr<u64>;
  allocPtr: usize;
}

export fn setU64New(allocPtr: usize, initCapPow2: i32): usize {
  let cap: i32 = 16;
  while (cap < initCapPow2) cap = cap << 1;
  let sp: usize = hm64Alloc(allocPtr, sizeof(SetU64));
  let s: SetU64 = changetype<SetU64>(sp);
  s.cap = cap;
  s.len = 0;
  s.tombstones = 0;
  s.allocPtr = allocPtr;
  s.statesPtr = hm64Alloc(allocPtr, cap * 4) as ptr<i32>;
  s.keysPtr = hm64Alloc(allocPtr, cap * 8) as ptr<u64>;
  for (let i: i32 = 0; i < cap; i += 1) s.statesPtr[i] = HM64_EMPTY;
  return sp;
}

function setU64Rehash(s: SetU64, newCap: i32): void {
  let oldCap: i32 = s.cap;
  let oldStates: ptr<i32> = s.statesPtr;
  let oldKeys: ptr<u64> = s.keysPtr;

  s.cap = newCap;
  s.len = 0;
  s.tombstones = 0;
  s.statesPtr = hm64Alloc(s.allocPtr, newCap * 4) as ptr<i32>;
  s.keysPtr = hm64Alloc(s.allocPtr, newCap * 8) as ptr<u64>;
  for (let i: i32 = 0; i < newCap; i += 1) s.statesPtr[i] = HM64_EMPTY;

  let mask: i32 = newCap - 1;
  for (let i: i32 = 0; i < oldCap; i += 1) {
    if (oldStates[i] == HM64_FULL) {
      let key: u64 = oldKeys[i];
      let idx: i32 = hashU64(key) & mask;
      while (s.statesPtr[idx] == HM64_FULL) idx = (idx + 1) & mask;
      s.statesPtr[idx] = HM64_FULL;
      s.keysPtr[idx] = key;
      s.len += 1;
    }
  }
}

export fn setU64Add(sp: usize, key: u64): bool {
  let s: SetU64 = changetype<SetU64>(sp);
  if ((s.len + s.tombstones + 1) * 10 >= s.cap * 7) {
    setU64Rehash(s, s.cap * 2);
  }
  let mask: i32 = s.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = s.statesPtr[idx];
    if (st == HM64_EMPTY) {
      let target: i32 = firstTomb >= 0 ? firstTomb : idx;
      if (s.statesPtr[target] == HM64_TOMB) s.tombstones -= 1;
      s.statesPtr[target] = HM64_FULL;
      s.keysPtr[target] = key;
      s.len += 1;
      return true;
    }
    if (st == HM64_FULL && s.keysPtr[idx] == key) return false;
    if (st == HM64_TOMB && firstTomb < 0) firstTomb = idx;
    idx = (idx + 1) & mask;
  }
}

export fn setU64Has(sp: usize, key: u64): bool {
  if (sp == 0) return false;
  let s: SetU64 = changetype<SetU64>(sp);
  let mask: i32 = s.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = s.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && s.keysPtr[idx] == key) return true;
    idx = (idx + 1) & mask;
  }
}

export fn setU64Delete(sp: usize, key: u64): bool {
  if (sp == 0) return false;
  let s: SetU64 = changetype<SetU64>(sp);
  let mask: i32 = s.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = s.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && s.keysPtr[idx] == key) {
      s.statesPtr[idx] = HM64_TOMB;
      s.len -= 1;
      s.tombstones += 1;
      return true;
    }
    idx = (idx + 1) & mask;
  }
}

export fn setU64Clear(sp: usize): void {
  if (sp == 0) return;
  let s: SetU64 = changetype<SetU64>(sp);
  for (let i: i32 = 0; i < s.cap; i += 1) s.statesPtr[i] = HM64_EMPTY;
  s.len = 0;
  s.tombstones = 0;
}

export fn setU64Len(sp: usize): i32 {
  return sp != 0 ? changetype<SetU64>(sp).len : 0;
}
