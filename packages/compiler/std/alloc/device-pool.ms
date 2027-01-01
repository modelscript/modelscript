// SPDX-License-Identifier: AGPL-3.0-or-later
// Caching power-of-two block sub-allocator (L1, zero stage0 deps).
// Eliminates repeated underlying arena/GPU allocations across forward/backward steps.

import { stdAlloc } from "./arena";

const POOL_MIN_SHIFT: i32 = 6; // 64 bytes
const POOL_NUM_CLASSES: i32 = 20; // 64B .. 32MB

struct PoolFreeNode {
  ptr: usize;
  next: usize;
}

export struct DevicePool {
  deviceId: i32;
  freeHeads: ptr<usize>;
  allocCalls: i32;
  cacheHits: i32;
  liveBytes: i32;
  peakBytes: i32;
}

function sizeClassFor(bytes: i32): i32 {
  let req: i32 = bytes if bytes > 64 else 64;
  let cls: i32 = 0;
  let cap: i32 = 1 << POOL_MIN_SHIFT;
  while (cap < req && cls + 1 < POOL_NUM_CLASSES) {
    cap = cap << 1;
    cls += 1;
  }
  return cls;
}

function classBytes(cls: i32): i32 {
  return 1 << (POOL_MIN_SHIFT + cls);
}

export function devicePoolNew(deviceId: i32): DevicePool {
  let pp: usize = stdAlloc(sizeof(DevicePool));
  let p: DevicePool = pp as DevicePool;
  p.deviceId = deviceId;
  p.freeHeads = stdAlloc(POOL_NUM_CLASSES * 8) as ptr<usize>;
  for (let i: i32 = 0; i < POOL_NUM_CLASSES; i += 1) {
    p.freeHeads[i] = 0;
  }
  p.allocCalls = 0;
  p.cacheHits = 0;
  p.liveBytes = 0;
  p.peakBytes = 0;
  return p;
}

export function poolAlloc(pool: DevicePool, bytes: i32): usize {
  let cls: i32 = sizeClassFor(bytes);
  let blkSize: i32 = classBytes(cls);
  pool.allocCalls += 1;
  pool.liveBytes += blkSize;
  if (pool.liveBytes > pool.peakBytes) pool.peakBytes = pool.liveBytes;
  let head: usize = pool.freeHeads[cls];
  if (head != 0) {
    let node: PoolFreeNode = head as PoolFreeNode;
    pool.freeHeads[cls] = node.next;
    pool.cacheHits += 1;
    return node.ptr;
  }
  return stdAlloc(blkSize);
}

export function poolFree(pool: DevicePool, ptr: usize, bytes: i32): void {
  if (ptr == 0) return;
  let cls: i32 = sizeClassFor(bytes);
  let blkSize: i32 = classBytes(cls);
  if (pool.liveBytes >= blkSize) pool.liveBytes -= blkSize;
  else pool.liveBytes = 0;
  let np: usize = stdAlloc(sizeof(PoolFreeNode));
  let node: PoolFreeNode = np as PoolFreeNode;
  node.ptr = ptr;
  node.next = pool.freeHeads[cls];
  pool.freeHeads[cls] = np;
}

export function poolStatsAllocHits(pool: DevicePool): i32 {
  return pool.cacheHits;
}

export function poolReset(pool: DevicePool): void {
  for (let i: i32 = 0; i < POOL_NUM_CLASSES; i += 1) {
    pool.freeHeads[i] = 0;
  }
  pool.liveBytes = 0;
}
