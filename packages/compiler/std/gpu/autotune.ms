// SPDX-License-Identifier: AGPL-3.0-or-later
// Shape-Keyed Kernel Autotuning Cache & Tile-Size Selector (L3, zero stage0 deps).

import { stdAlloc, stdHostReadFile, stdHostWriteFile } from "../alloc/arena";

export struct AutotuneEntry {
  archId: i32;
  m: i32;
  n: i32;
  k: i32;
  bestTile: i32;
  costNs: i64;
  valid: i32;
}

export struct AutotuneCache {
  entries: ptr<usize>;
  count: i32;
  cap: i32;
}

export function autotuneCacheNew(cap: i32): AutotuneCache {
  let c: i32 = cap if cap > 0 else 64;
  let cp: usize = stdAlloc(sizeof(AutotuneCache));
  let cache: AutotuneCache = cp as AutotuneCache;
  cache.entries = stdAlloc(c * 8) as ptr<usize>;
  for (let i: i32 = 0; i < c; i += 1) cache.entries[i] = 0;
  cache.count = 0;
  cache.cap = c;
  return cache;
}

export function autotuneLookup(cache: AutotuneCache, archId: i32, m: i32, n: i32, k: i32): i32 {
  for (let i: i32 = 0; i < cache.count; i += 1) {
    let e: AutotuneEntry = cache.entries[i] as AutotuneEntry;
    if (e.valid != 0 && e.archId == archId && e.m == m && e.n == n && e.k == k) {
      return e.bestTile;
    }
  }
  return -1;
}

export function autotuneRecord(
  cache: AutotuneCache,
  archId: i32,
  m: i32,
  n: i32,
  k: i32,
  bestTile: i32,
  costNs: i64
): void {
  for (let i: i32 = 0; i < cache.count; i += 1) {
    let e: AutotuneEntry = cache.entries[i] as AutotuneEntry;
    if (e.valid != 0 && e.archId == archId && e.m == m && e.n == n && e.k == k) {
      if (costNs < e.costNs) {
        e.bestTile = bestTile;
        e.costNs = costNs;
      }
      return;
    }
  }
  if (cache.count >= cache.cap) return;
  let ep: usize = stdAlloc(sizeof(AutotuneEntry));
  let e: AutotuneEntry = ep as AutotuneEntry;
  e.archId = archId;
  e.m = m;
  e.n = n;
  e.k = k;
  e.bestTile = bestTile;
  e.costNs = costNs;
  e.valid = 1;
  cache.entries[cache.count] = ep;
  cache.count += 1;
}

export function autotuneSelectTile(cache: AutotuneCache, archId: i32, m: i32, n: i32, k: i32): i32 {
  let cached: i32 = autotuneLookup(cache, archId, m, n, k);
  if (cached > 0) return cached;
  let maxDim: i32 = m if m >= n else n;
  if (k > maxDim) maxDim = k;
  let chosen: i32 = 8;
  if (maxDim >= 256) chosen = 64;
  else if (maxDim >= 64) chosen = 32;
  else if (maxDim >= 16) chosen = 16;
  autotuneRecord(cache, archId, m, n, k, chosen, 0i64);
  return chosen;
}

function writeI32Le(buf: ptr<u8>, off: i32, v: i32): void {
  buf[off] = (v & 255) as u8;
  buf[off + 1] = ((v >> 8) & 255) as u8;
  buf[off + 2] = ((v >> 16) & 255) as u8;
  buf[off + 3] = ((v >> 24) & 255) as u8;
}

function readI32Le(buf: ptr<u8>, off: i32): i32 {
  return (buf[off] as i32) |
    ((buf[off + 1] as i32) << 8) |
    ((buf[off + 2] as i32) << 16) |
    ((buf[off + 3] as i32) << 24);
}

function writeI64Le(buf: ptr<u8>, off: i32, v: i64): void {
  let lo: i32 = (v & 0xffffffffi64) as i32;
  let hi: i32 = ((v >> 32) & 0xffffffffi64) as i32;
  writeI32Le(buf, off, lo);
  writeI32Le(buf, off + 4, hi);
}

function readI64Le(buf: ptr<u8>, off: i32): i64 {
  let lo: i64 = (readI32Le(buf, off) as i64) & 0xffffffffi64;
  let hi: i64 = readI32Le(buf, off + 4) as i64;
  return lo | (hi << 32);
}

