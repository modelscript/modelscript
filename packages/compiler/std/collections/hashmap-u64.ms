// SPDX-License-Identifier: AGPL-3.0-or-later
// Open-addressing HashMap (u64 -> i64) and Set (u64) for packed locators and composite keys.
// Allocates via std/alloc/allocator (or stdAlloc when allocPtr == 0).

import { Allocator, allocBytes } from "../alloc/allocator";
import { stdAlloc } from "../alloc/arena";

const HM64_EMPTY: i32 = 0;
const HM64_FULL: i32 = 1;
const HM64_TOMB: i32 = 2;

function hm64Alloc(a: Allocator, bytes: i32): usize {
  if ((a as usize) != 0) return allocBytes(a, bytes);
  return stdAlloc(bytes);
}

function hashU64(k: u64): i32 {
  let x: u64 = k;
  x = (x ^ (x >> (30u64))) * (0xbf58476d1ce4e5b9 as u64);
  x = (x ^ (x >> (27u64))) * (0x94d049bb133111eb as u64);
  x = x ^ (x >> (31u64));
  return ((x as i64) & 0x7FFFFFFF) as i32;
}

export struct HashMapU64 {
  cap: i32;
  len: i32;
  tombstones: i32;
  statesPtr: ptr<i32>;
  keysPtr: ptr<u64>;
  valsPtr: ptr<i64>;
  allocPtr: Allocator;
}

export function hashMapU64New(a: Allocator, initCapPow2: i32): HashMapU64 {
  let cap: i32 = 16;
  while (cap < initCapPow2) cap = cap << 1;
  let m: HashMapU64 = hm64Alloc(a, sizeof(HashMapU64)) as HashMapU64;
  m.cap = cap;
  m.len = 0;
  m.tombstones = 0;
  m.allocPtr = a;
  m.statesPtr = hm64Alloc(a, cap * 4) as ptr<i32>;
  m.keysPtr = hm64Alloc(a, cap * 8) as ptr<u64>;
  m.valsPtr = hm64Alloc(a, cap * 8) as ptr<i64>;
  for (i in 0..cap) m.statesPtr[i] = HM64_EMPTY;
  return m;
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
  for (i in 0..newCap) m.statesPtr[i] = HM64_EMPTY;

  let mask: i32 = newCap - 1;
  for (i in 0..oldCap) {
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

export function hashMapU64Set(m: HashMapU64, key: u64, val: i64): void {
  if ((m.len + m.tombstones + 1) * 10 >= m.cap * 7) {
    let nextCap: i32 = (m.cap * 2) if (m.len * 2 > m.cap) else (64 if m.cap < 64 else m.cap * 2);
    hashMapU64Rehash(m, nextCap);
  }
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) {
      let target: i32 = firstTomb if firstTomb >= 0 else idx;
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

export function hashMapU64Get(m: HashMapU64, key: u64, defaultVal: i64): i64 {
  if ((m as usize) == 0) return defaultVal;
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) return defaultVal;
    if (st == HM64_FULL && m.keysPtr[idx] == key) return m.valsPtr[idx];
    idx = (idx + 1) & mask;
  }
}

export function hashMapU64Has(m: HashMapU64, key: u64): bool {
  if ((m as usize) == 0) return false;
  let mask: i32 = m.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = m.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && m.keysPtr[idx] == key) return true;
    idx = (idx + 1) & mask;
  }
}

export function hashMapU64Delete(m: HashMapU64, key: u64): bool {
  if ((m as usize) == 0) return false;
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

export function hashMapU64Clear(m: HashMapU64): void {
  if ((m as usize) == 0) return;
  for (i in 0..m.cap) m.statesPtr[i] = HM64_EMPTY;
  m.len = 0;
  m.tombstones = 0;
}

export function hashMapU64Len(m: HashMapU64): i32 {
  return m.len if (m as usize) != 0 else 0;
}

export struct SetU64 {
  cap: i32;
  len: i32;
  tombstones: i32;
  statesPtr: ptr<i32>;
  keysPtr: ptr<u64>;
  allocPtr: Allocator;
}

export function setU64New(a: Allocator, initCapPow2: i32): SetU64 {
  let cap: i32 = 16;
  while (cap < initCapPow2) cap = cap << 1;
  let s: SetU64 = hm64Alloc(a, sizeof(SetU64)) as SetU64;
  s.cap = cap;
  s.len = 0;
  s.tombstones = 0;
  s.allocPtr = a;
  s.statesPtr = hm64Alloc(a, cap * 4) as ptr<i32>;
  s.keysPtr = hm64Alloc(a, cap * 8) as ptr<u64>;
  for (i in 0..cap) s.statesPtr[i] = HM64_EMPTY;
  return s;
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
  for (i in 0..newCap) s.statesPtr[i] = HM64_EMPTY;

  let mask: i32 = newCap - 1;
  for (i in 0..oldCap) {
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

export function setU64Add(s: SetU64, key: u64): bool {
  if ((s.len + s.tombstones + 1) * 10 >= s.cap * 7) {
    setU64Rehash(s, s.cap * 2);
  }
  let mask: i32 = s.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  let firstTomb: i32 = -1;
  while (true) {
    let st: i32 = s.statesPtr[idx];
    if (st == HM64_EMPTY) {
      let target: i32 = firstTomb if firstTomb >= 0 else idx;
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

export function setU64Has(s: SetU64, key: u64): bool {
  if ((s as usize) == 0) return false;
  let mask: i32 = s.cap - 1;
  let idx: i32 = hashU64(key) & mask;
  while (true) {
    let st: i32 = s.statesPtr[idx];
    if (st == HM64_EMPTY) return false;
    if (st == HM64_FULL && s.keysPtr[idx] == key) return true;
    idx = (idx + 1) & mask;
  }
}

export function setU64Delete(s: SetU64, key: u64): bool {
  if ((s as usize) == 0) return false;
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

export function setU64Clear(s: SetU64): void {
  if ((s as usize) == 0) return;
  for (i in 0..s.cap) s.statesPtr[i] = HM64_EMPTY;
  s.len = 0;
  s.tombstones = 0;
}

export function setU64Len(s: SetU64): i32 {
  return s.len if (s as usize) != 0 else 0;
}