export function autotuneCacheSerialize(cache: AutotuneCache, outBuf: ptr<u8>, cap: i32): i32 {
  let needed: i32 = 8 + cache.count * 28;
  if (cap < needed) return -1;
  outBuf[0] = 65u8; // 'A'
  outBuf[1] = 84u8; // 'T'
  outBuf[2] = 78u8; // 'N'
  outBuf[3] = 49u8; // '1'
  writeI32Le(outBuf, 4, cache.count);
  let off: i32 = 8;
  for (let i: i32 = 0; i < cache.count; i += 1) {
    let e: AutotuneEntry = cache.entries[i] as AutotuneEntry;
    writeI32Le(outBuf, off, e.archId);
    writeI32Le(outBuf, off + 4, e.m);
    writeI32Le(outBuf, off + 8, e.n);
    writeI32Le(outBuf, off + 12, e.k);
    writeI32Le(outBuf, off + 16, e.bestTile);
    writeI64Le(outBuf, off + 20, e.costNs);
    off += 28;
  }
  return off;
}

export function autotuneCacheDeserialize(buf: ptr<u8>, len: i32): AutotuneCache {
  if (len < 8 || buf[0] != 65u8 || buf[1] != 84u8 || buf[2] != 78u8 || buf[3] != 49u8) {
    return autotuneCacheNew(16);
  }
  let count: i32 = readI32Le(buf, 4);
  if (count < 0 || 8 + count * 28 > len) {
    return autotuneCacheNew(16);
  }
  let cap: i32 = count if count > 16 else 16;
  let cache: AutotuneCache = autotuneCacheNew(cap);
  let off: i32 = 8;
  for (let i: i32 = 0; i < count; i += 1) {
    let archId: i32 = readI32Le(buf, off);
    let m: i32 = readI32Le(buf, off + 4);
    let n: i32 = readI32Le(buf, off + 8);
    let k: i32 = readI32Le(buf, off + 12);
    let bestTile: i32 = readI32Le(buf, off + 16);
    let costNs: i64 = readI64Le(buf, off + 20);
    let ep: usize = stdAlloc(sizeof(AutotuneEntry));
    let e: AutotuneEntry = ep as AutotuneEntry;
    e.archId = archId;
    e.m = m;
    e.n = n;
    e.k = k;
    e.bestTile = bestTile;
    e.costNs = costNs;
    e.valid = 1;
    cache.entries[cache.count] = ep;
    cache.count += 1;
    off += 28;
  }
  return cache;
}

export function autotuneBenchmarkSelect(
  cache: AutotuneCache,
  archId: i32,
  m: i32,
  n: i32,
  k: i32,
  c0: i32,
  c1: i32,
  c2: i32,
  cost0: i64,
  cost1: i64,
  cost2: i64
): i32 {
  let cached: i32 = autotuneLookup(cache, archId, m, n, k);
  if (cached > 0) return cached;
  let bestTile: i32 = c0;
  let bestCost: i64 = cost0;
  if (cost1 < bestCost) {
    bestCost = cost1;
    bestTile = c1;
  }
  if (cost2 < bestCost) {
    bestCost = cost2;
    bestTile = c2;
  }
  autotuneRecord(cache, archId, m, n, k, bestTile, bestCost);
  return bestTile;
}

export function autotuneCacheSaveFile(cache: AutotuneCache, pathPtr: usize, pathLen: i32): i32 {
  let cap: i32 = 8 + cache.count * 28;
  let buf: ptr<u8> = stdAlloc(cap if cap > 64 else 64) as ptr<u8>;
  let n: i32 = autotuneCacheSerialize(cache, buf, cap);
  if (n < 0) return -1;
  return stdHostWriteFile(pathPtr, pathLen, buf as usize, n);
}

export function autotuneCacheLoadFile(pathPtr: usize, pathLen: i32): AutotuneCache {
  let maxBytes: i32 = 65536;
  let buf: ptr<u8> = stdAlloc(maxBytes) as ptr<u8>;
  let n: i32 = stdHostReadFile(pathPtr, pathLen, buf as usize, maxBytes);
  if (n <= 0) return autotuneCacheNew(16);
  return autotuneCacheDeserialize(buf, n);
}
